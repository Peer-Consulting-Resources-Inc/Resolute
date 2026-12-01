// The invoice PDF's table (src/lib/invoicePdf.js invoiceDocDefinition, pure):
// the order's own line at its base amount, one line per client-APPROVED fee,
// and a total equal to invoiceAmount -- so the document adds up. Pending and
// declined fees never appear.
import { describe, it, expect } from 'vitest'
import { invoiceDocDefinition } from './invoicePdf'
import { invoiceAmount } from './billing'

const rowsOf = (def) => def.content.find((c) => c && c.table && c.table.body && c.table.body[0][0].text === 'DESCRIPTION').table.body.slice(1)
const order = (fees) => ({ id: 'RTS-7', type: 'Full Search', status: 'delivered', created: '2026-11-30', completed: '2026-11-30',
  workflow: { invoiceAmount: 175, ...(fees ? { pendingCharges: fees } : {}) } })

describe('invoice PDF lines', () => {
  it('without fees: the order line and the total, as before', () => {
    const rows = rowsOf(invoiceDocDefinition(order(), { company: 'Acme', termKey: 'per_order', logo: null }))
    expect(rows.map((r) => [r[0].text, r[1].text])).toEqual([['Full Search — order RTS-7', '$175.00'], ['Total', '$175.00']])
  })

  it('approved fees are itemised and the total adds up; pending and declined are left out', () => {
    const o = order([
      { id: 'a', label: 'Extra county', amount: 75, status: 'approved' },
      { id: 'p', label: 'Pending thing', amount: 500, status: 'pending' },
      { id: 'd', label: 'Declined thing', amount: 900, status: 'declined' },
      { id: 'b', label: 'Courier', amount: 20, status: 'approved' },
    ])
    const rows = rowsOf(invoiceDocDefinition(o, { company: 'Acme', termKey: 'per_order', logo: null }))
    expect(rows.map((r) => [r[0].text, r[1].text])).toEqual([
      ['Full Search — order RTS-7', '$175.00'],
      ['Additional fee — Extra county', '$75.00'],
      ['Additional fee — Courier', '$20.00'],
      ['Total', '$270.00'],
    ])
    expect(invoiceAmount(o)).toBe(270)
  })
})
