// /api/orders/:id/payment routes (services/api/src/routes/payments.js and
// repositories/payments.js, reference 84eda073). express is a recording Router
// stub (not installed for the root test run) and withUserClaims a fake claims
// transaction; the repositories, rules and mapper are the real modules over a
// scripted SQL responder. Pins: malformed input is refused before any
// transaction, the database function is called with the validated values,
// the order comes back from the same transaction, the database's refusals map
// to the documented statuses, and a stale decision is a 409 with the latest
// order read in a NEW transaction (the refused one rolled back).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ routes: [], queries: [], tx: [], fail: null }))
vi.mock('express', () => ({
  Router: () => {
    const r = {}
    for (const m of ['get', 'post', 'patch', 'put', 'delete']) r[m] = (path, fn) => { h.routes.push({ method: m, path, fn }); return r }
    return r
  },
}))
vi.mock('../src/db.js', () => ({
  withUserClaims: vi.fn(async (_user, fn) => {
    const client = { query: async (sql, params) => {
      h.queries.push({ sql, params })
      if (h.fail && /public\.payment_(report|verify)/.test(sql)) throw h.fail
      if (/public\.payment_(report|verify)/.test(sql)) return { rows: [{ payment: { status: 'marked' } }] }
      if (/from public\.orders o/.test(sql)) return { rows: [ROW] }
      throw new Error(`unscripted query: ${sql}`)
    } }
    try { const out = await fn(client); h.tx.push('commit'); return out } catch (err) { h.tx.push('rollback'); throw err }
  }),
}))

const ROW = { id: 'RTS-1', client_code: 'CL01', status: 'delivered', priority: 'normal', progress: 100, created: '2026-11-01',
  workflow: { payment: { status: 'marked' } }, completed_dates: {}, completed_by: {}, updated_at: '2026-11-30T10:00:00.000001Z' }
await import('../src/routes/payments.js')
const { withUserClaims } = await import('../src/db.js')

const DOC = '0a1b2c3d-0000-4000-8000-0000000000d1'
const V = '2026-11-30T09:00:00.000000Z'
const pgErr = (code, message) => Object.assign(new Error(message), { code })
const route = (path) => h.routes.find((r) => r.method === 'post' && r.path === path)
async function call(path, body) {
  const res = { headers: {}, statusCode: null, body: null,
    set(k, v) { this.headers[k] = v; return this }, status(s) { this.statusCode = s; return this }, json(b) { this.body = b; return this } }
  const next = vi.fn()
  await route(path).fn({ user: { id: 'u1', role: 'client', email: 'c@example.test' }, params: { id: 'RTS-1' }, body }, res, next)
  return { res, next }
}
const kinds = () => h.queries.map(({ sql }) => (/payment_report/.test(sql) ? 'report' : /payment_verify/.test(sql) ? 'verify' : /from public\.orders o/.test(sql) ? 'order' : sql))

beforeEach(() => { h.queries.length = 0; h.tx.length = 0; h.fail = null; withUserClaims.mockClear() })

describe('payment routes', () => {
  it('registers exactly the report and the verification', () => {
    expect(h.routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual(['POST /:id/payment', 'POST /:id/payment/verify'])
  })
})

describe('POST /:id/payment', () => {
  it('calls payment_report with the validated values and returns the order from the same transaction', async () => {
    const { res } = await call('/:id/payment', { method: 'Check', reference: ' 1042 ', checkDocumentId: DOC.toUpperCase() })
    expect([res.statusCode, res.headers['Cache-Control'], res.body.id, res.body.workflow.payment.status]).toEqual([200, 'no-store', 'RTS-1', 'marked'])
    expect(withUserClaims).toHaveBeenCalledTimes(1)
    expect(kinds()).toEqual(['report', 'order'])
    expect(h.queries[0]).toEqual({ sql: 'select public.payment_report($1, $2, $3, $4::uuid) as payment', params: ['RTS-1', 'Check', '1042', DOC] })
    expect(h.tx).toEqual(['commit'])
  })
  it('malformed input is 400 before any transaction', async () => {
    for (const body of [{ method: 'PayPal', reference: 'x' }, { method: 'ACH', reference: 'T', status: 'confirmed' }, { method: 'Check', reference: '1' }, null]) {
      expect((await call('/:id/payment', body)).res.statusCode).toBe(400)
    }
    expect(withUserClaims).not.toHaveBeenCalled()
  })
  it('maps the database\'s refusals; hidden and absent are one 404; the transaction rolls back', async () => {
    for (const [err, status, msg] of [
      [pgErr('42501', 'payments: only the client reports a payment for its invoice'), 403, 'only the client reports a payment for its invoice'],
      [pgErr('42501', 'permission denied for function payment_report'), 403, 'not allowed'],
      [pgErr('P0002', 'payments: order not found'), 404, 'not found'],
      [pgErr('55000', 'payments: this order has not been invoiced yet'), 409, 'this order has not been invoiced yet'],
      [pgErr('22023', 'payments: the check scan is not stored on this order — upload it again'), 400, 'the check scan is not stored on this order — upload it again'],
      [pgErr('22P02', 'invalid input syntax for type uuid'), 400, 'invalid request'],
    ]) {
      h.fail = err; h.tx.length = 0
      const { res } = await call('/:id/payment', { method: 'ACH', reference: 'T-1' })
      expect([res.statusCode, res.body]).toEqual([status, { error: msg }])
      expect(h.tx).toEqual(['rollback'])
    }
    h.fail = pgErr('XX000', 'internal detail')
    const { res, next } = await call('/:id/payment', { method: 'ACH', reference: 'T-1' })
    expect(res.statusCode).toBe(null)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'XX000' }))
  })
})

describe('POST /:id/payment/verify', () => {
  it('calls payment_verify with the decision, the reviewed version and the reason', async () => {
    const { res } = await call('/:id/payment/verify', { decision: 'bounced', updatedAt: V, reason: ' NSF ' })
    expect(res.statusCode).toBe(200)
    expect(h.queries[0]).toEqual({ sql: 'select public.payment_verify($1, $2, $3::timestamptz, $4) as payment', params: ['RTS-1', 'bounced', V, 'NSF'] })
    expect(kinds()).toEqual(['verify', 'order'])
  })
  it('only the billing owner: the database\'s 42501 keeps its own sentence', async () => {
    h.fail = pgErr('42501', 'only the billing owner may confirm or bounce a client payment')
    expect((await call('/:id/payment/verify', { decision: 'confirmed', updatedAt: V })).res.body).toEqual({ error: 'only the billing owner may confirm or bounce a client payment' })
  })
  it('a stale decision is 409 with the latest order, read in a new transaction after the rollback', async () => {
    h.fail = pgErr('40001', 'payments: this invoice changed since you opened it — review it again')
    const { res } = await call('/:id/payment/verify', { decision: 'confirmed', updatedAt: V })
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ error: 'this invoice changed since you opened it — review it again', stale: true, order: { id: 'RTS-1' } })
    expect(withUserClaims).toHaveBeenCalledTimes(2)
    expect(h.tx).toEqual(['rollback', 'commit'])
  })
  it('malformed decisions are 400 before any transaction', async () => {
    for (const body of [{ decision: 'paid', updatedAt: V }, { decision: 'confirmed' }, { decision: 'confirmed', updatedAt: V, reason: 'x' }]) {
      expect((await call('/:id/payment/verify', body)).res.statusCode).toBe(400)
    }
    expect(withUserClaims).not.toHaveBeenCalled()
  })
})
