import React, { useState } from 'react'
import { Plus, Check, X, Clock } from 'lucide-react'
import { isAmountInRange, chargesOf, approvedChargesTotal } from '@domain'
import { useOrders } from '../context/OrderContext'
import { feesAvailable } from '../lib/backend'
import { money } from '../lib/billing'
import { fmtDate } from '../lib/dates'

// One additional-fee panel shared by every view of an order:
//   mode 'staff'  -- Admin / the production user at the typer stage. Sees every
//                    fee and its status; with canRaise, a form to raise one,
//                    which the client must approve before it can be billed.
//   mode 'client' -- the owning client. Approves or declines each pending fee;
//                    an approval is consent to bill, never a payment.
// Every change goes to the server (OrderContext.raiseCharge / resolveCharge)
// and shows only once stored: inputs clear only on success, a refusal is shown
// here, and nothing is changed on screen until the server answers. Renders
// nothing when this build does not offer fees (feesAvailable), and nothing for
// a client until a fee exists. An approved fee is added to the order's invoice
// (invoiceTotal); the billing-owner payment path is untouched.

export const RAISE_LABEL_MAX = 120
export const feesOf = chargesOf
export const approvedTotalOf = approvedChargesTotal
// The server's rule (services/api/src/charges.js validateRaise), checked here
// only so the button can say whether it would be accepted.
export const raiseInputOk = (label, amount) => {
  const l = String(label ?? '').trim()
  const raw = String(amount ?? '').trim()
  const a = Number(raw)
  return l.length >= 1 && l.length <= RAISE_LABEL_MAX && raw !== '' && Number.isFinite(a) && a > 0 && isAmountInRange(a)
}

// The panel's two actions, outside the component so they test without a DOM.
// Each waits for the server's answer: inputs clear only on success, and a
// refusal (or an unexpected answer) is shown, never a success.
export async function submitRaise({ order, label, amount, raiseCharge, setBusy, setError, clear }) {
  if (!raiseInputOk(label, amount)) return false
  setBusy('raise'); setError(null)
  const r = await raiseCharge(order, { label: String(label).trim(), amount: Number(String(amount).trim()) })
  setBusy(null)
  if (r && r.ok) { clear(); return true }
  setError((r && r.error) || 'Fee not added — nothing was confirmed.')
  return false
}
export async function submitDecision({ order, fee, decision, resolveCharge, setBusy, setError }) {
  setBusy(fee.id); setError(null)
  const r = await resolveCharge(order, fee.id, decision)
  setBusy(null)
  if (r && r.ok) return true
  setError((r && r.error) || 'Not recorded — nothing was confirmed.')
  return false
}

const STATUS_META = {
  pending:  { label: 'Awaiting client', color: '#b45309', bg: '#fef3c7' },
  approved: { label: 'Approved',        color: '#15803d', bg: '#dcfce7' },
  declined: { label: 'Declined',        color: '#b91c1c', bg: '#fee2e2' },
}

