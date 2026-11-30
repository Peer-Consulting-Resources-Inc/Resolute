// /api/orders route adapter (services/api/src/routes/orders.js, reference
// 84eda073). express is replaced by a recording Router stub (not installed for
// the root test run) and withUserClaims by a fake claims transaction that
// records whether its work committed or rolled back; the repositories, rules,
// mapper and messages module are the real ones, answering from a scripted SQL
// responder. Pins the route set, statuses, the order of work inside ONE
// transaction (change, then the message), and the refusal contract. The real
// RLS / trigger behaviour runs in orders.integration.mjs.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ routes: [], queries: [], tx: [], who: null, respond: null }))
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
      h.queries.push({ sql, params })
      if (/public\.is_admin\(\) as admin, public\.can_work_production\(\) as production/.test(sql)) return { rows: [h.who] }
      return h.respond(sql, params)
    } }
    try { const out = await fn(client); h.tx.push('commit'); return out } catch (err) { h.tx.push('rollback'); throw err }
  }),
}))

await import('../src/routes/orders.js')
const { withUserClaims } = await import('../src/db.js')

const ADMIN = { admin: true, production: false, client_code: null }
const PROD = { admin: false, production: true, client_code: null }
const CLIENT = { admin: false, production: false, client_code: 'CL01' }
const USER = { id: '0a1b2c3d-0000-4000-8000-0000000000c1', role: 'client', email: 'c@example.test' }
const V1 = '2026-11-25T10:11:12.123456Z', V2 = '2026-11-25T10:11:13.000001Z'
const ROW = {
  id: 'RTS-1', client_code: 'CL01', state: 'FL', county: 'Dade', type: 'Full Search', status: 'typing', priority: 'normal',
  payment: 'Check', clarification: 'pending', client_file_no: null, assigned_to: 'user', assigned_user_id: null, screener: null,
  examiner: null, typer: null, delivery: null, progress: 50, created: '2026-11-25', eta: null, completed: null,
  completed_dates: {}, completed_by: {}, workflow: { stageNote: 'a' }, updated_at: V1, client_name: null,
}
const pgErr = (code, message) => Object.assign(new Error(message), { code })
const route = (method, path) => h.routes.find((r) => r.method === method && r.path === path)
async function call(method, path, req) {
  const res = { headers: {}, statusCode: null, body: null,
    set(k, v) { this.headers[k] = v; return this }, status(s) { this.statusCode = s; return this }, json(b) { this.body = b; return this } }
  const next = vi.fn()
  await route(method, path).fn({ user: USER, params: { id: 'RTS-1' }, body: {}, ...req }, res, next)
  return { res, next }
}
const kinds = () => h.queries.map(({ sql }) => (
  /can_work_production\(\) as production/.test(sql) ? 'authority' : /with ins as/.test(sql) ? 'insert' : /with upd as/.test(sql) ? 'update'
    : /insert into public\.support_messages/.test(sql) ? 'message' : /as same from public\.orders/.test(sql) ? 'version'
    : /client_directory/.test(sql) ? 'clientExists' : /client_contacts/.test(sql) ? 'placer' : /role = 'user' and status = 'active'/.test(sql) ? 'activeIds'
    : /client_respond_clarification/.test(sql) ? 'respond' : /client_cancel_order/.test(sql) ? 'cancel' : /where o\.id = \$1/.test(sql) ? 'get' : sql))
// A scripted database: the stored order, and how the write statements answer.
function db({ order = ROW, update = () => ({ ...order, updated_at: V2 }), same = true, message, directory = true, placer = null, active = [] } = {}) {
  return (sql, params) => {
    if (/with upd as/.test(sql)) { const r = update(params); return { rows: r ? [r] : [] } }
    if (/with ins as/.test(sql)) return { rows: [{ ...ROW, id: 'RTS-10050', status: 'received', assigned_to: 'admin', progress: 5, client_code: params[0], workflow: { intake: JSON.parse(params[6]) } }] }
    if (/insert into public\.support_messages/.test(sql)) { if (message) throw message; return { rows: [{ id: 'm1' }] } }
    if (/as same from public\.orders/.test(sql)) return { rows: order ? [{ same }] : [] }
    if (/client_directory/.test(sql)) return { rows: directory ? [{}] : [] }
    if (/client_contacts/.test(sql)) return { rows: placer ? [placer] : [] }
    if (/role = 'user' and status = 'active'/.test(sql)) return { rows: active.map((id) => ({ id })) }
    if (/client_respond_clarification|client_cancel_order/.test(sql)) return { rows: [{ mode: 'cancelled' }] }
    if (/where o\.id = \$1/.test(sql)) return { rows: order ? [order] : [] }
    throw new Error(`unscripted query: ${sql}`)
  }
}

