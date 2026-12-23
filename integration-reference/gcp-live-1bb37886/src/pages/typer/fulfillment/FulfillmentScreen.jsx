import React, { useState, useEffect, useMemo, useRef } from 'react'
import { useParams, useNavigate, useLocation } from 'react-router-dom'
import { motion, AnimatePresence } from 'framer-motion'
import {
  ArrowLeft, MoreHorizontal, Check, Circle, AlertTriangle, ChevronDown, Plus, Minus,
  MapPin, Building2, User, MessageSquare, FileText, Sparkles, Send, Cloud, RotateCcw, Download,
} from 'lucide-react'
import { useOrders } from '../../../context/OrderContext'
import { useAuth } from '../../../context/AuthContext'
import { useFulfillmentStore } from '../../../context/FulfillmentContext'
import { displayClient, clientByName, hasStagePlan } from '../../../data/mockData'
import { countyLabel, placeLine } from '../../../lib/counties'
import { hasBadDate } from '../../../components/DateInput'
import { changeCase } from '../../../lib/textCase'
import { fmtDate, joinEffective, splitEffective } from '../../../lib/dates'
import {
  chargesTotal, completeness, invoiceLines, titleVestingAuto, uid, unfilledClauses, applyIntakePrefill, importedRequirements, partyName,
} from '../../../data/fulfillment'
import { T, Label, TextInput, TextArea, DateInput, TimeInput, RoundBtn, AccentButton, GhostButton } from './ui'
import DeedTabs from './DeedTabs'
import AttachedDocs from '../../../components/AttachedDocs'
import OrderCharges from '../../../components/OrderCharges'
import { nextRoleFor } from '@domain'
import OrderMessages from '../../../components/OrderMessages'
import { CommitmentDocumentModal } from '../../../components/CommitmentDocument'
import { commitmentPdfBlob, commitmentFileName } from '../../../lib/commitmentPdf'
import { FileDropZone, FileRow, UploadRows } from '../../../components/FileDrop'
import { startUploads, useUploads, useUploadsPending } from '../../../lib/uploads'
import { useOrderDocuments } from '../../../lib/orderDocuments'
import { MAX_FILES_PER_ORDER } from '../../../lib/fileRules'
import RequirementsSection from './RequirementsSection'
import ExceptionsSection from './ExceptionsSection'
import InvoiceBlock from './InvoiceBlock'
import { SearchInformation, JudgmentsLiens, NamesSearched, TextLineList, DisclaimerBlock } from './ReportSections'
import { documentsAvailable, documentsStored, serverDocumentRefs, serverActivity, uploadDocument, discardDocument } from '../../../lib/backend'
import { ActivityTab } from '../../../components/OrderDetailLayout'

// Upload for real (Supabase Storage, or the API in GCP mode), or -- where the
// backend has no document storage -- let the upload fail visibly. The
// in-browser stand-in is only the Supabase-less demo's.
const UPLOADS = documentsStored || !documentsAvailable
// GCP: a file removed from the draft before typing completes is removed from
// storage too (best effort -- the server keeps what a completed stage relies on).
const discard = (file) => { if (serverDocumentRefs && file?.documentId) discardDocument(file).catch(() => {}) }

const TABS = ['Overview', 'Fulfillment', 'Activity', 'Inbox', 'Files']

export default function FulfillmentScreen() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { user } = useAuth()
  const { orders } = useOrders()
  const { byOrder, ensure, update, save, saveError } = useFulfillmentStore()
  const order = orders.find(o => o.id === id)
  const [tab, setTab] = useState('Fulfillment')

  useEffect(() => { if (order) ensure(order) }, [order, ensure])
  const f = order ? byOrder[id] : null

  if (!order) return <div className="p-6 text-sm" style={{ color: T.muted }}>Order not found. <button className="underline" onClick={() => navigate(-1)}>Back to queue</button></div>
  if (!f) return <div className="p-6 text-sm" style={{ color: T.muted }}>Loading…</div>

  const set = (recipe) => update(id, recipe)
  const comp = completeness(f)

  return (
    <div className="-m-4 md:-m-6">
      {/* Order header */}
      <div className="px-5 md:px-7 pt-4 pb-0 border-b" style={{ borderColor: T.borderSoft, background: 'rgba(255,255,255,0.4)' }}>
        <button onClick={() => navigate(-1)}
          className="inline-flex items-center gap-1.5 text-[12px] mb-3 transition-colors" style={{ color: T.faint }}
          onMouseOver={e => e.currentTarget.style.color = T.text} onMouseOut={e => e.currentTarget.style.color = T.faint}>
          <ArrowLeft className="w-3.5 h-3.5" /> Queue
        </button>
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-3">
              <h1 className="text-[22px] font-bold font-mono tracking-tight" style={{ color: T.text }}>{order.id}</h1>
              <span className="text-[11px] font-semibold uppercase tracking-[0.1em] px-2 py-0.5 rounded-full"
                style={{ color: T.accentBright, background: 'rgba(36,65,229,0.14)', border: `1px solid ${T.borderStrong}` }}>Open</span>
              {order.priority === 'rush' &&
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full" style={{ background: 'rgba(220,80,60,0.18)', color: '#dc2626' }}>RUSH</span>}
            </div>
            <div className="text-[13px] mt-1 flex items-center gap-1.5 flex-wrap" style={{ color: T.faint }}>
              <span style={{ color: T.muted }}>{order.type}</span>
              <span>·</span>
              <span>{displayClient(order, user)}</span>
              <span>·</span>
              <button className="transition-colors" style={{ color: T.accentBright }}>Follow-up to #{order.id.replace(/\d+$/, m => String(+m - 1))}</button>
            </div>
          </div>
          <ActionsMenu />
        </div>

        {/* Tabs */}
        <div className="flex flex-nowrap items-center gap-1 mt-4 -mb-px overflow-x-auto">
          {TABS.map(t => {
            const on = t === tab
            return (
              <button key={t} onClick={() => setTab(t)}
                className="px-3 py-2.5 text-[13px] font-medium transition-colors relative flex-shrink-0 whitespace-nowrap"
                style={{ color: on ? T.text : T.faint }}>
                {t}
                {on && <motion.div layoutId="tabunderline" className="absolute left-0 right-0 -bottom-px h-0.5" style={{ background: T.accentBright }} />}
              </button>
            )
          })}
        </div>
      </div>

      {tab === 'Fulfillment'
        ? <FulfillmentBody {...{ order, f, set, comp, save, saveError, user, navigate }} />
        : tab === 'Overview'
        ? <OverviewTab order={order} f={f} user={user} />
        : tab === 'Inbox'
        ? <div className="px-5 md:px-7 py-5 max-w-[860px]"><OrderMessages order={order} accent={T.accentBright} /></div>
        : tab === 'Activity' && serverActivity
        ? <div className="px-5 md:px-7 py-5 max-w-[860px]"><ActivityTab order={order} accent={T.accentBright} /></div>
        : <StubTab name={tab} order={order} user={user} />}
    </div>
  )
}

