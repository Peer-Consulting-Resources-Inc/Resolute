// GCP provider: Firebase sign-in + the data API, with the Firebase Web SDK and
// fetch replaced by in-memory fakes. Covers configuration (development-only API,
// no fallback when unconfigured), sign-in and /api/me mapping, every refusal,
// session restore / logout, token refresh, admin account calls and the
// password-reset request.
import { describe, test, expect, vi, beforeEach } from 'vitest'

const fake = vi.hoisted(() => {
  const s = { currentUser: null, listeners: new Set(), signIn: null, reset: [], failReset: null, signOuts: 0, inits: 0 }
  const auth = { get currentUser() { return s.currentUser }, async authStateReady() {} }
  const user = (uid, email) => ({
    uid, email,
    getIdToken: async (force) => (force ? `fresh.${uid}.sig` : `tok.${uid}.sig`),
  })
  const emit = () => s.listeners.forEach((cb) => cb(s.currentUser))
  const mod = {
    getAuth: () => auth,
    connectAuthEmulator: () => {},
    setPersistence: async () => {},
    browserLocalPersistence: 'local',
    async signInWithEmailAndPassword(_a, email, password) {
      const u = await s.signIn(email, password)
      s.currentUser = u; emit()
      return { user: u }
    },
    async signOut() { s.signOuts++; s.currentUser = null; emit() },
    onAuthStateChanged(_a, cb) { s.listeners.add(cb); cb(s.currentUser); return () => s.listeners.delete(cb) },
    async sendPasswordResetEmail(_a, email) {
      s.reset.push(email)
      if (s.failReset) throw Object.assign(new Error('firebase'), { code: s.failReset })
    },
  }
  return { s, user, mod }
})
vi.mock('firebase/auth', () => fake.mod)
vi.mock('firebase/app', () => ({ initializeApp: () => { fake.s.inits++; return { name: 'resolute-gcp' } }, getApps: () => [] }))

const ENV = {
  VITE_BACKEND: 'gcp', VITE_GCP_API_BASE_URL: 'http://127.0.0.1:8080',
  VITE_FIREBASE_API_KEY: 'dev-web-key', VITE_FIREBASE_AUTH_DOMAIN: 'dev.example.test', VITE_FIREBASE_PROJECT_ID: 'dev-project',
}
async function load(env = ENV) {
  vi.resetModules()
  vi.unstubAllEnvs()
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  return import('./gcp.js')
}
const fbError = (code) => Object.assign(new Error('firebase'), { code })
const ME = { id: 'a1a1a1a1-0000-4000-8000-000000000001', email: 'a@example.test', role: 'client', name: 'ZT Client A', avatar: 'ZC',
  superAdmin: false, clientCode: 'ZT01', canConfirmPayments: false, permissions: [] }

// fetch -> a route table: 'METHOD /path' -> { status, body } | Error | (init, n) => ...
function routes(table) {
  const calls = []
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const u = new URL(url)
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body, credentials: init.credentials })
    const key = `${init.method || 'GET'} ${u.pathname}`
    let r = table[key]
    if (typeof r === 'function') r = r(init, calls.filter((c) => `${c.method} ${new URL(c.url).pathname}` === key).length)
    if (!r) throw new TypeError('fetch failed')
    if (r instanceof Error) throw r
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status })
  }))
  return calls
}

beforeEach(() => {
  Object.assign(fake.s, { currentUser: null, signIn: null, reset: [], failReset: null, signOuts: 0, inits: 0 })
  fake.s.listeners.clear()
  vi.unstubAllGlobals()
})

