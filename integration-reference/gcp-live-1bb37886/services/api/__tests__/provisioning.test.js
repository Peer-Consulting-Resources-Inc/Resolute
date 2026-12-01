// Unit tests for the account-management flow (provisioning.js): the order of
// the Firebase and database steps, ownership-proven adoption and cleanup, the
// fail-closed outcomes of every partial failure, and the error mapping. Fakes
// stand in for Firebase and PostgreSQL (the real database functions and the
// HTTP API are exercised against PostgreSQL separately), so this runs in the
// root suite without express, pg or firebase-admin.
import { test } from 'vitest'
import assert from 'node:assert/strict'

process.env.DB_USER ??= 'unit_test_app'
process.env.DB_PASSWORD ??= 'unit-test-placeholder'
process.env.DB_NAME ??= 'unit_test'
const P = await import('../src/provisioning.js')
const { toAdminUser } = await import('../src/mappers.js')

const ADMIN = { id: 'c3c3c3c3-0000-4000-8000-000000000003', role: 'admin', email: 'zt-s@example.test' }
const NEW_ID = 'e0e0e0e0-0000-4000-8000-0000000000e0'
const pgError = (code, message) => Object.assign(new Error(message), { code })
const fbError = (code) => Object.assign(new Error('firebase'), { code })
const MARK = { [P.PROVISIONING_CLAIM]: 1 }

// In-memory Firebase Admin: users by uid, call log, injectable failures.
function fakeFirebase(seed = []) {
  const users = new Map(seed.map((u) => [u.uid, { metadata: { lastSignInTime: null }, ...u }]))
  const calls = []
  const fail = {}
  let n = 0
  const check = (op) => { calls.push(op); if (fail[op]) throw fbError(fail[op]) }
  return {
    users, calls, fail,
    async createUser(p) {
      check('createUser')
      this.lastCreate = p
      if ([...users.values()].some((u) => u.email === p.email)) throw fbError('auth/email-already-exists')
      const u = { uid: `fbuid${++n}`, email: p.email, disabled: p.disabled, metadata: { lastSignInTime: null } }
      users.set(u.uid, u)
      return structuredClone(u)
    },
    async setCustomUserClaims(uid, claims) { check('setCustomUserClaims'); users.get(uid).customClaims = claims ?? undefined },
    async getUser(uid) {
      check('getUser')
      if (!users.has(uid)) throw fbError('auth/user-not-found')
      return structuredClone(users.get(uid))
    },
    async getUserByEmail(email) {
      check('getUserByEmail')
      const u = [...users.values()].find((x) => x.email === email)
      if (!u) throw fbError('auth/user-not-found')
      return structuredClone(u)
    },
    async updateUser(uid, props) { check('updateUser'); if (!users.has(uid)) throw fbError('auth/user-not-found'); Object.assign(users.get(uid), props) },
    async deleteUser(uid) { check('deleteUser'); users.delete(uid) },
    async revokeRefreshTokens(uid) { check('revokeRefreshTokens'); if (!users.has(uid)) throw fbError('auth/user-not-found'); users.get(uid).revoked = true },
    async getUsers(ids) {
      check('getUsers')
      return { users: ids.map((i) => users.get(i.uid)).filter(Boolean).map((u) => structuredClone(u)), notFound: ids.filter((i) => !users.has(i.uid)) }
    },
  }
}

