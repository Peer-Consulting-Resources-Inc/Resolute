// Request rules for payment terms, statements, vendor payouts and subscriptions.
// Pure and dependency-free (unit-tested without a database). Nothing here
// decides who may do what -- the section 15 functions do, from the caller's own
// profile (gcp/02_post_migrate.sql). This only refuses malformed requests early,
// with a sentence the caller can act on; server-set fields are refused, never
// ignored, so a forged one shows up as a refusal.

export class BillingInputError extends Error {
  constructor(status, message) { super(message); this.status = status }
}
const bad = (message) => new BillingInputError(400, message)
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

export const TERM_KEYS = ['per_order', 'weekly', 'net15', 'net30']
export const PAYOUT_CYCLES = ['weekly', 'days15', 'days30']
const SERVER_SET = ['status', 'setBy', 'setAt', 'paidBy', 'paidAt', 'confirmedBy', 'confirmedAt', 'markedAt', 'clientCode', 'lastPaidAt']
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/
const STATEMENT_ID = /^STMT-[A-Za-z0-9_-]{1,40}-\d{4}-\d{2}-\d{2}$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

function fields(body, allowed) {
  if (!isObj(body)) throw bad('expected a JSON object')
  for (const k of Object.keys(body)) {
    if (allowed.includes(k)) continue
    if (SERVER_SET.includes(k)) throw bad(`${k} is decided by the server, not by the request`)
    throw bad(`unknown field: ${k}`)
  }
  return body
}
// The version the caller read: required, or (first write) explicitly null.
function version(v, { nullable = false } = {}) {
  if (v === null && nullable) return null
  if (typeof v !== 'string' || !TIMESTAMP.test(v)) throw bad('updatedAt (the version you read) is required')
  return v
}
function reference(v, what, { required }) {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`the ${what} is required`)
    return null
  }
  if (typeof v !== 'string') throw bad(`the ${what} must be text`)
  const t = v.trim()
  if (!t || t.length > 64 || CONTROL.test(t)) throw bad(`the ${what} must be 1 to 64 characters`)
  return t
}

export const clientCode = (v) => { if (typeof v !== 'string' || !CODE.test(v)) throw bad('invalid client code'); return v }
export const vendorCode = (v) => { if (typeof v !== 'string' || !CODE.test(v)) throw bad('invalid vendor code'); return v }
export const orderId = (v) => { if (typeof v !== 'string' || !ORDER_ID.test(v)) throw bad('invalid order id'); return v }
export const subscriptionId = (v) => { if (typeof v !== 'string' || !CODE.test(v)) throw bad('invalid subscription id'); return v }

// PUT /api/clients/:code/terms
export function validateTerms(body) {
  const b = fields(body, ['term', 'updatedAt'])
  if (!TERM_KEYS.includes(b.term)) throw bad(`term must be one of ${TERM_KEYS.join(', ')}`)
  return { term: b.term, updatedAt: version(b.updatedAt ?? null, { nullable: true }) }
}

// POST /api/billing/statements/report
export function validateStatementReport(body) {
  const b = fields(body, ['statementId', 'method', 'reference', 'checkDocumentId'])
  if (typeof b.statementId !== 'string' || !STATEMENT_ID.test(b.statementId)) throw bad('statementId is invalid')
  if (b.method !== 'ACH' && b.method !== 'Check') throw bad('method must be ACH or Check')
  const ref = reference(b.reference, b.method === 'ACH' ? 'ACH trace / confirmation number' : 'check number', { required: true })
  const doc = b.checkDocumentId ?? null
  if (doc !== null && (typeof doc !== 'string' || !UUID.test(doc))) throw bad('checkDocumentId is invalid')
  if (b.method === 'Check' && !doc) throw bad('a check payment needs the scan of the check — upload it first')
  if (b.method === 'ACH' && doc) throw bad('an ACH payment has no check scan')
  return { statementId: b.statementId, method: b.method, reference: ref, checkDocumentId: doc && doc.toLowerCase() }
}

// POST /api/billing/statements/verify
export function validateStatementVerify(body) {
  const b = fields(body, ['statementId', 'decision', 'items', 'reason'])
  if (typeof b.statementId !== 'string' || !STATEMENT_ID.test(b.statementId)) throw bad('statementId is invalid')
  if (b.decision !== 'confirmed' && b.decision !== 'bounced') throw bad('decision must be confirmed or bounced')
  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 500) throw bad('items (the invoices and the versions you read) are required')
  const items = b.items.map((i) => {
    if (!isObj(i) || Object.keys(i).some((k) => k !== 'orderId' && k !== 'updatedAt')) throw bad('each item is { orderId, updatedAt }')
    return { orderId: orderId(i.orderId), updatedAt: version(i.updatedAt) }
  })
  let reason = null
  if (b.reason !== undefined && b.reason !== null && b.reason !== '') {
    if (b.decision !== 'bounced') throw bad('a reason is given only when a payment bounced')
    if (typeof b.reason !== 'string' || b.reason.trim().length > 300 || CONTROL.test(b.reason)) throw bad('the reason must be one line of up to 300 characters')
    reason = b.reason.trim() || null
  }
  return { statementId: b.statementId, decision: b.decision, items, reason }
}

// PUT /api/orders/:id/payout -- the amount stays a decimal string end to end.
export function validatePayout(body) {
  const b = fields(body, ['vendor', 'amount', 'updatedAt'])
  const vendor = vendorCode(b.vendor)
  const a = b.amount
  if (typeof a !== 'number' || !Number.isFinite(a) || a < 0 || a > 1e6 || !/^\d+(\.\d{1,2})?$/.test(String(a))) {
    throw bad('the fee must be an amount from 0 to 1,000,000 with at most two decimals')
  }
  return { vendor, amount: String(a), updatedAt: version(b.updatedAt ?? null, { nullable: true }) }
}

// POST /api/orders/:id/payout/paid
export function validatePayoutPaid(body) {
  const b = fields(body ?? {}, ['reference', 'updatedAt'])
  return { reference: reference(b.reference, 'payment reference', { required: false }), updatedAt: version(b.updatedAt) }
}

// PATCH /api/vendors/:code
export function validateCycle(body) {
  const b = fields(body, ['cycle', 'updatedAt'])
  if (!PAYOUT_CYCLES.includes(b.cycle)) throw bad(`cycle must be one of ${PAYOUT_CYCLES.join(', ')}`)
  return { cycle: b.cycle, updatedAt: version(b.updatedAt) }
}

// POST /api/subscriptions/:id/paid
export function validateSubscriptionPaid(body) {
  const b = fields(body ?? {}, ['updatedAt'])
  return { updatedAt: version(b.updatedAt) }
}

// PUT /api/notification-preferences/:typeKey
export const NOTIFY_MODES = ['immediate', 'digest', 'off']
const TYPE_KEY = /^[a-z]+\.[a-z_]{1,40}$/
export const typeKey = (v) => { if (typeof v !== 'string' || !TYPE_KEY.test(v)) throw bad('invalid notification type'); return v }
export function validatePreference(body) {
  const b = fields(body, ['mode'])
  if (!NOTIFY_MODES.includes(b.mode)) throw bad(`mode must be one of ${NOTIFY_MODES.join(', ')}`)
  return { mode: b.mode }
}
