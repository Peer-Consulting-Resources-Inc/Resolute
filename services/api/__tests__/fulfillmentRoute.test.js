// The typer's fulfillment draft routes (services/api/src/routes/fulfillment.js
// and repositories/fulfillment.js, reference 84eda073). express is a recording
// Router stub (not installed for the root test run) and withUserClaims a fake
// claims transaction; the repositories are the real modules over a scripted
// SQL responder. Pins: staff only (the caller's authority read from the
// database in the same transaction), only an admin or the order's production
// OWNER writes, a 1 MB object, hidden and absent orders are one 404, an RLS
// refusal is a plain 403, and the draft is one upserted JSON document.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ routes: [], queries: [], who: null, order: null, saved: null, write: null, fail: null }))
vi.mock('express', () => ({
  Router: () => {
    const r = {}
    for (const m of ['get', 'post', 'patch', 'put', 'delete']) r[m] = (path, fn) => { h.routes.push({ method: m, path, fn }); return r }
    return r
  },
}))
vi.mock('../src/db.js', () => ({
  withUserClaims: vi.fn(async (_user, fn) => fn({
    query: async (sql, params) => {
      h.queries.push({ sql, params })
      if (h.fail && h.fail.match.test(sql)) throw h.fail.err
      if (/can_work_production\(\) as production/.test(sql)) return { rows: [h.who] }
      if (/from public\.orders o/.test(sql)) return { rows: h.order ? [h.order] : [] }
      if (/select data from public\.fulfillments/.test(sql)) return { rows: h.saved === null ? [] : [{ data: h.saved }] }
      if (/insert into public\.fulfillments/.test(sql)) return { rows: h.write === false ? [] : [{ order_id: params[0] }] }
      throw new Error(`unscripted query: ${sql}`)
    },
  })),
}))

await import('../src/routes/fulfillment.js')
const { withUserClaims } = await import('../src/db.js')

const OWNER = '0a1b2c3d-0000-4000-8000-0000000000b1', OTHER = '0a1b2c3d-0000-4000-8000-0000000000b2'
const ADMIN = { admin: true, production: false, client_code: null }
const PROD = { admin: false, production: true, client_code: null }
const CLIENT = { admin: false, production: false, client_code: 'CL01' }
const ORDER = { id: 'RTS-1', client_code: 'CL01', status: 'typing', assigned_to: 'user', assigned_user_id: OWNER, workflow: {}, completed_dates: {}, completed_by: {} }
const route = (method) => h.routes.find((r) => r.method === method && r.path === '/:id/fulfillment')
async function call(method, { userId = OWNER, body } = {}) {
  const res = { headers: {}, statusCode: null, body: null,
    set(k, v) { this.headers[k] = v; return this }, status(s) { this.statusCode = s; return this }, json(b) { this.body = b; return this } }
  const next = vi.fn()
  await route(method).fn({ user: { id: userId, role: 'user', email: 'u@example.test' }, params: { id: 'RTS-1' }, body }, res, next)
  return { res, next }
}
const kinds = () => h.queries.map(({ sql }) => (/can_work_production/.test(sql) ? 'authority' : /from public\.orders o/.test(sql) ? 'order'
  : /select data from public\.fulfillments/.test(sql) ? 'read' : /insert into public\.fulfillments/.test(sql) ? 'upsert' : sql))

beforeEach(() => {
  h.queries.length = 0
  Object.assign(h, { who: PROD, order: ORDER, saved: null, write: true, fail: null })
  withUserClaims.mockClear()
})

