// Payment request rules: the client's report and the billing owner's decision.
// Pure and dependency-free (unit-tested without a database). The database is
// the authority (payment_report / payment_verify, gcp/02_post_migrate.sql
// section 12): whose order, which states, what counts as evidence, who may
// decide. These rules only reject malformed input before it reaches SQL.

export class PaymentInputError extends Error {
  constructor(status, message) { super(message); this.status = status }
}
const bad = (message) => new PaymentInputError(400, message)

export const PAYMENT_METHODS = ['ACH', 'Check']             // src/lib/billing.js PAYMENT_METHODS
export const DECISIONS = ['confirmed', 'bounced']           // PAY_STATUS: Paid / Bounced
export const MAX_REFERENCE_CHARS = 64
export const MAX_REASON_CHARS = 300

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function only(body, keys) {
  if (!isObj(body)) throw bad('expected a JSON object')
  for (const k of Object.keys(body)) {
    if (['status', 'confirmedAt', 'confirmedBy', 'markedAt', 'bouncedAt', 'statementId'].includes(k)) {
      throw bad(`${k} is decided by the server`)
    }
    if (!keys.includes(k)) throw bad(`unknown field: ${k}`)
  }
}

// The client's report -> { method, reference, checkDocumentId }. A Check names
// the scan it uploaded to this order; an ACH transfer has none.
export function validateReport(body) {
  only(body, ['method', 'reference', 'checkDocumentId'])
  if (!PAYMENT_METHODS.includes(body.method)) throw bad('method must be ACH or Check')
  if (typeof body.reference !== 'string') throw bad('reference (the ACH trace or check number) is required')
  const reference = body.reference.trim()
  if (!reference || reference.length > MAX_REFERENCE_CHARS || CONTROL.test(reference)) {
    throw bad(`reference must be 1 to ${MAX_REFERENCE_CHARS} characters on one line`)
  }
  const doc = body.checkDocumentId ?? null
  if (body.method === 'Check') {
    if (doc === null) throw bad('a check payment needs the scan of the check — upload it first')
    if (typeof doc !== 'string' || !UUID.test(doc)) throw bad('checkDocumentId must be a document id')
  } else if (doc !== null) {
    throw bad('an ACH payment has no check scan')
  }
  return { method: body.method, reference, checkDocumentId: doc === null ? null : doc.toLowerCase() }
}

// The billing owner's decision -> { decision, baseline, reason }. `updatedAt`
// is the version of the order the decision was made on (a changed invoice is
// reviewed again, never decided blind).
export function validateVerify(body) {
  only(body, ['decision', 'updatedAt', 'reason'])
  if (!DECISIONS.includes(body.decision)) throw bad('decision must be confirmed or bounced')
  if (typeof body.updatedAt !== 'string' || !TIMESTAMP.test(body.updatedAt)) throw bad('updatedAt (the version you reviewed) is required')
  let reason = body.reason ?? null
  if (reason !== null) {
    if (typeof reason !== 'string') throw bad('reason must be text')
    reason = reason.trim() || null
  }
  if (reason !== null) {
    if (body.decision !== 'bounced') throw bad('a reason is given only when a payment bounced')
    if (reason.length > MAX_REASON_CHARS || CONTROL.test(reason)) throw bad(`reason must be up to ${MAX_REASON_CHARS} characters on one line`)
  }
  return { decision: body.decision, baseline: body.updatedAt, reason }
}