// Claims-scoped database stand-in: answers the repository's statements and
// records them; `mapped` is what auth.resolve_app_user would find.
function fakeDb({ preflight, provision, activate, admin = { role: 'admin', status: 'active', super_admin: false }, rows = [],
  update, status, target } = {}) {
  const mapped = new Map()
  const log = []
  const client = {
    async query(text, values = []) {
      log.push(text.split('\n')[0].trim())
      if (/SAVEPOINT/.test(text)) return { rows: [] }
      if (text.includes('auth.provision_app_user')) {
        const uid = values[0]
        if (uid.startsWith('preflight-')) { if (preflight) throw preflight; return { rows: [{ id: 'x' }] } }
        if (provision) { const e = provision; if (typeof e === 'function') return e(uid, mapped); throw e }
        mapped.set(uid, { id: NEW_ID, role: values[2], status: 'pending' })
        return { rows: [{ id: NEW_ID }] }
      }
      if (text.includes('auth.activate_app_user')) {
        if (activate instanceof Error) throw activate
        return { rows: [activate] }
      }
      if (text.includes('auth.admin_account_uids')) return { rows: rows.map((r) => ({ id: r.id, firebase_uid: r.firebase_uid })) }
      if (text.includes('auth.update_app_user')) {
        log.push(JSON.stringify(values))
        if (update instanceof Error) throw update
        return { rows: [{}] }
      }
      if (text.includes('auth.set_app_user_status')) {
        const s = typeof status === 'function' ? status(values, log) : status
        if (s instanceof Error) throw s
        return { rows: [s] }
      }
      if (text.includes('from public.profiles where id = $1')) return { rows: target === undefined ? [] : [target] }
      if (text.includes('from public.profiles') && text.includes('where id = $1')) return { rows: admin ? [admin] : [] }
      if (text.includes('from public.profiles')) return { rows }
      throw new Error(`unexpected query: ${text}`)
    },
  }
  return {
    log, mapped,
    withUserClaims: async (user, fn) => { assert.equal(user, ADMIN); return fn(client) },
    resolveIdentity: async (uid) => mapped.get(uid) || null,
  }
}
const deps = (db, fb) => ({ withUserClaims: db.withUserClaims, resolveIdentity: db.resolveIdentity, getAuth: async () => fb })
const REQ = { email: ' New.User@Example.TEST ', name: 'New User', role: 'user' }

test('create: database dry run first, then a disabled, marked Firebase account, then the pending profile', async () => {
  const db = fakeDb(); const fb = fakeFirebase()
  const out = await P.createAccount(ADMIN, REQ, deps(db, fb))
  assert.deepEqual(out, { id: NEW_ID, status: 'pending' })
  assert.deepEqual(fb.lastCreate, { email: 'new.user@example.test', disabled: true, emailVerified: false })
  assert.deepEqual(fb.calls, ['createUser', 'setCustomUserClaims'])
  const [rec] = fb.users.values()
  assert.equal(rec.disabled, true)
  assert.deepEqual(rec.customClaims, MARK)
  assert.equal(db.mapped.get(rec.uid).id, NEW_ID)
  assert.ok(db.log.indexOf('SAVEPOINT provision_preflight') < db.log.lastIndexOf('select auth.provision_app_user($1, $2, $3, $4, $5, $6, $7, $8::jsonb) as id'))
  assert.ok(!JSON.stringify(out).includes(rec.uid))
})

test('create: a database refusal in the dry run stops before Firebase', async () => {
  const db = fakeDb({ preflight: pgError('42501', 'provision_app_user: only a super admin may provision an admin account') })
  const fb = fakeFirebase()
  await assert.rejects(P.createAccount(ADMIN, { ...REQ, role: 'admin' }, deps(db, fb)),
    (e) => e instanceof P.AccountError && e.status === 403 && e.message === 'only a super admin may provision an admin account')
  assert.deepEqual(fb.calls, [])
})

test('create: unexpected fields or wrong types are refused before any call', async () => {
  for (const body of [null, [], 'x', { ...REQ, firebaseUid: 'attacker' }, { ...REQ, id: NEW_ID }, { ...REQ, status: 'active' },
    { ...REQ, superAdmin: 'true' }, { ...REQ, permissions: {} }, { ...REQ, email: 7 }, { ...REQ, clientCode: 1 }]) {
    const db = fakeDb(); const fb = fakeFirebase()
    await assert.rejects(P.createAccount(ADMIN, body, deps(db, fb)), (e) => e.status === 400, JSON.stringify(body))
    assert.deepEqual([db.log, fb.calls], [[], []])
  }
})

test('create: a Firebase failure before the account exists creates nothing', async () => {
  const db = fakeDb(); const fb = fakeFirebase(); fb.fail.createUser = 'auth/internal-error'
  await assert.rejects(P.createAccount(ADMIN, REQ, deps(db, fb)), (e) => e.status === 502 && /nothing was created/.test(e.message))
  assert.equal(fb.users.size, 0)
  assert.equal(db.mapped.size, 0)
})