// ── Fulfillment body: two-column layout ──────────────────────────────────────
function FulfillmentBody({ order, f, set, comp, save, saveError, user, navigate }) {
  return (
    <div data-fulfillment className="flex gap-6 px-5 md:px-7 py-5" onKeyDown={changeCase}>
      <div className="flex-1 min-w-0 max-w-[860px]">
        <CompletenessBar comp={comp} address={f.meta.address} save={save} saveError={saveError} />
        <ImportControl order={order} set={set} />

        {/* 1 — Search Information */}
        <Section n={1} title="Search Information"
          instruction="Top-of-report metadata: order, product, property, search dates, and record owner.">
          <SearchInformation meta={f.meta} onChange={patch => set(d => ({ ...d, meta: { ...d.meta, ...patch } }))} />
        </Section>

        {/* 2 — Parcel IDs */}
        <Section id="parcels" n={2} title="Parcel IDs" done={comp.items[0].done}
          instruction="Add every parcel covered by this search. At least one is required.">
          <Parcels parcels={f.parcels} set={set} />
        </Section>

        {/* 3 — Search Effective Date */}
        <Section id="effective" n={3} title="Search Effective Date" done={comp.items[1].done}
          instruction="The search is effective through this date and time.">
          <EffectiveDate value={f.searchEffectiveAt} onChange={recipe => set(d => ({ ...d, searchEffectiveAt: recipe(d.searchEffectiveAt) }))} />
        </Section>

        {/* 4 — Deeds */}
        <Section id="deeds" n={4} title="Deeds — Vesting &amp; Chain of Title" done={comp.items[2].done}
          instruction="One tab per deed. The first is the Vesting deed; the rest are the chain of title.">
          <DeedTabs deeds={f.deeds} onChange={deeds => set(d => ({ ...d, deeds }))} />
        </Section>

        {/* 5 — Title Vesting */}
        <Section id="vesting" n={5} title="Title Vesting" done={comp.items[3].done}>
          <TitleVesting f={f} set={set} />
        </Section>

        {/* 6 — Legal Description */}
        <Section id="legal" n={6} title="Legal Description" done={comp.items[4].done}
          instruction="Enter the full legal description. Do not reference an attached document.">
          <TextArea value={f.legalDescription} onChange={v => set(d => ({ ...d, legalDescription: v }))} rows={5}
            placeholder="All that certain piece, parcel or lot of land…" />
        </Section>

        {/* 7 — Estate Type */}
        <Section id="estate" n={7} title="Estate Type" done={comp.items[5].done}>
          <TextInput value={f.estateType} onChange={v => set(d => ({ ...d, estateType: v }))} placeholder="Fee Simple" className="max-w-[320px]" />
        </Section>

        {/* 8 — Judgments / Liens */}
        <Section n={8} title="Judgments / Liens" optional
          instruction="Open judgments and liens disclosed by the search.">
          <JudgmentsLiens items={f.judgments} onChange={judgments => set(d => ({ ...d, judgments }))} />
        </Section>

        {/* 9 — Names Searched */}
        <Section n={9} title="Names Searched" optional
          instruction="Parties searched in the public records.">
          <NamesSearched items={f.namesSearched}
            onChange={namesSearched => set(d => ({ ...d, namesSearched }))} />
        </Section>

        {/* 10 — Additional Information */}
        <Section n={10} title="Additional Information" optional>
          <TextLineList items={f.additionalInfo} placeholder="Additional note…" addLabel="Add Note"
            onChange={additionalInfo => set(d => ({ ...d, additionalInfo }))} />
        </Section>

        {/* 11 — Title Search Document */}
        <Section id="searchdoc" n={11} title="Title Search Document" done={comp.items[6].done}>
          <TitleSearchDoc order={order} f={f} set={set} />
        </Section>

        {/* 12 — Supplementary Documents */}
        <Section n={12} title="Supplementary Documents" optional
          instruction="Select any additional documents to send to the customer.">
          <Supplementary order={order} f={f} set={set} />
        </Section>

        {/* 13 — Commitment Requirements */}
        <Section n={13} title="Commitment Requirements" done={comp.items[7].done} id="requirements"
          instruction="Schedule B-I. Edit, reorder, or remove. Mortgage payoffs use the Mortgage Lien drawer.">
          <RequirementsSection orderId={order.id}
            requirements={f.requirements} noneFlag={f.requirementsNone} county={f.meta.county} state={f.meta.state} hasPayoff={false}
            onChange={requirements => set(d => ({ ...d, requirements }))}
            onToggleNone={v => set(d => ({ ...d, requirementsNone: v }))} />
        </Section>

        {/* 14 — Commitment Exceptions */}
        <Section id="exceptions" n={14} title="Commitment Exceptions" optional
          instruction="Schedule B-II. Add a plat map, easement, right of way or other entry; custom is free text.">
          <ExceptionsSection
            exceptions={f.exceptions} noneFlag={f.exceptionsNone}
            onChange={exceptions => set(d => ({ ...d, exceptions }))}
            onToggleNone={v => set(d => ({ ...d, exceptionsNone: v }))} />
        </Section>

        {/* 15 — Verify Customer Charges */}
        <Section n={15} title="Verify Customer Charges" optional>
          <InvoiceBlock invoice={f.invoice} onChange={invoice => set(d => ({ ...d, invoice }))} />
        </Section>

        {/* 16 — Disclaimer */}
        <Section n={16} title="Disclaimer" optional>
          <DisclaimerBlock value={f.disclaimer} onChange={v => set(d => ({ ...d, disclaimer: v }))} />
        </Section>

        {/* 17 — Finalize */}
        <Section n={17} title="Finalize Order" done={comp.done === comp.total}>
          <Finalize comp={comp} order={order} f={f} user={user} navigate={navigate} />
        </Section>
      </div>

      <ContextRail order={order} f={f} user={user} />
    </div>
  )
}

