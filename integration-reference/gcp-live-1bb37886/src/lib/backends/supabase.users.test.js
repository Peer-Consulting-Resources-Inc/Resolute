// The Admin Users calls moved behind the backend seam must send exactly what the
// screen sent before (api/admin/users.js action protocol, bearer token, JSON).
import { test, expect, vi, beforeEach } from 'vitest'

vi.mock('../supabase', () => ({
  isSupabaseConfigured: true,
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'sb-access-token' } } }) } },
}))
const P = await import('./supabase.js')

let calls
beforeEach(() => {
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push([url, init])
    return new Response(JSON.stringify(init.method === 'GET' ? { users: [{ id: 'u1', active: true }] } : { ok: true, inviteLink: 'link' }), { status: 200 })
  }))
})

// What AdminDashboard's usersApi() sent before the move.
const legacy = (method, body) => ['/api/admin/users', {
  method,
  headers: { 'content-type': 'application/json', authorization: 'Bearer sb-access-token' },
  body: method === 'POST' ? JSON.stringify(body) : undefined,
}]

test('identical requests for every admin user action', async () => {
  const base = { name: 'N', role: 'admin', clientCode: '', permissions: [], superAdmin: true, canConfirmPayments: false }
  expect(await P.listUsers()).toEqual([{ id: 'u1', active: true }])
  expect(await P.createUser({ email: 'n@example.test', ...base })).toEqual({ ok: true, inviteLink: 'link' })
  await P.updateUser({ id: 'u1', ...base })
  await P.setUserActive('u1', false)
  await P.resetUserPassword('n@example.test')
  await P.removeUser('u1')
  expect(calls).toEqual([
    legacy('GET'),
    legacy('POST', { action: 'create', email: 'n@example.test', ...base }),
    legacy('POST', { action: 'update', id: 'u1', ...base }),
    legacy('POST', { action: 'setActive', id: 'u1', active: false }),
    legacy('POST', { action: 'resetPassword', email: 'n@example.test' }),
    legacy('POST', { action: 'remove', id: 'u1' }),
  ])
})

test('errors surface the endpoint message as before', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })))
  await expect(P.listUsers()).rejects.toThrow('Forbidden')
  vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
  await expect(P.removeUser('u1')).rejects.toThrow('Request failed (HTTP 500)')
})

test('provider identity: auth follows the Supabase config; every existing action stays available', () => {
  expect([P.backendName, P.isAuthConfigured, P.authConfigError, P.passwordResetAvailable]).toEqual(['supabase', true, null, false])
  expect(P.userAdmin).toEqual({ live: true, activate: false, edit: true, setActive: true, resetPassword: true, remove: true,
    sendPasswordEmail: false, inviteLinks: true, adminRequiresSuper: false, billingRequiresBillingOwner: false,
    signInState: false, selfEditNameOnly: false })   // GCP-only refinements, off here: the Supabase screen is unchanged
})
