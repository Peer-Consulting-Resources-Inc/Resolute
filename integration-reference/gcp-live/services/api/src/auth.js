// Firebase token verification + identity resolution (the gate in front of the
// data API). Nothing here provisions accounts: a Firebase user without an
// active portal profile is refused (accounts are provisioned by admins, see
// provisioning.js).
import { config } from './config.js'
import { resolveIdentity } from './db.js'

// The Admin SDK loads on first use, so this module loads without it; the
// optional verifier / resolver arguments below exist only for unit tests.
// Shared with the account-management flow (provisioning.js).
let firebaseAuth = null
export async function getFirebaseAuth() {
  if (!firebaseAuth) {
    const [{ initializeApp, getApps }, { getAuth }] = await Promise.all([
      import('firebase-admin/app'),
      import('firebase-admin/auth'),
    ])
    if (!getApps().length) {
      initializeApp(config.firebaseProjectId ? { projectId: config.firebaseProjectId } : {})
    }
    firebaseAuth = getAuth()
  }
  return firebaseAuth
}

// `Authorization: Bearer <id token>`; the token must be a compact JWT (three
// base64url segments) before Firebase is even asked.
const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
const MAX_FIREBASE_UID = 128

// Verify `Authorization: Bearer <firebase id token>`. Returns the decoded token
// ({ uid, email, ... }) or null. checkRevoked=true makes the Admin SDK also
// reject revoked tokens and disabled accounts. Only the Firebase error code is
// logged — never the token or its contents.
export async function verifyBearer(authorization, verifier) {
  const m = BEARER.exec(authorization || '')
  if (!m) return null
  const auth = verifier || await getFirebaseAuth()
  try {
    return await auth.verifyIdToken(m[1], true)
  } catch (err) {
    console.warn('[auth] token rejected:', (err && err.code) || 'unverifiable')
    return null
  }
}

// Map a verified Firebase identity to the portal app user through
// auth.resolve_app_user() (db.js) — no service_role, no RLS bypass. The database
// is the only source of the app identity: id and role come from the profile
// row, and nothing else in the token (custom claims, role or admin flags) is
// consulted. Returns { id, role, email } for an ACTIVE profile; null for an
// unknown Firebase account, a missing profile or any other status. `email` is
// the verified token's, for display only — never used for authorization.
export async function resolveAppUser(decoded, resolve = resolveIdentity) {
  const uid = decoded && decoded.uid
  if (typeof uid !== 'string' || uid.length === 0 || uid.length > MAX_FIREBASE_UID) return null
  const row = await resolve(uid)
  if (!row || row.status !== 'active' || !row.id || !row.role) return null
  return { id: row.id, role: row.role, email: decoded.email || null }
}
