// The invoice PDF's table (src/lib/invoicePdf.js invoiceDocDefinition, pure):
// the order's own line at its base amount, one line per client-APPROVED fee,
// and a total equal to invoiceAmount -- so the document adds up. Pending and
// declined fees never appear.
import { describe, it, expect } from 'vitest'
import { invoiceDocDefinition } from './invoicePdf'
import { invoiceAmount } from './billing'
import { fmtDate } from './dates'

const rowsOf = (def) => def.content.find((c) => c && c.table && c.table.body && c.table.body[0][0].text === 'DESCRIPTION').table.body.slice(1)
const order = (fees) => ({ id: 'RTS-7', type: 'Full Search', status: 'delivered', created: '2026-11-30', completed: '2026-11-30',
  workflow: { invoiceAmount: 175, ...(fees ? { pendingCharges: fees } : {}) } })

it('dates print as mm/dd/yyyy', () => {
  const o = { ...order(), workflow: { invoiceAmount: 175, payment: { status: 'confirmed', confirmedAt: '2026-12-05' } } }
  const text = JSON.stringify(invoiceDocDefinition(o, { company: 'Acme', termKey: 'days30', logo: null }))
  for (const s of [`Issued ${fmtDate(new Date().toISOString())}`, 'Delivered 11/30/2026', ' · 12/05/2026']) expect(text).toContain(s)
  expect(text).toMatch(/Due \d\d\/\d\d\/2026/)
  expect(text).not.toMatch(/\d{4}-\d\d-\d\d/)
})

describe('invoice PDF lines', () => {
  it('without fees: the order line and the total, as before', () => {
    const rows = rowsOf(invoiceDocDefinition(order(), { company: 'Acme', termKey: 'per_order', logo: null }))
    expect(rows.map((r) => [r[0].text, r[1].text])).toEqual([['Full Search — order RTS-7', '$175.00'], ['Total', '$175.00']])
  })

  it('additional costs entered while typing are listed by name', () => {
    const o = order([{ id: 'a', label: 'Extra county', amount: 75, status: 'approved' }])
    Object.assign(o.workflow, { invoiceAmount: 226, invoiceLines: [{ kind: 'service', label: 'S', units: 1, costPerUnit: 175, amount: 175 }, { kind: 'cost', label: 'Courier to court', units: 2, costPerUnit: 25.5, amount: 51 }] })
    expect(rowsOf(invoiceDocDefinition(o, { company: 'Acme', termKey: 'per_order', logo: null })).map((r) => [r[0].text, r[1].text])).toEqual([
      ['Full Search — order RTS-7', '$175.00'], ['Courier to court', '$51.00'], ['Additional fee — Extra county', '$75.00'], ['Total', '$301.00'],
    ])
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