describe('configuration', () => {
  test('development-only API base, required Firebase web config', async () => {
    const { resolveGcpConfig } = await load()
    expect(resolveGcpConfig(ENV)).toMatchObject({ ok: true, apiBase: 'http://127.0.0.1:8080', emulatorHost: null })
    expect(resolveGcpConfig({ ...ENV, VITE_GCP_API_BASE_URL: 'http://[::1]:8080/' }).apiBase).toBe('http://[::1]:8080')
    const bad = (over) => resolveGcpConfig({ ...ENV, ...over })
    expect(bad({ VITE_GCP_API_BASE_URL: '' }).problems).toContain('VITE_GCP_API_BASE_URL is not set')
    for (const url of ['https://resolute-portal.vercel.app', 'https://api.resolute.example']) {
      expect(bad({ VITE_GCP_API_BASE_URL: url }).ok).toBe(false)
    }
    expect(bad({ VITE_GCP_API_BASE_URL: 'https://api.dev.example', VITE_GCP_API_ALLOW_REMOTE: 'true' }).ok).toBe(true)
    for (const url of ['/api', 'http://localhost:8080/api', 'ftp://localhost', 'http://u:p@localhost:8080', 'not a url']) {
      expect(bad({ VITE_GCP_API_BASE_URL: url }).ok, url).toBe(false)
    }
    expect(bad({ VITE_FIREBASE_API_KEY: '' }).problems).toContain('VITE_FIREBASE_API_KEY is not set')
    expect(bad({ VITE_FIREBASE_AUTH_EMULATOR_HOST: 'evil.example:9099' }).ok).toBe(false)
    expect(bad({ VITE_FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' })).toMatchObject({ ok: true, emulatorHost: '127.0.0.1:9099' })
  })

  test('a staging build: a remote API only over https, never the Auth emulator', async () => {
    const { resolveGcpConfig } = await load()
    const staging = { ...ENV, PROD: true, VITE_GCP_API_ALLOW_REMOTE: 'true', VITE_GCP_API_BASE_URL: 'https://resolute-api-staging-x.a.run.app' }
    expect(resolveGcpConfig(staging)).toMatchObject({ ok: true, apiBase: 'https://resolute-api-staging-x.a.run.app' })
    expect(resolveGcpConfig({ ...staging, VITE_GCP_API_BASE_URL: 'http://resolute-api-staging-x.a.run.app' }).problems)
      .toContain('VITE_GCP_API_BASE_URL must use https for a remote API')
    expect(resolveGcpConfig({ ...staging, VITE_FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }).problems)
      .toContain('VITE_FIREBASE_AUTH_EMULATOR_HOST is for local development only, never a production build')
    expect(resolveGcpConfig({ ...ENV, PROD: true }).ok).toBe(true)   // a local API stays allowed (http)
  })

  test('unconfigured GCP mode refuses sign-in with the reason -- no demo fallback, no network', async () => {
    const calls = routes({})
    const P = await load({ VITE_BACKEND: 'gcp' })
    expect([P.backendName, P.isAuthConfigured, P.isSupabaseConfigured, P.userAdmin.live]).toEqual(['gcp', false, false, false])
    expect(P.authConfigError).toMatch(/VITE_GCP_API_BASE_URL is not set/)
    const r = await P.signIn('admin@resolute.com', 'admin123')
    expect(r).toMatchObject({ success: false, code: 'not_configured' })
    expect(r.user).toBeUndefined()
    expect(await P.getCurrentUser()).toBeNull()
    expect(await P.getAccessToken()).toBeNull()
    expect(calls).toHaveLength(0)
    expect(fake.s.inits).toBe(0)
  })
})

describe('sign-in', () => {
  test('Firebase email/password, then the portal user from GET /api/me in the frontend shape', async () => {
    const calls = routes({ 'GET /api/me': { status: 200, body: { ...ME, firebaseUid: 'leak', extra: 1 } } })
    fake.s.signIn = async (email, pw) => (email === 'a@example.test' && pw === 'pw-1' ? fake.user('uidA', email) : Promise.reject(fbError('auth/invalid-credential')))
    const P = await load()
    const r = await P.signIn('  a@example.test ', 'pw-1')
    expect(r).toEqual({ success: true, role: 'client', user: ME })
    expect(calls).toEqual([{ url: 'http://127.0.0.1:8080/api/me', method: 'GET', headers: { authorization: 'Bearer tok.uidA.sig' }, body: undefined, credentials: 'omit' }])
  })

  test('Firebase refusals map to clear messages and never reach the API', async () => {
    const calls = routes({})
    const P = await load()
    for (const [code, expected] of [['auth/invalid-credential', 'invalid_credentials'], ['auth/wrong-password', 'invalid_credentials'],
      ['auth/user-not-found', 'invalid_credentials'], ['auth/user-disabled', 'account_disabled'],
      ['auth/too-many-requests', 'rate_limited'], ['auth/network-request-failed', 'auth_unavailable'], ['auth/weird', 'auth_error']]) {
      fake.s.signIn = async () => { throw fbError(code) }
      const r = await P.signIn('x@example.test', 'pw')
      expect(r.success).toBe(false)
      expect(r.code, code).toBe(expected)
    }
    fake.s.signIn = async () => { throw fbError('auth/user-disabled') }
    expect((await P.signIn('x@example.test', 'pw')).error).toMatch(/administrator must activate it/)
    fake.s.signIn = async () => { throw fbError('auth/invalid-credential') }
    expect((await P.signIn('admin@resolute.com', 'admin123')).error).toMatch(/Invalid email or password/)
    expect(calls).toHaveLength(0)
  })

  test('inactive, pending or unknown profile (403): refused and signed out', async () => {
    routes({ 'GET /api/me': { status: 403, body: { error: 'no profile for this account' } } })
    fake.s.signIn = async (e) => fake.user('uidP', e)
    const P = await load()
    expect(await P.signIn('p@example.test', 'pw')).toMatchObject({ success: false, code: 'account_inactive', error: expect.stringMatching(/not active in the portal/) })
    expect([fake.s.signOuts, fake.s.currentUser]).toEqual([1, null])
  })

  test('an invalid token (401) is retried once with a forced refresh, then refused and signed out', async () => {
    const calls = routes({ 'GET /api/me': { status: 401, body: { error: 'unauthenticated' } } })
    fake.s.signIn = async (e) => fake.user('uidX', e)
    const P = await load()
    expect(await P.signIn('x@example.test', 'pw')).toMatchObject({ success: false, code: 'session_invalid' })
    expect(calls.map((c) => c.headers.authorization)).toEqual(['Bearer tok.uidX.sig', 'Bearer fresh.uidX.sig'])
    expect(fake.s.signOuts).toBe(1)
  })

  test('an unreachable or failing API is "unavailable", not "invalid credentials"', async () => {
    fake.s.signIn = async (e) => fake.user('uidA', e)
    for (const table of [{}, { 'GET /api/me': { status: 503, body: { error: 'internal error' } } }]) {
      routes(table)
      const P = await load()
      const r = await P.signIn('a@example.test', 'pw')
      expect(r).toMatchObject({ success: false, code: 'api_unavailable' })
      expect(r.error).toMatch(/unavailable/)
      expect(r.error).not.toMatch(/Invalid email or password/)
    }
  })
})

describe('session', () => {
  test('restored after a refresh from the persisted Firebase session; refused profiles end it', async () => {
    routes({ 'GET /api/me': { status: 200, body: ME } })
    fake.s.currentUser = fake.user('uidA', ME.email)
    let P = await load()
    expect(await P.getCurrentUser()).toEqual(ME)
    expect(await P.getAccessToken()).toBe('tok.uidA.sig')

    routes({ 'GET /api/me': { status: 403, body: { error: 'no profile for this account' } } })
    P = await load()
    expect(await P.getCurrentUser()).toBeNull()
    expect(fake.s.signOuts).toBe(1)
  })

  test('an unreachable API during restore keeps the Firebase session and reports unavailability', async () => {
    routes({})
    fake.s.currentUser = fake.user('uidA', ME.email)
    const P = await load()
    await expect(P.getCurrentUser()).rejects.toMatchObject({ code: 'api_unavailable' })
    expect([fake.s.signOuts, !!fake.s.currentUser]).toEqual([0, true])
  })

  test('no session -> null; sign-out ends it; onAuthChange reports user then null', async () => {
    routes({ 'GET /api/me': { status: 200, body: ME } })
    const P = await load()
    expect(await P.getCurrentUser()).toBeNull()
    const seen = []
    const stop = P.onAuthChange((u) => seen.push(u && u.id))
    await vi.waitFor(() => expect(seen).toEqual([null]))
    fake.s.signIn = async (e) => fake.user('uidA', e)
    await P.signIn(ME.email, 'pw')
    await vi.waitFor(() => expect(seen).toEqual([null, ME.id]))
    await P.signOut()
    await vi.waitFor(() => expect(seen).toEqual([null, ME.id, null]))
    stop()
    fake.s.currentUser = fake.user('uidA', ME.email)
    expect(fake.s.listeners.size).toBe(0)
  })
})

describe('administrator accounts', () => {
  const signedIn = async (table) => {
    const calls = routes({ 'GET /api/me': { status: 200, body: { ...ME, role: 'admin' } }, ...table })
    fake.s.currentUser = fake.user('uidAdm', 'adm@example.test')
    return { P: await load(), calls }
  }

  test('list, create (only accepted fields) and activate against the API with the bearer token', async () => {
    const { P, calls } = await signedIn({
      'GET /api/admin/users': { status: 200, body: { users: [{ id: 'u1', status: 'pending' }] } },
      'POST /api/admin/users': { status: 201, body: { id: 'new-id', status: 'pending' } },
      'POST /api/admin/users/new-id/activate': { status: 200, body: { id: 'new-id', status: 'active' } },
    })
    expect(await P.listUsers()).toEqual([{ id: 'u1', status: 'pending' }])
    expect(await P.createUser({ id: 'x', action: 'create', email: ' n@example.test ', name: 'N', role: 'user', clientCode: 'ZT01',
      superAdmin: true, canConfirmPayments: true, permissions: [{ capability: 'orders.work', effect: 'revoke' }] }))
      .toEqual({ id: 'new-id', status: 'pending' })
    await P.createUser({ email: 'c@example.test', name: '', role: 'client', clientCode: ' ZT02 ', permissions: [] })
    await P.createUser({ email: 'adm2@example.test', name: 'A', role: 'admin', superAdmin: true, canConfirmPayments: false, permissions: [] })
    expect(await P.activateUser('new-id')).toEqual({ id: 'new-id', status: 'active' })
    const posts = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/admin/users')).map((c) => JSON.parse(c.body))
    expect(posts).toEqual([
      { email: 'n@example.test', name: 'N', role: 'user', permissions: [{ capability: 'orders.work', effect: 'revoke' }] },
      { email: 'c@example.test', name: '', role: 'client', permissions: [], clientCode: 'ZT02' },
      { email: 'adm2@example.test', name: 'A', role: 'admin', permissions: [], superAdmin: true },
    ])
    expect(calls.every((c) => c.headers.authorization === 'Bearer tok.uidAdm.sig' && c.credentials === 'omit')).toBe(true)
  })

  test('refusals carry the server reason; nothing is reported as created', async () => {
    const reply = { status: 0, body: null }
    const { P } = await signedIn({ 'POST /api/admin/users': () => reply })
    for (const [status, error, expected] of [
      [409, 'the email already belongs to an account', 'Not created: the email already belongs to an account.'],
      [403, 'only a super admin may provision an admin account', 'Not allowed: only a super admin may provision an admin account.'],
      [400, 'a client account needs a client code', 'Invalid request: a client account needs a client code.'],
      [502, 'the sign-in provider is unavailable; nothing was created', 'Not completed: the sign-in provider is unavailable; nothing was created.'],
      [503, 'the database is unavailable; the request is safe to retry', 'Not completed: the database is unavailable; the request is safe to retry.'],
    ]) {
      Object.assign(reply, { status, body: { error } })
      await expect(P.createUser({ email: 'n@example.test', role: 'user' })).rejects.toThrow(expected)
    }
  })

  test('edit, deactivate and reactivate on the version read; the server\'s refusal is the message; removal and reset links stay unavailable', async () => {
    const V = '2026-10-28T10:00:00.123456Z'
    const patch = { status: 200, body: { id: 'u1', name: 'Pat', updatedAt: 'v2' } }
    const { P, calls } = await signedIn({
      'PATCH /api/admin/users/u1': () => patch,
      'POST /api/admin/users/u1/deactivate': { status: 502, body: { error: 'the account is deactivated and can no longer use the portal, but its sign-in account could not be disabled — use “Finish deactivation” to retry' } },
      'POST /api/admin/users/u1/reactivate': { status: 200, body: { id: 'u1', status: 'active', signIn: 'enabled' } },
    })
    expect(await P.updateUser({ id: 'u1', updatedAt: V, name: 'Pat', role: 'client', clientCode: ' ZT01 ', permissions: [], superAdmin: true }))
      .toEqual({ id: 'u1', name: 'Pat', updatedAt: 'v2' })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ updatedAt: V, name: 'Pat', role: 'client', permissions: [], clientCode: 'ZT01' })
    await P.updateUser({ id: 'u1', updatedAt: V, name: 'Only the name' })                      // one's own account: the name alone
    expect(JSON.parse(calls.at(-1).body)).toEqual({ updatedAt: V, name: 'Only the name' })
    await P.updateUser({ id: 'u1', updatedAt: V, role: 'admin', superAdmin: false, canConfirmPayments: true, permissions: [] })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ updatedAt: V, role: 'admin', permissions: [], superAdmin: false, canConfirmPayments: true })
    Object.assign(patch, { status: 409, body: { error: 'this account changed since you opened it — reload and try again' } })
    await expect(P.updateUser({ id: 'u1', updatedAt: V, name: 'x' })).rejects.toThrow('Not saved: this account changed since you opened it — reload and try again.')
    Object.assign(patch, { status: 403, body: { error: 'only a super admin may change an admin account, super admin or elevated capabilities' } })
    await expect(P.updateUser({ id: 'u1', updatedAt: V, superAdmin: true, role: 'admin' })).rejects.toThrow(/^Not allowed: only a super admin/)
    await expect(P.setUserActive('u1', false, V)).rejects.toThrow(/^Not completed: the account is deactivated and can no longer use the portal/)
    expect(JSON.parse(calls.at(-1).body)).toEqual({ updatedAt: V })
    expect(await P.setUserActive('u1', true, V)).toEqual({ id: 'u1', status: 'active', signIn: 'enabled' })
    const before = calls.length
    for (const fn of [P.resetUserPassword, P.removeUser]) await expect(fn({ id: 'u1' })).rejects.toThrow(/not available in GCP mode/)
    expect(calls.length).toBe(before)
    expect(P.userAdmin).toMatchObject({ live: true, activate: true, edit: true, setActive: true, signInState: true, selfEditNameOnly: true,
      resetPassword: false, remove: false, inviteLinks: false, adminRequiresSuper: true, billingRequiresBillingOwner: true })
  })
})