test('create: if marking fails, the account just created is deleted -- or left disabled if that fails too', async () => {
  let db = fakeDb(); let fb = fakeFirebase(); fb.fail.setCustomUserClaims = 'auth/internal-error'
  await assert.rejects(P.createAccount(ADMIN, REQ, deps(db, fb)), (e) => e.status === 502 && /nothing was created/.test(e.message))
  assert.equal(fb.users.size, 0)
  db = fakeDb(); fb = fakeFirebase(); fb.fail.setCustomUserClaims = 'auth/internal-error'; fb.fail.deleteUser = 'auth/internal-error'
  await assert.rejects(P.createAccount(ADMIN, REQ, deps(db, fb)), (e) => e.status === 502 && /remains for reconciliation/.test(e.message))
  assert.equal([...fb.users.values()][0].disabled, true)
  assert.equal(db.mapped.size, 0)
})

test('create: rights revoked mid-request -> refused, and the account this request created is deleted', async () => {
  const db = fakeDb({ provision: pgError('42501', 'provision_app_user: the caller is not an active administrator') })
  const fb = fakeFirebase()
  await assert.rejects(P.createAccount(ADMIN, REQ, deps(db, fb)), (e) => e.status === 403 && e.message === 'the caller is not an active administrator')
  assert.equal(fb.users.size, 0)
  assert.ok(fb.calls.includes('deleteUser'))
})

test('create: a duplicate that maps the account first is never deleted', async () => {
  const db = fakeDb({ provision: (uid, mapped) => { mapped.set(uid, { id: 'other', status: 'pending' }); throw pgError('23505', 'provision_app_user: the firebase uid is already mapped') } })
  const fb = fakeFirebase()
  await assert.rejects(P.createAccount(ADMIN, REQ, deps(db, fb)), (e) => e.status === 409)
  assert.equal(fb.users.size, 1)
  assert.ok(!fb.calls.includes('deleteUser'))
})

test('create: unknown database outcome -- success if the mapping exists, else cleanup and 503', async () => {
  let db = fakeDb({ provision: (uid, mapped) => { mapped.set(uid, { id: NEW_ID, status: 'pending' }); throw new Error('connection terminated') } })
  let fb = fakeFirebase()
  assert.deepEqual(await P.createAccount(ADMIN, REQ, deps(db, fb)), { id: NEW_ID, status: 'pending' })
  assert.equal(fb.users.size, 1)
  db = fakeDb({ provision: new Error('connection terminated') }); fb = fakeFirebase()
  await assert.rejects(P.createAccount(ADMIN, REQ, deps(db, fb)), (e) => e.status === 503 && /safe to retry/.test(e.message))
  assert.equal(fb.users.size, 0)
})

test('create: a retry adopts only its own interrupted account -- disabled, marked, never used, unmapped', async () => {
  const mine = { uid: 'fbmine', email: 'new.user@example.test', disabled: true, customClaims: MARK }
  const db = fakeDb(); const fb = fakeFirebase([mine])
  assert.deepEqual(await P.createAccount(ADMIN, REQ, deps(db, fb)), { id: NEW_ID, status: 'pending' })
  assert.equal(db.mapped.get('fbmine').id, NEW_ID)
  assert.equal(fb.users.size, 1)

  // ...and if the database then refuses, the adopted account is kept (not created here)
  const db2 = fakeDb({ provision: pgError('42501', 'provision_app_user: the caller is not an active administrator') })
  const fb2 = fakeFirebase([{ ...mine }])
  await assert.rejects(P.createAccount(ADMIN, REQ, deps(db2, fb2)), (e) => e.status === 403)
  assert.ok(fb2.users.has('fbmine') && !fb2.calls.includes('deleteUser'))
})