export default function OrderCharges({ order, mode = 'staff', canRaise = false, accent = '#2441E5', style }) {
  const { raiseCharge, resolveCharge } = useOrders() || {}
  const [label, setLabel] = useState('')
  const [amount, setAmount] = useState('')
  const [busy, setBusy] = useState(null)      // 'raise' | a fee id | null
  const [error, setError] = useState(null)

  if (!feesAvailable || !order) return null
  const charges = feesOf(order)
  if (mode === 'client' && !charges.length) return null

  const approved = approvedTotalOf(order)
  const canSubmit = raiseInputOk(label, amount) && !busy

  const submit = () => {
    if (!canSubmit) return
    submitRaise({ order, label, amount, raiseCharge, setBusy, setError, clear: () => { setLabel(''); setAmount('') } })
  }
  const decide = (fee, decision) => {
    if (busy) return
    submitDecision({ order, fee, decision, resolveCharge, setBusy, setError })
  }

  return (
    <div className="rounded-xl p-4" style={{ background: '#F9FBFD', border: '1px solid #DDE3EC', ...style }}>
      <div className="flex items-center justify-between gap-3 mb-2.5">
        <div className="text-[11px] font-semibold uppercase tracking-[0.12em]" style={{ color: '#3D5171' }}>Additional fees</div>
        {approved > 0 && (
          <div className="text-[11px]" style={{ color: '#15803d' }}><span className="font-semibold">{money(approved)}</span> approved · added to invoice</div>
        )}
      </div>

      {charges.length > 0 ? (
        <div className="space-y-1.5">
          {charges.map((c) => {
            const m = STATUS_META[c.status] || STATUS_META.pending
            return (
              <div key={c.id} className="flex items-center gap-2.5 px-3 py-2 rounded-lg" style={{ background: '#fff', border: '1px solid #DDE3EC' }}>
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium truncate" style={{ color: '#12284C' }}>{c.label}</div>
                  <div className="text-[10.5px]" style={{ color: '#5C6E8C' }}>
                    {mode === 'staff' && c.raisedBy ? `Raised by ${c.raisedBy}` : 'Added by Resolute'}
                    {c.resolvedAt ? ` · ${c.status === 'approved' ? 'approved' : 'declined'} ${fmtDate(c.resolvedAt)}` : ''}
                  </div>
                </div>
                <div className="text-[13px] font-semibold tabular-nums" style={{ color: '#12284C' }}>{money(c.amount)}</div>
                {mode === 'client' && c.status === 'pending' ? (
                  <div className="flex items-center gap-1.5">
                    <button type="button" onClick={() => decide(c, 'approved')} disabled={!!busy}
                      className="inline-flex items-center gap-1 text-[12px] font-semibold px-2.5 py-1.5 rounded-lg"
                      style={{ background: '#dcfce7', color: '#15803d', opacity: busy ? 0.6 : 1 }}><Check className="w-3.5 h-3.5" /> {busy === c.id ? 'Saving…' : 'Approve'}</button>
                    <button type="button" onClick={() => decide(c, 'declined')} disabled={!!busy}
                      className="inline-flex items-center gap-1 text-[12px] font-semibold px-2.5 py-1.5 rounded-lg"
                      style={{ background: '#fee2e2', color: '#b91c1c', opacity: busy ? 0.6 : 1 }}><X className="w-3.5 h-3.5" /> Decline</button>
                  </div>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide px-2 py-1 rounded-full"
                    style={{ background: m.bg, color: m.color }}>
                    {c.status === 'pending' && <Clock className="w-2.5 h-2.5" />}{m.label}
                  </span>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <p className="text-[12px]" style={{ color: '#5C6E8C' }}>No additional fees on this order.</p>
      )}

      {mode === 'client' && (
        <p className="text-[11px] mt-2.5 leading-snug" style={{ color: '#5C6E8C' }}>
          Approving a fee authorizes Resolute to bill it — it is added to this order's invoice. It is not a payment, and declining does not hold up your order.
        </p>
      )}

      {mode === 'staff' && canRaise && (
        <div className="mt-3 pt-3" style={{ borderTop: '1px solid #DDE3EC' }}>
          <div className="text-[10px] font-semibold uppercase tracking-[0.12em] mb-1.5" style={{ color: '#5C6E8C' }}>Raise a fee for client approval</div>
          <div className="flex items-stretch gap-2 flex-wrap">
            <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Reason (e.g. additional county)" maxLength={RAISE_LABEL_MAX}
              aria-label="Fee reason" disabled={busy === 'raise'}
              className="flex-1 min-w-[180px] text-[13px] px-2.5 py-2 rounded-lg" style={{ background: '#fff', border: '1px solid #DDE3EC', color: '#12284C' }} />
            <div className="flex items-center rounded-lg" style={{ background: '#fff', border: '1px solid #DDE3EC' }}>
              <span className="pl-2.5 text-[13px]" style={{ color: '#5C6E8C' }}>$</span>
              <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="0.00" aria-label="Fee amount"
                disabled={busy === 'raise'} className="w-[92px] text-[13px] px-1.5 py-2 bg-transparent outline-none tabular-nums" style={{ color: '#12284C' }} />
            </div>
            <button type="button" onClick={submit} disabled={!canSubmit}
              className="inline-flex items-center gap-1 text-[13px] font-semibold px-3 py-2 rounded-lg text-white"
              style={{ background: accent, opacity: canSubmit ? 1 : 0.5, cursor: canSubmit ? 'pointer' : 'not-allowed' }}>
              <Plus className="w-4 h-4" /> {busy === 'raise' ? 'Sending…' : 'Request'}
            </button>
          </div>
          <p className="text-[11px] mt-1.5" style={{ color: '#5C6E8C' }}>The client is asked to approve it; nothing is billed unless they do.</p>
        </div>
      )}

      {error && <p role="alert" className="text-[12px] mt-2.5" style={{ color: '#b91c1c' }}>{error}</p>}
    </div>
  )
}