// ── Completeness bar ─────────────────────────────────────────────────────────
function CompletenessBar({ comp, address, save, saveError }) {
  const [open, setOpen] = useState(false)
  const missing = comp.items.filter(i => !i.done)
  const pct = Math.round((comp.done / comp.total) * 100)
  return (
    <div className="sticky top-0 z-30 -mx-1 mb-5 rounded-xl px-4 py-3 backdrop-blur"
      style={{ background: 'rgba(255,255,255,0.95)', border: '1px solid #DDE3EC', boxShadow: '0 1px 3px rgba(16,24,40,0.06)' }}>
      <div className="flex items-center gap-4">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold tabular-nums" style={{ color: T.text }}>{comp.done} of {comp.total}</span>
            <span className="text-[13px]" style={{ color: T.faint }}>sections complete for</span>
            <span className="text-[13px] font-medium truncate" style={{ color: T.muted }}>{address}</span>
          </div>
          <div className="mt-1.5 h-1 rounded-full overflow-hidden" style={{ background: 'rgba(18,40,76,0.08)' }}>
            <motion.div className="h-full rounded-full" style={{ background: T.accentBright }} animate={{ width: `${pct}%` }} transition={{ type: 'spring', stiffness: 200, damping: 28 }} />
          </div>
        </div>
        <SaveIndicator save={save} saveError={saveError} />
        <div className="relative">
          <button onClick={() => setOpen(o => !o)} disabled={!missing.length}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[12px] font-medium transition-colors whitespace-nowrap"
            style={{ color: missing.length ? T.warn : T.accentBright, border: `1px solid ${missing.length ? 'rgba(196,164,78,0.3)' : T.borderStrong}` }}>
            {missing.length ? <><AlertTriangle className="w-3.5 h-3.5" /> What's Missing?</> : <><Check className="w-3.5 h-3.5" /> All complete</>}
          </button>
          <AnimatePresence>
            {open && missing.length > 0 && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
                <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
                  className="absolute right-0 top-full mt-1.5 z-20 w-64 p-1.5 rounded-lg shadow-xl"
                  style={{ background: '#ffffff', border: `1px solid ${T.border}` }}>
                  <div className="text-[10px] font-semibold uppercase tracking-[0.12em] px-2 py-1" style={{ color: T.dim }}>{missing.length} incomplete</div>
                  {missing.map(m => (
                    <button key={m.key}
                      onClick={() => { flashSection(m.key); setOpen(false) }}
                      className="w-full flex items-center gap-2 text-left px-2 py-1.5 rounded-md text-[12.5px] transition-colors"
                      style={{ color: T.muted }}
                      onMouseOver={e => { e.currentTarget.style.background = T.rowHover; e.currentTarget.style.color = T.text }}
                      onMouseOut={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = T.muted }}>
                      <Circle className="w-3 h-3" style={{ color: T.warn }} /> {m.label}
                    </button>
                  ))}
                </motion.div>
              </>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  )
}

// "Saved" now means the row moved. A refused write shows as Not saved with the
// reason, because this form holds an hour of a typer's work and the badge used to
// say Saved on a timer whether or not anything reached the database.
function SaveIndicator({ save, saveError }) {
  const failed = save === 'error'
  return (
    <div className="flex items-center gap-1.5 text-[11px] tabular-nums"
      style={{ color: failed ? '#dc2626' : save === 'saving' ? T.warn : T.dim }}
      title={failed ? saveError || '' : undefined}>
      <AnimatePresence mode="wait">
        {save === 'saving'
          ? <motion.span key="s" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex items-center gap-1.5"><Cloud className="w-3.5 h-3.5 animate-pulse" /> Saving…</motion.span>
          : failed
          ? <motion.span key="e" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex items-center gap-1.5"><AlertTriangle className="w-3.5 h-3.5" /> Not saved — {saveError || 'the database refused the change'}</motion.span>
          : save === 'saved'
          ? <motion.span key="d" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex items-center gap-1.5"><Check className="w-3.5 h-3.5" style={{ color: T.accentBright }} /> Saved</motion.span>
          : <span />}
      </AnimatePresence>
    </div>
  )
}

// ── Import data control ──────────────────────────────────────────────────────
function ImportControl({ order, set }) {
  const { orders } = useOrders()
  const { byOrder, ensure } = useFulfillmentStore()
  const [pick, setPick] = useState('')
  const others = orders.filter(o => o.id !== order.id)

  const load = () => {
    const src = byOrder[pick]
    if (!src) return
    // Copy structured fields; leave files & meta intact.
    set(d => applyIntakePrefill(order, {
      ...d,
      intakeFilled: false,           // the copied requirements name nobody yet
      meta: { ...d.meta, recordOwner: src.meta.recordOwner, productType: src.meta.productType, searchDate: src.meta.searchDate },
      parcels: src.parcels.map(p => ({ ...p, id: uid() })),
      deeds: src.deeds.map(x => ({ ...x, id: uid() })),
      titleVesting: { ...src.titleVesting },
      legalDescription: src.legalDescription,
      estateType: src.estateType,
      judgments: (src.judgments || []).map(x => ({ ...x, id: uid() })),
      namesSearched: (src.namesSearched || []).map(x => ({ ...x, id: uid() })),
      additionalInfo: (src.additionalInfo || []).map(x => ({ ...x, id: uid() })),
      requirements: importedRequirements(src, order.county),
      exceptions: src.exceptions.map(x => ({ ...x, id: uid() })),
    }))
  }

  return (
    <div className="flex flex-wrap items-center gap-2 mb-6 rounded-lg px-3 py-2.5" style={{ background: T.card, border: `1px dashed ${T.border}` }}>
      <Download className="w-4 h-4 flex-shrink-0" style={{ color: T.faint }} />
      <span className="text-[12px] flex-shrink-0" style={{ color: T.faint }}>Import data from an existing order</span>
      <div className="relative flex-1 max-w-[260px]">
        <select value={pick} onChange={e => { setPick(e.target.value); const o = others.find(x => x.id === e.target.value); if (o) ensure(o) }}
          className="w-full appearance-none px-2.5 py-1.5 pr-8 text-[12.5px] rounded-md outline-none"
          style={{ background: T.field, border: `1px solid ${T.border}`, color: T.text, colorScheme: 'light' }}>
          <option value="">Select an order…</option>
          {others.map(o => <option key={o.id} value={o.id}>{o.id} · {o.type}</option>)}
        </select>
        <ChevronDown className="w-3.5 h-3.5 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: T.faint }} />
      </div>
      <GhostButton onClick={load} className={!pick ? 'opacity-40 pointer-events-none' : ''}>Load Data</GhostButton>
    </div>
  )
}

// ── Section wrapper ──────────────────────────────────────────────────────────
function Section({ n, id, title, instruction, done, optional, children }) {
  return (
    <section id={id} className="mb-6 scroll-mt-24">
      <div className="flex items-center gap-2.5 mb-2.5">
        <StatusMark done={done} optional={optional} />
        <span className="text-[11px] font-semibold tabular-nums" style={{ color: T.dim }}>{String(n).padStart(2, '0')}</span>
        <h2 className="text-[15px] font-semibold" style={{ color: T.text }}>{title}</h2>
        {optional && <span className="text-[10px] uppercase tracking-[0.12em] px-1.5 py-0.5 rounded" style={{ color: T.dim, background: 'rgba(18,40,76,0.04)' }}>Optional</span>}
      </div>
      {instruction && <p className="text-[12px] mb-3 -mt-1 ml-[26px]" style={{ color: T.faint }}>{instruction}</p>}
      <div className="ml-[26px] rounded-xl p-4" style={{ background: 'rgba(18,40,76,0.02)', border: `1px solid ${T.borderSoft}` }}>
        {children}
      </div>
    </section>
  )
}

function StatusMark({ done, optional }) {
  if (optional && done === undefined)
    return <span className="w-[18px] h-[18px] rounded-full flex items-center justify-center flex-shrink-0" style={{ border: `1.5px dashed ${T.dim}` }} />
  return done
    ? <span className="w-[18px] h-[18px] rounded-full flex items-center justify-center flex-shrink-0" style={{ background: T.accentDeep }}><Check className="w-3 h-3" style={{ color: T.text }} strokeWidth={3} /></span>
    : <span className="w-[18px] h-[18px] rounded-full flex-shrink-0" style={{ border: `2px solid ${T.warn}`, opacity: 0.7 }} />
}

// ── Section 3: Effective date ────────────────────────────────────────────────
// Date and time as entered; either can stand without the other while typing.
function EffectiveDate({ value, onChange }) {
  const { date, time } = splitEffective(value)
  return (
    <div className="grid grid-cols-1 sm:grid-cols-[170px_150px_auto] gap-3 items-start">
      <div><Label>Date</Label><DateInput aria-label="Search effective date" value={date} onChange={d => onChange(v => joinEffective(d, splitEffective(v).time))} /></div>
      <div><Label hint="optional">Time</Label><TimeInput aria-label="Search effective time" value={time} onChange={t => onChange(v => joinEffective(splitEffective(v).date, t))} /></div>
      {value && <div className="sm:pt-[21px]"><GhostButton onClick={() => onChange(() => '')}>Clear</GhostButton></div>}
    </div>
  )
}

// ── Section 1: Parcels ───────────────────────────────────────────────────────
function Parcels({ parcels, set }) {
  const add = () => set(d => ({ ...d, parcels: [...d.parcels, { id: uid(), value: '' }] }))
  const rm  = (pid) => set(d => ({ ...d, parcels: d.parcels.length > 1 ? d.parcels.filter(p => p.id !== pid) : d.parcels }))
  const upd = (pid, v) => set(d => ({ ...d, parcels: d.parcels.map(p => p.id === pid ? { ...p, value: v } : p) }))
  return (
    <div className="space-y-2">
      {parcels.map((p, i) => (
        <div key={p.id} className="flex items-center gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-[0.1em] w-20 flex-shrink-0" style={{ color: T.faint }}>Parcel ID #{i + 1}</span>
          <TextInput value={p.value} onChange={v => upd(p.id, v)} placeholder="e.g. 0123-45-67-890" numeric />
          <RoundBtn icon={() => <span className="text-[15px] leading-none">−</span>} danger title="Remove parcel" onClick={() => rm(p.id)} />
        </div>
      ))}
      <GhostButton icon={Plus} onClick={add}>Add Parcel</GhostButton>
    </div>
  )
}

// ── Section 4: Title Vesting (auto from Vesting deed, overridable) ────────────
function TitleVesting({ f, set }) {
  const auto = useMemo(() => titleVestingAuto(f.deeds[0], f.meta.county, f.meta.state), [f.deeds, f.meta.county, f.meta.state])
  const isAuto = f.titleVesting.isAuto
  const value = isAuto ? auto : f.titleVesting.text
  return (
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.1em] flex items-center gap-1.5" style={{ color: isAuto ? T.accentBright : T.warn }}>
          <Sparkles className="w-3 h-3" /> {isAuto ? 'Auto-filled from Vesting deed' : 'Edited'}
        </span>
        {!isAuto && (
          <button onClick={() => set(d => ({ ...d, titleVesting: { ...d.titleVesting, isAuto: true } }))}
            className="inline-flex items-center gap-1 text-[11px] font-medium transition-colors" style={{ color: T.faint }}
            onMouseOver={e => e.currentTarget.style.color = T.accentBright} onMouseOut={e => e.currentTarget.style.color = T.faint}>
            <RotateCcw className="w-3 h-3" /> Reset to auto
          </button>
        )}
      </div>
      <TextArea value={value} rows={3}
        onChange={v => set(d => ({ ...d, titleVesting: { isAuto: false, text: v, autoText: auto } }))}
        placeholder="Owner, heirs and assigns forever by deed dated…" />
    </div>
  )
}