describe('fulfillment routes', () => {
  it('registers GET and PUT /:id/fulfillment only', () => {
    expect(h.routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual(['GET /:id/fulfillment', 'PUT /:id/fulfillment'])
  })
})

describe('GET /:id/fulfillment', () => {
  it('staff read the draft, null when nothing is saved yet, uncached', async () => {
    const empty = await call('get')
    expect([empty.res.statusCode, empty.res.body, empty.res.headers['Cache-Control']]).toEqual([200, { data: null }, 'no-store'])
    h.saved = { sections: { legal: 'Lot 4' } }
    expect((await call('get')).res.body).toEqual({ data: { sections: { legal: 'Lot 4' } } })
    expect(h.queries.find((q) => /select data from public\.fulfillments/.test(q.sql))).toEqual({ sql: 'select data from public.fulfillments where order_id = $1', params: ['RTS-1'] })
  })
  it('a client is refused before the order or the draft is read; a hidden or absent order is 404', async () => {
    h.who = CLIENT
    expect((await call('get')).res.body).toEqual({ error: 'staff only' })
    expect(kinds()).toEqual(['authority'])
    h.who = ADMIN; h.order = null; h.queries.length = 0
    expect((await call('get')).res).toMatchObject({ statusCode: 404, body: { error: 'not found' } })
    expect(kinds()).toEqual(['authority', 'order'])
  })
})

describe('PUT /:id/fulfillment', () => {
  it('the production owner saves the draft as one upserted document', async () => {
    const data = { sections: { legal: 'Lot 4', vesting: 'J. Doe' } }
    const { res } = await call('put', { body: { data } })
    expect([res.statusCode, res.body, res.headers['Cache-Control']]).toEqual([200, { ok: true }, 'no-store'])
    expect(kinds()).toEqual(['authority', 'order', 'upsert'])
    const up = h.queries.at(-1)
    expect(up.sql).toMatch(/insert into public\.fulfillments \(order_id, data, updated_at\) values \(\$1, \$2, now\(\)\)\s+on conflict \(order_id\) do update set data = excluded\.data, updated_at = now\(\)/)
    expect(up.params).toEqual(['RTS-1', data])
  })
  it('only an object of at most 1 MB, checked before any query', async () => {
    for (const body of [undefined, {}, { data: null }, { data: [] }, { data: 'text' }, { data: 7 }, { data: { blob: 'x'.repeat(1_000_000) } }]) {
      h.queries.length = 0
      const { res } = await call('put', { body })
      expect([res.statusCode, res.body]).toEqual([400, { error: 'data must be an object of at most 1 MB' }])
      expect(h.queries).toEqual([])
    }
  })
  it('a client, another production user, and an order off the production desk are refused before any write', async () => {
    h.who = CLIENT
    expect((await call('put', { body: { data: {} } })).res.body).toEqual({ error: 'staff only' })
    h.who = PROD
    const owner = 'only the order\'s production owner (or an admin) edits its fulfillment'
    expect((await call('put', { userId: OTHER, body: { data: {} } })).res.body).toEqual({ error: owner })
    h.order = { ...ORDER, assigned_to: 'admin', assigned_user_id: OWNER }
    expect((await call('put', { body: { data: {} } })).res.body).toEqual({ error: owner })
    expect(kinds()).not.toContain('upsert')
  })
  it('an admin writes any order\'s draft; a missing order is 404', async () => {
    h.who = ADMIN; h.order = { ...ORDER, assigned_to: 'admin', assigned_user_id: null }
    expect((await call('put', { userId: OTHER, body: { data: { a: 1 } } })).res.body).toEqual({ ok: true })
    h.order = null
    expect((await call('put', { body: { data: { a: 1 } } })).res).toMatchObject({ statusCode: 404, body: { error: 'not found' } })
  })
  it('the database refusing the write is a plain 403; anything else goes to the error handler', async () => {
    h.write = false
    expect((await call('put', { body: { data: {} } })).res).toMatchObject({ statusCode: 403, body: { error: 'not allowed' } })
    h.write = true; h.fail = { match: /insert into public\.fulfillments/, err: Object.assign(new Error('new row violates row-level security policy'), { code: '42501' }) }
    expect((await call('put', { body: { data: {} } })).res).toMatchObject({ statusCode: 403, body: { error: 'not allowed' } })
    h.fail = { match: /insert into public\.fulfillments/, err: Object.assign(new Error('relation secret detail'), { code: 'XX000' }) }
    const { res, next } = await call('put', { body: { data: {} } })
    expect(res.statusCode).toBe(null)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'XX000' }))
  })
})
