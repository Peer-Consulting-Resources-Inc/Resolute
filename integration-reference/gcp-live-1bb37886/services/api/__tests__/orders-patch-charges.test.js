// PATCH /api/orders/:id and additional fees, through the real route with the
// database layer stubbed (no PostgreSQL here; the database's own guards are
// tested against it). Pins: a client never reaches a write; Admin and a
// production user are refused (403, nothing written) when a save adds, edits,
// removes or decides a fee; a save that carries the stored fees unchanged is
// written; a stale save is still a conflict (409), never a fee refusal.
import { test, vi, beforeEach, afterAll, beforeAll } from 'vitest'
import assert from 'node:assert/strict'

const h = vi.hoisted(() => ({ who: null, current: null, updates: [], versionMatches: true }))
vi.mock('../src/db.js', () => ({ withUserClaims: async (_user, fn) => fn({ query: async () => ({ rows: [] }) }) }))
vi.mock('../src/repositories/profiles.js', () => ({ callerAuthority: async () => h.who }))
vi.mock('../src/repositories/messages.js', () => ({ insertMessage: async () => null }))
vi.mock('../src/repositories/companies.js', () => ({ placerFor: async () => null }))
vi.mock('../src/repositories/orders.js', () => ({
  listOrders: async () => [], clientExists: async () => true, insertOrder: async () => null,
  clientCancel: async () => 'cancelled', clientRespondClarification: async () => null,
  activeProductionIds: async (_c, ids) => ids,
  getOrder: async () => h.current,
  versionMatches: async () => h.versionMatches,
  updateOrder: async (_c, id, baseline, set) => { h.updates.push(set); return { ...h.current, updatedAt: 'after' } },
}))

const express = (await import('express')).default
const { ordersRouter } = await import('../src/routes/orders.js')

const V = '2026-11-30T10:00:00.000000Z'
const PENDING = { id: 'chg_1', label: 'Extra county', amount: 75, raisedBy: 'Ada', raisedByRole: 'admin', raisedAt: '2026-11-30', status: 'pending', resolvedAt: null }
const ADMIN = { admin: true, production: false, client_code: null }
const PRODUCTION = { admin: false, production: true, client_code: null }
const CLIENT = { admin: false, production: false, client_code: 'CL01' }
const stored = () => ({ id: 'RTS-1', updatedAt: V, status: 'typing', workflow: { confirmed: true, pendingCharges: [PENDING] } })

let server, base
beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.user = { id: 'u', role: 'x', email: 'x@example.test' }; next() })
  app.use('/api/orders', ordersRouter)
  server = app.listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}/api/orders`
})
afterAll(() => new Promise((r) => server.close(r)))
beforeEach(() => { h.current = stored(); h.updates = []; h.versionMatches = true })

const patch = async (who, workflow, updatedAt = V) => {
  h.who = who
  const res = await fetch(`${base}/RTS-1`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ updatedAt, workflow }) })
  return { status: res.status, body: await res.json() }
}

test('a client cannot save an order at all -- refused before any rule or write', async () => {
  for (const workflow of [{ confirmed: true, pendingCharges: [PENDING] }, { confirmed: true, pendingCharges: [{ ...PENDING, status: 'approved' }] }]) {
    const r = await patch(CLIENT, workflow)
    assert.equal(r.status, 403); assert.match(r.body.error, /only staff change orders/)
  }
  assert.equal(h.updates.length, 0)
})

test('Admin and a production user cannot add, edit, remove or decide a fee by saving the order', async () => {
  const forged = [
    [PENDING, { ...PENDING, id: 'chg_2', status: 'approved', resolvedAt: '2026-12-01' }],   // add an approved fee
    [PENDING, { ...PENDING, id: 'chg_3' }],                                                   // add a pending fee
    [{ ...PENDING, amount: 7500 }],                                                           // edit
    [],                                                                                        // remove
    [{ ...PENDING, status: 'approved', resolvedAt: '2026-12-01' }],                            // decide
  ]
  for (const who of [ADMIN, PRODUCTION]) {
    for (const pendingCharges of forged) {
      const r = await patch(who, { confirmed: true, pendingCharges })
      assert.equal(r.status, 403, JSON.stringify(pendingCharges)); assert.match(r.body.error, /fee endpoints/)
    }
    const omitted = await patch(who, { confirmed: true })
    assert.equal(omitted.status, 403); assert.match(omitted.body.error, /fee endpoints/)
  }
  assert.equal(h.updates.length, 0)
})

test('a save that carries the stored fees unchanged is written', async () => {
  for (const who of [ADMIN, PRODUCTION]) {
    const r = await patch(who, { confirmed: true, pendingCharges: [Object.fromEntries(Object.entries(PENDING).reverse())] })
    assert.equal(r.status, 200, JSON.stringify(r.body))
  }
  assert.equal(h.updates.length, 2)
  assert.deepEqual(h.updates[0].workflow.pendingCharges, [Object.fromEntries(Object.entries(PENDING).reverse())])
})

test('a stale save is a conflict first, not a fee refusal', async () => {
  h.versionMatches = false
  const r = await patch(PRODUCTION, { confirmed: true }, '2026-11-29T09:00:00.000000Z')
  assert.equal(r.status, 409); assert.equal(r.body.stale, true)
  assert.equal(h.updates.length, 0)
})
