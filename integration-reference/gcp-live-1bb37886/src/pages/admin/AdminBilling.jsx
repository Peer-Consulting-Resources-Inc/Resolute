import React, { useEffect, useMemo, useState } from 'react'
import { DollarSign, CheckCircle, XCircle, AlertTriangle, FileText, Landmark, Plus, RefreshCw } from 'lucide-react'
import { useOrders } from '../../context/OrderContext'
import { useAuth } from '../../context/AuthContext'
import { VENDORS } from '../../data/mockData'
import { useClients, clientNameOf } from '../../lib/useClients'
import { placeLine } from '../../lib/counties'
import { isSupabaseConfigured, savePayoutLedger, openDocument, serverPayments, billingTermsAvailable, vendorPayoutsAvailable, backendName,
  verifyStatementPayment, setOrderPayout, markPayoutPaid, markSubscriptionPaid } from '../../lib/backend'
import { fmtDate } from '../../lib/dates'
import {
  TERMS, termByKey, getClientTerms, setClientTerms, hydrateClientTerms, canConfirmPayments,
  invoiceAmount, invoiceNumber, money, clientCodeOf, paymentOf, payStatusOf,
  PAY_STATUS, isBillable, dueDate, isOverdue, openStatement,
  confirmPayment, bouncePayment,
} from '../../lib/billing'
import {
  PAYOUT_CYCLES, cycleByKey, getVendorCycle, setVendorCycle, hydrateVendors, hydratePayouts,
  isAbsAssigned, payoutOf, needsFee, payoutDue, isPayoutOverdue,
  buildPayout, payPayout,
  readSubscriptions, writeSubscriptions, subscriptionNextDue, isSubscriptionDue,
  paySubscription, hydrateSubscriptions, persistSubscription,
} from '../../lib/payouts'

const Q = {
  card: '#ffffff', border: '#DDE3EC', text: '#12284C', muted: '#5C6E8C',
  faint: '#9AA8BF', shadow: '0 1px 3px rgba(0,0,0,0.08), 0 1px 2px rgba(0,0,0,0.04)',
}
const ACCENT = '#2441E5'
// GCP: confirming or bouncing goes to the server's payment endpoint (billing
// owner only, on the version reviewed); a statement is decided in one request;
// terms (a super admin's), fees, payouts and subscriptions go to their endpoints
// on the version read -- each change shown only once stored.
const API = backendName === 'gcp'
const termOf = (code) => (billingTermsAvailable ? getClientTerms(code) : 'per_order')

const Chip = ({ status }) => {
  const s = PAY_STATUS[status] || PAY_STATUS.unpaid
  return <span className="text-[11px] font-semibold px-2.5 py-1 rounded-full whitespace-nowrap"
    style={{ background: `${s.color}1a`, color: s.color }}>{s.label}</span>
}

