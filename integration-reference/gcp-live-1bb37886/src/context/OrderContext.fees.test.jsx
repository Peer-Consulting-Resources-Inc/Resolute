// OrderProvider's additional-fee actions, through the real provider (rendered to
// static markup -- no DOM in this suite) with the backend seam mocked. Pins: the
// provider value carries raiseCharge / resolveCharge; on GCP with fees enabled
// they call the fee endpoints and re-read the activity feed; when the build does
// not offer fees, or on another backend, they refuse and send nothing.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ backendName: 'gcp', feesAvailable: true, raise: null, resolve: null, fetchActivity: null }))
vi.mock('../lib/backend', () => ({
  get isSupabaseConfigured() { return false },
  get backendName() { return h.backendName },
  get serverActivity() { return h.backendName === 'gcp' },
  get feesAvailable() { return h.feesAvailable },
  raiseOrderCharge: (...a) => h.raise(...a),
  resolveOrderCharge: (...a) => h.resolve(...a),
  fetchActivity: (...a) => h.fetchActivity(...a),
  fetchOrders: async () => [], fetchOrderById: async () => ({ row: null }), saveOrder: async () => ({ ok: true }),
  subscribeOrders: () => () => {}, insertOrder: async () => null, fetchOrderActivity: async () => [], logEvent: async () => {},
  nextOrderId: async () => null, markOrderPayment: async () => {}, cancelOrderRpc: async () => ({}), respondClarificationRpc: async () => {},
  reportPayment: async () => ({}), verifyPayment: async () => ({}),
}))
vi.mock('./AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1', role: 'admin', email: 'a@example.test' } }) }))
vi.mock('../lib/useProfiles', () => ({ invalidateProfiles: () => {} }))
vi.mock('../lib/useClients', () => ({ invalidateClients: () => {} }))

const STORED = { id: 'RTS-1', updatedAt: 'v2', workflow: { pendingCharges: [{ id: 'chg_1', status: 'pending' }] } }

async function providerValue() {
  vi.resetModules()
  const { OrderProvider, useOrders } = await import('./OrderContext')
  const { FEES_UNAVAILABLE } = await import('../lib/feeActions')
  let value = null
  const Probe = () => { value = useOrders(); return null }
  renderToStaticMarkup(<OrderProvider><Probe /></OrderProvider>)
  return { value, FEES_UNAVAILABLE }
}

beforeEach(() => {
  h.backendName = 'gcp'; h.feesAvailable = true
  h.raise = vi.fn(async () => STORED); h.resolve = vi.fn(async () => STORED); h.fetchActivity = vi.fn(async () => [])
})

describe('OrderProvider fee actions', () => {
  it('GCP with fees enabled: raise and resolve go to the fee endpoints and re-read activity', async () => {
    const { value } = await providerValue()
    expect(typeof value.raiseCharge).toBe('function'); expect(typeof value.resolveCharge).toBe('function')
    expect(await value.raiseCharge({ id: 'RTS-1' }, { label: 'Extra county', amount: 75 })).toEqual({ ok: true })
    expect(h.raise).toHaveBeenCalledWith('RTS-1', { label: 'Extra county', amount: 75 })
    expect(await value.resolveCharge({ id: 'RTS-1' }, 'chg_1', 'approved')).toEqual({ ok: true })
    expect(h.resolve).toHaveBeenCalledWith('RTS-1', 'chg_1', 'approved')
    expect(h.fetchActivity).toHaveBeenCalledTimes(2)
  })

  it('GCP, a refusal: returns the reason, never success', async () => {
    h.raise = vi.fn(async () => { throw new Error('Fee not added: only staff can raise a fee.') })
    const { value } = await providerValue()
    expect(await value.raiseCharge({ id: 'RTS-1' }, { label: 'x', amount: 5 })).toEqual({ ok: false, error: 'Fee not added: only staff can raise a fee.' })
    expect(h.fetchActivity).not.toHaveBeenCalled()
  })

  it('fees not enabled in this build, or another backend: refused, nothing sent', async () => {
    for (const [backendName, feesAvailable] of [['gcp', false], ['supabase', true], ['supabase', false]]) {
      h.backendName = backendName; h.feesAvailable = feesAvailable
      const { value, FEES_UNAVAILABLE } = await providerValue()
      expect(await value.raiseCharge({ id: 'RTS-1' }, { label: 'x', amount: 5 })).toEqual({ ok: false, error: FEES_UNAVAILABLE })
      expect(await value.resolveCharge({ id: 'RTS-1' }, 'chg_1', 'approved')).toEqual({ ok: false, error: FEES_UNAVAILABLE })
    }
    expect(h.raise).not.toHaveBeenCalled(); expect(h.resolve).not.toHaveBeenCalled()
  })
})