test('create: someone else\'s account with that email is never adopted, changed or deleted', async () => {
  const base = { uid: 'fbtheirs', email: 'new.user@example.test', disabled: true, customClaims: MARK }
  for (const [label, rec, mappedTo] of [
    ['enabled', { ...base, disabled: false }],
    ['signed in', { ...base, metadata: { lastSignInTime: 'Mon, 26 Oct 2026 10:00:00 GMT' } }],
    ['unmarked', { ...base, customClaims: undefined }],
    ['other claims only', { ...base, customClaims: { admin: true } }],
    ['already mapped', base, { id: 'someone', status: 'active' }],
  ]) {
    const db = fakeDb(); const fb = fakeFirebase([rec])
    if (mappedTo) db.mapped.set('fbtheirs', mappedTo)
    const before = JSON.stringify([...fb.users.values()])
    await assert.rejects(P.createAccount(ADMIN, REQ, deps(db, fb)), (e) => e.status === 409, label)
    assert.equal(JSON.stringify([...fb.users.values()]), before, label)
    assert.ok(fb.calls.every((c) => !['updateUser', 'deleteUser', 'setCustomUserClaims'].includes(c)), label)
  }
})

test('activate: database first, then enable the Firebase account and drop only the marker', async () => {
  const db = fakeDb({ activate: { firebase_uid: 'fbp', email: 'p@example.test', activated: true } })
  const fb = fakeFirebase([{ uid: 'fbp', email: 'p@example.test', disabled: true, customClaims: { ...MARK, tenant: 'x' } }])
  assert.deepEqual(await P.activateAccount(ADMIN, NEW_ID, deps(db, fb)), { id: NEW_ID, status: 'active' })
  assert.equal(fb.users.get('fbp').disabled, false)
  assert.deepEqual(fb.users.get('fbp').customClaims, { tenant: 'x' })
  assert.deepEqual(fb.calls, ['getUser', 'updateUser', 'setCustomUserClaims'])
})

test('activate: a database refusal touches nothing in Firebase; bad ids never reach the database', async () => {
  const db = fakeDb({ activate: pgError('42501', 'activate_app_user: only a super admin may activate this account') })
  const fb = fakeFirebase()
  await assert.rejects(P.activateAccount(ADMIN, NEW_ID, deps(db, fb)), (e) => e.status === 403 && e.message === 'only a super admin may activate this account')
  assert.deepEqual(fb.calls, [])
  for (const id of ['', 'not-a-uuid', `${NEW_ID}x`, null]) {
    const db2 = fakeDb()
    await assert.rejects(P.activateAccount(ADMIN, id, deps(db2, fb)), (e) => e.status === 400)
    assert.deepEqual(db2.log, [])
  }
})

test('activate: a mismatched or missing Firebase account is never enabled; a failed enable is safe to retry', async () => {
  let db = fakeDb({ activate: { firebase_uid: 'fbp', email: 'p@example.test', activated: true } })
  let fb = fakeFirebase([{ uid: 'fbp', email: 'someone.else@example.test', disabled: true }])
  await assert.rejects(P.activateAccount(ADMIN, NEW_ID, deps(db, fb)), (e) => e.status === 409 && /not enabled/.test(e.message))
  assert.equal(fb.users.get('fbp').disabled, true)

  fb = fakeFirebase()
  await assert.rejects(P.activateAccount(ADMIN, NEW_ID, deps(db, fb)), (e) => e.status === 409 && /missing/.test(e.message))

  fb = fakeFirebase([{ uid: 'fbp', email: 'p@example.test', disabled: true, customClaims: MARK }]); fb.fail.updateUser = 'auth/internal-error'
  await assert.rejects(P.activateAccount(ADMIN, NEW_ID, deps(db, fb)), (e) => e.status === 502 && /safe to retry/.test(e.message))
  assert.equal(fb.users.get('fbp').disabled, true)
  delete fb.fail.updateUser
  db = fakeDb({ activate: { firebase_uid: 'fbp', email: 'p@example.test', activated: false } })   // already active in the database
  assert.deepEqual(await P.activateAccount(ADMIN, NEW_ID, deps(db, fb)), { id: NEW_ID, status: 'active' })
  assert.equal(fb.users.get('fbp').disabled, false)
})

