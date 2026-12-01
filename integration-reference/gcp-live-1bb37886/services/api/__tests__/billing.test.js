// Payment terms, statements, payouts, subscriptions and notification preference
// requests (src/billingRules.js) and their mappers. No database: who may do what
// and the versions are the database's (gcp/test_security.sql V1-V7).
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  BillingInputError, validateTerms, validateStatementReport, validateStatementVerify, validatePayout,
  validatePayoutPaid, validateCycle, validateSubscriptionPaid, validatePreference, typeKey, clientCode, orderId,
} from '../src/billingRules.js'
import { toAppTerms, toAppVendor, toAppSubscription } from '../src/mappers.js'

const refused = (fn, re) => assert.throws(fn, (e) => e instanceof BillingInputError && e.status === 400 && (!re || re.test(e.message)))
const V = '2026-10-28T10:00:00.123456Z'
const DOC = '8f14e45f-ceea-467f-a0e6-1a6b3c1e2d3f'

test('terms: a known term on the version read (null the first time); nothing server-set', () => {
  assert.deepEqual(validateTerms({ term: 'net30', updatedAt: null }), { term: 'net30', updatedAt: null })
  assert.deepEqual(validateTerms({ term: 'weekly', updatedAt: V }), { term: 'weekly', updatedAt: V })
  for (const term of ['net45', 'days30', '', undefined]) refused(() => validateTerms({ term, updatedAt: null }), /term must be/)
  refused(() => validateTerms({ term: 'net15', updatedAt: 'yesterday' }), /updatedAt/)
  refused(() => validateTerms({ term: 'net15', clientCode: 'CL01' }), /decided by the server/)
})

test('statement report: the statement seen, one method and reference; a check needs its scan, ACH has none', () => {
  assert.deepEqual(validateStatementReport({ statementId: 'STMT-CL01-2026-10-16', method: 'Check', reference: ' 1042 ', checkDocumentId: DOC.toUpperCase() }),
    { statementId: 'STMT-CL01-2026-10-16', method: 'Check', reference: '1042', checkDocumentId: DOC })
  assert.equal(validateStatementReport({ statementId: 'STMT-CL01-2026-10-16', method: 'ACH', reference: 'T1' }).checkDocumentId, null)
  for (const statementId of ['STMT-CL01', 'CL01-2026-10-16', 'STMT-../x-2026-10-16', 7]) {
    refused(() => validateStatementReport({ statementId, method: 'ACH', reference: 'T1' }), /statementId/)
  }
  refused(() => validateStatementReport({ statementId: 'STMT-CL01-2026-10-16', method: 'Check', reference: '1' }), /scan of the check/)
  refused(() => validateStatementReport({ statementId: 'STMT-CL01-2026-10-16', method: 'ACH', reference: '1', checkDocumentId: DOC }), /no check scan/)
  refused(() => validateStatementReport({ statementId: 'STMT-CL01-2026-10-16', method: 'Wire', reference: '1' }), /ACH or Check/)
  refused(() => validateStatementReport({ statementId: 'STMT-CL01-2026-10-16', method: 'ACH', reference: 'x'.repeat(65) }), /1 to 64/)
  refused(() => validateStatementReport({ statementId: 'STMT-CL01-2026-10-16', method: 'ACH', reference: 'T1', status: 'confirmed' }), /decided by the server/)
})

test('statement decision: every invoice with the version read; a reason only for a bounce', () => {
  const items = [{ orderId: 'RTS-1', updatedAt: V }, { orderId: 'RTS-2', updatedAt: V }]
  assert.deepEqual(validateStatementVerify({ statementId: 'STMT-CL01-2026-10-16', decision: 'confirmed', items }),
    { statementId: 'STMT-CL01-2026-10-16', decision: 'confirmed', items, reason: null })
  assert.equal(validateStatementVerify({ statementId: 'STMT-CL01-2026-10-16', decision: 'bounced', items, reason: ' NSF ' }).reason, 'NSF')
  refused(() => validateStatementVerify({ statementId: 'STMT-CL01-2026-10-16', decision: 'confirmed', items, reason: 'x' }), /only when a payment bounced/)
  refused(() => validateStatementVerify({ statementId: 'STMT-CL01-2026-10-16', decision: 'confirmed', items: [] }), /items/)
  refused(() => validateStatementVerify({ statementId: 'STMT-CL01-2026-10-16', decision: 'confirmed', items: [{ orderId: 'RTS-1' }] }), /updatedAt/)
  refused(() => validateStatementVerify({ statementId: 'STMT-CL01-2026-10-16', decision: 'confirmed', items: [{ orderId: 'RTS-1', updatedAt: V, status: 'x' }] }), /orderId, updatedAt/)
})

