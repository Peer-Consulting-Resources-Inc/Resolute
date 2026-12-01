// The order-save fee rule (src/orderRules.js assertChargesUnchanged). Pure -- no
// database. A save may carry the stored additional fees unchanged; adding,
// editing, removing or deciding one is refused (403), for every caller, so fees
// move only through the fee endpoints (raise: staff; decide: the owning client).
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { OrderInputError, assertChargesUnchanged } from '../src/orderRules.js'

const refused = (fn) => assert.throws(fn, (e) => e instanceof OrderInputError && e.status === 403 && /fee endpoints/.test(e.message))
const PENDING = { id: 'chg_1', label: 'Extra county', amount: 75, raisedBy: 'Ada', raisedByRole: 'admin', raisedAt: '2026-11-30', status: 'pending', resolvedAt: null }
const APPROVED = { ...PENDING, id: 'chg_0', status: 'approved', resolvedAt: '2026-11-29' }
const stored = { workflow: { confirmed: true, invoiceAmount: 250, pendingCharges: [APPROVED, PENDING] } }
const save = (pendingCharges, extra = {}) => ({ workflow: { confirmed: true, invoiceAmount: 250, ...extra, ...(pendingCharges === undefined ? {} : { pendingCharges }) } })

test('the stored fees, unchanged, pass -- key order is not a change', () => {
  assertChargesUnchanged(save([APPROVED, PENDING]), stored)
  const reordered = [Object.fromEntries(Object.entries(APPROVED).reverse()), Object.fromEntries(Object.entries(PENDING).reverse())]
  assertChargesUnchanged(save(reordered), stored)
})

test('a save that does not touch the workflow, or orders without fees, pass', () => {
  assertChargesUnchanged({ status: 'typing' }, stored)
  assertChargesUnchanged({}, stored)
  for (const none of [undefined, [], null]) {
    assertChargesUnchanged(save(none), { workflow: { confirmed: true } })
    assertChargesUnchanged(save([]), { workflow: none === undefined ? {} : { pendingCharges: none } })
  }
  assertChargesUnchanged(save(undefined), { workflow: null })
  assertChargesUnchanged(save([]), {})
})

test('other workflow keys may change while the fees stay as stored (e.g. the typer stamps the invoice)', () => {
  assertChargesUnchanged(save([APPROVED, PENDING], { invoiceAmount: 300, invoicedAt: '2026-12-01' }), stored)
})

test('adding a fee through a save is refused -- pending or already approved', () => {
  refused(() => assertChargesUnchanged(save([APPROVED, PENDING, { ...PENDING, id: 'chg_2' }]), stored))
  refused(() => assertChargesUnchanged(save([APPROVED, PENDING, { ...APPROVED, id: 'chg_3' }]), stored))
  refused(() => assertChargesUnchanged(save([{ ...APPROVED, id: 'chg_4' }]), { workflow: { confirmed: true } }))
  refused(() => assertChargesUnchanged(save([PENDING]), {}))
})

test('editing, removing or deciding a fee through a save is refused', () => {
  refused(() => assertChargesUnchanged(save([APPROVED, { ...PENDING, amount: 7500 }]), stored))
  refused(() => assertChargesUnchanged(save([APPROVED, { ...PENDING, label: 'Something else' }]), stored))
  refused(() => assertChargesUnchanged(save([APPROVED]), stored))
  refused(() => assertChargesUnchanged(save([]), stored))
  refused(() => assertChargesUnchanged(save([APPROVED, { ...PENDING, status: 'approved', resolvedAt: '2026-12-01' }]), stored))
  refused(() => assertChargesUnchanged(save([APPROVED, { ...PENDING, status: 'declined', resolvedAt: '2026-12-01' }]), stored))
  refused(() => assertChargesUnchanged(save([{ ...APPROVED, status: 'pending', resolvedAt: null }, PENDING]), stored))
})

test('leaving the fees out, or sending a non-list, counts as removing them', () => {
  refused(() => assertChargesUnchanged(save(undefined), stored))
  refused(() => assertChargesUnchanged(save(null), stored))
  refused(() => assertChargesUnchanged(save({ 0: APPROVED, 1: PENDING }), stored))
})
