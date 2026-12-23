import React, { useState } from 'react'
import { Routes, Route, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { motion } from 'framer-motion'
import Layout from '../../components/Layout'
import DocUpload from '../../components/DocUpload'
import { useAuth } from '../../context/AuthContext'
import { useOrders } from '../../context/OrderContext'
import { useSupport } from '../../context/SupportContext'
import { displayClient, nextRoleFor, roleAfterFor, lineItemsOf, hasStagePlan } from '../../data/mockData'
import SubOrders from '../../components/SubOrders'
import { LayoutDashboard, Layers, CheckCircle, Send, ChevronRight, FileText, Keyboard, Clock, Inbox, Files, Bell, RotateCcw } from 'lucide-react'
import FulfillmentScreen from '../typer/fulfillment/FulfillmentScreen'
import AttachedDocs from '../../components/AttachedDocs'
import OrderMessages from '../../components/OrderMessages'
import OrderDetailLayout, { DetailGrid, Panel, ActivityTab } from '../../components/OrderDetailLayout'
import NotificationSettings from '../../components/NotificationSettings'
import { ROLE_COLOR } from '../../lib/ui'
import { emailDeliveryOffered } from '../../lib/backend'
import { useProfiles } from '../../lib/useProfiles'
import { worksOnDesk } from '../../lib/workspace'
import { placeLine } from '../../lib/counties'
import { fmtDate } from '../../lib/dates'
import { useDocumentsOfKind } from '../../lib/orderDocuments'
import { useUploadsPending } from '../../lib/uploads'

const NAV = [
  { path: '/user',          label: 'Dashboard', icon: LayoutDashboard },
  { path: '/user/completed',label: 'Completed', icon: CheckCircle },
  { path: '/user/notifications', label: 'Notifications', icon: Bell },
]

// Stage each order is currently waiting on (first uncompleted production role).
const STAGE = {
  screener: { label: 'Screening',    color: '#2441E5', verb: 'Screen & assign' },
  searchqc: { label: 'Search QC',    color: '#7c3aed', verb: 'Review' },
  examiner: { label: 'Examination',  color: '#a16207', verb: 'Examine & upload' },
  typer:    { label: 'Typing',       color: '#0e7490', verb: 'Type commitment' },
  qc:       { label: 'Typing QC',    color: '#9333ea', verb: 'Review' },
  delivery: { label: 'Delivery',     color: '#b45309', verb: 'Deliver to client' },
}
const pick = (from, keys) => Object.fromEntries(keys.filter(k => from[k] !== undefined).map(k => [k, from[k]]))
const ASSIGN = [['in_house', 'In-House'], ['abs', 'ABS (Abstract)'], ['both', 'Both']]

// Who an order on the desk belongs to -- shown to an admin, who works any of them.
function OwnerName({ id }) {
  const owner = useProfiles().find(p => p.id === id)
  return <>{owner?.name || (id ? 'a production user' : 'nobody yet')}</>
}

// Full-page order detail that adapts to whichever stage the order is in.
// Route: /user/orders/:id  (the typing stage hands off to the full
// fulfillment screen at /user/order/:id).
function OperatorOrderPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  // ?tab= opens a tab directly (a notification about the order's messages).
  const [params] = useSearchParams()
  const { user } = useAuth()
  const { orders, completeStep, returnToAdmin, advanceInSeat, partialHandoff, routeStep, rejectQc } = useOrders()
  const { getOrderThread, getOrderNotes } = useSupport()
  const order = orders.find(o => o.id === id)
  const role = order ? nextRoleFor(order) : null
  const meta = STAGE[role] || {}

  const [assignment, setAssignment] = useState(order?.workflow?.searchAssignment || null)
  // Where nothing can be emailed (GCP mode) the package is delivered in the
  // portal only -- the screen never offers or records an email nobody sends.
  const [method, setMethod] = useState(emailDeliveryOffered ? (order?.workflow?.deliveryMethod || 'email') : 'portal')
  const [notes, setNotes] = useState('')
  // The files of the stage being worked. The first is the one named on the order
  // (as ever); the others belong to the order by their kind.
  const docKind = role === 'examiner' ? 'examiner' : 'screener'
  const docs = useDocumentsOfKind(order, docKind)
  const uploading = useUploadsPending(order?.id, docKind)

  if (!order) return (
    <div className="max-w-lg mx-auto flex flex-col items-center justify-center min-h-[50vh] text-center gap-4">
      <div className="text-sm" style={{ color:'#5C6E8C' }}>Order not found, or it isn’t assigned to your desk.</div>
      <button onClick={() => navigate('/user')} className="btn-primary text-sm px-5 py-2.5">Back to Workspace</button>
    </div>
  )

  // Actionable only when the order is on the Production Desk with a stage left to
  // work; delivered or parked-with-Admin is view-only (Sagar's guard).
  const isActionable = order.status !== 'delivered' && !!role && worksOnDesk(order, user)
  const isAdmin = user?.role === 'admin'
  // Routing model (E2): a PLANNED order moves to the next stage's pre-assigned
  // owner on completion — no Admin gate, and the worker never picks who gets it.
  // `routeStep` builds the exact move the DB guard accepts. Orders placed before
  // plans existed fall back to the legacy paths (single-seating in-seat, or the
  // every-stage Admin gate), so nothing in flight breaks.
  const planned = hasStagePlan(order)
  const single = order.workflow?.singleSeating
  const advance = (workflowPatch) => {
    if (!isActionable) return   // never write a view-only order, even if called directly
    if (planned) {
      routeStep(order.id, role, user?.name, notes || 'production desk', workflowPatch || {})
    } else if (single) {
      advanceInSeat(order.id, role, user?.name, notes || 'production desk', workflowPatch || {})
    } else if (role === 'delivery') {
      completeStep(order.id, role, user?.name, notes || 'production desk', workflowPatch || {})
    } else {
      returnToAdmin(order.id, role, user?.name, notes || 'production desk', workflowPatch || {})
    }
    navigate('/user')
  }
  // Can't finish this order — hand it back to Admin with an internal note; Admin
  // reassigns it to someone else (single-seating partial handoff).
  const handoff = () => {
    if (!isActionable) return
    partialHandoff(order.id, notes.trim(), user?.name)
    navigate('/user')
  }
  // QC: reject the package and send it back for corrections — Search QC to the
  // plan's screener, Typing QC to the plan's typer (the stage is `role`). A note
  // is required so the re-work owner knows what to fix.
  const reject = () => {
    if (!isActionable || !notes.trim()) return
    rejectQc(order.id, notes.trim(), user?.name, role)
    navigate('/user')
  }
  const submittedDoc = (d) => (d.documentId && d.documentId === order.workflow?.[`${docKind}Doc`]?.documentId ? 'already submitted with this order' : null)
  // The one named on the order: the one already named, else this person's own
  // rather than one an earlier worker left behind.
  const main = docs.documents.find(submittedDoc) || docs.documents.find(d => d.mine) || docs.documents[0]
  const doc = main ? { ...pick(main, ['id', 'documentId', 'name', 'type', 'size', 'url', 'path']), status: 'done' } : null
  const canSubmit = isActionable && (role === 'screener' ? !!assignment && !uploading
    : role === 'examiner' ? !!doc && !uploading
    : true)
  const msgCount = getOrderThread(order.id).length + getOrderNotes(order.id).length

  const TABS = [
    { key:'stage', label: meta.label || 'Stage', icon:Layers, render: () => !isActionable ? (
      <Panel title="View only">
        <p className="text-sm" style={{ color: '#3D5171' }}>This order is not currently assigned to the Production Desk for action.</p>
      </Panel>
    ) : (
      <div className="space-y-4">
        {isAdmin && (
          <p role="note" className="rounded-xl px-4 py-3 text-[13px]" style={{ background: 'rgba(36,65,229,0.08)', border: '1px solid rgba(36,65,229,0.28)', color: '#1B34C4' }}>
            This stage is assigned to <OwnerName id={order.assignedUserId} />. If you complete it, it is recorded under your name.
          </p>
        )}
        {role === 'screener' && (
          <>
            <Panel title="Assign search to">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {ASSIGN.map(([k, l]) => (
                  <button key={k} onClick={() => setAssignment(k)}
                    className="py-2.5 rounded-lg text-xs font-semibold transition-all"
                    style={assignment === k
                      ? { background: `${ROLE_COLOR}28`, color: ROLE_COLOR, border: `1px solid ${ROLE_COLOR}55` }
                      : { background: 'rgba(18,40,76,0.05)', color: '#5C6E8C', border: '1px solid rgba(18,40,76,0.08)' }}>
                    {l}
                  </button>
                ))}
              </div>
            </Panel>
            <Panel title="Search documents" hint="Optional at this stage.">
              <DocUpload orderId={order.id} kind="screener" docs={docs} keep={submittedDoc} accent={ROLE_COLOR} />
            </Panel>
          </>
        )}
        {role === 'examiner' && (
          <Panel title="Researched documents" hint="At least one is required before this stage can be completed.">
            <DocUpload orderId={order.id} kind="examiner" docs={docs} keep={submittedDoc} accent={ROLE_COLOR} />
          </Panel>
        )}
        {role === 'typer' && (
          <div className="p-4 rounded-xl" style={{ background: 'rgba(0,184,217,0.10)', border: '1px solid rgba(0,184,217,0.25)' }}>
            <div className="flex items-center gap-2 mb-1"><Keyboard className="w-4 h-4" style={{ color: '#0e7490' }} />
              <span className="font-semibold text-sm" style={{ color: '#12284C' }}>Type the commitment</span></div>
            <p className="text-xs mb-3" style={{ color: '#3D5171' }}>Opens the full sectioned fulfillment form. Submit there to record typing complete.</p>
            <button onClick={() => navigate(`/user/order/${order.id}`)}
              className="btn-primary text-sm py-2.5 w-full flex items-center justify-center gap-2">
              <FileText className="w-4 h-4" /> Open Fulfillment Form
            </button>
          </div>
        )}
        {role === 'delivery' && (
          <Panel title="Delivery method">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {[...(emailDeliveryOffered ? [['email', 'Email']] : []), ['portal', 'Client Portal']].map(([k, l]) => (
                <button key={k} onClick={() => setMethod(k)}
                  className="py-2.5 rounded-xl text-sm font-medium transition-all border"
                  style={method === k
                    ? { background: `${ROLE_COLOR}22`, border: `1px solid ${ROLE_COLOR}55`, color: '#12284C' }
                    : { border: '1px solid rgba(18,40,76,0.08)', color: '#5C6E8C' }}>
                  {l}
                </button>
              ))}
            </div>
            <p className="text-[11px]" style={{ color: '#5C6E8C' }}>
              {method === 'email' ? 'Full package + invoice emailed to the client.' : 'Package posted to the client portal; invoice reflected there.'}
            </p>
            {!emailDeliveryOffered && (
              <p className="text-[11px]" style={{ color: '#5C6E8C' }}>
                Email delivery is not connected: nobody is emailed. The client sees the completed order and its documents in the portal and gets a portal notification.
              </p>
            )}
          </Panel>
        )}
        {(role === 'qc' || role === 'searchqc') && (() => {
          // Both QC gates share this panel. Pass routes to the plan's next stage
          // (Search QC → Examiner, Typing QC → Delivery); Reject returns the order
          // for re-work (Search QC → Screener, Typing QC → Typer).
          const passLabel = STAGE[roleAfterFor(order, role)]?.label || 'the next stage'
          const reworkLabel = role === 'searchqc' ? 'Screener' : 'Typer'
          return (
            <>
              <Panel title={meta.label} hint={role === 'searchqc'
                ? 'Review the search package before examination.'
                : 'Review the typed commitment and source documents before delivery.'}>
                <p className="text-sm" style={{ color: '#3D5171' }}>
                  Verify the search instructions, source documents and work so far. Pass the order on to {passLabel},
                  or send it back to the {reworkLabel} with the corrections required.
                </p>
              </Panel>
              <Panel title="QC comments" hint="Required when sending back for corrections.">
                <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={3}
                  placeholder="Corrections required, or notes on approval…" className="input-field text-sm resize-none" />
              </Panel>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button disabled={!isActionable}
                  onClick={() => advance({ qcReview: { result: 'passed', note: notes || '', by: user?.name, at: new Date().toISOString().slice(0, 10), stage: role } })}
                  className="btn-primary text-sm py-2.5 flex items-center justify-center gap-2"
                  style={{ opacity: isActionable ? 1 : 0.5 }}>
                  <CheckCircle className="w-4 h-4" /> Pass → {passLabel}
                </button>
                <button type="button" disabled={!isActionable || !notes.trim()} onClick={reject}
                  className="text-sm py-2.5 rounded-lg font-semibold flex items-center justify-center gap-2"
                  style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c',
                    opacity: (isActionable && notes.trim()) ? 1 : 0.55, cursor: (isActionable && notes.trim()) ? 'pointer' : 'not-allowed' }}>
                  <RotateCcw className="w-4 h-4" /> Reject — Corrections Required
                </button>
              </div>
            </>
          )
        })()}
        {role !== 'typer' && role !== 'qc' && role !== 'searchqc' && (
          <>
            <Panel title="Notes">
              <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={3}
                placeholder={(single || planned) ? 'Notes, or a reason if you escalate to Admin…' : 'Notes (optional)…'} className="input-field text-sm resize-none" />
            </Panel>
            {uploading && (role === 'screener' || role === 'examiner') && (
              <p role="note" className="text-[12px]" style={{ color: '#a16207' }}>
                {uploading === 'busy' ? 'You can submit once the files have finished uploading.' : 'A file was not uploaded: retry it or remove it before submitting.'}
              </p>
            )}
            <button disabled={!canSubmit}
              onClick={() => advance(
                role === 'screener' ? { searchAssignment: assignment, screenerDoc: doc }
                : role === 'examiner' ? { examinerDoc: doc }
                : role === 'delivery' ? { deliveryMethod: method, invoiceVisibleToClient: method === 'portal' }
                : null)}
              className="btn-primary w-full text-sm py-2.5 flex items-center justify-center gap-2"
              style={{ opacity: canSubmit ? 1 : 0.5, cursor: canSubmit ? 'pointer' : 'not-allowed' }}>
              <Send className="w-4 h-4" /> Submit
            </button>
            {/* Stuck on a disruption or query? Escalate to Admin with a note — the
                only way a production user reaches Admin mid-order (the order never
                passes user→user). Shown whenever the order stays on this desk. */}
            {(single || planned) && role !== 'delivery' && (
              <button onClick={handoff} disabled={!notes.trim()} type="button"
                className="w-full text-sm py-2 mt-1 rounded-lg font-medium flex items-center justify-center gap-2"
                title="Send this order to Admin with your note for a disruption or query"
                style={{ background:'transparent', border:'1px solid rgba(18,40,76,0.15)',
                  color: notes.trim() ? '#a16207' : '#9AA8BF', cursor: notes.trim() ? 'pointer' : 'not-allowed' }}>
                {isAdmin ? 'Return to the Admin queue' : 'Escalate to Admin'}{notes.trim() ? '' : ' (add a note first)'}
              </button>
            )}
          </>
        )}
      </div>
    )},
    { key:'overview', label:'Overview', icon:FileText, render: () => {
      const items = lineItemsOf(order)
      return (
        <div className="space-y-4">
          <DetailGrid items={[
            ['Client file #', order.clientFileNo || '—'],
            ['Property', items.length > 1 ? `${items.length} properties — see sub-orders` : (order.workflow?.intake?.propertyAddress || '—')],
            ['Search Type', order.type], ['County', order.county], ['State', order.state],
            ...[['Buyer', 'buyer'], ['Seller', 'seller'], ['Parcel No.', 'parcelNumberAPN']].map(([k, key]) => [k, order.workflow?.intake?.[key]]).filter(([, v]) => v),
            ['Priority', order.priority?.toUpperCase()], ['ETA', fmtDate(order.eta)], ['Current stage', meta.label],
          ]} />
          <SubOrders order={order} />
        </div>
      )
    }},
    { key:'files', label:'Files', icon:Files, render: () => (
      <Panel title="Attached documents"><AttachedDocs order={order} /></Panel>
    )},
    { key:'messages', label:'Messages', icon:Inbox, badge: msgCount || null, render: () => (
      <Panel>
        <OrderMessages order={order} accent={ROLE_COLOR} />
        {isAdmin && (
          <button type="button" onClick={() => navigate(`/admin/orders/${encodeURIComponent(order.id)}?tab=inbox`)}
            className="text-xs font-semibold underline" style={{ color: ROLE_COLOR }}>Reply to the client in the Admin workspace</button>
        )}
      </Panel>
    )},
    { key:'activity', label:'Activity', icon:Clock, render: () => (
      <ActivityTab order={order} accent={ROLE_COLOR} />
    )},
  ]

  return (
    <OrderDetailLayout order={order} user={user} accent={ROLE_COLOR}
      backTo="/user" backLabel="Back to Workspace" tabs={TABS} initialTab={params.get('tab') || undefined}
      statusPill={
        <span className="text-[10px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-md"
          style={{ background: `${meta.color}22`, color: meta.color }}>{meta.label}</span>
      } />
  )
}

