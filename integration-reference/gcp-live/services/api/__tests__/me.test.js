// Unit tests for GET /api/me's pieces (ADR 0002, B2): the user mapper that
// mirrors the frontend's mapUser, its fail-closed checks, and the own-profile
// query inside withUserClaims. No Firebase, no database and no Express (the
// route is a thin adapter, exercised over HTTP against PostgreSQL separately),
// so this runs in the root suite like the other pure tests.
import { test } from 'vitest'
import assert from 'node:assert/strict'

// config.js reads these at import; placeholders only -- every call below passes
// a fake pool, so no connection is ever made.
process.env.DB_USER ??= 'unit_test_app'
process.env.DB_PASSWORD ??= 'unit-test-placeholder'
process.env.DB_NAME ??= 'unit_test'
const { toAppUser } = await import('../src/mappers.js')
const { getOwnProfile } = await import('../src/repositories/profiles.js')
const { withUserClaims } = await import('../src/db.js')

const A = '0a0a0a0a-0000-4000-8000-00000000000a'
const B = '0b0b0b0b-0000-4000-8000-00000000000b'
const gateUser = { id: A, role: 'client', email: 'jane.client@example.test' } // what the auth gate set
const row = (over = {}) => ({
  id: A, name: 'Jane Q Client', role: 'client', status: 'active', super_admin: false,
  client_code: 'CL01', can_confirm_payments: false, permissions: [], ...over,
})
const USER_KEYS = 'avatar,canConfirmPayments,clientCode,email,id,name,permissions,role,superAdmin'

function fakePool({ rows = [], failOn = null } = {}) {
  const log = { queries: [], released: [] }
  const client = {
    async query(text, values) {
      log.queries.push({ text, values })
      if (failOn && text.includes(failOn)) throw new Error(`simulated failure at ${failOn}`)
      return { rows }
    },
    release(err) { log.released.push(err === undefined ? 'returned' : 'destroyed') },
  }
  return { log, pool: { async connect() { return client } } }
}

test('toAppUser returns the frontend user shape for a client', () => {
  assert.deepEqual(toAppUser(row(), gateUser), {
    id: A, email: 'jane.client@example.test', role: 'client', name: 'Jane Q Client', avatar: 'JQ',
    superAdmin: false, clientCode: 'CL01', canConfirmPayments: false, permissions: [],
  })
})

test('role, super-admin, billing and permission flags come from the profile row', () => {
  const me = toAppUser(row({ role: 'admin', super_admin: true, client_code: null, can_confirm_payments: true,
    permissions: [{ capability: 'reports.export', effect: 'grant' }] }), gateUser)
  assert.equal(me.role, 'admin')
  assert.equal(me.superAdmin, true)
  assert.equal(me.clientCode, null)
  assert.equal(me.canConfirmPayments, true)
  assert.deepEqual(me.permissions, [{ capability: 'reports.export', effect: 'grant' }])
})

test('defaults follow mapUser: empty name -> email, initials, permissions -> []', () => {
  const me = toAppUser(row({ name: '', client_code: null }), gateUser)
  assert.equal(me.name, 'jane.client@example.test')
  assert.equal(me.avatar, 'J')
  assert.equal(me.clientCode, null)
  for (const permissions of [null, undefined, { not: 'an array' }, 'payments.confirm', 42]) {
    assert.deepEqual(toAppUser(row({ permissions }), gateUser).permissions, [], JSON.stringify(permissions))
  }
  const anonymous = toAppUser(row({ name: '' }), { id: A })
  assert.equal(anonymous.email, null)
  assert.equal(anonymous.name, null)
  assert.equal(anonymous.avatar, '?')
})

test('toAppUser fails closed: missing, inactive, someone else\'s or role-less profile', () => {
  assert.equal(toAppUser(null, gateUser), null)
  assert.equal(toAppUser(row(), null), null)
  for (const status of ['inactive', 'suspended', 'ACTIVE', '', null]) {
    assert.equal(toAppUser(row({ status }), gateUser), null, `status ${status}`)
  }
  assert.equal(toAppUser(row({ id: B }), gateUser), null)
  assert.equal(toAppUser(row({ role: null }), gateUser), null)
})

test('toAppUser never takes identity or privileges from the request user, and leaks no extra fields', () => {
  const forged = { id: A, email: 'jane.client@example.test', role: 'admin', superAdmin: true, super_admin: true,
    canConfirmPayments: true, permissions: ['*'], clientCode: 'CL99' }
  const me = toAppUser(row({ email: 'profile@example.test', firebase_uid: 'fb-a', created_at: 'x' }), forged)
  assert.equal(Object.keys(me).sort().join(), USER_KEYS)
  assert.deepEqual([me.role, me.superAdmin, me.canConfirmPayments, me.clientCode, me.permissions],
    ['client', false, false, 'CL01', []])
  assert.ok(!JSON.stringify(me).includes('fb-a') && !JSON.stringify(me).includes('profile@example.test'))
})

test('getOwnProfile is one parameterized own-row read inside the claims transaction', async () => {
  const { pool, log } = fakePool({ rows: [row()] })
  assert.deepEqual(await withUserClaims(gateUser, (c) => getOwnProfile(c, gateUser.id), pool), row())
  assert.deepEqual(log.queries.map((q) => q.text.split('\n')[0].trim()),
    ['BEGIN', 'SET LOCAL ROLE authenticated', 'SELECT set_config($1, $2, true)',
     'select id, name, role, status, super_admin, client_code, can_confirm_payments, permissions', 'COMMIT'])
  assert.equal(JSON.parse(log.queries[2].values[1]).sub, A)
  const read = log.queries[3]
  assert.match(read.text, /from public\.profiles\s+where id = \$1\s*$/)
  assert.deepEqual(read.values, [A])
  assert.ok(log.queries.every((q) => !/auth\.users|service_role|claim\.role/i.test(q.text)))
  assert.deepEqual(log.released, ['returned'])
})

test('getOwnProfile returns null for no row; a failing read rolls back and rejects', async () => {
  const empty = fakePool({ rows: [] })
  assert.equal(await withUserClaims(gateUser, (c) => getOwnProfile(c, gateUser.id), empty.pool), null)

  const failing = fakePool({ failOn: 'from public.profiles' })
  await assert.rejects(withUserClaims(gateUser, (c) => getOwnProfile(c, gateUser.id), failing.pool), /simulated failure/)
  assert.deepEqual(failing.log.queries.map((q) => q.text).slice(-1), ['ROLLBACK'])
  assert.ok(!failing.log.queries.some((q) => q.text === 'COMMIT'))
  assert.deepEqual(failing.log.released, ['returned'])
})
