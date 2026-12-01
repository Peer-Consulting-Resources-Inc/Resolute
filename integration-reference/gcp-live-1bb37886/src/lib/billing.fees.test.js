// Approved additional fees in lib/billing: every invoice total on screen
// (invoiceAmount -- order pages, billing tables, the open statement) counts the
// client-APPROVED fees once; pending and declined never bill. invoiceBaseAmount
// is the order's own line on an itemised invoice.
import { describe, it, expect, vi } from 'vitest'

vi.mock('./backend', () => ({
  isSupabaseConfigured: false, backendName: 'gcp', billingTermsAvailable: false,
  fetchClientTerms: async () => null, saveClientTerms: async () => ({ ok: false }),
}))

const { invoiceAmount, invoiceBaseAmount, openStatement } = await import('./billing')

const fee = (id, status, amount) => ({ id, label: id, amount, status })
const delivered = (id, invoiceAmount, fees, extra = {}) => ({
  id, clientCode: 'CL02', type: 'Full Search', status: 'delivered', created: '2026-11-01', completed: '2026-11-03',
  workflow: { invoiceAmount, invoiceVisibleToClient: true, ...(fees ? { pendingCharges: fees } : {}) }, ...extra,
})

describe('approved fees in the billing totals', () => {
  it('invoiceAmount adds only approved fees; invoiceBaseAmount is the order alone', () => {
    const o = delivered('A', 175, [fee('a', 'approved', 40), fee('p', 'pending', 500), fee('d', 'declined', 900)])
    expect(invoiceAmount(o)).toBe(215)
    expect(invoiceBaseAmount(o)).toBe(175)
    expect(invoiceAmount(delivered('B', 175))).toBe(175)
  })

  it('the open statement total is the sum of each invoice with its approved fees', () => {
    const orders = [delivered('A', 175, [fee('a', 'approved', 40)]), delivered('B', 100, [fee('p', 'pending', 60)])]
    const s = openStatement(orders, 'CL02', 'net15')
    expect(s).not.toBeNull()
    expect(s.items.map((o) => o.id)).toEqual(['A', 'B'])
    expect(s.total).toBe(315)
  })
})
