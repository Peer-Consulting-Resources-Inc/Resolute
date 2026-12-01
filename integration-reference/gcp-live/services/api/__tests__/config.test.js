// Runtime configuration (src/config.js) and the start-up checks (src/preflight.js,
// checkDatabase, the bucket probe): what a production revision must be given,
// what it refuses, and that a failure names the problem -- never a credential.
import { test } from 'vitest'
import assert from 'node:assert/strict'

// config.js also builds the process config at import; placeholders only.
process.env.DB_USER ??= 'unit_test_app'
process.env.DB_PASSWORD ??= 'unit-test-placeholder'
process.env.DB_NAME ??= 'unit_test'
const { loadConfig, corsOrigin, describeConfig, ConfigError } = await import('../src/config.js')
const { preflight } = await import('../src/preflight.js')
const { checkDatabase } = await import('../src/db.js')
const { gcsStorage } = await import('../src/storage.js')

const PROD = {
  NODE_ENV: 'production', DB_USER: 'resolute_app', DB_PASSWORD: ' zt pw ', DB_NAME: 'resolute_staging',
  DB_INSTANCE_CONNECTION_NAME: 'resolute-509617:us-central1:resolute-staging',
  FIREBASE_PROJECT_ID: 'resolute-509617', DOCUMENTS_BUCKET: 'resolute-509617-staging-documents',
  CORS_ALLOWED_ORIGINS: 'https://resolute-web-staging-abc123-uc.a.run.app',
}
const refused = (env, re) => assert.throws(() => loadConfig(env), (e) => e instanceof ConfigError && re.test(e.message))

test('production: everything named, the Cloud SQL socket, the password untouched', () => {
  const c = loadConfig(PROD)
  assert.equal(c.production, true)
  assert.deepEqual(c.db, { host: '/cloudsql/resolute-509617:us-central1:resolute-staging', port: 5432, user: 'resolute_app',
    password: ' zt pw ', database: 'resolute_staging', max: 10, connectTimeoutMs: 10000 })
  assert.deepEqual([c.firebaseProjectId, c.documentsBucket, c.corsOrigins],
    ['resolute-509617', 'resolute-509617-staging-documents', ['https://resolute-web-staging-abc123-uc.a.run.app']])
  assert.equal(loadConfig({ ...PROD, DB_HOST: '10.20.0.3' }).db.host, '10.20.0.3')
})

test('production: nothing is guessed -- every missing piece is reported at once', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', GOOGLE_CLOUD_PROJECT: 'resolute-509617' }), (e) => {
    for (const s of ['DB_USER', 'DB_PASSWORD', 'DB_NAME', 'DB_INSTANCE_CONNECTION_NAME (or DB_HOST)', 'FIREBASE_PROJECT_ID is not set', 'DOCUMENTS_BUCKET is not set']) {
      assert.ok(e.message.includes(s), `${s} not reported: ${e.message}`)
    }
    return true
  })
})

test('production: the Firebase Auth emulator (unsigned tokens) is refused', () => {
  refused({ ...PROD, FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }, /emulator accepts unsigned tokens/)
})

test('values that would fail later are refused now', () => {
  refused({ ...PROD, DB_INSTANCE_CONNECTION_NAME: 'resolute-staging' }, /PROJECT:REGION:INSTANCE/)
  refused({ ...PROD, FIREBASE_PROJECT_ID: 'Resolute Project' }, /valid project id/)
  refused({ ...PROD, DOCUMENTS_BUCKET: 'gs://bucket' }, /valid bucket name/)
  refused({ ...PROD, DB_POOL_MAX: '0' }, /DB_POOL_MAX must be an integer/)
  refused({ ...PROD, PORT: 'eighty' }, /PORT must be an integer/)
  refused({ ...PROD, DB_CONNECT_TIMEOUT_MS: '5' }, /DB_CONNECT_TIMEOUT_MS/)
})