// ── Section 7: Title Search Document (single) ────────────────────────────────
// Only stored files enter the draft: what is still on its way is kept by
// lib/uploads. A row an earlier version left behind in the middle of an upload
// can only be removed.
const draftRow = (file) => (['uploading', 'error'].includes(file.status)
  ? { ...file, status: 'error', error: `Not uploaded${file.error ? ` — ${file.error}` : ''}. Remove it and add the file again.` } : file)

function TitleSearchDoc({ order, f, set }) {
  const uploads = useUploads(order.id, 'title_search')
  const doc = f.titleSearchDoc
  return (
    <div className="space-y-2">
      {doc && <FileRow file={draftRow(doc)} onRemove={() => { discard(doc); set(d => ({ ...d, titleSearchDoc: null })) }} />}
      <UploadRows uploads={uploads} />
      {!doc && !uploads.length && (
        <>
          <div className="text-[12.5px] italic mb-2.5" style={{ color: T.dim }}>No Title Search Document has been added.</div>
          <FileDropZone kind="title_search" onFiles={files => startUploads(order.id, 'title_search', files, ref => set(d => ({ ...d, titleSearchDoc: ref })))} />
        </>
      )}
    </div>
  )
}

// ── Section 8: Supplementary documents (multi) ───────────────────────────────
function Supplementary({ order, f, set }) {
  const [listed] = useOrderDocuments(order)
  const uploads = useUploads(order.id, 'supplementary')
  const docs = f.supplementaryDocs
  const onFiles = (files) => startUploads(order.id, 'supplementary', files,
    ref => set(d => ({ ...d, supplementaryDocs: [...d.supplementaryDocs, { file: ref, sendToCustomer: true }] })))
  const allOn = docs.length > 0 && docs.every(d => d.sendToCustomer)
  const toggleAll = () => set(d => ({ ...d, supplementaryDocs: d.supplementaryDocs.map(x => ({ ...x, sendToCustomer: !allOn })) }))
  const toggle = (rid, v) => set(d => ({ ...d, supplementaryDocs: d.supplementaryDocs.map(x => x.file.id === rid ? { ...x, sendToCustomer: v } : x) }))
  const remove = (rid) => { discard((f.supplementaryDocs || []).find(x => x.file.id === rid)?.file); set(d => ({ ...d, supplementaryDocs: d.supplementaryDocs.filter(x => x.file.id !== rid) })) }

  return (
    <div className="space-y-3">
      {docs.length > 0 && (
        <>
          <label className="flex items-center gap-2 text-[12px] cursor-pointer w-fit" style={{ color: T.faint }}>
            <input type="checkbox" checked={allOn} onChange={toggleAll} className="w-3.5 h-3.5 rounded" style={{ accentColor: T.accent }} />
            Select All — send to customer
          </label>
          <div className="space-y-2">
            {docs.map(d => (
              <FileRow key={d.file.id} file={draftRow(d.file)} checkbox checked={d.sendToCustomer}
                onCheck={v => toggle(d.file.id, v)} onRemove={() => remove(d.file.id)} />
            ))}
          </div>
        </>
      )}
      {uploads.length > 0 && <div className="space-y-2"><UploadRows uploads={uploads} /></div>}
      <FileDropZone kind="supplementary" onFiles={onFiles} multiple
        room={Math.max(0, MAX_FILES_PER_ORDER - Math.max(listed?.length || 0, docs.length) - uploads.length)} />
    </div>
  )
}

