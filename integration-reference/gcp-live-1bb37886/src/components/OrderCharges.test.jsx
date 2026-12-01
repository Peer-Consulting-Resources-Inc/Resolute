// The additional-fee panel (src/components/OrderCharges.jsx). Rendered to static
// markup (no DOM in this suite) for what each viewer sees, and its two actions
// driven directly: inputs clear only when the server stored the fee, and a
// refusal is shown -- never a success. The build flag is mocked per test.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ feesAvailable: true }))
// lib/billing (money) reads the provider's identity at import on the live tree.
vi.mock('../lib/backend', () => ({
  get feesAvailable() { return h.feesAvailable },
  isSupabaseConfigured: false, backendName: 'gcp', billingTermsAvailable: false,
  fetchClientTerms: async () => null, saveClientTerms: async () => ({ ok: false }),
}))
vi.mock('../context/OrderContext', () => ({ useOrders: () => ({ raiseCharge: vi.fn(), resolveCharge: vi.fn() }) }))

const { default: OrderCharges, feesOf, approvedTotalOf, raiseInputOk, submitRaise, submitDecision, RAISE_LABEL_MAX } = await import('./OrderCharges')

const PENDING = { id: 'chg_1', label: 'Extra county', amount: 75, raisedBy: 'Ada Admin', raisedByRole: 'admin', raisedAt: '2026-11-30', status: 'pending', resolvedAt: null }
const APPROVED = { ...PENDING, id: 'chg_0', label: 'Courier', amount: 40, status: 'approved', resolvedAt: '2026-11-29' }
const order = (fees) => ({ id: 'RTS-1', workflow: fees === undefined ? {} : { pendingCharges: fees } })
const html = (props) => renderToStaticMarkup(<OrderCharges {...props} />)

beforeEach(() => { h.feesAvailable = true })

describe('what each viewer sees', () => {
  it('nothing at all when this build does not offer fees', () => {
    h.feesAvailable = false
    expect(html({ order: order([PENDING]), mode: 'staff', canRaise: true })).toBe('')
    expect(html({ order: order([PENDING]), mode: 'client' })).toBe('')
  })

  it('a client sees nothing until a fee exists', () => {
    expect(html({ order: order(), mode: 'client' })).toBe('')
    expect(html({ order: order([]), mode: 'client' })).toBe('')
  })

  it('a client sees a pending fee with Approve / Decline, never the staff name', () => {
    const out = html({ order: order([PENDING]), mode: 'client' })
    expect(out).toContain('Extra county'); expect(out).toContain('$75.00')
    expect(out).toContain('Approve'); expect(out).toContain('Decline')
    expect(out).toContain('Added by Resolute'); expect(out).not.toContain('Ada Admin')
    expect(out).toContain('not a payment')
  })

  it('a decided fee shows its status, not buttons; the approved total is shown as added to the invoice', () => {
    const out = html({ order: order([APPROVED]), mode: 'client' })
    expect(out).toContain('Approved'); expect(out).not.toContain('Decline')
    expect(out).toContain('$40.00</span> approved · added to invoice')
    expect(out).toContain('added to this order&#x27;s invoice')
  })

  it('staff see who raised each fee; the raise form only with canRaise', () => {
    const withForm = html({ order: order([PENDING]), mode: 'staff', canRaise: true })
    expect(withForm).toContain('Raised by Ada Admin'); expect(withForm).toContain('Awaiting client')
    expect(withForm).toContain('Raise a fee for client approval')
    expect(withForm).not.toContain('>Approve')
    const readOnly = html({ order: order([PENDING]), mode: 'staff' })
    expect(readOnly).not.toContain('Raise a fee')
    expect(html({ order: order(), mode: 'staff' })).toContain('No additional fees on this order.')
  })
})