const Lbl = ({ children }) => (
  <label className="block text-xs font-semibold uppercase tracking-wider mb-2" style={{ color: '#5C6E8C' }}>{children}</label>
)

// This queue lists only the orders Admin has routed to the desk. A routed order
// stays with the desk start to finish; between steps it parks with Admin for
// approval and shows here read-only until re-approved.
//
// The filter is a queue, not a boundary: orders_read is `is_staff()`, so every
// staff account — this desk included — can read any order row it asks for by id.
// Writes are scoped (orders_update_assigned, fulfillments_write_owner), so a
// foreign order can be read but not changed.
function OperatorHome() {
  const { user } = useAuth()
  const { orders } = useOrders()
  const navigate = useNavigate()
  const active = orders.filter(o => o.status !== 'delivered' && nextRoleFor(o))
  // "My Work" — orders in the pool assigned to me (A2 owner scoping). Unowned
  // pool orders (no assignee yet) are shown too so nothing is stranded before an
  // Admin assigns an owner; RLS still blocks writing anyone else's order.
  // Only orders this user actually OWNS. RLS (orders_update_assigned) allows a
  // write only when assigned_user_id = auth.uid(), so showing unowned pool orders
  // as actionable was a trap: any action on them was refused by the database
  // ("Not saved — you no longer own this order") and lost on refresh. An order
  // with no owner isn't workable until Admin assigns one.
  // An admin working here sees the whole desk, with each order's owner.
  const isAdmin = user?.role === 'admin'
  const actionable = active.filter(o => worksOnDesk(o, user))
  const awaiting   = active.filter(o => o.workflow?.singleSeating && o.assignedTo !== 'user')
  const byStage = (r) => actionable.filter(o => nextRoleFor(o) === r).length

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold" style={{ color: '#12284C' }}>Production Workspace</h1>
        <p className="text-sm" style={{ color: '#3D5171' }}>{isAdmin
          ? 'Every order on the production desk, whoever it is assigned to. A stage you complete is recorded under your name.'
          : 'Orders assigned to you. Complete your stage and it moves to the next person automatically. Stuck on a disruption or query? Escalate to Admin with a note.'}</p>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {Object.entries(STAGE).map(([r, s]) => (
          <motion.div key={r} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} className="stat-card">
            <div className="w-9 h-9 rounded-xl mb-3 flex items-center justify-center" style={{ background: `${s.color}22` }}>
              <Layers className="w-4 h-4" style={{ color: s.color }} />
            </div>
            <div className="text-2xl font-bold" style={{ color: '#12284C' }}>{byStage(r)}</div>
            <div className="text-sm" style={{ color: '#3D5171' }}>In {s.label}</div>
          </motion.div>
        ))}
      </div>
      <div className="glass-card p-5">
        <h2 className="font-semibold mb-4" style={{ color: '#12284C' }}>Active Orders</h2>
        <div className="space-y-3">
          {actionable.map((o, i) => {
            const role = nextRoleFor(o)
            const s = STAGE[role] || {}
            return (
              <motion.div key={o.id} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.05 }}
                className="flex items-center gap-4 p-4 rounded-xl cursor-pointer transition-all"
                style={{ background: 'rgba(18,40,76,0.03)', border: '1px solid rgba(36,65,229,0.08)' }}
                onMouseOver={e => e.currentTarget.style.borderColor = `${s.color}55`}
                onMouseOut={e => e.currentTarget.style.borderColor = 'rgba(36,65,229,0.08)'}
                onClick={() => navigate(`/user/orders/${o.id}`)}>
                <div className="w-2 h-10 rounded-full flex-shrink-0" style={{ background: s.color }} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-semibold text-sm" style={{ color: ROLE_COLOR }}>{o.id}</span>
                    {o.priority === 'rush' && <span className="text-xs font-semibold px-2 py-0.5 rounded-md" style={{ background: 'rgba(220,80,60,0.18)', color: '#dc2626' }}>RUSH</span>}
                  </div>
                  <div className="font-medium text-sm mt-0.5 truncate" style={{ color: '#12284C' }}>{displayClient(o, user)}</div>
                  <div className="text-xs" style={{ color: '#5C6E8C' }}>{[o.type, placeLine(o.state, o.county)].filter(Boolean).join(' · ')}{isAdmin && <> · Assigned to <OwnerName id={o.assignedUserId} /></>}</div>
                </div>
                <div className="text-right flex-shrink-0">
                  <span className="text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: `${s.color}22`, color: s.color }}>{s.label}</span>
                  <div className="text-xs mt-1" style={{ color: '#5C6E8C' }}>{o.eta ? `ETA ${fmtDate(o.eta)}` : ''}</div>
                </div>
                <ChevronRight className="w-4 h-4 flex-shrink-0" style={{ color: 'rgba(18,40,76,0.18)' }} />
              </motion.div>
            )
          })}
          {actionable.length === 0 && <div className="text-sm text-center py-6" style={{ color: '#5C6E8C' }}>{isAdmin ? 'No orders on the production desk.' : 'No orders assigned to your desk.'} Admin routes orders here from the Assign modal.</div>}
        </div>
      </div>

      {/* Steps completed here wait for Admin sign-off before the next stage unlocks. */}
      {awaiting.length > 0 && (
        <div className="glass-card p-5">
          <h2 className="font-semibold mb-4" style={{ color: '#12284C' }}>Awaiting Admin Approval</h2>
          <div className="space-y-3">
            {awaiting.map(o => {
              const s = STAGE[nextRoleFor(o)] || {}
              return (
                <div key={o.id} className="flex items-center gap-4 p-4 rounded-xl"
                  style={{ background: 'rgba(18,40,76,0.03)', border: '1px dashed rgba(18,40,76,0.15)', opacity: 0.75 }}>
                  <div className="w-2 h-10 rounded-full flex-shrink-0" style={{ background: '#9AA8BF' }} />
                  <div className="flex-1 min-w-0">
                    <span className="font-mono font-semibold text-sm" style={{ color: ROLE_COLOR }}>{o.id}</span>
                    <div className="font-medium text-sm mt-0.5 truncate" style={{ color: '#12284C' }}>{displayClient(o, user)}</div>
                    <div className="text-xs" style={{ color: '#5C6E8C' }}>{[o.type, placeLine(o.state, o.county)].filter(Boolean).join(' · ')}</div>
                  </div>
                  <div className="text-right flex-shrink-0">
                    <span className="text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: 'rgba(18,40,76,0.08)', color: '#5C6E8C' }}>
                      Awaiting Admin Approval
                    </span>
                    <div className="text-xs mt-1" style={{ color: '#5C6E8C' }}>Next: {s.label || '—'}</div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function CompletedList() {
  const { user } = useAuth()
  const { orders } = useOrders()
  const done = orders.filter(o => o.status === 'delivered' && o.workflow?.singleSeating)
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold" style={{ color: '#12284C' }}>Completed</h1>
      <div className="glass-card p-5 space-y-2">
        {done.map(o => (
          <div key={o.id} className="flex items-center gap-3 p-3 rounded-xl">
            <CheckCircle className="w-4 h-4 flex-shrink-0" style={{ color: '#15803d' }} />
            <span className="font-mono text-xs" style={{ color: '#3D5171' }}>{o.id}</span>
            <span className="text-xs flex-1 truncate" style={{ color: '#3D5171' }}>{displayClient(o, user)}</span>
            <span className="text-xs" style={{ color: '#5C6E8C' }}>{placeLine(o.county, o.state)}</span>
            <span className="text-xs" style={{ color: '#5C6E8C' }}>{fmtDate(o.completed || o.eta)}</span>
          </div>
        ))}
        {done.length === 0 && <div className="text-sm text-center py-6" style={{ color: '#5C6E8C' }}>Nothing delivered yet.</div>}
      </div>
    </div>
  )
}

export default function OperatorDashboard() {
  return (
    <Layout navItems={NAV} role="production" roleColor={ROLE_COLOR}>
      <Routes>
        <Route index element={<OperatorHome />} />
        <Route path="order/:id"  element={<FulfillmentScreen />} />
        <Route path="orders/:id" element={<OperatorOrderPage />} />
        <Route path="completed" element={<CompletedList />} />
        <Route path="notifications" element={<NotificationSettings accent={ROLE_COLOR} />} />
      </Routes>
    </Layout>
  )
}