test('list: active admins only; entries carry no Firebase UID, only each sign-in state', async () => {
  const row = { id: NEW_ID, name: 'N', email: 'n@example.test', role: 'user', client_code: null, super_admin: false,
    can_confirm_payments: false, permissions: null, status: 'pending', created_at: '2026-10-27', firebase_uid: 'fbx',
    updated_at: '2026-10-28T10:00:00.123456Z' }
  const other = { ...row, id: 'f0f0f0f0-0000-4000-8000-0000000000f0', email: 'o@example.test', firebase_uid: 'fbo', status: 'active' }
  const fb = fakeFirebase([{ uid: 'fbx', email: 'n@example.test', disabled: true }])
  const users = await P.listAccounts(ADMIN, deps(fakeDb({ rows: [row, other] }), fb))
  assert.deepEqual(users, [{ ...toAdminUser(row), signIn: 'disabled' }, { ...toAdminUser(other), signIn: 'missing' }])
  assert.deepEqual(Object.keys(users[0]).sort(), ['active', 'canConfirmPayments', 'clientCode', 'created', 'email', 'id', 'name', 'permissions', 'role', 'signIn', 'status', 'superAdmin', 'updatedAt'])
  assert.ok(!JSON.stringify(users).includes('fbx'))
  assert.deepEqual([users[0].permissions, users[0].active, users[0].updatedAt], [[], false, '2026-10-28T10:00:00.123456Z'])
  fb.fail.getUsers = 'auth/internal-error'                     // Firebase down: the list still loads, states unknown
  assert.deepEqual((await P.listAccounts(ADMIN, deps(fakeDb({ rows: [row] }), fb))).map((u) => u.signIn), ['unknown'])
  for (const admin of [null, { role: 'user', status: 'active' }, { role: 'admin', status: 'inactive' }, { role: 'admin', status: 'pending' }]) {
    await assert.rejects(P.listAccounts(ADMIN, deps(fakeDb({ admin, rows: [row] }), fakeFirebase())), (e) => e.status === 403)
  }
})

test('errors: only the account functions\' own reasons reach the client', () => {
  assert.deepEqual([P.toAccountError(pgError('23505', 'provision_app_user: the email already belongs to an account'))]
    .map((e) => [e.status, e.message]), [[409, 'the email already belongs to an account']])
  assert.deepEqual([P.toAccountError(pgError('42501', 'permission denied for table profiles'))].map((e) => [e.status, e.message]), [[403, 'forbidden']])
  assert.deepEqual([P.toAccountError(pgError('23505', 'duplicate key value violates unique constraint "users_firebase_uid_key"'))]
    .map((e) => [e.status, e.message]), [[409, 'conflict']])
  assert.equal(P.toAccountError(pgError('08006', 'connection failure')), null)
  assert.equal(P.toAccountError(new Error('boom')), null)
})

test('ownership proof: marker (or created here), disabled, never signed in', () => {
  const ok = { disabled: true, customClaims: MARK, metadata: { lastSignInTime: null } }
  assert.equal(P.provablyOurs(ok), true)
  assert.equal(P.provablyOurs({ ...ok, customClaims: undefined }), false)
  assert.equal(P.provablyOurs({ ...ok, customClaims: undefined }, true), true)
  assert.equal(P.provablyOurs({ ...ok, disabled: false }, true), false)
  assert.equal(P.provablyOurs({ ...ok, metadata: { lastSignInTime: 'x' } }, true), false)
  assert.equal(P.provablyOurs(null, true), false)
})

// ── Edit, deactivate, reactivate ─────────────────────────────────────────────
const V = '2026-10-28T10:00:00.123456Z'
const STORED = { id: NEW_ID, name: 'Pat', email: 'p@example.test', role: 'client', client_code: 'ZT01', super_admin: false,
  can_confirm_payments: false, permissions: [], status: 'active', created_at: 'c', updated_at: V }