beforeEach(() => {
  h.queries.length = 0; h.tx.length = 0; h.who = ADMIN; h.respond = db()
  withUserClaims.mockClear()
})

describe('orders routes: registration', () => {
  it('exposes the six GCP order routes', () => {
    expect(h.routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual([
      'GET /', 'GET /:id', 'PATCH /:id', 'POST /', 'POST /:id/cancel', 'POST /:id/clarification-response',
    ])
  })
})

describe('POST / -- place an order', () => {
  const body = { state: 'FL', county: 'Dade', intake: { propertyAddress: '1 Main St' } }
  it('production users and accounts without a client are refused before any insert', async () => {
    for (const [who, msg] of [[PROD, 'production users do not place orders'], [{ admin: false, production: false, client_code: null }, 'this account cannot place orders']]) {
      h.who = who; h.queries.length = 0
      const { res } = await call('post', '/', { body })
      expect([res.statusCode, res.body.error]).toEqual([403, msg])
      expect(kinds()).toEqual(['authority'])
    }
  })
  it('a client places for its own account only; the server fixes the initial state', async () => {
    h.who = CLIENT
    const ok = await call('post', '/', { body })
    expect(ok.res.statusCode).toBe(201)
    expect(ok.res.body).toMatchObject({ id: 'RTS-10050', clientCode: 'CL01', status: 'received', assignedTo: 'admin', progress: 5 })
    const ins = h.queries.find((q) => /with ins as/.test(q.sql))
    expect(ins.sql).toContain("public.next_order_id(), $1, $2, $3, $4, 'received'")
    expect(ins.params.slice(0, 6)).toEqual(['CL01', 'FL', 'Dade', 'Full Search', 'normal', 'Check'])
    expect(JSON.parse(ins.params[6])).toEqual({ source: 'web', propertyAddress: '1 Main St' })
    const other = await call('post', '/', { body: { ...body, clientCode: 'CL02' } })
    expect([other.res.statusCode, other.res.body.error]).toEqual([403, 'you can only place orders for your own client account'])
  })
  it('"placed by" is replaced by the directory\'s contact; an unknown one is 400', async () => {
    h.who = CLIENT
    const id = '0a1b2c3d-0000-4000-8000-00000000c0c0'
    h.respond = db({ placer: { id, name: 'Pat', email: 'pat@example.test', title: null } })
    const ok = await call('post', '/', { body: { ...body, intake: { placedBy: { id, name: 'Forged' } } } })
    expect(ok.res.statusCode).toBe(201)
    expect(h.queries.find((q) => /client_contacts/.test(q.sql)).params).toEqual([id, 'CL01'])
    expect(JSON.parse(h.queries.find((q) => /with ins as/.test(q.sql)).params[6]).placedBy).toEqual({ id, name: 'Pat', email: 'pat@example.test', title: null })
    h.respond = db({ placer: null }); h.queries.length = 0
    const bad = await call('post', '/', { body: { ...body, intake: { placedBy: { id } } } })
    expect([bad.res.statusCode, bad.res.body.error]).toEqual([400, 'placed by must be a person in this company\'s directory'])
    expect(kinds()).not.toContain('insert')
  })
  it('Admin must name a client in the directory', async () => {
    expect((await call('post', '/', { body })).res.body).toEqual({ error: 'clientCode is required' })
    h.respond = db({ directory: false })
    const { res } = await call('post', '/', { body: { ...body, clientCode: 'ZZ99' } })
    expect([res.statusCode, res.body.error]).toEqual([400, 'unknown client'])
    expect(kinds()).not.toContain('insert')
  })
  it('malformed bodies are 400 and the transaction rolls back', async () => {
    h.who = CLIENT
    for (const b of [{ ...body, status: 'delivered' }, { ...body, state: 'Florida' }, { ...body, intake: { source: 'email' } }, [1]]) {
      h.tx.length = 0
      const { res } = await call('post', '/', { body: b })
      expect(res.statusCode).toBe(400)
      expect(h.tx).toEqual(['rollback'])
    }
  })
})

describe('PATCH /:id -- the optimistic-lock edit', () => {
  it('a malformed edit is 400 before any transaction; clients are 403', async () => {
    expect((await call('patch', '/:id', { body: { priority: 'rush' } })).res.statusCode).toBe(400)
    expect((await call('patch', '/:id', { body: { updatedAt: V1, state: 'GA' } })).res.body.error).toBe('field cannot be changed: state')
    expect(withUserClaims).not.toHaveBeenCalled()
    h.who = CLIENT
    expect((await call('patch', '/:id', { body: { updatedAt: V1, priority: 'rush' } })).res.body).toEqual({ error: 'only staff change orders' })
  })
  it('a stale version is 409 with the current order and writes nothing', async () => {
    h.respond = db({ same: false })
    const { res } = await call('patch', '/:id', { body: { updatedAt: '2026-11-25T09:00:00.000000Z', priority: 'rush', clientMessage: 'x' } })
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ stale: true, order: { id: 'RTS-1', updatedAt: V1 } })
    expect(kinds()).toEqual(['authority', 'get', 'version'])
  })
  it('Admin\'s change, then the note to the client, in the SAME committed transaction', async () => {
    h.respond = db({ update: (p) => ({ ...ROW, priority: p[2], client_file_no: p[3], updated_at: V2 }) })
    const { res } = await call('patch', '/:id', { body: { updatedAt: V1, priority: 'rush', clientFileNo: 'F-1', clientMessage: '  Moved.  ' } })
    expect([res.statusCode, res.body.updatedAt, res.body.priority]).toEqual([200, V2, 'rush'])
    expect(withUserClaims).toHaveBeenCalledTimes(1)
    expect(kinds()).toEqual(['authority', 'get', 'update', 'message'])
    const upd = h.queries.find((q) => /with upd as/.test(q.sql))
    expect(upd.sql).toContain('set priority = $3, client_file_no = $4')
    expect(upd.sql).toContain('where id = $1 and updated_at = $2::timestamptz')
    expect(upd.params).toEqual(['RTS-1', V1, 'rush', 'F-1'])
    expect(h.queries.at(-1).params).toEqual(['RTS-1', null, 'client', 'Moved.', null])
    expect(h.tx).toEqual(['commit'])
  })
  it('if the note cannot be stored, the change rolls back with it (never half done)', async () => {
    h.respond = db({ message: pgErr('P0002', 'messages: order not found') })
    const { res, next } = await call('patch', '/:id', { body: { updatedAt: V1, priority: 'rush', clientMessage: 'Moved.' } })
    expect(kinds()).toEqual(['authority', 'get', 'update', 'message'])
    expect(h.tx).toEqual(['rollback'])
    expect(res.statusCode).toBe(null)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'P0002' }))
  })
  it('production users: no note, no re-pricing, no payment write; their own work is saved', async () => {
    h.who = PROD
    expect((await call('patch', '/:id', { body: { updatedAt: V1, clientMessage: 'hi' } })).res.body).toEqual({ error: 'only Admin writes to the client' })
    expect((await call('patch', '/:id', { body: { updatedAt: V1, priority: 'rush' } })).res.body).toEqual({ error: 'a production user cannot change priority' })
    const pay = await call('patch', '/:id', { body: { updatedAt: V1, workflow: { stageNote: 'a', payment: { status: 'confirmed' } } } })
    expect(pay.res.statusCode).toBe(403)
    h.queries.length = 0
    const ok = await call('patch', '/:id', { body: { updatedAt: V1, workflow: { stageNote: 'b' } } })
    expect(ok.res.statusCode).toBe(200)
    expect(kinds()).toEqual(['authority', 'get', 'update'])
  })
  it('Admin assignments must name active production users', async () => {
    const uid = '0a1b2c3d-0000-4000-8000-0000000000b1'
    h.respond = db({ active: [] })
    expect((await call('patch', '/:id', { body: { updatedAt: V1, assignedUserId: uid } })).res.body).toEqual({ error: 'assignments must name active production users' })
    expect(kinds()).not.toContain('update')
  })
  it('no row updated: stale -> 409, hidden -> 404, unchanged -> 403 (never success)', async () => {
    for (const [same, status] of [[false, 409], [true, 403]]) {
      h.respond = db({ update: () => null, same })
      expect((await call('patch', '/:id', { body: { updatedAt: V1, priority: 'rush' } })).res.statusCode).toBe(status)
    }
    const base = db({ update: () => null })
    h.respond = (sql, p) => (/as same from public\.orders/.test(sql) ? { rows: [] } : base(sql, p))
    expect((await call('patch', '/:id', { body: { updatedAt: V1, priority: 'rush' } })).res.statusCode).toBe(404)
  })
})