test('password setup: Firebase emails the link; the answer never reveals whether the account exists', async () => {
  routes({})
  const P = await load()
  expect(await P.requestPasswordReset(' New@Example.TEST ')).toEqual({ success: true })
  fake.s.failReset = 'auth/user-not-found'
  expect(await P.requestPasswordReset('ghost@example.test')).toEqual({ success: true })
  fake.s.failReset = 'auth/network-request-failed'
  expect((await P.requestPasswordReset('n@example.test')).success).toBe(false)
  expect(fake.s.reset).toEqual(['new@example.test', 'ghost@example.test', 'n@example.test'])
  expect(await P.requestPasswordReset('not-an-email')).toEqual({ success: false, error: 'Enter a valid email address.' })
  expect(await P.updatePassword('x')).toMatchObject({ success: false })
})

describe('orders through the data API', () => {
  const ORDER = { id: 'RTS-10049', client: 'ZT01', clientCode: 'ZT01', state: 'TX', county: 'Harris', type: 'Full Search', status: 'received',
    priority: 'normal', payment: 'Check', clarification: null, clientFileNo: null, assignedTo: 'admin', assignedUserId: null,
    screener: null, examiner: null, typer: null, delivery: null, progress: 5, created: '2026-10-28', eta: null, completed: null,
    completedDates: {}, completedBy: {}, workflow: { intake: { source: 'web' } }, updatedAt: '2026-10-28T10:11:12.123456Z' }
  const signedIn = async (table) => {
    const calls = routes({ 'GET /api/me': { status: 200, body: ME }, ...table })
    fake.s.currentUser = fake.user('uidA', ME.email)
    return { P: await load(), calls }
  }

  test('company profile and contacts: read and saved through the API on the version read; failures are errors, never a local copy', async () => {
    const C = { id: 'c1', clientCode: 'ZT01', name: 'Ann', email: 'ann@example.test', phone: '', title: '', marketingOptIn: false, updatedAt: 'v1' }
    const prof = { status: 200, body: { profile: { clientCode: 'ZT01', city: 'Austin', updatedAt: 'p1' } } }
    const put = { status: 200, body: { profile: { clientCode: 'ZT01', city: 'Dallas', updatedAt: 'p2' } } }
    const { P, calls } = await signedIn({
      'GET /api/clients/ZT01/contacts': { status: 200, body: { contacts: [C] } },
      'GET /api/clients/ZT02/contacts': { status: 404, body: { error: 'not found' } },
      'POST /api/clients/ZT01/contacts': { status: 201, body: C },
      'PATCH /api/contacts/c1': { status: 409, body: { error: 'this was changed elsewhere since you opened it — reload and try again', stale: true } },
      'DELETE /api/contacts/c1': { status: 200, body: { id: 'c1', archived: true } },
      'GET /api/clients/ZT01/profile': () => prof,
      'PUT /api/clients/ZT01/profile': () => put,
    })
    expect(await P.fetchContacts('ZT01')).toEqual([C])
    expect(await P.fetchContacts('ZT02')).toBeNull()
    expect(await P.fetchContacts(null)).toBeNull()
    expect(await P.saveContact({ clientCode: 'ZT01', name: 'Ann', email: 'ann@example.test', createdBy: 'client', id: undefined })).toEqual({ ok: true, contact: C })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ name: 'Ann', email: 'ann@example.test', phone: null, title: null, marketingOptIn: false })
    expect(await P.saveContact({ ...C, name: 'Ann B' })).toEqual({ ok: false, stale: true, error: 'Not saved: this was changed elsewhere since you opened it — reload and try again' })
    expect(JSON.parse(calls.at(-1).body)).toMatchObject({ name: 'Ann B', updatedAt: 'v1' })
    expect(await P.deleteContact('c1')).toEqual({ ok: true })
    expect(await P.fetchClientProfile('ZT01')).toEqual({ clientCode: 'ZT01', city: 'Austin', updatedAt: 'p1' })
    expect(await P.saveClientProfile('ZT01', { city: 'Dallas', updatedAt: 'p1', updatedBy: 'ignored' })).toEqual({ ok: true, profile: put.body.profile })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ updatedAt: 'p1', address: null, city: 'Dallas', state: null, zip: null, phone: null, website: null, logoUrl: null })
    Object.assign(put, { status: 409, body: { error: 'this was changed elsewhere since you opened it — reload and try again', stale: true, profile: { city: 'Elsewhere' } } })
    expect(await P.saveClientProfile('ZT01', { city: 'x', updatedAt: 'p0' })).toMatchObject({ ok: false, stale: true, profile: { city: 'Elsewhere' } })
    Object.assign(prof, { status: 500, body: { error: 'internal error' } })
    await expect(P.fetchClientProfile('ZT01')).rejects.toThrow(/could not be loaded/)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    expect(await P.saveContact({ clientCode: 'ZT01', name: 'x' })).toEqual({ ok: false, error: 'the Resolute service could not be reached — nothing was confirmed; try again shortly' })
    expect(await P.fetchContacts('ZT01')).toBeNull()
  })

  test('reads: the API\'s rows, never demo data; a failure is null / { error }, a hidden order { row: null }', async () => {
    const reply = { status: 200, body: [ORDER] }
    const { P, calls } = await signedIn({
      'GET /api/orders': () => reply,
      'GET /api/orders/RTS-10049': { status: 200, body: ORDER },
      'GET /api/orders/ZT-2': { status: 404, body: { error: 'not found' } },
      'GET /api/orders/ZT-9': { status: 500, body: { error: 'internal error' } },
    })
    expect(await P.fetchOrders()).toEqual([ORDER])
    for (const r of [{ status: 500, body: { error: 'internal error' } }, { status: 403, body: { error: 'no profile for this account' } }, { status: 200, body: { not: 'a list' } }]) {
      Object.assign(reply, r); expect(await P.fetchOrders()).toBeNull()
    }
    expect(await P.fetchOrderById('RTS-10049')).toEqual({ row: ORDER })
    expect(await P.fetchOrderById('ZT-2')).toEqual({ row: null })
    expect(await P.fetchOrderById('ZT-9')).toEqual({ error: 'internal error' })
    expect(calls.filter((c) => c.url.includes('/api/orders')).every((c) => c.headers.authorization === 'Bearer tok.uidA.sig' && c.credentials === 'omit')).toBe(true)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    expect(await P.fetchOrders()).toBeNull()
    expect(await P.fetchOrderById('RTS-10049')).toEqual({ error: 'the Resolute service could not be reached — nothing was confirmed; try again shortly' })
  })

  test('place: only the placement fields are sent; the stored order (server id) comes back; a refusal throws', async () => {
    const reply = { status: 201, body: ORDER }
    const { P, calls } = await signedIn({ 'POST /api/orders': () => reply })
    const saved = await P.insertOrder({ id: 'RTS-1', status: 'delivered', client: 'Acme', clientCode: 'ZT01', state: 'TX', county: 'Harris',
      type: 'Full Search', priority: 'rush', clientFileNo: '', assignedTo: 'user', workflow: { confirmed: true }, intake: { source: 'web', company: 'Acme' } })
    expect(saved).toEqual(ORDER)
    expect(JSON.parse(calls.at(-1).body)).toEqual({ clientCode: 'ZT01', state: 'TX', county: 'Harris', type: 'Full Search', priority: 'rush', intake: { source: 'web', company: 'Acme' } })
    for (const [status, error, msg] of [[403, 'you can only place orders for your own client account', 'Not placed: you can only place orders for your own client account.'],
      [400, 'state must be a two-letter code', 'Not placed: state must be a two-letter code.'], [500, 'internal error', /Not placed: the service failed \(HTTP 500\)/]]) {
      Object.assign(reply, { status, body: { error } })
      await expect(P.insertOrder({ state: 'TX' })).rejects.toThrow(msg)
    }
  })

  test('save: the writable fields + the version last seen; ok returns the stored row, a conflict is stale with the current row, refusals are errors', async () => {
    const reply = { status: 200, body: { ...ORDER, status: 'screening', updatedAt: '2026-10-28T10:11:13.000001Z' } }
    const { P, calls } = await signedIn({ 'PATCH /api/orders/RTS-10049': () => reply })
    const r = await P.saveOrder({ ...ORDER, status: 'screening', eta: '' })
    expect(r).toEqual({ ok: true, updatedAt: '2026-10-28T10:11:13.000001Z', row: reply.body })
    const sent = JSON.parse(calls.at(-1).body)
    expect(Object.keys(sent).sort()).toEqual(['assignedTo', 'assignedUserId', 'clarification', 'clientFileNo', 'completed', 'completedBy', 'completedDates',
      'delivery', 'eta', 'examiner', 'payment', 'priority', 'progress', 'screener', 'status', 'typer', 'updatedAt', 'workflow'])
    expect([sent.updatedAt, sent.status, sent.eta]).toEqual([ORDER.updatedAt, 'screening', null])
    Object.assign(reply, { status: 409, body: { error: 'this order changed elsewhere — reloading the latest version', stale: true, order: ORDER } })
    expect(await P.saveOrder(ORDER)).toEqual({ ok: false, stale: true, error: 'this order changed elsewhere — reloading the latest version', row: ORDER })
    for (const [status, error, msg] of [[403, 'the database refused the change (you may no longer own this order)', 'the change was refused: the database refused the change (you may no longer own this order)'],
      [403, 'a production user cannot change priority', 'the change was refused: a production user cannot change priority'],
      [404, 'not found', 'the change was refused: this order no longer exists or is not visible to you'],
      [500, 'internal error', 'the change was refused: the service failed (HTTP 500); nothing was confirmed — try again']]) {
      Object.assign(reply, { status, body: { error } })
      expect(await P.saveOrder(ORDER)).toEqual({ ok: false, error: msg })
    }
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    expect(await P.saveOrder(ORDER)).toEqual({ ok: false, error: 'the Resolute service could not be reached — nothing was confirmed; try again shortly' })
  })

  test('cancel, roster and clients; the old payment call is not available -- and says so; what is connected is said', async () => {
    const { P, calls } = await signedIn({
      'POST /api/orders/RTS-10049/cancel': { status: 200, body: { mode: 'cancelled', order: { ...ORDER, status: 'cancelled' } } },
      'POST /api/orders/ZT-2/cancel': { status: 404, body: { error: 'not found' } },
      'GET /api/profiles': { status: 200, body: { profiles: [{ id: 'u1', name: 'P', role: 'user', status: 'active' }] } },
      'GET /api/clients': { status: 200, body: { clients: [{ code: 'ZT01', name: 'ZT Test Client One' }] } },
    })
    expect(await P.cancelOrderRpc('RTS-10049')).toEqual({ mode: 'cancelled', order: { ...ORDER, status: 'cancelled' } })
    await expect(P.cancelOrderRpc('ZT-2')).rejects.toThrow('Not cancelled: this order no longer exists or is not visible to you.')
    expect(await P.fetchProfiles()).toEqual([{ id: 'u1', name: 'P', role: 'user', status: 'active' }])
    expect(await P.fetchClients()).toEqual([{ code: 'ZT01', name: 'ZT Test Client One' }])
    const before = calls.length
    await expect(P.markOrderPayment('RTS-10049', { status: 'marked' })).rejects.toThrow(/report a payment through reportPayment/)
    expect(calls.length).toBe(before)
    expect([P.serverPayments, P.billingTermsAvailable, P.vendorPayoutsAvailable, P.notificationPrefsLive]).toEqual([true, true, true, true])
    expect([P.messagingAvailable, P.documentsAvailable, P.documentsStored, P.serverDocumentRefs, P.fulfillmentStored, await P.nextOrderId()])
      .toEqual([true, true, true, true, true, null])
    expect([P.messageAttachmentsAvailable, P.serverActivity, P.serverNotifications, P.emailDeliveryOffered, P.orderMessagesAtomic]).toEqual([true, true, true, false, true])
    expect(P.backendNotice).toMatch(/orders, order documents, the typing draft, portal messages, activity history, in-app notifications and client payment reports/)
    expect(P.backendNotice).toMatch(/client payment reports \(ACH \/ check, confirmed by the billing owner\) use the API/)
    expect(P.backendNotice).toMatch(/as do payment terms and statements, vendor payouts and subscriptions, message attachments and email preferences/)
    // still honest about what is not the same as Supabase: polling, mail, intake
    expect(P.backendNotice).toMatch(/checked every few seconds/)
    expect(P.backendNotice).toMatch(/Staff email is sent only once this deployment's mail sender is configured; clients are never emailed/)
    expect(P.backendNotice).toMatch(/order intake still run on the Vercel deployment/)
    // the Supabase-era ledger writes are refused here, never silently dropped
    expect(await P.savePayoutLedger('RTS-1', {})).toMatchObject({ ok: false })
    expect(await P.saveSubscription({})).toMatchObject({ ok: false })
  })

  test('payments: the client\'s report and the billing owner\'s decision go to their endpoints; only the stored order counts', async () => {
    const reported = { ...ORDER, status: 'delivered', workflow: { payment: { method: 'Check', reference: '1042', status: 'marked' } } }
    const confirmed = { ...reported, workflow: { payment: { ...reported.workflow.payment, status: 'confirmed' } } }
    const verify = { status: 200, body: confirmed }
    const { P, calls } = await signedIn({
      'POST /api/orders/RTS-10049/payment': { status: 200, body: reported },
      'POST /api/orders/ZT-2/payment': { status: 409, body: { error: 'a payment is already reported for this invoice and is awaiting verification' } },
      'POST /api/orders/ZT-3/payment': { status: 400, body: { error: 'the check scan is not stored on this order — upload it again' } },
      'POST /api/orders/RTS-10049/payment/verify': () => verify,
    })
    expect(await P.reportPayment('RTS-10049', { method: 'Check', reference: '1042', checkDocumentId: 'd1' })).toEqual(reported)
    expect(JSON.parse(calls.at(-1).body)).toEqual({ method: 'Check', reference: '1042', checkDocumentId: 'd1' })
    await expect(P.reportPayment('ZT-2', { method: 'ACH', reference: 'T-1' })).rejects.toThrow('Not reported: a payment is already reported for this invoice and is awaiting verification.')
    await expect(P.reportPayment('ZT-3', { method: 'Check', reference: '1', checkDocumentId: 'x' })).rejects.toThrow('Not reported: the check scan is not stored on this order — upload it again.')
    expect(await P.verifyPayment('RTS-10049', { decision: 'confirmed', updatedAt: 'v1' })).toEqual({ ok: true, order: confirmed })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ decision: 'confirmed', updatedAt: 'v1' })
    expect(await P.verifyPayment('RTS-10049', { decision: 'bounced', updatedAt: 'v1', reason: 'Returned' })).toEqual({ ok: true, order: confirmed })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ decision: 'bounced', updatedAt: 'v1', reason: 'Returned' })
    Object.assign(verify, { status: 409, body: { error: 'this invoice changed since you opened it — review it again', stale: true, order: reported } })
    expect(await P.verifyPayment('RTS-10049', { decision: 'confirmed', updatedAt: 'v0' }))
      .toEqual({ ok: false, stale: true, order: reported, error: 'this invoice changed since you opened it — review it again' })
    for (const [status, error, msg] of [[403, 'only the billing owner may confirm or bounce a client payment', 'Not recorded: only the billing owner may confirm or bounce a client payment'],
      [409, 'this payment is already confirmed', 'Not recorded: this payment is already confirmed'],
      [500, 'internal error', 'Not recorded: the service failed (HTTP 500); nothing was confirmed — try again']]) {
      Object.assign(verify, { status, body: { error } })
      expect(await P.verifyPayment('RTS-10049', { decision: 'confirmed', updatedAt: 'v1' })).toEqual({ ok: false, error: msg })
    }
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    expect(await P.verifyPayment('RTS-10049', { decision: 'confirmed', updatedAt: 'v1' }))
      .toEqual({ ok: false, error: 'the Resolute service could not be reached — nothing was confirmed; try again shortly' })
    await expect(P.reportPayment('RTS-10049', { method: 'ACH', reference: 'T' })).rejects.toThrow('the Resolute service could not be reached — nothing was confirmed; try again shortly')
  })

  test('documents: the raw file goes to the API with its kind and name; the stored reference carries the server id, never a path or url', async () => {
    const reply = { status: 201, body: { id: 'd1', documentId: 'd1', name: 'Research.pdf', type: 'pdf', size: 5, kind: 'examiner' } }
    const { P, calls } = await signedIn({
      'POST /api/orders/RTS-10049/documents': () => reply,
      'DELETE /api/documents/d1': { status: 200, body: { id: 'd1', status: 'deleted' } },
      'DELETE /api/documents/d2': { status: 409, body: { error: 'the stage is complete; its documents are part of the order record' } },
      'DELETE /api/documents/d3': { status: 404, body: { error: 'not found' } },
      'GET /api/orders/RTS-10049/documents': { status: 200, body: { documents: [{ documentId: 'd1', kind: 'examiner' }] } },
    })
    const file = new File(['%PDF-1.4 x'], 'Research.pdf', { type: 'application/pdf' })
    expect(await P.uploadDocument('RTS-10049', file, 'examiner')).toEqual({ documentId: 'd1', name: 'Research.pdf', type: 'pdf', size: 5, url: null, path: null })
    const sent = calls.at(-1)
    expect(new URL(sent.url).search).toBe('?kind=examiner&filename=Research.pdf')
    expect([sent.method, sent.headers['content-type'], sent.body, sent.headers.authorization, sent.credentials])
      .toEqual(['POST', 'application/octet-stream', file, 'Bearer tok.uidA.sig', 'omit'])
    for (const [status, error, msg] of [[415, 'the file content does not match its type (only genuine PDF, Word or image files are accepted)', 'Not uploaded: the file content does not match its type (only genuine PDF, Word or image files are accepted).'],
      [403, 'you may not add this document to this order now', 'Not uploaded: you may not add this document to this order now.'], [413, 'the file is larger than 25 MB', 'Not uploaded: the file is larger than 25 MB.'],
      [503, 'document storage is unavailable; nothing was stored', 'Not uploaded: document storage is unavailable; nothing was stored.'], [404, 'not found', /no longer exists or is not visible/]]) {
      Object.assign(reply, { status, body: { error } })
      await expect(P.uploadDocument('RTS-10049', file, 'examiner')).rejects.toThrow(msg)
    }
    const before = calls.length
    await expect(P.uploadDocument('RTS-10049', file)).rejects.toThrow('the document kind is missing')
    await expect(P.uploadDocument('RTS-10049', new File(['x'], 'page.html'), 'client')).rejects.toThrow('unsupported file type')
    await expect(P.uploadDocument('RTS-10049', { name: 'big.pdf', size: 25 * 1024 * 1024 + 1 }, 'message')).rejects.toThrow('larger than 25 MB')
    await expect(P.uploadDocument('RTS-10049', { name: 'big.pdf', size: 100 * 1024 * 1024 + 1 }, 'client')).rejects.toThrow('larger than 100 MB')
    expect(calls.length).toBe(before)                                  // refused before anything is sent
    await P.discardDocument({ documentId: 'd1' })
    await P.discardDocument({ documentId: 'd3' })                       // already gone is fine
    await expect(P.discardDocument({ documentId: 'd2' })).rejects.toThrow('Not removed: the stage is complete')
    await P.discardDocument({ id: 'local-only' })                       // nothing stored: nothing to do
    expect(await P.listOrderDocuments('RTS-10049')).toEqual([{ documentId: 'd1', kind: 'examiner' }])
  })

  describe('a file over 25 MB goes in parts', () => {
    const MB = 1024 * 1024, DOC = { documentId: 'd9', name: 'big.pdf', type: 'pdf', size: 30 * MB }
    const big = new File([new Uint8Array(30 * MB)], 'big.pdf')
    // -> the provider with an API that answers `on(method, path, how often asked)`, else as documentParts.js does
    const withParts = async (on = () => null) => {
      const log = [], asked = {}
      const { P } = await signedIn({})
      vi.stubGlobal('setTimeout', (fn) => { queueMicrotask(fn) })             // pauses between attempts
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const u = new URL(url), path = u.pathname.replace(/^.*\/uploads\//, ''), step = path.replace(/^[^/]+\/?/, ''), key = `${init.method} ${step}`
        asked[key] = (asked[key] || 0) + 1
        log.push({ key, id: path.split('/')[0], q: Object.fromEntries(u.searchParams), size: init.body?.size })
        const r = on(key, asked[key]) || (key === 'POST complete' ? [201, DOC] : [200, {}])
        if (r instanceof Error) throw r
        return new Response(JSON.stringify(r[1]), { status: r[0] })
      }))
      return { P, log, keys: () => log.map((l) => l.key) }
    }
    const PARTS = ['PUT parts/0', 'PUT parts/1', 'PUT parts/2', 'PUT parts/3']

    test('8 MiB each with its checksum, then joined; progress counts all of it', async () => {
      const { P, log, keys } = await withParts()
      const seen = []
      expect(await P.uploadDocument('RTS-1', big, 'supplementary', { onProgress: (n) => seen.push(n) })).toEqual({ ...DOC, url: null, path: null })
      expect(keys()).toEqual([...PARTS, 'POST complete'])
      expect(log.slice(0, 4).map((l) => l.size)).toEqual([8 * MB, 8 * MB, 8 * MB, 6 * MB])
      expect(new Set(log.map((l) => l.id)).size).toBe(1)
      expect(log[0].q).toEqual({ kind: 'supplementary', filename: 'big.pdf', size: String(30 * MB), sha256: '2daeb1f36095b44b318410b3f4e8b5d989dcc7bb023d1426c492dab0a3053e74' })
      expect(seen.at(-1)).toBe(30 * MB)
    })

    test('a dropped connection, a passing fault and a damaged part are sent again; finishing is waited for', async () => {
      const { P, keys } = await withParts((key, n) => (n > 1 ? null : key === 'PUT parts/0' ? new TypeError('dropped') : key === 'PUT parts/1' ? [503, { error: 'x' }]
        : key === 'PUT parts/2' ? [400, { error: 'the part was damaged on the way; send it again' }] : key === 'POST complete' ? [409, { error: 'wait', finishing: true }] : null))
      expect((await P.uploadDocument('RTS-1', big, 'client')).documentId).toBe('d9')
      expect(keys()).toEqual(['PUT parts/0', 'PUT parts/0', 'PUT parts/1', 'PUT parts/1', 'PUT parts/2', 'PUT parts/2', 'PUT parts/3', 'POST complete', 'POST complete'])
    })

    test('a refusal ends it, with the reason, and removes the parts', async () => {
      const { P, keys } = await withParts((key) => (key === 'PUT parts/1' ? [403, { error: 'you may not add this document to this order now' }] : null))
      const resume = {}
      await expect(P.uploadDocument('RTS-1', big, 'examiner', { resume })).rejects.toThrow('Not uploaded: you may not add this document to this order now.')
      await Promise.resolve()
      expect([keys(), resume.id]).toEqual([['PUT parts/0', 'PUT parts/1', 'DELETE '], null])
    })

    test('when the service stays away, sending it again continues the same upload; a lost last answer never makes a second one', async () => {
      let down = true
      const { P, log, keys } = await withParts((key) => (down && key === 'PUT parts/2' ? new TypeError('down') : null))
      const resume = {}
      await expect(P.uploadDocument('RTS-1', big, 'examiner', { resume })).rejects.toThrow(/could not be reached/)
      expect(keys()).toEqual(['PUT parts/0', 'PUT parts/1', 'PUT parts/2', 'PUT parts/2', 'PUT parts/2', 'PUT parts/2'])
      down = false; log.length = 0
      expect((await P.uploadDocument('RTS-1', big, 'examiner', { resume })).documentId).toBe('d9')
      expect(keys()).toEqual(['PUT parts/2', 'PUT parts/3', 'POST complete'])
      const lost = await withParts((key, n) => (key === 'POST complete' && n <= 4 ? new TypeError('lost') : null)), again = {}
      await expect(lost.P.uploadDocument('RTS-1', big, 'examiner', { resume: again })).rejects.toThrow(/could not be reached/)
      expect((await lost.P.uploadDocument('RTS-1', big, 'examiner', { resume: again })).documentId).toBe('d9')
      expect([lost.keys().filter((k) => k.startsWith('PUT')).length, new Set(lost.log.map((l) => l.id)).size]).toEqual([4, 1])
    })

    test('cancelled on the way: its parts go; cancelled while it was being stored: the document goes', async () => {
      const stop = new AbortController()
      const { P, keys } = await withParts((key) => { if (key === 'PUT parts/1') stop.abort(); return null })
      await expect(P.uploadDocument('RTS-1', big, 'examiner', { signal: stop.signal, onProgress: () => { if (stop.signal.aborted) throw new Error('stop') } })).rejects.toThrow()
      const late = new AbortController(), second = await withParts((key) => { if (key === 'POST complete') late.abort(); return null })
      await expect(second.P.uploadDocument('RTS-1', big, 'examiner', { signal: late.signal })).rejects.toThrow('cancelled')
      expect(second.keys().at(-1)).toMatch(/^DELETE/)
      expect(keys()).toContain('DELETE ')
    })
  })

  test('opening a document: text reads as it was written; a cut-off download is not shown', async () => {
    let body = Uint8Array.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x96])
    const { P } = await signedIn({})
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })))
    const shown = [], alerts = [], win = { location: {}, document: { body: {} }, close: vi.fn() }
    vi.stubGlobal('window', { open: () => win }); vi.stubGlobal('alert', (m) => alerts.push(m))
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => { shown.push(b); return 'blob:x' })
    await P.openDocument({ documentId: 'd1', name: 'n.txt', type: 'other', size: 6 })
    expect([await shown[0].text(), shown[0].type]).toEqual(['Café –', 'text/plain;charset=utf-8'])
    body = new TextEncoder().encode('Doña Ana')
    await P.openDocument({ documentId: 'd1', name: 'n.txt', type: 'other' })   // an old reference has no size
    expect(await shown[1].text()).toBe('Doña Ana')
    await P.openDocument({ documentId: 'd1', name: 'big.pdf', type: 'pdf', size: 62914560 })
    expect([shown.length, alerts, win.close.mock.calls.length]).toEqual([2, ['The document cannot be opened: the download was cut off. Try again.'], 1])
    URL.createObjectURL.mockRestore()
  })

  test('the typing draft: read and saved through the API; a failed read throws instead of looking empty', async () => {
    const getReply = { status: 200, body: { data: { legalDescription: 'Lot 1' } } }
    const putReply = { status: 200, body: { ok: true } }
    const { P, calls } = await signedIn({ 'GET /api/orders/RTS-10049/fulfillment': () => getReply, 'PUT /api/orders/RTS-10049/fulfillment': () => putReply })
    expect(await P.fetchFulfillment('RTS-10049')).toEqual({ legalDescription: 'Lot 1' })
    Object.assign(getReply, { status: 200, body: { data: null } })
    expect(await P.fetchFulfillment('RTS-10049')).toBeNull()
    Object.assign(getReply, { status: 500, body: { error: 'internal error' } })
    await expect(P.fetchFulfillment('RTS-10049')).rejects.toThrow(/could not be loaded/)
    expect(await P.saveFulfillment('RTS-10049', { a: 1 })).toEqual({ ok: true })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ data: { a: 1 } })
    Object.assign(putReply, { status: 403, body: { error: "only the order's production owner (or an admin) edits its fulfillment" } })
    expect(await P.saveFulfillment('RTS-10049', {})).toEqual({ ok: false, error: "the draft was refused: only the order's production owner (or an admin) edits its fulfillment" })
  })

  test('messages: read and sent through the API; the request never names a sender or author; a refusal throws with the reason', async () => {
    const MSG = { id: 'm1', clientCode: 'ZT01', orderId: 'RTS-10049', from: 'client', visibility: 'client', text: 'Hi', author: 'ZT Client A',
      mine: true, attachment: null, createdAt: '2026-10-28T10:11:12.123456Z' }
    const postReply = { status: 201, body: MSG }
    const { P, calls } = await signedIn({ 'GET /api/messages': { status: 200, body: { messages: [MSG] } }, 'POST /api/messages': () => postReply })
    const [row] = await P.fetchSupportMessages()
    expect(row).toMatchObject({ id: 'm1', clientCode: 'ZT01', orderId: 'RTS-10049', from: 'client', body: 'Hi', author: 'ZT Client A', visibility: 'client', attachment: null })
    expect(row.at).toBe(Date.parse(MSG.createdAt)); expect(typeof row.time).toBe('string')
    const sent = await P.insertSupportMessage({ clientCode: 'ZT01', sender: 'support', author: 'Forged Admin', body: 'Hi', orderId: 'RTS-10049', requestId: 'r-1' })
    expect(sent.id).toBe('m1')
    expect(JSON.parse(calls.at(-1).body)).toEqual({ orderId: 'RTS-10049', text: 'Hi', visibility: 'client', requestId: 'r-1' })
    await P.insertSupportMessage({ clientCode: 'ZT01', body: 'general', visibility: 'client' })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ clientCode: 'ZT01', text: 'general', visibility: 'client' })
    const before = calls.length
    await expect(P.insertSupportMessage({ clientCode: 'ZT01', body: 'x', orderId: 'RTS-10049', attachment: { name: 'a.pdf' } })).rejects.toThrow(/was not stored/)
    expect(calls.length).toBe(before)
    // a stored attachment is named by its document id; the server builds the reference
    postReply.body = { ...MSG, text: '', attachment: { documentId: 'd1', name: 'deed.pdf', type: 'pdf', size: 10 } }
    const withFile = await P.insertSupportMessage({ clientCode: 'ZT01', body: '', orderId: 'RTS-10049', attachment: { documentId: 'd1', name: 'deed.pdf', url: 'blob:x' } })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ orderId: 'RTS-10049', text: '', visibility: 'client', attachmentDocumentId: 'd1' })
    expect(withFile.attachment).toEqual({ documentId: 'd1', name: 'deed.pdf', type: 'pdf', size: 10, url: null, path: null })
    postReply.body = MSG
    Object.assign(postReply, { status: 403, body: { error: 'only Admin replies to a client — add an internal note instead' } })
    await expect(P.insertSupportMessage({ clientCode: 'ZT01', body: 'x', orderId: 'RTS-10049' })).rejects.toThrow('Not sent: only Admin replies to a client — add an internal note instead.')
  })

  test('payment terms: read with their versions, changed on the version read; a refusal or a stale version is reported, never kept', async () => {
    const V1 = '2026-11-01T10:00:00.000001Z', V2 = '2026-11-01T10:05:00.000002Z'
    const putReply = { status: 200, body: { code: 'ZT01', paymentTerms: 'net30', updatedAt: V2 } }
    const { P, calls } = await signedIn({
      'GET /api/billing/terms': { status: 200, body: { terms: [{ code: 'ZT01', paymentTerms: 'net15', updatedAt: V1 }, { code: 'ZT02', paymentTerms: 'per_order', updatedAt: null }] } },
      'PUT /api/clients/ZT01/terms': () => putReply,
      'PUT /api/clients/ZT02/terms': { status: 403, body: { error: "only Admin changes a client's payment terms" } },
    })
    expect(await P.fetchClientTerms()).toEqual({ ZT01: 'net15', ZT02: 'per_order' })
    expect(await P.saveClientTerms('ZT01', 'net30')).toEqual({ ok: true, term: 'net30' })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ term: 'net30', updatedAt: V1 })
    expect(await P.saveClientTerms('ZT02', 'weekly')).toMatchObject({ ok: false, error: "Not saved: only Admin changes a client's payment terms" })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ term: 'weekly', updatedAt: null })
    Object.assign(putReply, { status: 409, body: { error: 'these payment terms changed since you opened them — reload and try again', stale: true, terms: { code: 'ZT01', paymentTerms: 'weekly', updatedAt: 'V3' } } })
    expect(await P.saveClientTerms('ZT01', 'net15')).toMatchObject({ ok: false, stale: true, term: 'weekly' })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ term: 'net15', updatedAt: V2 })
  })

  test('statements: one report for the statement shown, one decision for all of it -- on the versions read', async () => {
    const STMT = 'STMT-ZT01-2026-10-16'
    const O1 = { ...ORDER, id: 'RTS-1', updatedAt: 'v1' }, O2 = { ...ORDER, id: 'RTS-2', updatedAt: 'v2' }
    const verifyReply = { status: 200, body: { statementId: STMT, orders: [O1, O2] } }
    const { P, calls } = await signedIn({
      'POST /api/billing/statements/report': { status: 200, body: { statementId: STMT, orders: [O1, O2] } },
      'POST /api/billing/statements/verify': () => verifyReply,
    })
    expect(await P.reportStatementPayment(STMT, { method: 'Check', reference: '1042', checkDocumentId: 'd1' })).toEqual({ ok: true, orders: [O1, O2] })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ statementId: STMT, method: 'Check', reference: '1042', checkDocumentId: 'd1' })
    expect(await P.verifyStatementPayment(STMT, 'confirmed', [O1, O2])).toEqual({ ok: true, orders: [O1, O2] })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ statementId: STMT, decision: 'confirmed', items: [{ orderId: 'RTS-1', updatedAt: 'v1' }, { orderId: 'RTS-2', updatedAt: 'v2' }] })
    Object.assign(verifyReply, { status: 409, body: { error: 'the statement changed since you opened it — review it again', stale: true, orders: [O1] } })
    expect(await P.verifyStatementPayment(STMT, 'confirmed', [O1, O2])).toMatchObject({ ok: false, stale: true, orders: [O1] })
  })

  test('payouts and subscriptions: the server\'s registry and ledger, each change on the version read, answered with what is stored', async () => {
    const LEDGER = { vendors: [{ code: 'VN01', name: 'Meridian', cycle: 'weekly', updatedAt: 'vv' }],
      payouts: [{ orderId: 'RTS-1', vendor: 'VN01', amount: 125, status: 'accrued', updatedAt: 'pv' }],
      subscriptions: [{ id: 's1', name: 'Plant', amount: 299, cycle: 'days30', lastPaidAt: null, paidBy: null, updatedAt: 'sv' }] }
    const { P, calls } = await signedIn({
      'GET /api/payouts': { status: 200, body: LEDGER },
      'PUT /api/orders/RTS-1/payout': { status: 200, body: { payout: { orderId: 'RTS-1', status: 'accrued', updatedAt: 'pv2' }, order: ORDER } },
      'POST /api/orders/RTS-1/payout/paid': { status: 403, body: { error: 'only the billing owner may mark a vendor payout paid' } },
      'PATCH /api/vendors/VN01': { status: 200, body: { code: 'VN01', name: 'Meridian', cycle: 'days15', updatedAt: 'vv2' } },
      'POST /api/subscriptions/s1/paid': { status: 409, body: { error: 'this subscription changed since you opened it — reload and try again', stale: true } },
    })
    expect(await P.fetchPayouts()).toEqual(LEDGER)
    expect(await P.fetchVendors()).toEqual(LEDGER.vendors)
    expect(await P.fetchSubscriptions()).toEqual(LEDGER.subscriptions)
    expect(await P.setOrderPayout('RTS-1', { vendor: 'VN01', amount: 130, updatedAt: 'pv' })).toMatchObject({ ok: true, payout: { updatedAt: 'pv2' }, order: ORDER })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ vendor: 'VN01', amount: 130, updatedAt: 'pv' })
    expect(await P.markPayoutPaid('RTS-1', { updatedAt: 'pv2' })).toMatchObject({ ok: false, error: 'Not recorded: only the billing owner may mark a vendor payout paid' })
    expect(await P.saveVendorCycle('VN01', 'days15', 'vv')).toEqual({ ok: true, vendor: { code: 'VN01', name: 'Meridian', contact: undefined, coverage: undefined, cycle: 'days15', updatedAt: 'vv2' } })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ cycle: 'days15', updatedAt: 'vv' })
    expect(await P.markSubscriptionPaid('s1', 'sv')).toMatchObject({ ok: false, stale: true })
  })

  test('notification preferences: the caller\'s own, in the Supabase row shapes; what the deployment says about email', async () => {
    const TYPES = [{ key: 'order.assigned', label: 'Work assigned to you', description: 'x', default_roles: ['user'], default_mode: 'immediate', sort_order: 15 }]
    const { P, calls } = await signedIn({
      'GET /api/notification-types': { status: 200, body: { types: TYPES, emailDelivery: 'off' } },
      'GET /api/notification-preferences': { status: 200, body: { preferences: [{ type_key: 'order.assigned', mode: 'digest', updated_at: 't' }] } },
      'PUT /api/notification-preferences/order.assigned': { status: 200, body: { type_key: 'order.assigned', mode: 'off' } },
      'DELETE /api/notification-preferences/order.assigned': { status: 200, body: { typeKey: 'order.assigned', cleared: true } },
      'PUT /api/notification-preferences/order.new': { status: 400, body: { error: 'this notification does not reach your role' } },
    })
    expect(P.notificationDelivery()).toBe(null)
    expect(await P.fetchNotificationTypes()).toEqual(TYPES)
    expect(P.notificationDelivery()).toBe('off')
    expect(await P.fetchNotificationPreferences('someone-else')).toEqual([{ type_key: 'order.assigned', mode: 'digest', updated_at: 't' }])
    expect(calls.at(-1).url).toMatch(/\/api\/notification-preferences$/)   // never another person's
    expect(await P.saveNotificationPreference('someone-else', 'order.assigned', 'off')).toEqual({ ok: true })
    expect(JSON.parse(calls.at(-1).body)).toEqual({ mode: 'off' })
    expect(await P.clearNotificationPreference('x', 'order.assigned')).toEqual({ ok: true })
    expect(await P.saveNotificationPreference('x', 'order.new', 'off')).toEqual({ ok: false, error: 'Not saved: this notification does not reach your role' })
  })

  test('change feed: one poll for every subscriber while visible; a topic reloads only when its fingerprint moves', async () => {
    const prints = [{ orders: 'a', messages: 'm', notifications: 'n' }, { orders: 'b', messages: 'm', notifications: 'n' }, { orders: 'b', messages: 'm2', notifications: 'n' }]
    let n = 0
    const { P, calls } = await signedIn({ 'GET /api/changes': () => ({ status: 200, body: prints[Math.min(n++, prints.length - 1)] }) })
    // The Firebase SDK is imported lazily on the first token read -- real module
    // I/O the fake clock does not drive. Load it first, so every poll below is
    // decided by the fake clock alone.
    expect(await P.getAccessToken()).toBeTruthy()
    vi.useFakeTimers()
    try {
      const seen = []
      const u1 = P.subscribeOrders(() => seen.push('orders'))
      const u2 = P.subscribeSupport(() => seen.push('messages'))
      await vi.advanceTimersByTimeAsync(0)        // the first poll is the baseline
      await vi.advanceTimersByTimeAsync(10000)    // orders moved
      await vi.advanceTimersByTimeAsync(10000)    // messages moved
      expect(seen).toEqual(['orders', 'messages'])
      expect(calls.filter((c) => c.url.endsWith('/api/changes')).length).toBe(3)
      u1(); u2()
      await vi.advanceTimersByTimeAsync(30000)    // nobody listening: no polling
      expect(calls.filter((c) => c.url.endsWith('/api/changes')).length).toBe(3)
    } finally { vi.useRealTimers() }
  })

  test('activity, notifications and the clarification answer: read and acted on through the API, never invented', async () => {
    const EV = { id: '7', orderId: 'RTS-10049', kind: 'order.hold', type: 'status', action: 'ZT Admin put RTS-10049 on hold', actor: 'ZT Admin', meta: {}, createdAt: '2026-10-28T10:11:12.123456Z' }
    const N = { id: '41', kind: 'message.reply', orderId: 'RTS-10049', target: 'messages', title: 'New message', body: null, createdAt: EV.createdAt, readAt: null, read: false }
    const readReply = { status: 200, body: { updated: 1 } }
    const { P, calls } = await signedIn({
      'GET /api/activity': { status: 200, body: { events: [EV] } },
      'GET /api/orders/RTS-10049/activity': { status: 200, body: { events: [EV] } },
      'GET /api/orders/ZT-2/activity': { status: 404, body: { error: 'not found' } },
      'GET /api/notifications': { status: 200, body: { notifications: [N], unread: 3 } },
      'POST /api/notifications/read': () => readReply,
      'POST /api/notifications/read-all': { status: 200, body: { updated: 2 } },
      'POST /api/orders/RTS-10049/clarification-response': { status: 200, body: { ...ORDER, clarification: 'responded' } },
      'POST /api/orders/ZT-2/clarification-response': { status: 404, body: { error: 'not found' } },
    })
    expect((await P.fetchActivity())[0]).toMatchObject({ id: '7', orderId: 'RTS-10049', kind: 'order.hold', action: EV.action, actor: 'ZT Admin', at: Date.parse(EV.createdAt) })
    expect(new URL(calls.at(-1).url).search).toBe('?limit=100')
    expect((await P.fetchOrderActivity('RTS-10049'))[0].kind).toBe('order.hold')
    expect(await P.fetchOrderActivity('ZT-2')).toBeNull()
    // The database's own sentence about the committed date reads like every other date; other text is left alone.
    const said = 'ZT Admin confirmed RTS-10049, estimated completion 2026-12-28'
    for (const [kind, shown] of [['order.confirmed', 'ZT Admin confirmed RTS-10049, estimated completion 12/28/2026'], ['order.hold', said]]) {
      Object.assign(EV, { kind, action: said })
      expect((await P.fetchActivity())[0]).toMatchObject({ action: shown, time: expect.stringMatching(/^\d\d\/\d\d\/2026 \d{1,2}:11 [AP]M$|^\d\d\/\d\d\/2026 \d{1,2}:41 [AP]M$/) })
    }
    const n = await P.fetchNotifications()
    expect(n.unread).toBe(3); expect(n.notifications[0]).toMatchObject({ id: '41', target: 'messages', read: false })
    expect(await P.markNotificationsRead(['41'])).toBe(1)
    expect(JSON.parse(calls.at(-1).body)).toEqual({ ids: ['41'] })
    expect(await P.markAllNotificationsRead()).toBe(2)
    Object.assign(readReply, { status: 400, body: { error: 'ids must be notification ids' } })
    await expect(P.markNotificationsRead(['x'])).rejects.toThrow('Not marked read: ids must be notification ids.')
    expect((await P.respondClarificationRpc('RTS-10049')).clarification).toBe('responded')
    expect(calls.at(-1).body).toBeUndefined()
    await P.respondClarificationRpc('RTS-10049', 'Parcel 12')
    expect(JSON.parse(calls.at(-1).body)).toEqual({ text: 'Parcel 12' })
    await expect(P.respondClarificationRpc('ZT-2')).rejects.toThrow(/no longer exists or is not visible/)
    const before = calls.length
    await P.logEvent({ orderId: 'RTS-10049', action: 'forged', type: 'status' })
    expect(calls.length).toBe(before)                                                  // the browser never writes the trail
  })

  test('an order change can carry Admin\'s message to the client in the same request (stored together or not at all)', async () => {
    const { P, calls } = await signedIn({ 'PATCH /api/orders/RTS-10049': { status: 200, body: { ...ORDER, updatedAt: '2026-10-28T10:11:13.000000Z' } } })
    expect((await P.saveOrder(ORDER, { clientMessage: 'Your order has resumed.' })).ok).toBe(true)
    expect(JSON.parse(calls.at(-1).body)).toMatchObject({ updatedAt: ORDER.updatedAt, clientMessage: 'Your order has resumed.' })
    await P.saveOrder(ORDER)
    expect('clientMessage' in JSON.parse(calls.at(-1).body)).toBe(false)
  })
})