// ── Section 12: Finalize ─────────────────────────────────────────────────────
// Which form section a clause gap lives in (for the "jump to it" links below).
const GAP_SECTION = { Requirement: 'requirements', Exception: 'exceptions' }
// Scroll a section into view and give it a brief, light highlight so the eye
// lands on exactly what's left to fill.
function flashSection(key) {
  const el = document.getElementById(key)
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  el.style.transition = 'box-shadow .5s ease'
  el.style.borderRadius = '12px'
  el.style.boxShadow = '0 0 0 3px rgba(196,164,78,0.55)'
  window.setTimeout(() => { el.style.boxShadow = '0 0 0 0 rgba(196,164,78,0)' }, 1300)
}

function Finalize({ comp, order, f, user, navigate }) {
  const { returnToAdmin, routeStep, advanceInSeat } = useOrders()
  const [showDoc, setShowDoc] = useState(false)
  const { saveNow } = useFulfillmentStore()
  const [submitting, setSubmitting] = useState(false)
  const [failed, setFailed] = useState(null)       // why the last Submit stopped
  const root = useRef(null)
  const missing = comp.items.filter(i => !i.done)
  const ready = missing.length === 0
  const planned = hasStagePlan(order)
  // Clauses that will reach the client with a ruled blank in them. The document
  // no longer prints ‹token› placeholders, but a blank in a legal instrument is
  // still the typer's to fill, so say so here rather than let it ship quietly.
  const gaps = useMemo(() => unfilledClauses(f), [f])
  // The Admin workspace's own wording and way back; an admin working in Production
  // submits as that desk does. There (and for a production user, whom the server
  // would refuse) typing can be submitted only when it is the stage due.
  const isAdmin = useLocation().pathname.startsWith('/admin/')
  const due = nextRoleFor(order)
  const label = isAdmin ? 'Mark typing complete' : 'Submit'
  const notDue = isAdmin ? !!order.completedDates?.typer : due !== 'typer'
  // Once typing is complete the server takes no more of its files.
  const uploading = useUploadsPending(order.id, 'title_search', 'supplementary')
  // Every stage parks with Admin for approval before the next one (CLAUDE.md);
  // typing is no exception, from either the typer portal or the Single Seating
  // desk — so this path never calls completeStep.
  const submit = async () => {
    if (!ready || submitting || notDue || uploading) return
    const stop = (why) => { setFailed(why); setSubmitting(false) }
    if (hasBadDate(root.current.closest('[data-fulfillment]'))) return stop('A date or time is not complete. Finish or clear it, then submit again.')
    setFailed(null)
    setSubmitting(true)
    const kept = await saveNow(order.id, f)
    if (kept.ok === false) return stop(`Not submitted: your typing could not be saved (${kept.error || 'no answer'}). Keep this page open, check your connection and press ${label} again.`)
    // Stamp the final invoice total on the order — this becomes the payable
    // amount on the client Billing page (replaces the estimate).
    const invoiceAmount = chargesTotal(f.invoice)
    const invoicedAt = new Date().toISOString().slice(0, 10)
    // Generate the commitment document and attach it to the order so it flows
    // to Admin and Delivery under Files, like every other stage's document.
    //
    // One write, not two. This used to call updateOrder() for the document and
    // then returnToAdmin() for the stage move, as two independent un-awaited
    // PATCHes carrying different statuses. A typer never saw the consequence,
    // because once the move took the order off their desk RLS refused the stale
    // write; an Admin may update any order, so the stale row landed last and
    // undid the move — leaving "Rajni completed typing … → returned to Admin for
    // assignment" in the audit trail against a row still on the typer's desk at
    // 85%, with no error anywhere. returnToAdmin merges `extra` into workflow,
    // so the document and the move travel together.
    // The lines go with the total they explain, also when there are none (any more).
    const extra = { invoiceAmount, invoiceLines: invoiceLines(f.invoice), invoicedAt }
    try {
      // BUG_011: this file is what the client downloads, so it must be a PDF.
      const blob = await commitmentPdfBlob(order, f)
      const file = new File([blob], commitmentFileName(order), { type: 'application/pdf' })
      if (UPLOADS) {
        const stored = await uploadDocument(order.id, file, 'commitment')
        extra.commitmentDoc = { id: uid(), name: file.name, type: 'pdf', ...stored }
      } else {
        extra.commitmentDoc = { id: uid(), name: file.name, type: 'pdf', url: URL.createObjectURL(file) }
      }
    } catch (e) {
      // The order never moves on without the document the client is waiting for.
      console.error('[commitment]', e)
      return stop(`Not submitted: the commitment PDF could not be saved (${(e?.message || 'unknown error').replace(/^Not uploaded: |; nothing was saved.*$|\.$/g, '')}). Your typing is saved. Check your connection and press ${label} again; if it keeps failing, tell your administrator.`)
    }
    // E2: a PLANNED order routes the typer stage straight to the pre-assigned
    // owner of the next stage — Typing QC if the plan assigns a QC reviewer,
    // otherwise Delivery — NOT back to Admin (the DB guard rejects an admin
    // hand-off for a planned order). Legacy orders keep the old behaviour. Mirrors the worker
    // desk's advance().
    const notes = 'Commitment typed, generated & verified'
    if (planned) routeStep(order.id, 'typer', user?.name, notes, extra)
    else if (order.workflow?.singleSeating) advanceInSeat(order.id, 'typer', user?.name, notes, extra)
    else returnToAdmin(order.id, 'typer', user?.name, notes, extra)
    // Back to where the typer came from -- but never out of the app: opened
    // directly (or reloaded) this page has no in-app history, and leaving the
    // document would abandon the save that was just started.
    if ((window.history.state?.idx ?? 0) > 0) navigate(-1)
    else navigate(isAdmin ? '/admin/orders' : '/user')
  }
  return (
    <div ref={root}>
      {showDoc && <CommitmentDocumentModal order={order} onClose={() => setShowDoc(false)} />}
      {/* Admin can open and fill this form too, so the wording has to fit the
          person reading it: told "sent to Admin for approval", an admin was
          being asked to submit to themselves. Submitting records typing as
          complete either way and parks the order with Admin for the delivery
          assignment — for an admin that is their own Orders list. */}
      <p className="text-[12.5px] mb-3" style={{ color: T.faint }}>
        {planned
          ? 'When you submit, typing is recorded and the order moves straight to the next assigned stage — Typing QC if set, otherwise Delivery.'
          : isAdmin
          ? 'When you submit, typing is recorded as complete and the order returns to your Orders list, ready to assign to Delivery.'
          : 'When you submit, the order is sent to Admin for approval before delivery.'}
      </p>
      {!ready && (
        <div className="rounded-lg px-3 py-2.5 mb-3 flex items-start gap-2" style={{ background: 'rgba(196,164,78,0.08)', border: '1px solid rgba(196,164,78,0.25)' }}>
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" style={{ color: T.warn }} />
          <div className="text-[12.5px]" style={{ color: T.muted }}>
            Complete {missing.length} more section{missing.length > 1 ? 's' : ''} before submitting:{' '}
            {missing.map((m, i) => (
              <React.Fragment key={m.key}>
                {i > 0 && ', '}
                <button type="button" onClick={() => flashSection(m.key)} title="Jump to this section"
                  style={{ color: T.warn, fontWeight: 600, textDecoration: 'underline', textUnderlineOffset: 2, background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
                  {m.label}
                </button>
              </React.Fragment>
            ))}.
          </div>
        </div>
      )}
      {gaps.length > 0 && (
        <div className="rounded-lg px-3 py-2.5 mb-3 flex items-start gap-2" style={{ background: 'rgba(196,164,78,0.08)', border: '1px solid rgba(196,164,78,0.25)' }}>
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" style={{ color: T.warn }} />
          <div className="text-[12.5px]" style={{ color: T.muted }}>
            {gaps.length} clause{gaps.length > 1 ? 's' : ''} will print with a blank in {gaps.length > 1 ? 'them' : 'it'}
            {' '}({[...new Set(gaps.map(g => g.part))].map((part, i) => (
              <React.Fragment key={part}>
                {i > 0 && ' and '}
                <button type="button" onClick={() => flashSection(GAP_SECTION[part] || 'requirements')} title="Jump to this section"
                  style={{ color: T.warn, fontWeight: 600, textDecoration: 'underline', textUnderlineOffset: 2, background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
                  {part}
                </button>
              </React.Fragment>
            ))}).
            Fill them in, delete the clause, or override its text.
          </div>
        </div>
      )}
      {failed && <p role="alert" className="text-[12.5px] mb-3" style={{ color: '#dc2626' }}>{failed}</p>}
      {notDue && (
        <p role="note" className="text-[12.5px] mb-3" style={{ color: T.warn }}>
          {order.completedDates?.typer ? 'Typing is already complete on this order.' : 'Typing cannot be submitted yet: an earlier stage of this order is not complete.'}
        </p>
      )}
      {uploading && (
        <p role="note" className="text-[12.5px] mb-3" style={{ color: T.warn }}>
          {uploading === 'busy' ? 'You can submit once the files have finished uploading.' : 'A file was not uploaded: retry it or remove it before submitting.'}
        </p>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        <GhostButton icon={FileText} onClick={() => setShowDoc(true)}>Generate Commitment Document</GhostButton>
        <AccentButton icon={Send} disabled={!ready || submitting || notDue || !!uploading} onClick={submit}>
          {submitting ? 'Generating…' : label}
        </AccentButton>
      </div>
    </div>
  )
}

// ── Right context rail ───────────────────────────────────────────────────────
function ContextRail({ order, f, user }) {
  const client = clientByName(order.client)
  const showName = user?.superAdmin
  return (
    <aside className="hidden xl:block w-[300px] flex-shrink-0">
      <div className="sticky top-5 space-y-4">
        <AttachedDocs order={order} />
        <RailCard icon={MapPin} title="Full Address">
          <div className="text-[13px] font-medium leading-snug" style={{ color: T.text }}>{f.meta.address}</div>
          <div className="text-[12px] mt-0.5" style={{ color: T.faint }}>{placeLine(countyLabel(order.county, order.state), order.state)}</div>
          <Divider />
          <KV k="Purpose" v={f.meta.purpose} />
          <KV k="Buyer" v={partyName(f.meta.buyer, order.workflow?.intake?.buyer)} />
          <KV k="Seller" v={partyName(f.meta.seller, order.workflow?.intake?.seller)} />
          <KV k="Parcel ID" v={f.parcels.find(p => p.value)?.value || '—'} mono />
          <KV k="Underwriter" v={f.meta.underwriter} />
        </RailCard>

        <RailCard icon={Building2} title="Customer">
          <div className="text-[13px] font-medium" style={{ color: T.text }}>{displayClient(order, user)}</div>
          {showName && client && <>
            <div className="text-[12px] mt-0.5" style={{ color: T.faint }}>{client.contact}</div>
            <div className="text-[12px] tabular-nums" style={{ color: T.faint }}>{client.phone}</div>
            <div className="text-[12px]" style={{ color: T.faint }}>{client.email}</div>
          </>}
          <button className="mt-3 w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-[12.5px] font-medium transition-colors"
            style={{ color: T.muted, border: `1px solid ${T.border}` }}
            onMouseOver={e => { e.currentTarget.style.background = T.rowHover; e.currentTarget.style.color = T.text }}
            onMouseOut={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = T.muted }}>
            <MessageSquare className="w-3.5 h-3.5" /> Send Message
          </button>
        </RailCard>

        <RailCard icon={FileText} title="Service">
          <div className="text-[13px] font-medium" style={{ color: T.text }}>{order.type}</div>
          <p className="text-[12px] mt-1 leading-relaxed" style={{ color: T.faint }}>
            Full title examination with a two-owner search update, commitment requirements, and exceptions prepared for the proposed insured.
          </p>
        </RailCard>
      </div>
    </aside>
  )
}

const RailCard = ({ icon: Icon, title, children }) => (
  <div className="rounded-xl p-4" style={{ background: T.card, border: `1px solid ${T.border}` }}>
    <div className="flex items-center gap-2 mb-2.5">
      <Icon className="w-3.5 h-3.5" style={{ color: T.accentBright }} />
      <span className="text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: T.faint }}>{title}</span>
    </div>
    {children}
  </div>
)
const KV = ({ k, v, mono }) => (
  <div className="flex items-baseline justify-between gap-3 py-1">
    <span className="text-[11px] uppercase tracking-[0.08em] flex-shrink-0" style={{ color: T.dim }}>{k}</span>
    <span className={`text-[12.5px] text-right ${mono ? 'tabular-nums font-mono' : ''}`} style={{ color: T.muted }}>{v}</span>
  </div>
)
const Divider = () => <div className="h-px my-2.5" style={{ background: T.borderSoft }} />

// ── Actions menu ─────────────────────────────────────────────────────────────
function ActionsMenu() {
  const [open, setOpen] = useState(false)
  const items = ['Print Commitment', 'Duplicate Order', 'Request Clarification', 'Put On Hold']
  return (
    <div className="relative flex-shrink-0">
      <button onClick={() => setOpen(o => !o)}
        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-[13px] font-medium transition-colors"
        style={{ color: T.muted, border: `1px solid ${T.border}` }}
        onMouseOver={e => { e.currentTarget.style.background = T.rowHover; e.currentTarget.style.color = T.text }}
        onMouseOut={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = T.muted }}>
        Actions <ChevronDown className="w-3.5 h-3.5" />
      </button>
      <AnimatePresence>
        {open && (
          <>
            <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
            <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
              className="absolute right-0 top-full mt-1.5 z-20 w-52 p-1 rounded-lg shadow-xl"
              style={{ background: '#ffffff', border: `1px solid ${T.border}` }}>
              {items.map(it => (
                <button key={it} onClick={() => setOpen(false)}
                  className="w-full text-left px-2.5 py-2 rounded-md text-[12.5px] transition-colors" style={{ color: T.muted }}
                  onMouseOver={e => { e.currentTarget.style.background = T.rowHover; e.currentTarget.style.color = T.text }}
                  onMouseOut={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = T.muted }}>
                  {it}
                </button>
              ))}
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  )
}

// ── Overview tab — read-only summary of what the client submitted ────────────
function OverviewTab({ order, f, user }) {
  const m = f.meta || {}
  const intake = order.workflow?.intake || {}
  const Card = ({ title, children }) => (
    <div className="rounded-xl p-4 mb-4" style={{ background: T.card, border: `1px solid ${T.border}` }}>
      <div className="text-[10px] font-semibold uppercase tracking-[0.12em] mb-2.5" style={{ color: T.faint }}>{title}</div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5">{children}</div>
    </div>
  )
  const Row = ({ k, v, mono }) => (
    <div className="flex items-baseline justify-between gap-3 py-1 border-b" style={{ borderColor: T.borderSoft }}>
      <span className="text-[11px] uppercase tracking-[0.06em] flex-shrink-0" style={{ color: T.dim }}>{k}</span>
      <span className={`text-[12.5px] text-right ${mono ? 'font-mono tabular-nums' : ''}`} style={{ color: v ? T.text : T.dim }}>{v || '—'}</span>
    </div>
  )
  return (
    <div className="px-5 md:px-7 py-5 max-w-[860px]">
      <div className="flex items-center gap-2 mb-4">
        <span className="text-[13px] font-semibold" style={{ color: T.text }}>Order details submitted by the client</span>
        {intake.source === 'email' && <span className="text-[10px] font-semibold uppercase tracking-wide px-2 py-0.5 rounded" style={{ background: 'rgba(37,99,235,0.10)', color: '#2441E5' }}>via email</span>}
      </div>

      <Card title="Order">
        <Row k="Order No." v={order.id} mono />
        <Row k="Client file #" v={order.clientFileNo || '—'} mono />
        <Row k="Product / Type" v={m.productType || order.type} />
        <Row k="Customer" v={displayClient(order, user)} />
        <Row k="Priority" v={(order.priority || '').toUpperCase()} />
        <Row k="Status" v={order.status} />
        <Row k="ETA" v={fmtDate(order.eta)} mono />
      </Card>

      <Card title="Property">
        <Row k="Address" v={intake.propertyAddress || m.address} />
        <Row k="State / County" v={placeLine(m.county || order.county, m.state || order.state)} />
        <Row k="Parcel / APN" v={intake.parcelNumberAPN || m.parcelId} mono />
        <Row k="Purpose" v={m.purpose} />
      </Card>

      <Card title="Parties">
        <Row k="Buyer" v={partyName(m.buyer, intake.buyer)} />
        <Row k="Borrower" v={intake.borrowerName} />
        <Row k="Seller" v={partyName(m.seller, intake.seller)} />
        <Row k="Underwriter" v={m.underwriter} />
      </Card>

      {(intake.subject || intake.from || intake.specialInstructions) && (
        <Card title="Client Message">
          <Row k="From" v={intake.from} />
          <Row k="Subject" v={intake.subject} />
          <div className="col-span-1 sm:col-span-2 pt-1">
            <span className="text-[11px] uppercase tracking-[0.06em]" style={{ color: T.dim }}>Special instructions</span>
            <p className="text-[12.5px] mt-1 leading-relaxed" style={{ color: T.muted }}>{intake.specialInstructions || '—'}</p>
          </div>
        </Card>
      )}

      <AttachedDocs order={order} />

      {/* Additional fees — Admin always, or the production user working the
          typer stage, can raise a fee the client must approve before it can
          be billed. Renders nothing unless this build offers fees. */}
      <OrderCharges order={order} mode="staff" style={{ marginTop: 16 }}
        canRaise={user?.role === 'admin' || (user?.role === 'user' && nextRoleFor(order) === 'typer')} />
    </div>
  )
}

// ── Non-Fulfillment tab stubs ────────────────────────────────────────────────
function StubTab({ name }) {
  return (
    <div className="px-5 md:px-7 py-10">
      <div className="rounded-xl p-8 text-center" style={{ background: T.card, border: `1px solid ${T.borderSoft}` }}>
        <div className="text-[14px] font-medium" style={{ color: T.muted }}>{name}</div>
        <div className="text-[12.5px] mt-1" style={{ color: T.dim }}>This tab is out of scope for the Typer build. The Fulfillment tab holds the active work.</div>
      </div>
    </div>
  )
}
