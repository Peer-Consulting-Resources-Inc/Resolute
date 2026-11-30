// /api/messages (services/api/src/routes/messages.js, reference 44326462;
// repositories/messages.js, rules commsRules.js and callerAuthority, 348f5583;
// mapper toAppMessage). express is a recording Router stub (not installed for
// the root test run) and withUserClaims a fake claims transaction; the
// repositories, rules and mapper are the real modules over a scripted SQL
// responder. Pins: the two routes and their contracts, malformed or forged
// input refused before any transaction, the early role refusals (worded for
// what RLS refuses anyway), a hidden thread is a 404, a retried requestId is a
// 200 with the stored message, and the database's refusals map to the
// documented statuses. Who may read and write is RLS and the support_messages
// guard, proven against PostgreSQL in messaging.integration.mjs.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ routes: [], queries: [], tx: [], s: {} }))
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
      const kind = /^select public\.is_admin\(\) as admin, public\.can_work_production\(\) as production/.test(q) ? 'who'
        : /public\.order_is_my_work\(\$1\) as ok$/.test(q) ? 'visible'
        : /from public\.orders o left join public\.clients c/.test(q) ? 'order'
        : /ins as \(insert into public\.support_messages/.test(q) ? 'insert'
        : /where m\.author_id = auth\.uid\(\) and m\.request_id = \$1::uuid$/.test(q) ? 'again'
        : /from public\.support_messages m, me where \(\$1::text is null or m\.order_id = \$1\)/.test(q) ? 'list'
        : null
      h.queries.push({ kind, sql: q, params })
      if (!kind) throw new Error(`unscripted query: ${q}`)
      if (h.s.fail && h.s.fail[0] === kind) throw h.s.fail[1]
      switch (kind) {
        case 'who': return { rows: [h.s.who] }
        case 'visible': return { rows: [{ ok: h.s.visible }] }
        case 'order': return { rows: h.s.order ? [h.s.order] : [] }
        case 'insert': return { rows: h.s.insert }
        case 'again': return { rows: h.s.again }
        default: return { rows: h.s.list }
      }
    } }
    try { const out = await fn(client); h.tx.push('commit'); return out } catch (err) { h.tx.push('rollback'); throw err }
  }),
  withServiceRole: vi.fn(() => { throw new Error('service_role must not be used') }),
}))

await import('../src/routes/messages.js')
const { withUserClaims, withServiceRole } = await import('../src/db.js')

const ORDER = { id: 'RTS-1', client_code: 'CL01', status: 'typing', priority: 'normal', progress: 50, created: '2026-11-01',
  workflow: {}, completed_dates: {}, completed_by: {}, updated_at: '2026-11-30T10:00:00.000001Z' }
const MSG = (over = {}) => ({ id: '0a1b2c3d-0000-4000-8000-0000000000e1', client_code: 'CL01', order_id: 'RTS-1', sender: 'client',
  visibility: 'client', body: 'Any update?', author: 'Taylor Brooks', mine: true, created_at: '2026-11-30T10:00:00.000000Z', ...over })
const APP = { id: '0a1b2c3d-0000-4000-8000-0000000000e1', clientCode: 'CL01', orderId: 'RTS-1', from: 'client', visibility: 'client',
  text: 'Any update?', author: 'Taylor Brooks', mine: true, attachment: null, createdAt: '2026-11-30T10:00:00.000000Z' }
const CLIENT = { admin: false, production: false, client_code: 'CL01' }
const ADMIN = { admin: true, production: false, client_code: null }
const PROD = { admin: false, production: true, client_code: null }
const NONE = { admin: false, production: false, client_code: null }
const RID = '1B2C3D4E-0000-4000-8000-00000000AB01'
const pgErr = (code, message) => Object.assign(new Error(message), { code })
const route = (method) => h.routes.find((r) => r.method === method && r.path === '/')
async function call(method, { body, query = {} } = {}) {
  const res = { headers: {}, statusCode: null, body: null,
    set(k, v) { this.headers[k] = v; return this }, status(s) { this.statusCode = s; return this }, json(b) { this.body = b; return this } }
  const next = vi.fn()
  await route(method).fn({ user: { id: 'u1', role: 'client', email: 'c@example.test' }, params: {}, query, body }, res, next)
  return { res, next }
}
const kinds = () => h.queries.map((q) => q.kind)
const post = (body) => call('post', { body })

beforeEach(() => {
  h.queries.length = 0; h.tx.length = 0
  h.s = { who: CLIENT, visible: true, order: ORDER, insert: [MSG()], again: [], list: [MSG()], fail: null }
  withUserClaims.mockClear()
})

