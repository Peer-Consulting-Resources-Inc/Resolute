// Company profile and client contact request rules. Pure and dependency-free
// (unit-tested without a database). The database is the authority -- RLS on
// whose rows, the section 14 guards on the values -- these rules only reject
// malformed requests and fields nobody may set (author, company of an existing
// contact, times) before they reach SQL.

export class CompanyInputError extends Error {
  constructor(status, message) { super(message); this.status = status }
}
const bad = (message) => new CompanyInputError(400, message)
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

export const CLIENT_CODE = /^[A-Z0-9][A-Z0-9_-]{0,39}$/
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/
const SERVER_SET = ['id', 'clientCode', 'createdBy', 'createdAt', 'updatedBy', 'archivedAt', 'archived']

export function clientCode(raw) {
  if (typeof raw !== 'string' || !CLIENT_CODE.test(raw)) throw bad('invalid client code')
  return raw
}
export function contactId(raw) {
  if (typeof raw !== 'string' || !UUID.test(raw)) throw bad('invalid contact id')
  return raw.toLowerCase()
}

function text(v, name, max) {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') throw bad(`${name} must be text`)
  const t = v.trim()
  if (t.length > max) throw bad(`${name} is too long`)
  return t || null
}
function baseline(body, required) {
  const v = body.updatedAt
  if (v === undefined || v === null) {
    if (required) throw bad('updatedAt (the version you read) is required')
    return null
  }
  if (typeof v !== 'string' || !TIMESTAMP.test(v)) throw bad('updatedAt must be the version you read')
  return v
}
function only(body, keys) {
  if (!isObj(body)) throw bad('expected a JSON object')
  for (const k of Object.keys(body)) {
    if (SERVER_SET.includes(k)) throw bad(`${k} is decided by the server`)
    if (!keys.includes(k)) throw bad(`unknown field: ${k}`)
  }
}

// A contact: name required; the rest optional. `existing` (an edit) needs the
// version read. Returns the full set of editable values.
export function validateContact(body, { existing = false } = {}) {
  only(body, ['name', 'email', 'phone', 'title', 'marketingOptIn', 'updatedAt'])
  const name = text(body.name, 'name', 200)
  if (!name) throw bad('a name is required')
  if (body.marketingOptIn !== undefined && typeof body.marketingOptIn !== 'boolean') throw bad('marketingOptIn must be true or false')
  return {
    name, email: text(body.email, 'email', 254), phone: text(body.phone, 'phone', 40), title: text(body.title, 'title', 120),
    marketingOptIn: !!body.marketingOptIn, updatedAt: baseline(body, existing),
  }
}

// The company's own details; updatedAt null when creating the first profile.
export function validateProfile(body) {
  only(body, ['address', 'city', 'state', 'zip', 'phone', 'website', 'logoUrl', 'updatedAt'])
  return {
    address: text(body.address, 'address', 200), city: text(body.city, 'city', 100), state: text(body.state, 'state', 2),
    zip: text(body.zip, 'zip', 10), phone: text(body.phone, 'phone', 40), website: text(body.website, 'website', 500),
    logoUrl: text(body.logoUrl, 'logoUrl', 500), updatedAt: baseline(body, false),
  }
}
