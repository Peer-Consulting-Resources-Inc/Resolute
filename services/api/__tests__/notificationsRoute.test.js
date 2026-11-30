// /api/notifications (services/api/src/routes/notifications.js and
// repositories/notifications.js, reference 84eda073; request rules
// commsRules.js, 348f5583; mapper toAppNotification). express is a recording
// Router stub (not installed for the root test run) and withUserClaims a fake
// claims transaction; the repository, rules and mapper are the real modules
// over a scripted SQL responder. Pins: the three routes and their response
// contracts, malformed input refused before any transaction, the read-state
// calls go only through notifications_mark_read / _mark_all_read (which key on
// auth.uid() -- the request never names a recipient), and the database's
// refusals map to the documented statuses. Recipient isolation itself is RLS
// and is proven against PostgreSQL in notifications.integration.mjs.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ routes: [], queries: [], tx: [], fail: null, rows: [], unread: 0, updated: 0 }))
vi.mock('express', () => ({
  Router: () => {
    const r = {}
    for (const m of ['get', 'post', 'patch', 'put', 'delete']) r[m] = (path, fn) => { h.routes.push({ method: m, path, fn }); return r }
    return r
  },
}))
vi.mock('../src/db.js', () => ({
  withUserClaims: vi.fn(async (user, fn) => {
    const client = { query: async (sql, params) => {
      h.queries.push({ user, sql: sql.replace(/\s+/g, ' ').trim(), params })
      if (h.fail) throw h.fail
      if (/from public\.notifications n order by/.test(sql)) return { rows: h.rows }
      if (/count\(\*\)::int as unread from public\.notifications where read_at is null/.test(sql)) return { rows: [{ unread: h.unread }] }
      if (/public\.notifications_mark_read\(\$1::bigint\[\]\)/.test(sql)) return { rows: [{ n: h.updated }] }
      if (/public\.notifications_mark_all_read\(\)/.test(sql)) return { rows: [{ n: h.updated }] }
      throw new Error(`unscripted query: ${sql}`)
    } }
    try { const out = await fn(client); h.tx.push('commit'); return out } catch (err) { h.tx.push('rollback'); throw err }
  }),
  withServiceRole: vi.fn(() => { throw new Error('service_role must not be used') }),
}))

await import('../src/routes/notifications.js')
const { withUserClaims, withServiceRole } = await import('../src/db.js')
const { toAppNotification } = await import('../src/mappers.js')
const { validateReadIds, parseLimit } = await import('../src/commsRules.js')

const USER = { id: '00000000-0000-4000-8000-0000000000a1', role: 'admin', email: 'a@example.test' }
const pgErr = (code, message) => Object.assign(new Error(message), { code })
const route = (method, path) => h.routes.find((r) => r.method === method && r.path === path)
async function call(method, path, { body, query = {} } = {}) {
  const res = { headers: {}, statusCode: null, body: null,
    set(k, v) { this.headers[k] = v; return this }, status(s) { this.statusCode = s; return this }, json(b) { this.body = b; return this } }
  const next = vi.fn()
  await route(method, path).fn({ user: USER, params: {}, query, body }, res, next)
  return { res, next }
}
const ROW = (id, readAt = null) => ({ id: String(id), kind: 'order.new', order_id: 'RTS-1', target: 'order', title: `New order RTS-${id}`,
  body: '', created_at: '2026-11-30T10:00:00.000001Z', read_at: readAt })

beforeEach(() => {
  h.queries.length = 0; h.tx.length = 0; h.fail = null; h.rows = []; h.unread = 0; h.updated = 0
  withUserClaims.mockClear()
})