describe('helpers', () => {
  it('feesOf / approvedTotalOf read only a list, and only approved fees count', () => {
    expect(feesOf(order())).toEqual([]); expect(feesOf({ workflow: { pendingCharges: {} } })).toEqual([]); expect(feesOf(null)).toEqual([])
    expect(approvedTotalOf(order([PENDING, APPROVED, { ...APPROVED, id: 'x', status: 'declined', amount: 999 }]))).toBe(40)
  })

  it('raiseInputOk mirrors the server rule: label 1-120, amount > 0 and within the limit', () => {
    expect(raiseInputOk('Extra county', '75')).toBe(true)
    expect(raiseInputOk('  x  ', '0.01')).toBe(true)
    expect(raiseInputOk('x'.repeat(RAISE_LABEL_MAX), '1000000')).toBe(true)
    for (const [l, a] of [['', '5'], ['   ', '5'], ['x'.repeat(RAISE_LABEL_MAX + 1), '5'], ['x', ''], ['x', '0'], ['x', '-1'], ['x', 'abc'], ['x', '1000000.01'], ['x', 'Infinity']]) {
      expect(raiseInputOk(l, a), `${l.length}/${a}`).toBe(false)
    }
  })
})

describe('actions', () => {
  const spies = () => ({ setBusy: vi.fn(), setError: vi.fn(), clear: vi.fn() })

  it('raise: clears the inputs only once the server stored the fee', async () => {
    const s = spies(); const raiseCharge = vi.fn(async () => ({ ok: true }))
    expect(await submitRaise({ order: order(), label: ' Extra county ', amount: ' 75 ', raiseCharge, ...s })).toBe(true)
    expect(raiseCharge).toHaveBeenCalledWith(order(), { label: 'Extra county', amount: 75 })
    expect(s.clear).toHaveBeenCalledTimes(1); expect(s.setError).toHaveBeenLastCalledWith(null)
    expect(s.setBusy.mock.calls).toEqual([['raise'], [null]])
  })

  it('raise: a refusal keeps the inputs and shows the reason', async () => {
    const s = spies(); const raiseCharge = vi.fn(async () => ({ ok: false, error: 'Fee not added: only staff can raise a fee.' }))
    expect(await submitRaise({ order: order(), label: 'x', amount: '5', raiseCharge, ...s })).toBe(false)
    expect(s.clear).not.toHaveBeenCalled()
    expect(s.setError).toHaveBeenLastCalledWith('Fee not added: only staff can raise a fee.')
  })

  it('raise: invalid input sends nothing', async () => {
    const s = spies(); const raiseCharge = vi.fn()
    expect(await submitRaise({ order: order(), label: '', amount: '5', raiseCharge, ...s })).toBe(false)
    expect(raiseCharge).not.toHaveBeenCalled(); expect(s.setBusy).not.toHaveBeenCalled()
  })

  it('decide: sends the fee and decision; a refusal (or no answer) is shown, never success', async () => {
    let s = spies(); const ok = vi.fn(async () => ({ ok: true }))
    expect(await submitDecision({ order: order([PENDING]), fee: PENDING, decision: 'approved', resolveCharge: ok, ...s })).toBe(true)
    expect(ok).toHaveBeenCalledWith(order([PENDING]), 'chg_1', 'approved')
    expect(s.setError).toHaveBeenLastCalledWith(null)
    s = spies()
    expect(await submitDecision({ order: order([PENDING]), fee: PENDING, decision: 'declined', resolveCharge: vi.fn(async () => ({ ok: false, error: 'Not recorded: charge is not pending.' })), ...s })).toBe(false)
    expect(s.setError).toHaveBeenLastCalledWith('Not recorded: charge is not pending.')
    s = spies()
    expect(await submitDecision({ order: order([PENDING]), fee: PENDING, decision: 'declined', resolveCharge: vi.fn(async () => undefined), ...s })).toBe(false)
    expect(s.setError).toHaveBeenLastCalledWith(expect.stringMatching(/nothing was confirmed/))
  })
})
