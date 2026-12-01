// Payment request rules (src/paymentRules.js) and the order-save payment rule
// (src/orderRules.js). No database: who may report or decide, which states and
// what counts as evidence are the database's (gcp/test_security.sql Y1-Y3).
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { PaymentInputError, validateReport, validateVerify, MAX_REFERENCE_CHARS, MAX_REASON_CHARS } from '../src/paymentRules.js'
import { OrderInputError, assertPaymentUnchanged } from '../src/orderRules.js'

const refused = (fn, status, re) => assert.throws(fn, (e) => e instanceof PaymentInputError && e.status === status && (!re || re.test(e.message)))
const DOC = '8F14E45F-CEEA-467F-A0E6-1A6B3C1E2D3F'
const AT = '2026-10-28T10:00:00.123456Z'

test('a report carries the method, the reference and, for a Check, the scan it uploaded', () => {
  assert.deepEqual(validateReport({ method: 'ACH', reference: ' 021000021456789 ' }), { method: 'ACH', reference: '021000021456789', checkDocumentId: null })
  assert.deepEqual(validateReport({ method: 'Check', reference: '1042', checkDocumentId: DOC }), { method: 'Check', reference: '1042', checkDocumentId: DOC.toLowerCase() })
  assert.equal(validateReport({ method: 'ACH', reference: 'x'.repeat(MAX_REFERENCE_CHARS), checkDocumentId: null }).reference.length, MAX_REFERENCE_CHARS)
})

test('a report cannot choose its status or dates, use another method, or be malformed', () => {
  for (const k of ['status', 'confirmedAt', 'confirmedBy', 'markedAt', 'bouncedAt', 'statementId']) {
    refused(() => validateReport({ method: 'ACH', reference: '1', [k]: 'confirmed' }), 400, /decided by the server/)
  }
  refused(() => validateReport({ method: 'ACH', reference: '1', amount: 10 }), 400, /unknown field: amount/)
  for (const method of ['PayPal', 'Card', 'Cash', 'ach', '', null, undefined]) refused(() => validateReport({ method, reference: '1' }), 400, /ACH or Check/)
  for (const reference of ['', '   ', 'x'.repeat(MAX_REFERENCE_CHARS + 1), 'a\nb', 'bell\u0007']) refused(() => validateReport({ method: 'ACH', reference }), 400, /1 to 64/)
  refused(() => validateReport({ method: 'ACH', reference: 1042 }), 400, /reference/)
  refused(() => validateReport({ method: 'Check', reference: '1042' }), 400, /scan of the check/)
  refused(() => validateReport({ method: 'Check', reference: '1042', checkDocumentId: 'orders/RTS-1/x.pdf' }), 400, /document id/)
  refused(() => validateReport({ method: 'ACH', reference: '1', checkDocumentId: DOC }), 400, /ACH payment has no check scan/)
  refused(() => validateReport(null), 400); refused(() => validateReport([]), 400)
})

test('a decision is confirmed or bounced, on the version reviewed; a reason only for a bounce', () => {
  assert.deepEqual(validateVerify({ decision: 'confirmed', updatedAt: AT }), { decision: 'confirmed', baseline: AT, reason: null })
  assert.deepEqual(validateVerify({ decision: 'bounced', updatedAt: AT, reason: ' Returned unpaid ' }), { decision: 'bounced', baseline: AT, reason: 'Returned unpaid' })
  assert.equal(validateVerify({ decision: 'bounced', updatedAt: AT, reason: '   ' }).reason, null)
  for (const decision of ['paid', 'marked', 'unpaid', 'rejected', undefined]) refused(() => validateVerify({ decision, updatedAt: AT }), 400, /confirmed or bounced/)
  for (const updatedAt of [undefined, '', 'yesterday', '2026-10-28']) refused(() => validateVerify({ decision: 'confirmed', updatedAt }), 400, /updatedAt/)
  refused(() => validateVerify({ decision: 'confirmed', updatedAt: AT, reason: 'fine' }), 400, /only when a payment bounced/)
  refused(() => validateVerify({ decision: 'bounced', updatedAt: AT, reason: 'r'.repeat(MAX_REASON_CHARS + 1) }), 400, /up to 300/)
  refused(() => validateVerify({ decision: 'bounced', updatedAt: AT, reason: 'two\nlines' }), 400, /one line/)
  refused(() => validateVerify({ decision: 'confirmed', updatedAt: AT, confirmedBy: 'Vivek' }), 400, /decided by the server/)
})

test('an order save may carry the stored payment or leave it out, never change it', () => {
  const current = { workflow: { payment: { method: 'Check', reference: '1042', status: 'marked' }, note: 'x' } }
  assertPaymentUnchanged({ workflow: { note: 'y' } }, current)                                    // left out: kept by the database
  assertPaymentUnchanged({ workflow: { note: 'y', payment: { status: 'marked', reference: '1042', method: 'Check' } } }, current)
  assertPaymentUnchanged({ status: 'delivered' }, current)
  for (const payment of [{ ...current.workflow.payment, status: 'confirmed' }, null, { status: 'unpaid' }]) {
    assert.throws(() => assertPaymentUnchanged({ workflow: { payment } }, current),
      (e) => e instanceof OrderInputError && e.status === 403 && /confirmed or bounced by the billing owner/.test(e.message))
  }
  assert.throws(() => assertPaymentUnchanged({ workflow: { payment: { status: 'marked' } } }, { workflow: {} }), OrderInputError)
})