test('outside production: local defaults stay, as before', () => {
  const c = loadConfig({ DB_USER: 'u', DB_PASSWORD: 'p', DB_NAME: 'd', GOOGLE_CLOUD_PROJECT: 'dev-project-1' })
  assert.deepEqual([c.production, c.db.host, c.firebaseProjectId, c.documentsBucket, c.corsOrigins], [false, '127.0.0.1', 'dev-project-1', null, []])
  assert.equal(loadConfig({ DB_USER: 'u', DB_PASSWORD: 'p', DB_NAME: 'd', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }).production, false)
  refused({ DB_PASSWORD: 'p', DB_NAME: 'd' }, /Missing required env var: DB_USER/)
})

test('CORS entries: the exact Origin a browser sends; https except a loopback dev server', () => {
  for (const ok of ['https://portal.example.com', 'https://x.example.com:8443', 'http://localhost:5173', 'http://127.0.0.1:5199']) assert.equal(corsOrigin(ok), ok)
  for (const bad of ['*', 'null', 'https://portal.example.com/', 'https://Portal.example.com', 'https://portal.example.com/app',
    'http://portal.example.com', 'portal.example.com', 'ftp://portal.example.com']) {
    assert.throws(() => corsOrigin(bad), ConfigError, bad)
  }
  refused({ ...PROD, CORS_ALLOWED_ORIGINS: 'https://a.example.com, https://b.example.com/' }, /"https:\/\/b\.example\.com\/" is not an exact origin/)
  assert.deepEqual(loadConfig({ ...PROD, CORS_ALLOWED_ORIGINS: '' }).corsOrigins, [])
})

test('the start-up log line names locations, never the password', () => {
  const line = describeConfig(loadConfig({ ...PROD, DB_PASSWORD: 'zt-secret-value' }))
  assert.ok(!line.includes('zt-secret-value'))
  assert.match(line, /^production; database resolute_staging as resolute_app via socket \/cloudsql\/resolute-509617:us-central1:resolute-staging/)
})

test('preflight: every failing check is reported; a missing bucket is skipped; a hang times out', async () => {
  const ok = async () => {}
  await preflight({ checkDatabase: ok, storage: { probe: ok }, initFirebase: ok })
  await preflight({ checkDatabase: ok, storage: null, initFirebase: ok })
  await assert.rejects(preflight({
    checkDatabase: async () => { throw new Error('refusing to serve: the database login is privileged') },
    storage: { probe: async () => { throw new Error('the documents bucket does not exist') } },
    initFirebase: ok,
  }), /^Error: database: refusing to serve.*; documents bucket: the documents bucket does not exist$/)
  await assert.rejects(preflight({ checkDatabase: () => new Promise(() => {}), storage: null, initFirebase: ok, timeoutMs: 20 }),
    /database: database: no answer within 0.02s/)
})

test('checkDatabase: an un-bootstrapped database or the wrong login refuses to start', async () => {
  const pool = (row) => ({ query: async () => ({ rows: [row] }) })
  await checkDatabase(pool({ resolver: true, can_resolve: true, orders: true }))
  await assert.rejects(checkDatabase(pool({ resolver: false, can_resolve: false, orders: false })), /has not been bootstrapped/)
  await assert.rejects(checkDatabase(pool({ resolver: true, can_resolve: false, orders: true })), /may not resolve identities/)
})

test('the bucket probe: one listing at most; 404 and 403 say what is wrong', async () => {
  const fake = (err) => () => Promise.resolve({ Storage: class { bucket() { return { getFiles: async (o) => { if (err) throw err; assert.deepEqual(o, { maxResults: 1, autoPaginate: false }); return [[]] } } } } })
  await gcsStorage('b', fake(null)).probe()
  await assert.rejects(gcsStorage('b', fake(Object.assign(new Error('x'), { code: 404 }))).probe(), /does not exist/)
  await assert.rejects(gcsStorage('b', fake(Object.assign(new Error('x'), { code: 403 }))).probe(), /may not use/)
  await assert.rejects(gcsStorage('b', fake(Object.assign(new Error('secret detail'), { code: 'ECONNRESET' }))).probe(), /could not be reached \(ECONNRESET\)$/)
})