describe('POST /:id/clarification-response', () => {
  it('staff are refused; a malformed reply is 400 before any transaction', async () => {
    for (const who of [ADMIN, PROD]) { h.who = who; expect((await call('post', '/:id/clarification-response', {})).res.statusCode).toBe(403) }
    h.who = CLIENT; withUserClaims.mockClear()
    for (const text of ['   ', 'bell\u0007', 'x'.repeat(4001), 42]) {
      expect((await call('post', '/:id/clarification-response', { body: { text } })).res.statusCode).toBe(400)
    }
    expect(withUserClaims).not.toHaveBeenCalled()
  })
  it('the answer and its written reply are one committed transaction', async () => {
    h.who = CLIENT
    const { res } = await call('post', '/:id/clarification-response', { body: { text: '  Parcel 12-345.  ' } })
    expect(res.statusCode).toBe(200)
    expect(kinds()).toEqual(['authority', 'respond', 'message', 'get'])
    expect(h.queries[2].params).toEqual(['RTS-1', null, 'client', 'Parcel 12-345.', null])
    expect(h.tx).toEqual(['commit'])
  })
  it('if the reply cannot be stored, the answer rolls back too', async () => {
    h.who = CLIENT
    h.respond = db({ message: pgErr('42501', 'new row violates row-level security policy') })
    const { res } = await call('post', '/:id/clarification-response', { body: { text: 'Parcel 12-345.' } })
    expect(h.tx).toEqual(['rollback'])
    expect(res.statusCode).toBe(403)
  })
  it('without text only the answer is recorded; not found / not yours is 404', async () => {
    h.who = CLIENT
    expect((await call('post', '/:id/clarification-response', { body: {} })).res.statusCode).toBe(200)
    expect(kinds()).toEqual(['authority', 'respond', 'get'])
    h.respond = () => { throw pgErr('P0001', 'client_respond_clarification: not your order') }
    expect((await call('post', '/:id/clarification-response', { body: {} })).res.body).toEqual({ error: 'not found' })
  })
})