describe('messages router', () => {
  it('registers exactly the list and the send', () => {
    expect(h.routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual(['GET /', 'POST /'])
  })
})

describe('GET /', () => {
  it('without orderId: every conversation the caller may read (RLS), oldest first, mapped', async () => {
    const { res } = await call('get')
    expect([res.statusCode, res.headers['Cache-Control'], res.body]).toEqual([200, 'no-store', { messages: [APP] }])
    expect(kinds()).toEqual(['list'])
    expect(h.queries[0].params).toEqual([null, 500])
    expect(withServiceRole).not.toHaveBeenCalled()
    expect(h.tx).toEqual(['commit'])
  })
  it('one order\'s thread when the order is visible AND its thread is the caller\'s to read', async () => {
    const { res } = await call('get', { query: { orderId: 'RTS-1' } })
    expect([res.statusCode, res.body]).toEqual([200, { messages: [APP] }])
    expect(kinds()).toEqual(['order', 'visible', 'list'])
    expect(h.queries.map((q) => q.params)).toEqual([['RTS-1'], ['RTS-1'], ['RTS-1', 500]])
  })
  it('a hidden or absent order, or a thread that is not the caller\'s, is one 404 -- and nothing is listed', async () => {
    h.s.order = null
    let { res } = await call('get', { query: { orderId: 'RTS-404' } })
    expect([res.statusCode, res.body, kinds()]).toEqual([404, { error: 'not found' }, ['order']])
    h.queries.length = 0; h.s.order = ORDER; h.s.visible = false;
    ({ res } = await call('get', { query: { orderId: 'RTS-1' } }))
    expect([res.statusCode, res.body, kinds()]).toEqual([404, { error: 'not found' }, ['order', 'visible']])
  })
  it('a malformed orderId is 400 before any transaction', async () => {
    for (const orderId of ['RTS 1', '../x', 'a'.repeat(65), '-x', ['RTS-1']]) {
      expect((await call('get', { query: { orderId } })).res.statusCode).toBe(400)
    }
    expect(withUserClaims).not.toHaveBeenCalled()
  })
})

describe('POST / validation (before any transaction)', () => {
  it('refuses forged, unknown and malformed fields', async () => {
    const cases = [
      [null, 'expected a JSON object'],
      [{ text: 'x', sender: 'support' }, 'sender is decided by the server from your account, not by the request'],
      [{ text: 'x', author: 'Vivek' }, 'author is decided by the server from your account, not by the request'],
      [{ text: 'x', authorId: 'u2' }, 'authorId is decided by the server from your account, not by the request'],
      [{ text: 'x', attachment: { name: 'a.pdf' } }, 'message attachments are not available yet'],
      [{ text: 'x', priority: 'high' }, 'unknown field: priority'],
      [{ orderId: 'RTS-1' }, 'text is required'],
      [{ orderId: 'RTS-1', text: '   ' }, 'a message must be 1 to 4000 characters'],
      [{ orderId: 'RTS-1', text: 'x'.repeat(4001) }, 'a message must be 1 to 4000 characters'],
      [{ orderId: 'RTS-1', text: 'a\u0007b' }, 'the message contains control characters'],
      [{ orderId: 'RTS-1', clientCode: 'CL01', text: 'x' }, 'give an orderId or a clientCode, not both'],
      [{ orderId: 'RTS 1', text: 'x' }, 'orderId is invalid'],
      [{ clientCode: 'CL 01', text: 'x' }, 'clientCode is invalid'],
      [{ orderId: 'RTS-1', text: 'x', visibility: 'public' }, 'visibility must be "client" or "internal"'],
      [{ orderId: 'RTS-1', text: 'x', requestId: 'nope' }, 'requestId must be a UUID'],
    ]
    for (const [body, error] of cases) {
      const { res } = await post(body)
      expect([res.statusCode, res.body]).toEqual([400, { error }])
    }
    expect(withUserClaims).not.toHaveBeenCalled()
  })
})

describe('POST / as a client', () => {
  it('writes on its own order: only the chosen columns reach the insert; 201 with the stored message', async () => {
    const { res } = await post({ orderId: 'RTS-1', text: '  Any update?  ', requestId: RID })
    expect([res.statusCode, res.body, res.headers['Cache-Control']]).toEqual([201, APP, 'no-store'])
    expect(kinds()).toEqual(['who', 'insert'])
    expect(h.queries[1].params).toEqual(['RTS-1', null, 'client', 'Any update?', RID.toLowerCase()])
  })
  it('without an order: its own support conversation (the database sets the client code)', async () => {
    h.s.insert = [MSG({ order_id: null })]
    const { res } = await post({ text: 'Hello' })
    expect([res.statusCode, res.body.orderId]).toEqual([201, null])
    expect(h.queries[1].params).toEqual([null, null, 'client', 'Hello', null])
  })
  it('cannot write an internal note or name a conversation: refused before the insert', async () => {
    let { res } = await post({ orderId: 'RTS-1', text: 'x', visibility: 'internal' })
    expect([res.statusCode, res.body]).toEqual([403, { error: 'clients cannot write internal notes' }]);
    ({ res } = await post({ clientCode: 'CL02', text: 'x' }))
    expect([res.statusCode, res.body]).toEqual([400, { error: 'a client writes to its own conversation: leave clientCode out' }])
    expect(kinds()).toEqual(['who', 'who'])
    expect(h.tx).toEqual(['rollback', 'rollback'])
  })
})

describe('POST / as production staff', () => {
  beforeEach(() => { h.s.who = PROD })
  it('never replies to a client, and notes only on an order', async () => {
    let { res } = await post({ orderId: 'RTS-1', text: 'x' })
    expect([res.statusCode, res.body]).toEqual([403, { error: 'only Admin replies to a client — add an internal note instead' }]);
    ({ res } = await post({ text: 'x', visibility: 'internal' }))
    expect([res.statusCode, res.body]).toEqual([403, { error: 'production users write only on the conversations of their own orders' }])
    expect(kinds()).not.toContain('insert')
  })
  it('a note on an order that is not their work is a 404 and nothing is inserted', async () => {
    h.s.visible = false
    const { res } = await post({ orderId: 'RTS-1', text: 'x', visibility: 'internal' })
    expect([res.statusCode, res.body, kinds()]).toEqual([404, { error: 'not found' }, ['who', 'visible']])
  })
  it('a note on their own work is stored (201)', async () => {
    h.s.insert = [MSG({ sender: 'support', visibility: 'internal', author: 'Jordan Blake' })]
    const { res } = await post({ orderId: 'RTS-1', text: 'Waiting on the county.', visibility: 'internal' })
    expect([res.statusCode, res.body.from, res.body.visibility, kinds()]).toEqual([201, 'support', 'internal', ['who', 'visible', 'insert']])
  })
})

describe('POST / as Admin, and accounts with no messaging authority', () => {
  it('Admin replies to a client conversation by clientCode, or needs one of the two', async () => {
    h.s.who = ADMIN
    h.s.insert = [MSG({ order_id: null, sender: 'support', author: 'Alex Morrison' })]
    let { res } = await post({ clientCode: 'CL01', text: 'Hello' })
    expect([res.statusCode, h.queries[1].params]).toEqual([201, [null, 'CL01', 'client', 'Hello', null]]);
    ({ res } = await post({ text: 'Hello' }))
    expect([res.statusCode, res.body]).toEqual([400, { error: 'orderId or clientCode is required' }])
  })
  it('an account that is not Admin, production or a client is refused before any insert', async () => {
    h.s.who = NONE
    const { res } = await post({ orderId: 'RTS-1', text: 'x' })
    expect([res.statusCode, res.body, kinds()]).toEqual([403, { error: 'this account cannot send messages' }, ['who']])
  })
})

describe('POST / retries and refusals', () => {
  it('a retried requestId returns the stored message with 200, not a second one', async () => {
    h.s.insert = []
    h.s.again = [MSG()]
    const { res } = await post({ orderId: 'RTS-1', text: 'Any update?', requestId: RID })
    expect([res.statusCode, res.body, kinds()]).toEqual([200, APP, ['who', 'insert', 'again']])
    expect(h.queries[2].params).toEqual([RID.toLowerCase()])
  })
  it('a request id already used for a message the caller cannot read is 409', async () => {
    h.s.insert = []
    const { res } = await post({ orderId: 'RTS-1', text: 'x', requestId: RID })
    expect([res.statusCode, res.body]).toEqual([409, { error: 'this request id was already used for a message you cannot read' }])
  })
  it('maps the database\'s refusals; anything else goes to the error handler; all roll back', async () => {
    const cases = [
      [pgErr('42501', 'new row violates row-level security policy for table "support_messages"'), 403, 'you may not send this message'],
      [pgErr('P0002', 'messages: order not found'), 404, 'not found'],
      [pgErr('P0002', 'messages: conversation not found'), 404, 'not found'],
      [pgErr('22023', 'messages: a message must be 1 to 4000 characters'), 400, 'a message must be 1 to 4000 characters'],
      [pgErr('22023', 'some other check'), 400, 'invalid message'],
      [pgErr('22P02', 'invalid input syntax for type uuid'), 400, 'invalid message'],
      [pgErr('23514', 'violates check constraint'), 400, 'invalid message'],
    ]
    for (const [err, status, error] of cases) {
      h.tx.length = 0
      h.s.fail = ['insert', err]
      const { res, next } = await post({ orderId: 'RTS-1', text: 'x' })
      expect([res.statusCode, res.body, next.mock.calls.length, h.tx]).toEqual([status, { error }, 0, ['rollback']])
    }
    const boom = pgErr('08006', 'connection lost')
    h.s.fail = ['insert', boom]
    const { res, next } = await post({ orderId: 'RTS-1', text: 'x' })
    expect([res.statusCode, next.mock.calls[0][0]]).toEqual([null, boom])
  })
})