test('payouts: a vendor and an amount with at most two decimals, never sent as a float', () => {
  assert.deepEqual(validatePayout({ vendor: 'VN01', amount: 125.5, updatedAt: null }), { vendor: 'VN01', amount: '125.5', updatedAt: null })
  assert.equal(validatePayout({ vendor: 'VN01', amount: 0, updatedAt: V }).amount, '0')
  for (const amount of [-1, 12.345, 1e6 + 1, '100', NaN, Infinity, 1e21]) refused(() => validatePayout({ vendor: 'VN01', amount, updatedAt: null }), /fee must be/)
  refused(() => validatePayout({ vendor: '../x', amount: 1, updatedAt: null }), /vendor code/)
  refused(() => validatePayout({ vendor: 'VN01', amount: 1, updatedAt: null, status: 'paid' }), /decided by the server/)
  assert.deepEqual(validatePayoutPaid({ updatedAt: V }), { reference: null, updatedAt: V })
  assert.equal(validatePayoutPaid({ reference: ' CHASE-1 ', updatedAt: V }).reference, 'CHASE-1')
  refused(() => validatePayoutPaid({}), /updatedAt/)
  refused(() => validatePayoutPaid({ updatedAt: V, paidBy: 'Vivek' }), /decided by the server/)
  assert.deepEqual(validateCycle({ cycle: 'days15', updatedAt: V }), { cycle: 'days15', updatedAt: V })
  refused(() => validateCycle({ cycle: 'net15', updatedAt: V }), /cycle must be/)
  assert.deepEqual(validateSubscriptionPaid({ updatedAt: V }), { updatedAt: V })
  refused(() => validateSubscriptionPaid({ updatedAt: V, lastPaidAt: '2026-01-01' }), /decided by the server/)
})

test('preferences and path parameters', () => {
  assert.deepEqual(validatePreference({ mode: 'digest' }), { mode: 'digest' })
  refused(() => validatePreference({ mode: 'hourly' }), /mode must be/)
  refused(() => validatePreference({ mode: 'off', profileId: 'x' }), /unknown field: profileId/)
  assert.equal(typeKey('order.assigned'), 'order.assigned')
  for (const k of ['order', 'Order.New', 'order.new;drop', '']) refused(() => typeKey(k), /notification type/)
  for (const c of ['../x', '', 'a b']) refused(() => clientCode(c), /client code/)
  for (const o of ['../x', '', 5]) refused(() => orderId(o), /order id/)
})

test('mappers: terms, vendors and subscriptions in the portal\'s shapes', () => {
  assert.deepEqual(toAppTerms({ code: 'CL01', payment_terms: 'net30', updated_at: V }), { code: 'CL01', paymentTerms: 'net30', updatedAt: V })
  assert.deepEqual(toAppTerms({ code: 'CL02', payment_terms: null, updated_at: null }), { code: 'CL02', paymentTerms: 'per_order', updatedAt: null })
  assert.deepEqual(toAppVendor({ code: 'VN01', name: 'M', contact: null, coverage: 'FL', cycle: 'weekly', updated_at: V }),
    { code: 'VN01', name: 'M', contact: null, coverage: 'FL', cycle: 'weekly', updatedAt: V })
  assert.deepEqual(toAppSubscription({ id: 's1', name: 'Plant', amount: '299.00', cycle: 'days30', last_paid_at: null, paid_by: null, updated_at: V }),
    { id: 's1', name: 'Plant', amount: 299, cycle: 'days30', lastPaidAt: null, paidBy: null, updatedAt: V })
})
