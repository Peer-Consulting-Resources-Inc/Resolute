// Fail-fast runtime config rules -- pure: nothing is read at import (config.js
// builds the service's config from them; the notify job reuses the database
// part). On Cloud Run these come from the service env plus Secret Manager
// (DB_PASSWORD); locally from a .env / the Cloud SQL Auth Proxy.
//
// loadConfig(env) is pure, so the rules unit-test without a process. Every
// problem is reported at once and the process does not start (index.js).
// With NODE_ENV=production (the image sets it) nothing is guessed: the database
// location, the Firebase project and the documents bucket must each be named,
// and the Firebase Auth emulator -- whose unsigned tokens the Admin SDK accepts
// whenever FIREBASE_AUTH_EMULATOR_HOST is set -- is refused outright.

export class ConfigError extends Error {}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

// One CORS allow-list entry: exactly the Origin header a browser sends
// (scheme://host[:port], lower case, no path or trailing slash), https except
// for a loopback dev server. Anything else would never match -- or match too
// much -- so it is refused rather than silently ignored.
export function corsOrigin(raw) {
  let u = null
  try { u = new URL(raw) } catch { /* reported below */ }
  if (!u || raw !== u.origin || !/^https?:$/.test(u.protocol)) {
    throw new ConfigError(`CORS_ALLOWED_ORIGINS entry "${raw}" is not an exact origin such as https://portal.example.com`)
  }
  if (u.protocol === 'http:' && !LOOPBACK.has(u.hostname)) {
    throw new ConfigError(`CORS_ALLOWED_ORIGINS entry "${raw}" must use https (http only for localhost)`)
  }
  return u.origin
}

// PROJECT:REGION:INSTANCE (a domain-scoped project id carries one more colon).
const INSTANCE = /^[a-z0-9][a-z0-9.-]*(:[a-z0-9][a-z0-9.-]*)?:[a-z]+-[a-z]+[0-9]+:[a-z][a-z0-9-]*$/
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/

// Readers over one environment that collect every problem instead of throwing.
export function envReaders(env, problems) {
  const text = (name) => String(env[name] || '').trim() || null
  const required = (name) => {
    const v = name === 'DB_PASSWORD' ? (env[name] || null) : text(name)   // a password is never trimmed
    if (!v) problems.push(`Missing required env var: ${name}`)
    return v
  }
  const int = (name, fallback, min, max) => {
    const raw = text(name)
    if (raw === null) return fallback
    const n = Number(raw)
    if (!Number.isInteger(n) || n < min || n > max) { problems.push(`${name} must be an integer from ${min} to ${max}`); return fallback }
    return n
  }
  return { text, required, int }
}

// The database connection, shared by the service and the notify job.
export function dbSettings(env, problems) {
  const production = env.NODE_ENV === 'production'
  const { text, required, int } = envReaders(env, problems)
  // Cloud Run + the Cloud SQL connection mount a unix socket at
  // /cloudsql/<INSTANCE_CONNECTION_NAME>. Locally, point DB_HOST at the Auth
  // Proxy (127.0.0.1) or a socket directory; node-postgres treats a socket
  // directory `host` correctly.
  const instance = text('DB_INSTANCE_CONNECTION_NAME')
  if (instance && !INSTANCE.test(instance)) problems.push('DB_INSTANCE_CONNECTION_NAME must be PROJECT:REGION:INSTANCE')
  let host = text('DB_HOST') || (instance ? `/cloudsql/${instance}` : null)
  if (!host) {
    if (production) problems.push('DB_INSTANCE_CONNECTION_NAME (or DB_HOST) is not set')
    host = '127.0.0.1'
  }
  return {
    host,
    port: int('DB_PORT', 5432, 1, 65535),
    user: required('DB_USER'),         // the non-superuser app login (resolute_app)
    password: required('DB_PASSWORD'), // from Secret Manager; never baked into the image
    database: required('DB_NAME'),
    max: int('DB_POOL_MAX', 10, 1, 100),
    // A connection that cannot be made fails the request instead of hanging it.
    connectTimeoutMs: int('DB_CONNECT_TIMEOUT_MS', 10000, 1000, 120000),
  }
}

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production'
  const problems = []
  const { text, int } = envReaders(env, problems)
  const db = dbSettings(env, problems)

  // Verified against this project's Firebase tokens. Outside production the
  // project may come from the environment; in production it is named.
  const firebaseProjectId = text('FIREBASE_PROJECT_ID') || (production ? null : text('GOOGLE_CLOUD_PROJECT'))
  if (production && !firebaseProjectId) problems.push('FIREBASE_PROJECT_ID is not set')
  if (firebaseProjectId && !PROJECT_ID.test(firebaseProjectId)) problems.push('FIREBASE_PROJECT_ID is not a valid project id')
  if (production && text('FIREBASE_AUTH_EMULATOR_HOST')) {
    problems.push('FIREBASE_AUTH_EMULATOR_HOST is set: the Firebase Auth emulator accepts unsigned tokens and is never allowed in production')
  }

  // The PRIVATE Cloud Storage bucket for order documents, reached with
  // Application Default Credentials. Outside production an unset bucket makes
  // the document routes answer 503 (there is no local or in-memory fallback);
  // in production it is required.
  const documentsBucket = text('DOCUMENTS_BUCKET')
  if (production && !documentsBucket) problems.push('DOCUMENTS_BUCKET is not set')
  if (documentsBucket && !BUCKET.test(documentsBucket)) problems.push('DOCUMENTS_BUCKET is not a valid bucket name')

  // Browser origins allowed to call the API cross-origin (exact match,
  // comma-separated), e.g. the Vite dev server http://localhost:5173. Unset =
  // no cross-origin access at all (a same-origin deployment).
  const corsOrigins = []
  for (const raw of String(env.CORS_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    try { corsOrigins.push(corsOrigin(raw)) } catch (err) { problems.push(err.message) }
  }

  const config = {
    production,
    port: int('PORT', 8080, 1, 65535),
    db,
    firebaseProjectId,
    corsOrigins,
    documentsBucket,
  }
  if (problems.length) throw new ConfigError(problems.join('; '))
  return config
}

// What the service runs with, for its start-up log line: names and locations
// only -- never the password.
export function describeConfig(c) {
  const where = c.db.host.startsWith('/') ? `socket ${c.db.host}` : `${c.db.host}:${c.db.port}`
  return `${c.production ? 'production' : 'non-production'}; database ${c.db.database} as ${c.db.user} via ${where}`
    + ` (pool ${c.db.max}); Firebase project ${c.firebaseProjectId || '(from the environment)'}`
    + `; documents bucket ${c.documentsBucket || '(none: document routes answer 503)'}`
    + `; CORS ${c.corsOrigins.length ? c.corsOrigins.join(', ') : '(none: same-origin only)'}`
}