export default function AdminBilling() {
  const { orders, updateOrder, verifyOrderPayment, refreshOrders } = useOrders()
  const { user } = useAuth()
  const vivek = canConfirmPayments(user)
  const superAdmin = !!user?.superAdmin
  const [view, setView] = useState('invoices')   // 'invoices' (money in) | 'payouts' (money out)
  const [filter, setFilter] = useState('all')
  const [, bump] = useState(0) // re-render after a terms change

  // Pull durable client terms into the local cache when Supabase is on.
  const [payNotice, setPayNotice] = useState(null)     // { ok, text }
  useEffect(() => {
    hydrateClientTerms().then(ok => {
      if (ok) bump(n => n + 1)
      else if (API && billingTermsAvailable) setPayNotice({ ok: false, text: 'Payment terms could not be loaded — due dates are shown per order until they are. Reload to try again.' })
    })
  }, [])
  // GCP: a super admin's change, shown once stored (a refusal says why).
  const changeTerms = async (code, termKey) => {
    const r = await setClientTerms(code, termKey)
    bump(n => n + 1)
    if (r && r.ok === false) {
      setPayNotice({ ok: false, text: `${code}: ${r.error}` })
      if (r.stale) hydrateClientTerms().then(() => bump(n => n + 1))
    }
  }
  // Company names come from the registry, not from the seven-company fixture.
  const clients = useClients()

  const billable = useMemo(() => orders.filter(isBillable), [orders])
  const byClient = useMemo(() => {
    const m = new Map()
    for (const o of billable) {
      const code = clientCodeOf(o) || '—'
      if (!m.has(code)) m.set(code, [])
      m.get(code).push(o)
    }
    return m
  }, [billable])

  const setPay = (o, p) => updateOrder({ ...o, workflow: { ...o.workflow, payment: p } })
  // GCP: one decision at a time per invoice; the row changes only once stored.
  const [deciding, setDeciding] = useState(null)       // order id in flight
  const decide = async (o, decision) => {
    if (deciding) return
    let reason = null
    if (decision === 'bounced') {
      reason = window.prompt(`Why did the payment for ${invoiceNumber(o)} bounce? (optional — the client sees this)`, '')
      if (reason === null) return
    }
    if (!serverPayments) { setPayNotice({ ok: false, text: 'Payments cannot be recorded right now — the Resolute service is not configured. Nothing was saved.' }); return }
    setDeciding(o.id); setPayNotice(null)
    const r = await verifyOrderPayment(o, decision, reason && reason.trim() ? reason.trim() : null)
    setDeciding(null)
    setPayNotice(r.ok
      ? { ok: true, text: `${invoiceNumber(o)}: payment ${decision === 'confirmed' ? 'confirmed — the invoice is paid' : 'marked bounced — the client was told'}.` }
      : { ok: false, text: `${invoiceNumber(o)}: ${r.error || 'not recorded'}${r.stale ? ' — nothing was recorded; the latest version is shown.' : ''}` })
  }
  const confirmOne = (o) => (API ? decide(o, 'confirmed') : setPay(o, confirmPayment(paymentOf(o), user?.name)))
  const bounceOne = (o) => (API ? decide(o, 'bounced') : setPay(o, bouncePayment(paymentOf(o), user?.name)))
  // Confirming a statement payment settles every order paid under that statementId.
  // GCP: one request for all of them, on the versions shown -- all or nothing.
  const confirmStatement = async (stmtId) => {
    const items = billable.filter(o => paymentOf(o)?.statementId === stmtId && payStatusOf(o) === 'marked')
    if (!API) { items.forEach(confirmOne); return }
    if (deciding) return
    setDeciding(stmtId); setPayNotice(null)
    const r = await verifyStatementPayment(stmtId, 'confirmed', items)
    setDeciding(null)
    refreshOrders({ force: true })
    setPayNotice(r.ok
      ? { ok: true, text: `${stmtId}: ${items.length} invoice${items.length === 1 ? '' : 's'} confirmed — the statement is paid.` }
      : { ok: false, text: `${stmtId}: ${r.error || 'not recorded'}${r.stale ? ' — nothing was recorded; the latest version is shown.' : ''}` })
  }

  const matches = (o) => {
    if (filter === 'all') return true
    if (filter === 'overdue') return isOverdue(o, termOf(clientCodeOf(o)))
    return payStatusOf(o) === filter
  }

  const totals = {
    outstanding: billable.filter(o => payStatusOf(o) !== 'confirmed').reduce((a, o) => a + invoiceAmount(o), 0),
    marked: billable.filter(o => payStatusOf(o) === 'marked').reduce((a, o) => a + invoiceAmount(o), 0),
    collected: billable.filter(o => payStatusOf(o) === 'confirmed').reduce((a, o) => a + invoiceAmount(o), 0),
    overdue: billable.filter(o => isOverdue(o, termOf(clientCodeOf(o)))).reduce((a, o) => a + invoiceAmount(o), 0),
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold" style={{ color: Q.text }}>Billing</h1>
          <p className="text-sm" style={{ color: Q.muted }}>
            {view === 'invoices'
              ? 'ACH & Check reconciliation · invoices issue after delivery'
              : 'Abstractor fees & subscriptions · paid from the Chase account'}
          </p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          {superAdmin && (
            <div className="flex rounded-lg overflow-hidden" style={{ border: `1px solid ${Q.border}` }}>
              {[['invoices', 'Client Invoices'], ['payouts', 'Vendor Payouts']].map(([k, l]) => (
                <button key={k} onClick={() => setView(k)}
                  className="px-3 py-1.5 text-xs font-semibold transition-all"
                  style={view === k
                    ? { background: `${ACCENT}14`, color: ACCENT }
                    : { background: Q.card, color: Q.muted }}>
                  {l}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {view === 'payouts' && superAdmin ? (
        vendorPayoutsAvailable
          ? <VendorPayouts orders={orders} updateOrder={updateOrder} refreshOrders={refreshOrders} user={user} vivek={vivek} />
          : (
            <div className="rounded-xl p-10 text-center" style={{ background: Q.card, border: `1px solid ${Q.border}` }} data-testid="payouts-unavailable">
              <Landmark className="w-8 h-8 mx-auto mb-2" style={{ color: Q.faint }} />
              <div className="text-sm font-semibold" style={{ color: Q.text }}>Vendor payouts and subscriptions are not connected on this service yet</div>
              <div className="text-xs mt-1" style={{ color: Q.muted }}>Nothing here is recorded or shown from sample data. Track abstractor fees and subscriptions outside the portal for now.</div>
            </div>
          )
      ) : (
      <>
      {payNotice && (
        <div role={payNotice.ok ? 'status' : 'alert'} data-testid="pay-notice" className="text-xs px-4 py-2.5 rounded-xl flex items-center justify-between gap-3"
          style={payNotice.ok
            ? { background: 'rgba(21,128,61,0.08)', border: '1px solid rgba(21,128,61,0.25)', color: '#15803d' }
            : { background: 'rgba(220,38,38,0.08)', border: '1px solid rgba(220,38,38,0.25)', color: '#dc2626' }}>
          <span>{payNotice.text}</span>
          <button onClick={() => setPayNotice(null)} className="font-semibold" style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer' }}>Dismiss</button>
        </div>
      )}
      {/* KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: 'Outstanding', value: totals.outstanding, color: '#b45309' },
          { label: 'Marked Paid (to confirm)', value: totals.marked, color: '#2441E5' },
          { label: 'Collected', value: totals.collected, color: '#15803d' },
          { label: 'Overdue', value: totals.overdue, color: '#dc2626' },
        ].map(k => (
          <div key={k.label} className="rounded-xl p-4" style={{ background: Q.card, border: `1px solid ${Q.border}`, boxShadow: Q.shadow }}>
            <div className="text-xl font-bold tabular-nums" style={{ color: k.color }}>{money(k.value)}</div>
            <div className="text-xs mt-0.5" style={{ color: Q.muted }}>{k.label}</div>
          </div>
        ))}
      </div>

      {/* Status filter */}
      <div className="flex items-center gap-2 flex-wrap">
        {[['all', 'All'], ['unpaid', 'Unpaid'], ['marked', 'Marked Paid'], ['confirmed', 'Paid'], ['bounced', 'Bounced'], ['overdue', 'Overdue']].map(([k, l]) => (
          <button key={k} onClick={() => setFilter(k)}
            className="px-3 py-1.5 rounded-lg text-xs font-medium border transition-all"
            style={filter === k
              ? { background: `${ACCENT}14`, border: `1px solid ${ACCENT}55`, color: Q.text }
              : { border: `1px solid ${Q.border}`, color: Q.muted, background: Q.card }}>
            {l}
          </button>
        ))}
      </div>

      {/* Per-client sections */}
      {[...byClient.entries()].map(([code, list]) => {
        const clientName = clientNameOf(clients, code)
        const termKey = termOf(code)
        const stmt = openStatement(orders, code, termKey)
        const rows = list.filter(matches)
        if (!rows.length && filter !== 'all') return null
        return (
          <div key={code} className="rounded-xl overflow-hidden" style={{ background: Q.card, border: `1px solid ${Q.border}`, boxShadow: Q.shadow }}>
            {/* Client header + terms editor */}
            <div className="flex items-center justify-between gap-3 flex-wrap px-4 py-3" style={{ borderBottom: `1px solid ${Q.border}` }}>
              <div>
                <div className="font-semibold text-sm" style={{ color: Q.text }}>{clientName || code}</div>
                <div className="text-xs" style={{ color: Q.faint }}>{code} · {termByKey(termKey).desc}</div>
              </div>
              {billingTermsAvailable ? (
              <label className="flex items-center gap-2 text-xs" style={{ color: Q.muted }}>
                Payment terms
                <select value={termKey} onChange={e => (API ? changeTerms(code, e.target.value) : (setClientTerms(code, e.target.value), bump(n => n + 1)))}
                  className="text-xs rounded-lg px-2 py-1.5"
                  style={{ border: `1px solid ${Q.border}`, background: Q.card, color: Q.text }}>
                  {TERMS.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
                </select>
              </label>
              ) : (
                <span className="text-xs" style={{ color: Q.faint }}>Payment terms: Per Order · statement terms are not connected on this service yet</span>
              )}
            </div>

            {/* Open statement banner (termed clients) */}
            {stmt && (
              <div className="flex items-center justify-between gap-3 flex-wrap px-4 py-2.5"
                style={{ background: `${ACCENT}0d`, borderBottom: `1px solid ${Q.border}` }}>
                <div className="text-xs flex items-center gap-2 flex-wrap" style={{ color: Q.muted }}>
                  <FileText className="w-3.5 h-3.5" style={{ color: ACCENT }} />
                  <span className="font-semibold" style={{ color: Q.text }}>{stmt.id}</span>
                  <span>{stmt.items.length} invoices · due {fmtDate(stmt.due)}</span>
                  {stmt.overdue && <span className="inline-flex items-center gap-1 font-semibold" style={{ color: '#dc2626' }}><AlertTriangle className="w-3 h-3" />Overdue</span>}
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-sm font-bold tabular-nums" style={{ color: Q.text }}>{money(stmt.total)}</span>
                  {vivek && stmt.items.some(o => payStatusOf(o) === 'marked' && paymentOf(o)?.statementId === stmt.id) && (
                    <button onClick={() => confirmStatement(stmt.id)} disabled={!!deciding}
                      className="text-xs font-semibold px-3 py-1.5 rounded-lg"
                      style={{ background: ACCENT, color: '#FFFFFF' }}>
                      Confirm Statement Received
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Invoice rows */}
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[760px]">
                <thead>
                  <tr style={{ borderBottom: `1px solid ${Q.border}` }}>
                    {['Invoice', 'Order', 'Delivered', 'Due', 'Method / Ref', 'Amount', 'Status', vivek ? 'Actions' : ''].map((h, i) => (
                      <th key={i} className="text-left text-[10px] font-semibold uppercase tracking-wider px-4 py-2.5" style={{ color: Q.faint }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map(o => {
                    const p = paymentOf(o)
                    const status = payStatusOf(o)
                    const overdue = isOverdue(o, termKey)
                    return (
                      <tr key={o.id} style={{ borderBottom: `1px solid ${Q.border}` }}>
                        <td className="px-4 py-3 font-medium whitespace-nowrap" style={{ color: Q.text }}>{invoiceNumber(o)}</td>
                        <td className="px-4 py-3 whitespace-nowrap" style={{ color: Q.muted }}>{o.id} · {o.type}</td>
                        <td className="px-4 py-3 whitespace-nowrap" style={{ color: Q.muted }}>{fmtDate(o.completed) || '—'}</td>
                        <td className="px-4 py-3 whitespace-nowrap" style={{ color: overdue ? '#dc2626' : Q.muted }}>
                          {fmtDate(dueDate(o, termKey)) || '—'}{overdue && ' ⚠'}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: Q.muted }}>
                          {p ? (
                            <>
                              {p.method} · <span className="font-mono">{p.reference || '—'}</span>
                              {(p.checkDoc?.url || p.checkDoc?.path || (p.checkDoc?.documentId && vivek)) && <> · <button onClick={() => openDocument(p.checkDoc)} className="underline" style={{ color: ACCENT, background:'none', border:'none', padding:0, font:'inherit', cursor:'pointer' }}>check</button></>}
                              {API && p.checkDoc?.documentId && !vivek && <span style={{ color: Q.faint }}> · scan on file (billing owner)</span>}
                              {p.statementId && <div style={{ color: Q.faint }}>{p.statementId}</div>}
                              {API && status === 'marked' && <div style={{ color: Q.faint }}>reported {fmtDate(p.markedAt) || '—'} · awaiting verification</div>}
                              {API && status === 'bounced' && <div style={{ color: '#dc2626' }}>bounced {fmtDate(p.bouncedAt)}{p.bounceReason ? ` — ${p.bounceReason}` : ''}</div>}
                            </>
                          ) : '—'}
                        </td>
                        <td className="px-4 py-3 font-semibold tabular-nums whitespace-nowrap" style={{ color: Q.text }}>{money(invoiceAmount(o))}</td>
                        <td className="px-4 py-3"><Chip status={status} /></td>
                        {vivek && (
                          <td className="px-4 py-3 whitespace-nowrap">
                            {status === 'marked' && (
                              <span className="inline-flex gap-1.5">
                                <button onClick={() => confirmOne(o)} title="Confirm deposit received" disabled={!!deciding}
                                  className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg"
                                  style={{ background: 'rgba(21,128,61,0.12)', color: '#15803d', opacity: deciding ? 0.5 : 1 }}>
                                  <CheckCircle className="w-3.5 h-3.5" /> {deciding === o.id ? 'Saving…' : 'Confirm'}
                                </button>
                                <button onClick={() => bounceOne(o)} title="Payment failed / bounced" disabled={!!deciding}
                                  className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg"
                                  style={{ background: 'rgba(220,38,38,0.10)', color: '#dc2626', opacity: deciding ? 0.5 : 1 }}>
                                  <XCircle className="w-3.5 h-3.5" /> Bounce
                                </button>
                              </span>
                            )}
                            {status === 'confirmed' && <span className="text-xs" style={{ color: Q.faint }}>by {p?.confirmedBy} · {fmtDate(p?.confirmedAt)}</span>}
                          </td>
                        )}
                      </tr>
                    )
                  })}
                  {!rows.length && (
                    <tr><td colSpan={8} className="px-4 py-6 text-center text-xs" style={{ color: Q.faint }}>No invoices match this filter.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )
      })}

      {billable.length === 0 && (
        <div className="rounded-xl p-10 text-center" style={{ background: Q.card, border: `1px solid ${Q.border}` }}>
          <DollarSign className="w-8 h-8 mx-auto mb-2" style={{ color: Q.faint }} />
          <div className="text-sm" style={{ color: Q.muted }}>No delivered orders to bill yet.</div>
        </div>
      )}
      </>
      )}
    </div>
  )
}

// ── Vendor Payouts (money out) ────────────────────────────────────────────────
// Orders the screener routed to ABS or Both owe the abstractor a fee. Super
// admins enter vendor + fee; only Vivek marks payouts (and subscriptions) paid.
function VendorPayouts({ orders, updateOrder, refreshOrders, user, vivek }) {
  const [, bump] = useState(0) // re-render after cycle change
  const [subs, setSubs] = useState(readSubscriptions)
  const [vendors, setVendors] = useState(API ? [] : VENDORS)
  // GCP: the server's ledger (order id -> payout, with its version), what could
  // not be read, and the outcome of the last change.
  const [ledger, setLedger] = useState({})
  const [loaded, setLoaded] = useState(!API)
  const [moneyNotice, setMoneyNotice] = useState(null)   // { ok, text }

  const reload = () => hydratePayouts().then(p => {
    if (!p) { setMoneyNotice({ ok: false, text: 'Vendor payouts and subscriptions could not be loaded — nothing here is shown from sample data. Reload to try again.' }); return }
    setVendors(p.vendors); setSubs(p.subscriptions)
    setLedger(Object.fromEntries(p.payouts.map(x => [x.orderId, x])))
    setLoaded(true); bump(n => n + 1)
  })
  // Hydrate the durable registry when Supabase is on (mock list otherwise).
  useEffect(() => {
    if (API) { reload(); return }
    hydrateVendors().then(v => { if (v) { setVendors(v); bump(n => n + 1) } })
    hydrateSubscriptions().then(s => { if (s) setSubs(s) })
  }, [])
  // GCP: show the outcome; on success (or a stale version) reload what is stored.
  const settle = (r, okText) => {
    setMoneyNotice(r.ok ? { ok: true, text: okText } : { ok: false, text: `${r.error || 'Not saved'}${r.stale ? ' — the latest version is shown.' : ''}` })
    if (r.ok || r.stale) { refreshOrders({ force: true }); reload() }
  }

  const eligible = useMemo(() => orders.filter(isAbsAssigned), [orders])
  const pending  = eligible.filter(needsFee)
  const accrued  = eligible.filter(o => payoutOf(o)?.status === 'accrued')
  const paid     = eligible.filter(o => payoutOf(o)?.status === 'paid')

  // workflow JSONB is authoritative for the UI; the vendor_payouts table is
  // the durable financial ledger mirrored on every transition.
  const setFee = async (o, vendor, amount) => {
    if (API) {
      const r = await setOrderPayout(o.id, { vendor, amount: Number(amount), updatedAt: ledger[o.id]?.updatedAt || null })
      settle(r, `${o.id}: fee of ${money(Number(amount))} accrued for ${vendor}.`)
      return
    }
    const payout = buildPayout({ vendor, amount, userName: user?.name })
    updateOrder({ ...o, workflow: { ...o.workflow, abstractorFee: payout } })
    if (isSupabaseConfigured) savePayoutLedger(o.id, payout)
  }
  const markPaid = async (o) => {
    if (API) {
      const r = await markPayoutPaid(o.id, { updatedAt: ledger[o.id]?.updatedAt || null })
      settle(r, `${o.id}: payout marked paid.`)
      return r
    }
    const payout = payPayout(payoutOf(o), user?.name)
    updateOrder({ ...o, workflow: { ...o.workflow, abstractorFee: payout } })
    if (isSupabaseConfigured) savePayoutLedger(o.id, payout)
  }
  // One vendor's open payouts, one after another; every outcome is reported.
  const markAllPaid = async (list) => {
    if (!API) { list.forEach(markPaid); return }
    let done = 0, failed = null
    for (const o of list) { const r = await markPaid(o); if (r?.ok) done++; else failed = failed || r }
    setMoneyNotice(failed
      ? { ok: false, text: `${done} of ${list.length} marked paid; ${failed.error || 'the rest were not recorded'}` }
      : { ok: true, text: `${done} payout${done === 1 ? '' : 's'} marked paid.` })
  }
  const changeCycle = async (v, cycleKey) => {
    if (!API) { setVendorCycle(v.code, cycleKey); bump(n => n + 1); return }
    const r = await setVendorCycle(v.code, cycleKey, v.updatedAt)
    if (r.ok) setVendors(vs => vs.map(x => (x.code === v.code ? { ...x, ...r.vendor } : x)))
    settle(r, `${v.name}: payout cycle set to ${cycleByKey(cycleKey).label}.`)
  }
  const paySub = async (s) => {
    if (API) {
      const r = await markSubscriptionPaid(s.id, s.updatedAt)
      settle(r, `${s.name}: marked paid.`)
      return
    }
    const next = paySubscription(s, user?.name)
    setSubs(writeSubscriptions(subs.map(x => x.id === s.id ? next : x)))
    persistSubscription(next)
  }

  const sum = (list) => list.reduce((a, o) => a + (payoutOf(o)?.amount || 0), 0)
  const overdueTotal = sum(accrued.filter(isPayoutOverdue))
  const subsDue = subs.filter(isSubscriptionDue)

  return (
    <>
      {moneyNotice && (
        <div role={moneyNotice.ok ? 'status' : 'alert'} data-testid="money-notice" className="text-xs px-4 py-2.5 rounded-xl flex items-center justify-between gap-3"
          style={moneyNotice.ok
            ? { background: 'rgba(21,128,61,0.08)', border: '1px solid rgba(21,128,61,0.25)', color: '#15803d' }
            : { background: 'rgba(220,38,38,0.08)', border: '1px solid rgba(220,38,38,0.25)', color: '#dc2626' }}>
          <span>{moneyNotice.text}</span>
          <button onClick={() => setMoneyNotice(null)} className="font-semibold" style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer' }}>Dismiss</button>
        </div>
      )}
      {API && loaded && vendors.length === 0 && (
        <div className="text-xs px-4 py-2.5 rounded-xl" style={{ background: 'rgba(18,40,76,0.04)', border: `1px solid ${Q.border}`, color: Q.muted }}>
          No vendors are registered yet — fees can be entered once the vendor registry has entries.
        </div>
      )}
      {/* KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: 'Accrued (to pay)', value: money(sum(accrued)), color: '#b45309' },
          { label: 'Overdue', value: money(overdueTotal), color: '#dc2626' },
          { label: 'Paid out', value: money(sum(paid)), color: '#15803d' },
          { label: 'Awaiting fee entry', value: pending.length, color: '#2441E5' },
        ].map(k => (
          <div key={k.label} className="rounded-xl p-4" style={{ background: Q.card, border: `1px solid ${Q.border}`, boxShadow: Q.shadow }}>
            <div className="text-xl font-bold tabular-nums" style={{ color: k.color }}>{k.value}</div>
            <div className="text-xs mt-0.5" style={{ color: Q.muted }}>{k.label}</div>
          </div>
        ))}
      </div>

      {/* Fee entry queue — ABS/Both orders with no vendor fee yet */}
      {pending.length > 0 && (
        <div className="rounded-xl overflow-hidden" style={{ background: Q.card, border: `1px solid ${Q.border}`, boxShadow: Q.shadow }}>
          <div className="px-4 py-3" style={{ borderBottom: `1px solid ${Q.border}` }}>
            <div className="font-semibold text-sm" style={{ color: Q.text }}>Awaiting Fee Entry</div>
            <div className="text-xs" style={{ color: Q.faint }}>Searches routed to abstractors — pick the vendor and enter the agreed fee</div>
          </div>
          {pending.map(o => <FeeEntryRow key={o.id} order={o} vendors={vendors} onSave={setFee} />)}
        </div>
      )}

      {/* Per-vendor payables */}
      {vendors.map(v => {
        const rows = eligible.filter(o => payoutOf(o)?.vendor === v.code)
        if (!rows.length) return null
        const cycleKey = getVendorCycle(v.code)
        const open = rows.filter(o => payoutOf(o).status === 'accrued')
        return (
          <div key={v.code} className="rounded-xl overflow-hidden" style={{ background: Q.card, border: `1px solid ${Q.border}`, boxShadow: Q.shadow }}>
            <div className="flex items-center justify-between gap-3 flex-wrap px-4 py-3" style={{ borderBottom: `1px solid ${Q.border}` }}>
              <div>
                <div className="font-semibold text-sm flex items-center gap-2" style={{ color: Q.text }}>
                  <Landmark className="w-4 h-4" style={{ color: ACCENT }} /> {v.name}
                </div>
                <div className="text-xs" style={{ color: Q.faint }}>{v.code} · {v.coverage} · {cycleByKey(cycleKey).desc}</div>
              </div>
              <div className="flex items-center gap-3 flex-wrap">
                <label className="flex items-center gap-2 text-xs" style={{ color: Q.muted }}>
                  Payout cycle
                  <select value={cycleKey} onChange={e => changeCycle(v, e.target.value)}
                    className="text-xs rounded-lg px-2 py-1.5"
                    style={{ border: `1px solid ${Q.border}`, background: Q.card, color: Q.text }}>
                    {PAYOUT_CYCLES.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
                  </select>
                </label>
                {vivek && open.length > 0 && (
                  <button onClick={() => markAllPaid(open)}
                    className="text-xs font-semibold px-3 py-1.5 rounded-lg"
                    style={{ background: ACCENT, color: '#FFFFFF' }}>
                    Mark {open.length} Paid · {money(sum(open))}
                  </button>
                )}
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[680px]">
                <thead>
                  <tr style={{ borderBottom: `1px solid ${Q.border}` }}>
                    {['Order', 'Routed', 'Screened', 'Due', 'Fee', 'Status', vivek ? 'Actions' : ''].map((h, i) => (
                      <th key={i} className="text-left text-[10px] font-semibold uppercase tracking-wider px-4 py-2.5" style={{ color: Q.faint }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map(o => {
                    const p = payoutOf(o)
                    const overdue = isPayoutOverdue(o)
                    return (
                      <tr key={o.id} style={{ borderBottom: `1px solid ${Q.border}` }}>
                        <td className="px-4 py-3 whitespace-nowrap font-medium" style={{ color: Q.text }}>{o.id} · {o.type}</td>
                        <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: Q.muted }}>
                          {o.workflow?.searchAssignment === 'both' ? 'Both (vendor share)' : 'ABS (Abstract)'}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap" style={{ color: Q.muted }}>{fmtDate(o.completedDates?.screener) || '—'}</td>
                        <td className="px-4 py-3 whitespace-nowrap" style={{ color: overdue ? '#dc2626' : Q.muted }}>
                          {fmtDate(payoutDue(o)) || '—'}{overdue && ' ⚠'}
                        </td>
                        <td className="px-4 py-3 font-semibold tabular-nums whitespace-nowrap" style={{ color: Q.text }}>{money(p.amount)}</td>
                        <td className="px-4 py-3">
                          <span className="text-[11px] font-semibold px-2.5 py-1 rounded-full whitespace-nowrap"
                            style={p.status === 'paid'
                              ? { background: 'rgba(21,128,61,0.10)', color: '#15803d' }
                              : { background: 'rgba(180,83,9,0.10)', color: '#b45309' }}>
                            {p.status === 'paid' ? 'Paid' : 'Accrued'}
                          </span>
                        </td>
                        {vivek && (
                          <td className="px-4 py-3 whitespace-nowrap">
                            {p.status === 'accrued' ? (
                              <button onClick={() => markPaid(o)}
                                className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg"
                                style={{ background: 'rgba(21,128,61,0.12)', color: '#15803d' }}>
                                <CheckCircle className="w-3.5 h-3.5" /> Mark Paid
                              </button>
                            ) : (
                              <span className="text-xs" style={{ color: Q.faint }}>by {p.paidBy} · {fmtDate(p.paidAt)}</span>
                            )}
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )
      })}

      {/* Recurring subscriptions */}
      <div className="rounded-xl overflow-hidden" style={{ background: Q.card, border: `1px solid ${Q.border}`, boxShadow: Q.shadow }}>
        <div className="px-4 py-3 flex items-center justify-between" style={{ borderBottom: `1px solid ${Q.border}` }}>
          <div>
            <div className="font-semibold text-sm flex items-center gap-2" style={{ color: Q.text }}>
              <RefreshCw className="w-4 h-4" style={{ color: ACCENT }} /> Subscriptions
            </div>
            <div className="text-xs" style={{ color: Q.faint }}>Title plants & services · {subsDue.length ? `${subsDue.length} due` : 'all current'}</div>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[560px]">
            <thead>
              <tr style={{ borderBottom: `1px solid ${Q.border}` }}>
                {['Service', 'Cycle', 'Next Due', 'Amount', 'Last Paid', vivek ? 'Actions' : ''].map((h, i) => (
                  <th key={i} className="text-left text-[10px] font-semibold uppercase tracking-wider px-4 py-2.5" style={{ color: Q.faint }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {subs.map(s => {
                const due = isSubscriptionDue(s)
                return (
                  <tr key={s.id} style={{ borderBottom: `1px solid ${Q.border}` }}>
                    <td className="px-4 py-3 whitespace-nowrap font-medium" style={{ color: Q.text }}>{s.name}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: Q.muted }}>{cycleByKey(s.cycle).label}</td>
                    <td className="px-4 py-3 whitespace-nowrap" style={{ color: due ? '#dc2626' : Q.muted }}>{fmtDate(subscriptionNextDue(s))}{due && ' ⚠'}</td>
                    <td className="px-4 py-3 font-semibold tabular-nums whitespace-nowrap" style={{ color: Q.text }}>{money(s.amount)}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: Q.faint }}>
                      {s.lastPaidAt ? `${fmtDate(s.lastPaidAt)}${s.paidBy ? ` · ${s.paidBy}` : ''}` : 'Never'}
                    </td>
                    {vivek && (
                      <td className="px-4 py-3 whitespace-nowrap">
                        {due && (
                          <button onClick={() => paySub(s)}
                            className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg"
                            style={{ background: 'rgba(21,128,61,0.12)', color: '#15803d' }}>
                            <CheckCircle className="w-3.5 h-3.5" /> Mark Paid
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {eligible.length === 0 && (
        <div className="rounded-xl p-10 text-center" style={{ background: Q.card, border: `1px solid ${Q.border}` }}>
          <Landmark className="w-8 h-8 mx-auto mb-2" style={{ color: Q.faint }} />
          <div className="text-sm" style={{ color: Q.muted }}>No searches routed to abstractors yet. Payables appear when a screener assigns ABS or Both.</div>
        </div>
      )}
    </>
  )
}

// One pending ABS order: vendor select + fee input → accrues the payable.
function FeeEntryRow({ order, vendors, onSave }) {
  const [vendor, setVendor] = useState('')
  const [amount, setAmount] = useState('')
  const ready = vendor && Number(amount) > 0
  return (
    <div className="flex items-center gap-3 flex-wrap px-4 py-3" style={{ borderBottom: `1px solid ${Q.border}` }}>
      <div className="flex-1 min-w-[180px]">
        <span className="font-medium text-sm" style={{ color: Q.text }}>{order.id}</span>
        <span className="text-xs ml-2" style={{ color: Q.muted }}>
          {[order.type, placeLine(order.county, order.state)].filter(Boolean).join(' · ')} · {order.workflow?.searchAssignment === 'both' ? 'Both' : 'ABS'}
        </span>
      </div>
      <select value={vendor} onChange={e => setVendor(e.target.value)}
        className="text-xs rounded-lg px-2 py-1.5"
        style={{ border: `1px solid ${Q.border}`, background: Q.card, color: Q.text }}>
        <option value="">Select vendor…</option>
        {vendors.map(v => <option key={v.code} value={v.code}>{v.name}</option>)}
      </select>
      <input type="number" min="0" step="5" value={amount} onChange={e => setAmount(e.target.value)}
        placeholder="Fee $" className="text-xs rounded-lg px-2 py-1.5 w-24"
        style={{ border: `1px solid ${Q.border}`, background: Q.card, color: Q.text }} />
      <button disabled={!ready} onClick={() => onSave(order, vendor, amount)}
        className="inline-flex items-center gap-1 text-xs font-semibold px-3 py-1.5 rounded-lg"
        style={{ background: ready ? ACCENT : Q.border, color: '#FFFFFF', cursor: ready ? 'pointer' : 'not-allowed' }}>
        <Plus className="w-3.5 h-3.5" /> Accrue
      </button>
    </div>
  )
}