test('edit: the database decides on the stored account filled in with what the request sets; never Firebase', async () => {
  const db = fakeDb({ target: STORED }); const fb = fakeFirebase()
  const out = await P.updateAccount(ADMIN, NEW_ID, { updatedAt: V, name: 'Pat Q' }, deps(db, fb))
  assert.deepEqual(out, toAdminUser(STORED))
  assert.deepEqual(JSON.parse(db.log.find((l) => l.startsWith('['))), [NEW_ID, V, 'Pat Q', 'client', 'ZT01', false, false, '[]'])
  assert.deepEqual(fb.calls, [])
  // role change: a client code only for a client, admin flags only for an admin
  const db2 = fakeDb({ target: STORED })
  await P.updateAccount(ADMIN, NEW_ID, { updatedAt: V, role: 'user', superAdmin: true }, deps(db2, fb))
  assert.deepEqual(JSON.parse(db2.log.find((l) => l.startsWith('['))).slice(3, 7), ['user', null, false, false])
  assert.deepEqual(P.editedAccount({ ...STORED, role: 'admin', super_admin: true, client_code: null }, { role: 'admin', canConfirmPayments: true }),
    { name: 'Pat', role: 'admin', clientCode: null, superAdmin: true, canConfirmPayments: true, permissions: [] })
})

test('edit: refusals, stale versions and malformed requests; nothing reaches Firebase', async () => {
  const fb = fakeFirebase()
  for (const [err, status, msg] of [
    [pgError('42501', 'update_app_user: only a super admin may change an admin account, super admin or elevated capabilities'), 403, /only a super admin/],
    [pgError('42501', 'update_app_user: you cannot change your own role, client code, access or permissions'), 403, /your own/],
    [pgError('40001', 'update_app_user: the account changed since it was read'), 409, /changed since you opened it/],
    [pgError('22023', 'update_app_user: unknown client code'), 400, /unknown client code/]]) {
    await assert.rejects(P.updateAccount(ADMIN, NEW_ID, { updatedAt: V, role: 'admin' }, deps(fakeDb({ target: STORED, update: err }), fb)),
      (e) => e instanceof P.AccountError && e.status === status && msg.test(e.message))
  }
  await assert.rejects(P.updateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(fakeDb({}), fb)), (e) => e.status === 404)
  for (const body of [null, [], { name: 'x' }, { updatedAt: 'yesterday' }, { updatedAt: V, email: 'x@y.z' }, { updatedAt: V, status: 'active' },
    { updatedAt: V, firebaseUid: 'x' }, { updatedAt: V, superAdmin: 'true' }, { updatedAt: V, permissions: {} }, { updatedAt: V, id: NEW_ID }]) {
    const db = fakeDb({ target: STORED })
    await assert.rejects(P.updateAccount(ADMIN, NEW_ID, body, deps(db, fb)), (e) => e.status === 400, JSON.stringify(body))
    assert.deepEqual(db.log, [])
  }
  await assert.rejects(P.updateAccount(ADMIN, 'not-a-uuid', { updatedAt: V }, deps(fakeDb({ target: STORED }), fb)), (e) => e.status === 400)
  for (const admin of [null, { role: 'user', status: 'active' }, { role: 'admin', status: 'inactive' }]) {
    await assert.rejects(P.updateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(fakeDb({ admin, target: STORED }), fb)), (e) => e.status === 403)
  }
  assert.deepEqual(fb.calls, [])
})

const IDENT = { firebase_uid: 'fbp', email: 'p@example.test', status: 'inactive', changed: true }

