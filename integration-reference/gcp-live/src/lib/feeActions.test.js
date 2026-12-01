// OrderContext's additional-fee writes (src/lib/feeActions.js). Pins: unavailable
// -> refused, nothing sent, nothing changed; success -> the stored order replaces
// the local one and the activity feed is re-read; refusal -> no local change, the
// order is re-read from the server and the reason returned; never a rejection.
import { describe, it, expect, vi } from 'vitest'
import { makeFeeActions, FEES_UNAVAILABLE } from './feeActions'

const ORDERS = [{ id: 'RTS-1', updatedAt: 'v1', workflow: {} }, { id: 'RTS-2', updatedAt: 'v1', workflow: {} }]
const STORED = { id: 'RTS-1', updatedAt: 'v2', workflow: { pendingCharges: [{ id: 'chg_1', status: 'pending', label: 'Extra county', amount: 75 }] } }

function harness({ available = true, raise, resolve } = {}) {
  const state = { orders: ORDERS }
  const deps = {
    available,
    raise: raise || vi.fn(async () => STORED),
    resolve: resolve || vi.fn(async () => STORED),
    setOrders: vi.fn((fn) => { state.orders = fn(state.orders) }),
    reloadActivity: vi.fn(),
    reloadOne: vi.fn(),
  }
  return { state, deps, actions: makeFeeActions(deps) }
}

describe('makeFeeActions', () => {
  it('unavailable: refused with a reason, nothing sent, nothing changed', async () => {
    const { deps, actions } = harness({ available: false })
    expect(await actions.raiseCharge(ORDERS[0], { label: 'x', amount: 5 })).toEqual({ ok: false, error: FEES_UNAVAILABLE })
    expect(await actions.resolveCharge(ORDERS[0], 'chg_1', 'approved')).toEqual({ ok: false, error: FEES_UNAVAILABLE })
    expect(deps.raise).not.toHaveBeenCalled(); expect(deps.resolve).not.toHaveBeenCalled()
    expect(deps.setOrders).not.toHaveBeenCalled(); expect(deps.reloadOne).not.toHaveBeenCalled()
  })

  it('raise: sends the label and amount; the stored order replaces only that order; activity re-read', async () => {
    const { state, deps, actions } = harness()
    expect(await actions.raiseCharge(ORDERS[0], { label: 'Extra county', amount: 75 })).toEqual({ ok: true })
    expect(deps.raise).toHaveBeenCalledWith('RTS-1', { label: 'Extra county', amount: 75 })
    expect(state.orders).toEqual([STORED, ORDERS[1]])
    expect(deps.reloadActivity).toHaveBeenCalledTimes(1)
    expect(deps.reloadOne).not.toHaveBeenCalled()
  })

  it('resolve: sends the fee id and decision; the stored order is shown; activity re-read', async () => {
    const { state, deps, actions } = harness()
    expect(await actions.resolveCharge(ORDERS[0], 'chg_1', 'declined')).toEqual({ ok: true })
    expect(deps.resolve).toHaveBeenCalledWith('RTS-1', 'chg_1', 'declined')
    expect(state.orders[0]).toBe(STORED)
    expect(deps.reloadActivity).toHaveBeenCalledTimes(1)
  })

  it('a refusal changes nothing locally, re-reads the order and returns the reason', async () => {
    for (const fail of [async () => { throw new Error('Fee not added: only staff can raise a fee.') }, () => { throw new Error('sync failure') }]) {
      const { state, deps, actions } = harness({ raise: vi.fn(fail), resolve: vi.fn(fail) })
      const r1 = await actions.raiseCharge(ORDERS[0], { label: 'x', amount: 5 })
      const r2 = await actions.resolveCharge(ORDERS[0], 'chg_1', 'approved')
      expect(r1.ok).toBe(false); expect(r2.ok).toBe(false)
      expect(r1.error).toMatch(/only staff|sync failure/)
      expect(deps.setOrders).not.toHaveBeenCalled()
      expect(state.orders).toBe(ORDERS)
      expect(deps.reloadOne).toHaveBeenCalledWith('RTS-1')
      expect(deps.reloadActivity).not.toHaveBeenCalled()
    }
  })

  it('a refusal without a message still reports a failure, never success', async () => {
    const { actions } = harness({ raise: vi.fn(async () => { throw {} }) })
    const r = await actions.raiseCharge(ORDERS[0], { label: 'x', amount: 5 })
    expect(r.ok).toBe(false); expect(r.error).toMatch(/nothing was confirmed/)
  })
})
