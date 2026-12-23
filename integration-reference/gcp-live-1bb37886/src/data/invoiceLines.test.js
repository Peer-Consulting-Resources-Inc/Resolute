// Additional costs, custom ones included: from the typer's charges, past the
// server's rule, onto the client's invoice -- with the total they always had.
import { describe, expect, it } from 'vitest'
import { chargesTotal, invoiceLines, MAX_COST_LABEL } from './fulfillment'
import { invoiceAmount, invoiceRows } from '../lib/billing'
import { assertInvoiceLines } from '../../services/api/src/orderRules.js'
import { SAVED_DRAFT, SAVED_ORDER } from '../test/savedDraft'

const service = { type: 'Full Search Plus Update', costPerUnit: 150, units: 1, locked: true }
const custom = (type, costPerUnit, units) => ({ type, costPerUnit, units, custom: true })
const inv = (...additionalCosts) => ({ services: [service], additionalCosts })
const billed = (invoice, over = {}) => ({ ...SAVED_ORDER, ...over, workflow: { invoiceAmount: chargesTotal(invoice), invoiceLines: invoiceLines(invoice), ...over.workflow } })
const rows = (o) => invoiceRows(o).map(r => [r.label, r.amount])

it('the total is what it was: cost times units, discounts taken off, anything unreadable nothing', () => {
  expect(chargesTotal(SAVED_DRAFT.invoice)).toBe(150)          // 150 + 2.50 x 4 - 10
  expect(chargesTotal(inv(custom('Courier', '25.50', '2'), custom('', '', 1), custom('x', '1.2.3', 1), custom('y', '5', '')))).toBe(201)
  expect([chargesTotal(null), chargesTotal({})]).toEqual([0, 0])
})
it('a saved draft\'s own costs are listed by name, and the server takes the lines', () => {
  const lines = invoiceLines(SAVED_DRAFT.invoice)
  expect(lines).toEqual([
    { kind: 'service', label: 'Full Search Plus Update', units: 1, costPerUnit: 150, amount: 150 },
    { kind: 'cost', label: 'Copy Costs', units: 4, costPerUnit: 2.5, amount: 10 },
    { kind: 'discount', label: 'Discount', units: 1, costPerUnit: 10, amount: -10 },
  ])
  expect(() => assertInvoiceLines({ workflow: { invoiceLines: lines } }, {})).not.toThrow()
})
it('whatever is typed, the server takes it or there are no lines', () => {
  for (const costs of [[custom(' Courier\n to\tcourt ', '1', 1)], [custom('', '1', 1)], [custom('é😀'.repeat(200), '1', 1)], [custom('a', '1000001', 1)], Array(60).fill(custom('a', '1', 1)), [custom('a', '1.005', 3)], [], [custom('zero', '', 1)]]) {
    expect(() => assertInvoiceLines({ workflow: { invoiceLines: invoiceLines(inv(...costs)) } }, {})).not.toThrow()
  }
  expect(invoiceLines(inv(custom(' Courier\n to\tcourt ', '1', 1), custom('', '2', 1), custom('x'.repeat(300), '3', 1))).slice(1).map(l => l.label)).toEqual(['Courier to court', 'Additional cost', 'x'.repeat(MAX_COST_LABEL)])
  expect([invoiceLines(inv()), invoiceLines(inv(custom('zero', '', 1))), invoiceLines(inv(...Array(60).fill(custom('a', '1', 1)))), invoiceLines(null)]).toEqual([null, null, null, null])
})
describe('the invoice', () => {
  const own = 'Full Search — order RTS-10049', courier = inv(custom('Courier to court', '25.50', '2'), { type: 'Discount', costPerUnit: '10', units: 1, discount: true })
  it('lists each cost by name and adds up', () => {
    const o = billed(courier)
    expect(rows(o)).toEqual([[own, 150], ['Courier to court', 51], ['Discount', -10]])
    expect(invoiceAmount(o)).toBe(191)
    const rush = billed(courier, { priority: 'rush' })
    expect(rows(rush)).toEqual([[own, 150], ['Courier to court', 51], ['Discount', -10], ['Rush', 50]])
    expect(invoiceAmount(rush)).toBe(241)
  })
  it('keeps its one line without costs, for older orders, and when priced again after typing', () => {
    expect(rows(billed(inv()))).toEqual([[own, 150]])
    expect(rows({ ...SAVED_ORDER, workflow: { invoiceAmount: 175 } })).toEqual([[own, 175]])
    expect(rows(billed(courier, { workflow: { invoiceAmount: 300 } }))).toEqual([[own, 300]])
    expect(rows({ ...SAVED_ORDER, workflow: {} })).toEqual([[own, 150]])
  })
})
