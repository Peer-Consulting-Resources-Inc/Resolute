// The fee and client-creation routes as production's server mounts them
// (createServer in src/server.js), with Firebase verification and the database
// stubbed. Pins: both endpoints sit behind the API's auth gate; the fee routes
// answer under /api/orders/:orderId/charges and the existing order routes are
// unaffected; POST /api/clients is the creation router while GET /api/clients
// is still production's directory; every refusal is the route's or the
// repository's status, never a success. The database's own guards (RLS, the
// SECURITY DEFINER functions, the charge triggers) are tested against
// PostgreSQL in fees.gcp.integration.mjs.
import { test, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import assert from 'node:assert/strict'

// config.js reads these at import; placeholders only -- nothing connects.
process.env.DB_USER ??= 'unit_test_app'
process.env.DB_PASSWORD ??= 'unit-test-placeholder'
process.env.DB_NAME ??= 'unit_test'

const h = vi.hoisted(() => ({ user: null, raised: [], resolved: [], created: [], fail: null, result: null }))
vi.mock('../src/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  verifyBearer: async (header) => (header === 'Bearer ok' ? { uid: 'firebase-uid' } : null),
  resolveAppUser: async () => h.user,
}))
vi.mock('../src/db.js', async (importOriginal) => ({
  ...(await importOriginal()),
  withUserClaims: async (_user, fn) => fn({ query: async () => ({ rows: [] }) }),
}))
vi.mock('../src/repositories/charges.js', () => ({
  raiseCharge: async (_c, orderId, charge) => { if (h.fail) throw h.fail; h.raised.push({ orderId, ...charge }); return { id: orderId, workflow: { pendingCharges: [{ id: 'chg_new', status: 'pending' }] } } },
  resolveCharge: async (_c, orderId, chargeId, decision) => { if (h.fail) throw h.fail; h.resolved.push({ orderId, chargeId, decision }); return { id: orderId, workflow: { pendingCharges: [{ id: chargeId, status: decision }] } } },
}))
vi.mock('../src/repositories/clients.js', () => ({
  listClients: async () => [{ code: 'CL01' }],
  createAdminClient: async (_c, input) => { if (h.fail) throw h.fail; h.created.push(input); return h.result },
}))

const { createServer } = await import('../src/server.js')
const { HttpError } = await import('../src/errors.js')

const ADMIN = { id: 'a', role: 'admin', email: 'a@example.test' }
const USER = { id: 'u', role: 'user', email: 'u@example.test' }
const CLIENT = { id: 'c', role: 'client', email: 'c@example.test' }

let server, base
beforeAll(async () => {
  server = createServer({ storage: null }).listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}`
})
afterAll(() => new Promise((r) => server.close(r)))
beforeEach(() => { h.user = ADMIN; h.raised = []; h.resolved = []; h.created = []; h.fail = null; h.result = null })

const call = async (method, path, body, auth = 'Bearer ok') => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json().catch(() => null) }
}

test('both endpoints are behind the auth gate: no or a bad token is 401, nothing reaches a repository', async () => {
  for (const auth of [null, 'Bearer forged']) {
    assert.equal((await call('POST', '/api/orders/RTS-1/charges', { label: 'x', amount: 5 }, auth)).status, 401)
    assert.equal((await call('POST', '/api/orders/RTS-1/charges/chg_1/resolve', { decision: 'approved' }, auth)).status, 401)
    assert.equal((await call('POST', '/api/clients', { company: 'Acme' }, auth)).status, 401)
  }
  h.user = null
  assert.equal((await call('POST', '/api/clients', { company: 'Acme' })).status, 403)
  assert.deepEqual([h.raised, h.resolved, h.created], [[], [], []])
})

test('raise: Admin and a production user get 201 with the stored order; a client is 403; bad input is 422', async () => {
  for (const who of [ADMIN, USER]) {
    h.user = who
    const r = await call('POST', '/api/orders/RTS-1/charges', { label: 'Extra county', amount: 75 })
    assert.equal(r.status, 201); assert.equal(r.body.id, 'RTS-1')
  }
  assert.deepEqual(h.raised.map((x) => [x.orderId, x.label, x.amount]), [['RTS-1', 'Extra county', 75], ['RTS-1', 'Extra county', 75]])
  h.user = CLIENT
  assert.equal((await call('POST', '/api/orders/RTS-1/charges', { label: 'x', amount: 5 })).status, 403)
  h.user = ADMIN
  for (const body of [{ label: '', amount: 5 }, { label: 'x', amount: 0 }, { label: 'x', amount: -1 }, { label: 'x' }, {}]) {
    assert.equal((await call('POST', '/api/orders/RTS-1/charges', body)).status, 422, JSON.stringify(body))
  }
  assert.equal(h.raised.length, 2)
})

test('resolve: only the owning client, approved or declined; staff 403; the repository\'s refusals pass through', async () => {
  h.user = CLIENT
  const r = await call('POST', '/api/orders/RTS-1/charges/chg_1/resolve', { decision: 'approved' })
  assert.equal(r.status, 200); assert.equal(r.body.workflow.pendingCharges[0].status, 'approved')
  assert.equal((await call('POST', '/api/orders/RTS-1/charges/chg_1/resolve', { decision: 'maybe' })).status, 422)
  for (const [err, status] of [[new HttpError(404, 'order not found'), 404], [new HttpError(409, 'charge is not pending'), 409], [new HttpError(403, 'no'), 403]]) {
    h.fail = err
    const x = await call('POST', '/api/orders/RTS-1/charges/chg_1/resolve', { decision: 'declined' })
    assert.equal(x.status, status); assert.equal(x.body.error, err.message)
  }
  h.fail = null
  for (const who of [ADMIN, USER]) {
    h.user = who
    assert.equal((await call('POST', '/api/orders/RTS-1/charges/chg_1/resolve', { decision: 'approved' })).status, 403)
  }
  assert.equal(h.resolved.length, 1)
})

test('POST /api/clients: Admin only; created 201, matched and ambiguous 200 with the resolver\'s answer', async () => {
  for (const [result, status] of [[{ status: 'created', code: 'CL09', name: 'Acme' }, 201], [{ status: 'matched', code: 'CL02', name: 'Acme' }, 200], [{ status: 'ambiguous', codes: ['CL02', 'CL05'] }, 200]]) {
    h.result = result
    const r = await call('POST', '/api/clients', { company: ' Acme ', contact: 'Ann', email: 'ann@acme.example' })
    assert.equal(r.status, status); assert.deepEqual(r.body, result)
  }
  assert.equal(h.created[0].company, 'Acme')
  for (const who of [USER, CLIENT]) {
    h.user = who
    assert.equal((await call('POST', '/api/clients', { company: 'Acme' })).status, 403)
  }
  h.user = ADMIN
  assert.equal((await call('POST', '/api/clients', { company: '   ' })).status, 422)
  h.fail = new HttpError(403, 'only an admin can create a client')
  assert.equal((await call('POST', '/api/clients', { company: 'Acme' })).status, 403)
  assert.equal(h.created.length, 3)
})

test('GET /api/clients is still production\'s directory', async () => {
  const r = await call('GET', '/api/clients')
  assert.equal(r.status, 200); assert.deepEqual(r.body, { clients: [{ code: 'CL01' }] })
})
