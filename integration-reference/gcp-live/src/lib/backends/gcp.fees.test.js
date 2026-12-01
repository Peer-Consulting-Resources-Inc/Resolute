// The GCP provider's additional-fee and client-creation calls, with the
// Firebase SDK and fetch mocked and the module loaded under a stubbed build
// config. Pins: both capabilities are OFF unless the build sets its VITE_ flag
// to 'true' (and the API is configured), and while off a call sends nothing;
// when on, each call goes to its route with the signed-in user's ID token and
// only the fields the API accepts; a success returns what the server stored;
// every refusal throws the API's reason (never a local stand-in).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ auth: null }))
vi.mock('firebase/app', () => ({ initializeApp: vi.fn((cfg, name) => ({ cfg, name })), getApps: () => [] }))
vi.mock('firebase/auth', () => ({
  getAuth: vi.fn(() => h.auth), connectAuthEmulator: vi.fn(), setPersistence: vi.fn(async () => {}), browserLocalPersistence: 'LOCAL',
  signInWithEmailAndPassword: vi.fn(), signOut: vi.fn(async (auth) => { auth.currentUser = null }), onAuthStateChanged: vi.fn(() => () => {}),
  sendPasswordResetEmail: vi.fn(),
}))

const API = { VITE_GCP_API_BASE_URL: 'http://localhost:8080', VITE_FIREBASE_API_KEY: 'k', VITE_FIREBASE_AUTH_DOMAIN: 'd.example.test', VITE_FIREBASE_PROJECT_ID: 'p-test' }
const ON = { ...API, VITE_GCP_FEES_ENABLED: 'true', VITE_GCP_CLIENT_CREATION_ENABLED: 'true' }
let calls, replies
const reply = (status, body) => replies.push({ status, body })
async function load(env = ON) {
  vi.resetModules()
  for (const k of ['VITE_GCP_FEES_ENABLED', 'VITE_GCP_CLIENT_CREATION_ENABLED']) vi.stubEnv(k, '')
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  return import('./gcp')
}
beforeEach(() => {
  calls = []; replies = []
  h.auth = { currentUser: { uid: 'u', getIdToken: vi.fn(async () => 'id-token') }, authStateReady: vi.fn(async () => {}) }
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    calls.push({ url, ...init, body: init.body ? JSON.parse(init.body) : undefined })
    const r = replies.shift()
    if (!r) throw new Error(`unexpected fetch ${url}`)
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body, text: async () => JSON.stringify(r.body) }
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

const ORDER = { id: 'RTS-1', updatedAt: 'v2', workflow: { pendingCharges: [{ id: 'chg_1', status: 'pending' }] } }

describe('build flags', () => {
  it('resolveFeatureFlags: only the exact value "true" turns a capability on; undefined env is safe', async () => {
    const { resolveFeatureFlags } = await load(API)
    expect(resolveFeatureFlags(undefined)).toEqual({ fees: false, clientCreation: false })
    expect(resolveFeatureFlags({})).toEqual({ fees: false, clientCreation: false })
    for (const v of ['1', 'yes', 'TRUE', 'on', 'false', '']) {
      expect(resolveFeatureFlags({ VITE_GCP_FEES_ENABLED: v, VITE_GCP_CLIENT_CREATION_ENABLED: v })).toEqual({ fees: false, clientCreation: false })
    }
    expect(resolveFeatureFlags({ VITE_GCP_FEES_ENABLED: 'true' })).toEqual({ fees: true, clientCreation: false })
    expect(resolveFeatureFlags({ VITE_GCP_CLIENT_CREATION_ENABLED: ' true ' })).toEqual({ fees: false, clientCreation: true })
  })

  it('default build (flags unset): both off, every call refuses and sends nothing', async () => {
    const m = await load(API)
    expect(m.isAuthConfigured).toBe(true)
    expect([m.feesAvailable, m.clientCreationAvailable]).toEqual([false, false])
    await expect(m.raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow(/not enabled in this build/)
    await expect(m.resolveOrderCharge('RTS-1', 'chg_1', 'approved')).rejects.toThrow(/not enabled in this build/)
    await expect(m.createAdminClient('Acme')).rejects.toThrow(/not enabled in this build/)
    expect(calls).toHaveLength(0)
  })

  it('each flag turns on only its own capability', async () => {
    let m = await load({ ...API, VITE_GCP_FEES_ENABLED: 'true' })
    expect([m.feesAvailable, m.clientCreationAvailable]).toEqual([true, false])
    await expect(m.createAdminClient('Acme')).rejects.toThrow(/not enabled/)
    m = await load({ ...API, VITE_GCP_CLIENT_CREATION_ENABLED: 'true' })
    expect([m.feesAvailable, m.clientCreationAvailable]).toEqual([false, true])
    await expect(m.raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow(/not enabled/)
    expect(calls).toHaveLength(0)
  })

  it('flags on but the API unconfigured: both off, nothing sent', async () => {
    const m = await load({ VITE_GCP_FEES_ENABLED: 'true', VITE_GCP_CLIENT_CREATION_ENABLED: 'true' })
    expect([m.isAuthConfigured, m.feesAvailable, m.clientCreationAvailable]).toEqual([false, false, false])
    await expect(m.raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })
})

describe('additional fees (enabled)', () => {
  it('raise: POST /api/orders/:id/charges with label + amount and the ID token; returns the stored order', async () => {
    const { raiseOrderCharge } = await load()
    reply(201, ORDER)
    expect(await raiseOrderCharge('RTS-1', { label: 'Extra county', amount: 75 })).toEqual(ORDER)
    expect(calls[0].url).toBe('http://localhost:8080/api/orders/RTS-1/charges')
    expect(calls[0].method).toBe('POST')
    expect(calls[0].headers.authorization).toBe('Bearer id-token')
    expect(calls[0].body).toEqual({ label: 'Extra county', amount: 75 })
  })

  it('resolve: POST .../charges/:chargeId/resolve with the decision; returns the stored order', async () => {
    const { resolveOrderCharge } = await load()
    reply(200, ORDER)
    expect(await resolveOrderCharge('RTS-1', 'chg 1', 'declined')).toEqual(ORDER)
    expect(calls[0].url).toBe('http://localhost:8080/api/orders/RTS-1/charges/chg%201/resolve')
    expect(calls[0].body).toEqual({ decision: 'declined' })
  })

  it('every refusal throws the API\'s reason -- never a success', async () => {
    const { raiseOrderCharge, resolveOrderCharge } = await load()
    reply(403, { error: 'only staff can raise a fee' })
    await expect(raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow('Fee not added: only staff can raise a fee.')
    reply(422, { error: 'amount must be greater than 0' })
    await expect(raiseOrderCharge('RTS-1', { label: 'x', amount: 0 })).rejects.toThrow('Fee not added: amount must be greater than 0.')
    reply(409, { error: 'charge is not pending' })
    await expect(resolveOrderCharge('RTS-1', 'chg_1', 'approved')).rejects.toThrow('Not recorded: charge is not pending.')
    reply(404, { error: 'order not found' })
    await expect(resolveOrderCharge('RTS-1', 'chg_1', 'approved')).rejects.toThrow(/no longer exists or is not visible/)
    reply(500, { error: 'internal error' })
    await expect(raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow(/service failed \(HTTP 500\); nothing was confirmed/)
    reply(200, { not: 'an order' })
    await expect(raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow(/Fee not added/)
  })

  it('a network failure is "unavailable", never a success', async () => {
    const { raiseOrderCharge } = await load()
    globalThis.fetch.mockImplementationOnce(async () => { throw new TypeError('network down') })
    await expect(raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow(/could not be reached — nothing was confirmed/)
  })

  it('signed out: nothing is sent', async () => {
    const { raiseOrderCharge } = await load()
    h.auth.currentUser = null
    await expect(raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })
})

describe('client creation (enabled)', () => {
  it('POST /api/clients with company, contact, email; returns created / matched / ambiguous as the server decided', async () => {
    const { createAdminClient } = await load()
    for (const [status, body] of [[201, { status: 'created', code: 'CL09', name: 'Acme' }], [200, { status: 'matched', code: 'CL02', name: 'Acme' }], [200, { status: 'ambiguous', codes: ['CL02', 'CL05'] }]]) {
      reply(status, body)
      expect(await createAdminClient('Acme', 'Ann', '')).toEqual(body)
    }
    expect(calls[0].url).toBe('http://localhost:8080/api/clients')
    expect(calls[0].body).toEqual({ company: 'Acme', contact: 'Ann', email: null })
  })

  it('a refusal throws the API\'s reason', async () => {
    const { createAdminClient } = await load()
    reply(403, { error: 'only an admin can create a client' })
    await expect(createAdminClient('Acme')).rejects.toThrow('Company not created: only an admin can create a client.')
    reply(422, { error: 'company name is required' })
    await expect(createAdminClient(' ')).rejects.toThrow('Company not created: company name is required.')
  })
})