describe('POST /:id/cancel', () => {
  it('only the client; a finished order is 409; not yours is 404', async () => {
    expect((await call('post', '/:id/cancel', {})).res.statusCode).toBe(403)
    h.who = CLIENT
    const ok = await call('post', '/:id/cancel', {})
    expect([ok.res.statusCode, ok.res.body.mode]).toEqual([200, 'cancelled'])
    h.respond = () => { throw pgErr('P0001', 'client_cancel_order: order not cancellable in status delivered') }
    expect((await call('post', '/:id/cancel', {})).res.body).toEqual({ error: 'this order can no longer be cancelled' })
    h.respond = () => { throw pgErr('P0001', 'client_cancel_order: not your order') }
    expect((await call('post', '/:id/cancel', {})).res.body).toEqual({ error: 'not found' })
  })
})

describe('GET -- the production read projection', () => {
  it('lists with no-store, masks the payment report from production staff, keeps the version lossless', async () => {
    h.respond = () => ({ rows: [ROW] })
    const { res } = await call('get', '/', {})
    expect([res.statusCode, res.headers['Cache-Control'], res.body[0].updatedAt]).toEqual([200, 'no-store', V1])
    const sql = h.queries[0].sql
    expect(sql).toContain("case when public.is_staff() and not public.is_admin() then o.workflow - 'payment' else o.workflow end as workflow")
    expect(sql).toContain(`to_char(o.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at`)
    expect(sql).toMatch(/order by o\.created desc, o\.id desc/)
  })
  it('absent or hidden is the same 404', async () => {
    h.respond = () => ({ rows: [] })
    expect((await call('get', '/:id', {})).res.body).toEqual({ error: 'not found' })
  })
})
