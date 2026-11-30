// Payment request rules (services/api/src/paymentRules.js, reference
// bdc36090). Pure: they only reject malformed input before it reaches SQL --
// whose order, which state, what counts as evidence and who may decide are
// payment_report / payment_verify's (payments.integration.mjs).
import { describe, it, expect } from 'vitest'
import {
  PaymentInputError, PAYMENT_METHODS, DECISIONS, MAX_REFERENCE_CHARS, MAX_REASON_CHARS, validateReport, validateVerify,
} from '../src/paymentRules.js'

const DOC = '0A1B2C3D-0000-4000-8000-0000000000D1'
const V = '2026-11-30T10:11:12.123456Z'
const refused = (fn, msg) => {
  let err
  try { fn() } catch (e) { err = e }
  expect(err).toBeInstanceOf(PaymentInputError)
  expect(err.status).toBe(400)
  expect(err.message).toBe(msg)
}

describe('constants', () => {
  it('ACH and Check only; confirmed or bounced; the reference and reason limits', () => {
    expect([PAYMENT_METHODS, DECISIONS, MAX_REFERENCE_CHARS, MAX_REASON_CHARS]).toEqual([['ACH', 'Check'], ['confirmed', 'bounced'], 64, 300])
  })
})

describe('validateReport', () => {
  it('an ACH report: trimmed reference, no scan', () => {
    expect(validateReport({ method: 'ACH', reference: '  T-778 ' })).toEqual({ method: 'ACH', reference: 'T-778', checkDocumentId: null })
    expect(validateReport({ method: 'ACH', reference: 'T', checkDocumentId: null })).toEqual({ method: 'ACH', reference: 'T', checkDocumentId: null })
  })
  it('a Check report names its scan (lower-cased)', () => {
    expect(validateReport({ method: 'Check', reference: '1042', checkDocumentId: DOC })).toEqual({ method: 'Check', reference: '1042', checkDocumentId: DOC.toLowerCase() })
  })
  it('refuses server-decided and unknown fields, and non-objects', () => {
    for (const k of ['status', 'confirmedAt', 'confirmedBy', 'markedAt', 'bouncedAt', 'statementId']) {
      refused(() => validateReport({ method: 'ACH', reference: 'T', [k]: 'x' }), `${k} is decided by the server`)
    }
    refused(() => validateReport({ method: 'ACH', reference: 'T', amount: 5 }), 'unknown field: amount')
    for (const b of [null, [], 'ACH', undefined]) refused(() => validateReport(b), 'expected a JSON object')
  })
  it('refuses any other method and malformed references', () => {
    for (const m of ['PayPal', 'ach', 'Card', 'Wire', undefined]) refused(() => validateReport({ method: m, reference: 'T' }), 'method must be ACH or Check')
    refused(() => validateReport({ method: 'ACH' }), 'reference (the ACH trace or check number) is required')
    refused(() => validateReport({ method: 'ACH', reference: 42 }), 'reference (the ACH trace or check number) is required')
    for (const r of ['   ', 'x'.repeat(65), 'a\nb', 'a\tb', 'a\u0000b']) refused(() => validateReport({ method: 'ACH', reference: r }), 'reference must be 1 to 64 characters on one line')
    expect(validateReport({ method: 'ACH', reference: 'x'.repeat(64) }).reference).toHaveLength(64)
  })
  it('a Check needs a scan id; an ACH must not have one', () => {
    refused(() => validateReport({ method: 'Check', reference: '1042' }), 'a check payment needs the scan of the check — upload it first')
    refused(() => validateReport({ method: 'Check', reference: '1042', checkDocumentId: 'scan.png' }), 'checkDocumentId must be a document id')
    refused(() => validateReport({ method: 'ACH', reference: 'T', checkDocumentId: DOC }), 'an ACH payment has no check scan')
  })
})

describe('validateVerify', () => {
  it('a confirmation or a bounce on the version reviewed; a reason only for a bounce', () => {
    expect(validateVerify({ decision: 'confirmed', updatedAt: V })).toEqual({ decision: 'confirmed', baseline: V, reason: null })
    expect(validateVerify({ decision: 'bounced', updatedAt: V, reason: '  NSF  ' })).toEqual({ decision: 'bounced', baseline: V, reason: 'NSF' })
    expect(validateVerify({ decision: 'confirmed', updatedAt: V, reason: '   ' })).toEqual({ decision: 'confirmed', baseline: V, reason: null })
  })
  it('refuses other decisions, a missing or malformed version, and bad reasons', () => {
    for (const d of ['paid', 'marked', 'unpaid', undefined]) refused(() => validateVerify({ decision: d, updatedAt: V }), 'decision must be confirmed or bounced')
    for (const v of [undefined, '2026-11-30', 'yesterday', 7]) refused(() => validateVerify({ decision: 'confirmed', updatedAt: v }), 'updatedAt (the version you reviewed) is required')
    refused(() => validateVerify({ decision: 'confirmed', updatedAt: V, reason: 'x' }), 'a reason is given only when a payment bounced')
    refused(() => validateVerify({ decision: 'bounced', updatedAt: V, reason: 9 }), 'reason must be text')
    for (const r of ['x'.repeat(301), 'a\nb']) refused(() => validateVerify({ decision: 'bounced', updatedAt: V, reason: r }), 'reason must be up to 300 characters on one line')
    refused(() => validateVerify({ decision: 'confirmed', updatedAt: V, confirmedBy: 'me' }), 'confirmedBy is decided by the server')
  })
})