test('deactivate: the database first; then sessions revoked and sign-in disabled; a Firebase failure stays locked out', async () => {
  let fb = fakeFirebase([{ uid: 'fbp', email: 'p@example.test', disabled: false }])
  let db = fakeDb({ status: IDENT })
  assert.deepEqual(await P.deactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(db, fb)), { id: NEW_ID, status: 'inactive', signIn: 'disabled' })
  assert.deepEqual(fb.calls, ['revokeRefreshTokens', 'updateUser'])
  assert.deepEqual([fb.users.get('fbp').disabled, fb.users.get('fbp').revoked], [true, true])
  // Firebase fails after the database step: 502, the database already refuses the account
  fb = fakeFirebase([{ uid: 'fbp', email: 'p@example.test', disabled: false }]); fb.fail.updateUser = 'auth/internal-error'
  await assert.rejects(P.deactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(fakeDb({ status: IDENT }), fb)),
    (e) => e.status === 502 && /can no longer use the portal/.test(e.message) && /Finish deactivation/.test(e.message))
  // the retry (already inactive: a no-op in the database) finishes it
  delete fb.fail.updateUser
  assert.deepEqual(await P.deactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(fakeDb({ status: { ...IDENT, changed: false } }), fb)).then((r) => r.signIn), 'disabled')
  // no sign-in account at all: nothing to disable
  assert.deepEqual((await P.deactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(fakeDb({ status: IDENT }), fakeFirebase()))).signIn, 'missing')
  // a database refusal touches nothing in Firebase
  fb = fakeFirebase([{ uid: 'fbp', email: 'p@example.test', disabled: false }])
  await assert.rejects(P.deactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(fakeDb({ status: pgError('42501', 'set_app_user_status: you cannot change the status of your own account') }), fb)),
    (e) => e.status === 403 && /your own account/.test(e.message))
  assert.deepEqual(fb.calls, [])
  await assert.rejects(P.deactivateAccount(ADMIN, NEW_ID, {}, deps(fakeDb({ status: IDENT }), fb)), (e) => e.status === 400)
})

test('reactivate: dry run, the sign-in account proven to be this profile\'s and enabled, portal access last', async () => {
  const preview = (active) => (values, log) => { log.push(`status:${values[1]}`); return { ...IDENT, status: active ? 'active' : 'inactive' } }
  let fb = fakeFirebase([{ uid: 'fbp', email: 'P@Example.test', disabled: true }])
  let db = fakeDb({ status: preview(true) })
  assert.deepEqual(await P.reactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(db, fb)), { id: NEW_ID, status: 'active', signIn: 'enabled' })
  assert.deepEqual(fb.calls, ['getUser', 'updateUser'])
  assert.equal(fb.users.get('fbp').disabled, false)
  const order = db.log.filter((l) => /SAVEPOINT|^status:/.test(l))
  assert.deepEqual(order, ['SAVEPOINT status_preflight', 'status:true', 'ROLLBACK TO SAVEPOINT status_preflight', 'status:true'])
  // a different person's account, or none, is never enabled
  for (const seed of [[{ uid: 'fbp', email: 'someone@else.test', disabled: true }], []]) {
    fb = fakeFirebase(seed)
    await assert.rejects(P.reactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(fakeDb({ status: preview(true) }), fb)), (e) => e.status === 409)
    assert.ok(!fb.calls.includes('updateUser'))
  }
  // enabling fails: nothing changed anywhere
  fb = fakeFirebase([{ uid: 'fbp', email: 'p@example.test', disabled: true }]); fb.fail.updateUser = 'auth/internal-error'
  db = fakeDb({ status: preview(true) })
  await assert.rejects(P.reactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(db, fb)), (e) => e.status === 502 && /nothing was changed/.test(e.message))
  assert.equal(db.log.filter((l) => /^status:/.test(l)).length, 1)                 // the dry run only
  // the database refuses the real step (changed meanwhile): sign-in is disabled again
  fb = fakeFirebase([{ uid: 'fbp', email: 'p@example.test', disabled: true }])
  let n = 0
  db = fakeDb({ status: () => (++n === 1 ? { ...IDENT } : pgError('40001', 'set_app_user_status: the account changed since it was read')) })
  await assert.rejects(P.reactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(db, fb)), (e) => e.status === 409)
  assert.deepEqual([fb.calls, fb.users.get('fbp').disabled], [['getUser', 'updateUser', 'updateUser'], true])
  // a database refusal in the dry run touches nothing in Firebase
  fb = fakeFirebase([{ uid: 'fbp', email: 'p@example.test', disabled: true }])
  await assert.rejects(P.reactivateAccount(ADMIN, NEW_ID, { updatedAt: V }, deps(fakeDb({ status: pgError('55000', 'set_app_user_status: a pending account is activated, not reactivated') }), fb)),
    (e) => e.status === 409 && /pending account/.test(e.message))
  assert.deepEqual(fb.calls, [])
})
