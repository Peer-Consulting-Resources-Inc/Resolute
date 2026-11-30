// /api/activity and /api/orders/:id/activity (services/api/src/routes/activity.js
// and repositories/activity.js, reference 44326462; mapper toAppEvent). express
// is a recording Router stub and withUserClaims a fake claims transaction; the
// repository, rules and mapper are the real modules over a scripted SQL
// responder. Pins: read-only (no write route exists), an order the caller
// cannot see is a 404 before its events are read, the limit rules, the event
// contract, and that the actor's id and email are never selected. Which events
// a role sees is RLS (order_events_read / order_events_client_read), proven
// against PostgreSQL in messaging.integration.mjs.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ routes: [], queries: [], tx: [], order: null, events: [], fail: null }))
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
      const q = sql.replace(/\s+/g, ' ').trim()
      const kind = /from public\.orders o left join public\.clients c/.test(q) ? 'order' : /from public\.order_events e/.test(q) ? 'events' : null
      h.queries.push({ kind, sql: q, params })
      if (!kind) throw new Error(`unscripted query: ${q}`)
      if (h.fail) throw h.fail
      return { rows: kind === 'order' ? (h.order ? [h.order] : []) : h.events }
    } }
    try { const out = await fn(client); h.tx.push('commit'); return out } catch (err) { h.tx.push('rollback'); throw err }
  }),
  withServiceRole: vi.fn(() => { throw new Error('service_role must not be used') }),
}))

await import('../src/routes/activity.js')
const { withUserClaims, withServiceRole } = await import('../src/db.js')

const ORDER = { id: 'RTS-1', client_code: 'CL01', status: 'typing', priority: 'normal', progress: 50, created: '2026-11-01',
  workflow: {}, completed_dates: {}, completed_by: {}, updated_at: '2026-11-30T10:00:00.000001Z' }
const EVT = { id: '57', order_id: 'RTS-1', kind: 'order.placed', type: 'new', action: 'Order RTS-1 placed (Full Search)', actor: 'Client',
  meta: { source: 'web' }, created_at: '2026-11-30T10:00:00.000000Z' }
const route = (path) => h.routes.find((r) => r.method === 'get' && r.path === path)
async function call(path, { params = {}, query = {} } = {}) {
  const res = { headers: {}, statusCode: null, body: null,
    set(k, v) { this.headers[k] = v; return this }, status(s) { this.statusCode = s; return this }, json(b) { this.body = b; return this } }
  const next = vi.fn()
  await route(path).fn({ user: { id: 'u1', role: 'admin', email: 'a@example.test' }, params, query, body: {} }, res, next)
  return { res, next }
}

beforeEach(() => { h.queries.length = 0; h.tx.length = 0; h.order = ORDER; h.events = [EVT]; h.fail = null; withUserClaims.mockClear() })

describe('activity router', () => {
  it('is read-only: exactly the order trail and the recent feed', () => {
    expect(h.routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual(['GET /activity', 'GET /orders/:id/activity'])
  })
})

describe('GET /orders/:id/activity', () => {
  it('reads the order first, then its events (newest first), in one claims transaction', async () => {
    const { res } = await call('/orders/:id/activity', { params: { id: 'RTS-1' } })
    expect([res.statusCode, res.headers['Cache-Control']]).toEqual([200, 'no-store'])
    expect(res.body).toEqual({ events: [{ id: '57', orderId: 'RTS-1', kind: 'order.placed', type: 'new', action: 'Order RTS-1 placed (Full Search)',
      actor: 'Client', meta: { source: 'web' }, createdAt: '2026-11-30T10:00:00.000000Z' }] })
    expect(h.queries.map((q) => [q.kind, q.params])).toEqual([['order', ['RTS-1']], ['events', ['RTS-1', 500]]])
    expect(h.queries[1].sql).toMatch(/where e\.order_id = \$1 and e\.kind is not null order by e\.created_at desc, e\.id desc limit \$2$/)
    expect(withUserClaims).toHaveBeenCalledTimes(1)
    expect(withServiceRole).not.toHaveBeenCalled()
  })
  it('an order the caller cannot see (or that does not exist) is 404, and its events are never read', async () => {
    h.order = null
    const { res } = await call('/orders/:id/activity', { params: { id: 'RTS-9' } })
    expect([res.statusCode, res.body, h.queries.map((q) => q.kind)]).toEqual([404, { error: 'not found' }, ['order']])
  })
  it('never selects the actor\'s id or email; a missing actor/meta maps to null/{}', async () => {
    h.events = [{ ...EVT, actor: null, meta: null, order_id: null }]
    const { res } = await call('/orders/:id/activity', { params: { id: 'RTS-1' } })
    expect(h.queries[1].sql).not.toMatch(/actor_id|actor_email|audience/)
    expect(res.body.events[0]).toMatchObject({ actor: null, meta: {}, orderId: null })
  })
  it('a database failure goes to the error handler (never an empty trail)', async () => {
    h.fail = Object.assign(new Error('column e.kind does not exist'), { code: '42703' })
    const { res, next } = await call('/orders/:id/activity', { params: { id: 'RTS-1' } })
    expect([res.statusCode, next.mock.calls[0][0], h.tx]).toEqual([null, h.fail, ['rollback']])
  })
})

describe('GET /activity', () => {
  it('newest events across what the caller may see; limit defaults to 100 and is capped at 200', async () => {
    for (const [raw, want] of [[undefined, 100], ['', 100], ['25', 25], ['200', 200], ['5000', 200]]) {
      h.queries.length = 0
      const { res } = await call('/activity', { query: raw === undefined ? {} : { limit: raw } })
      expect([res.statusCode, res.body.events.length, h.queries.map((q) => [q.kind, q.params])]).toEqual([200, 1, [['events', [want]]]])
    }
    expect(h.queries[0].sql).toMatch(/where e\.kind is not null order by e\.created_at desc, e\.id desc limit \$1$/)
  })
  it('a malformed limit is 400 before any transaction', async () => {
    for (const limit of ['0', '-3', '2.5', 'all']) {
      const { res } = await call('/activity', { query: { limit } })
      expect([res.statusCode, res.body]).toEqual([400, { error: 'limit must be a positive whole number' }])
    }
    expect(withUserClaims).not.toHaveBeenCalled()
  })
})