describe('notifications router', () => {
  it('registers exactly the list, mark-read and mark-all-read routes -- nothing creates a notification', () => {
    expect(h.routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual(['GET /', 'POST /read', 'POST /read-all'])
  })
})

describe('GET /', () => {
  it('returns the caller\'s notifications (mapped) and their total unread, from one claims transaction', async () => {
    h.rows = [ROW(7), ROW(5, '2026-11-30T11:00:00.000000Z')]
    h.unread = 3
    const { res } = await call('get', '/')
    expect([res.statusCode, res.headers['Cache-Control']]).toEqual([200, 'no-store'])
    expect(res.body).toEqual({
      unread: 3,
      notifications: [
        { id: '7', kind: 'order.new', orderId: 'RTS-1', target: 'order', title: 'New order RTS-7', body: null,
          createdAt: '2026-11-30T10:00:00.000001Z', readAt: null, read: false },
        { id: '5', kind: 'order.new', orderId: 'RTS-1', target: 'order', title: 'New order RTS-5', body: null,
          createdAt: '2026-11-30T10:00:00.000001Z', readAt: '2026-11-30T11:00:00.000000Z', read: true },
      ],
    })
    expect(withUserClaims).toHaveBeenCalledTimes(1)
    expect(withUserClaims.mock.calls[0][0]).toBe(USER)
    expect(withServiceRole).not.toHaveBeenCalled()
    expect(h.queries).toHaveLength(2)
    // No recipient filter in the SQL: RLS (notifications_own) is the only scope.
    expect(h.queries[0].sql).toMatch(/^select .* from public\.notifications n order by n\.created_at desc, n\.id desc limit \$1$/)
    expect(h.queries[0].sql).not.toMatch(/recipient_id/)
    expect(h.queries[0].params).toEqual([50])
    expect(h.tx).toEqual(['commit'])
  })
  it('?limit= is a whole number, capped at 100', async () => {
    for (const [raw, want] of [['10', 10], ['100', 100], ['500', 100], ['', 50], [undefined, 50]]) {
      h.queries.length = 0
      await call('get', '/', { query: raw === undefined ? {} : { limit: raw } })
      expect(h.queries[0].params).toEqual([want])
    }
  })
  it('a malformed limit is 400 before any transaction', async () => {
    for (const limit of ['0', '-1', '1.5', 'abc', '1e400']) {
      const { res } = await call('get', '/', { query: { limit } })
      expect([res.statusCode, res.body]).toEqual([400, { error: 'limit must be a positive whole number' }])
    }
    expect(withUserClaims).not.toHaveBeenCalled()
  })
  it('a database failure is not turned into an empty list: it goes to the error handler', async () => {
    h.fail = pgErr('42P01', 'relation "public.notifications" does not exist')
    const { res, next } = await call('get', '/')
    expect(res.statusCode).toBe(null)
    expect(next).toHaveBeenCalledWith(h.fail)
    expect(h.tx).toEqual(['rollback'])
  })
})

describe('POST /read', () => {
  it('marks only the given ids, through notifications_mark_read (keyed on auth.uid())', async () => {
    h.updated = 2
    const { res } = await call('post', '/read', { body: { ids: [12, '13'] } })
    expect([res.statusCode, res.body, res.headers['Cache-Control']]).toEqual([200, { updated: 2 }, 'no-store'])
    expect(h.queries.map((q) => [q.sql, q.params])).toEqual([['select public.notifications_mark_read($1::bigint[]) as n', [['12', '13']]]])
    expect(h.tx).toEqual(['commit'])
  })
  it('the request cannot name a recipient: only the ids reach the database', async () => {
    await call('post', '/read', { body: { ids: ['9'], recipientId: '00000000-0000-4000-8000-0000000000b2' } })
    expect(h.queries[0].params).toEqual([['9']])
  })
  it('a malformed list is 400 before any transaction', async () => {
    const bodies = [null, undefined, [], {}, { ids: '1' }, { ids: [] }, { ids: Array.from({ length: 501 }, (_, i) => i + 1) },
      { ids: ['0'] }, { ids: [-1] }, { ids: [1.5] }, { ids: ['abc'] }, { ids: [2 ** 53] }, { ids: ['1234567890123456789'] }, { ids: [null] }]
    for (const body of bodies) {
      const { res } = await call('post', '/read', { body })
      expect(res.statusCode).toBe(400)
      expect(typeof res.body.error).toBe('string')
    }
    expect(withUserClaims).not.toHaveBeenCalled()
  })
  it('the database\'s invalid-list refusal is a 400; anything else goes to the error handler; both roll back', async () => {
    h.fail = pgErr('22023', 'notifications: invalid list')
    let { res, next } = await call('post', '/read', { body: { ids: [1] } })
    expect([res.statusCode, res.body, next.mock.calls.length]).toEqual([400, { error: 'invalid request' }, 0])
    h.fail = pgErr('42501', 'notifications: an authenticated user is required');
    ({ res, next } = await call('post', '/read', { body: { ids: [1] } }))
    expect([res.statusCode, next.mock.calls[0][0]]).toEqual([null, h.fail])
    expect(h.tx).toEqual(['rollback', 'rollback'])
  })
})

describe('POST /read-all', () => {
  it('marks every one of the caller\'s own through notifications_mark_all_read; the body is ignored', async () => {
    h.updated = 4
    const { res } = await call('post', '/read-all', { body: { recipientId: 'someone-else' } })
    expect([res.statusCode, res.body, res.headers['Cache-Control']]).toEqual([200, { updated: 4 }, 'no-store'])
    expect(h.queries.map((q) => [q.sql, q.params])).toEqual([['select public.notifications_mark_all_read() as n', undefined]])
  })
  it('a refusal goes to the error handler (never a fake success)', async () => {
    h.fail = pgErr('42501', 'permission denied for function notifications_mark_all_read')
    const { res, next } = await call('post', '/read-all')
    expect([res.statusCode, next.mock.calls[0][0]]).toEqual([null, h.fail])
  })
})

describe('request rules and mapper used by the routes', () => {
  it('validateReadIds keeps decimal strings; parseLimit clamps', () => {
    expect(validateReadIds({ ids: [1, '22', 9007199254740991] })).toEqual(['1', '22', '9007199254740991'])
    expect(parseLimit('7', 50, 100)).toBe(7)
    expect(parseLimit('101', 50, 100)).toBe(100)
  })
  it('toAppNotification: read follows read_at; empty body and order are null', () => {
    expect(toAppNotification({ id: '1', kind: 'message.reply', order_id: null, target: 'support', title: 't', body: '', created_at: 'c', read_at: null }))
      .toEqual({ id: '1', kind: 'message.reply', orderId: null, target: 'support', title: 't', body: null, createdAt: 'c', readAt: null, read: false })
  })
})
