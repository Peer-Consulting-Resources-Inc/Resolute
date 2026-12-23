import React, { useState, useEffect, useRef } from 'react'
import { DownloadCloud, Link2, Plus } from 'lucide-react'
import { Drawer, Label, TextInput, DateInput, MoneyInput, GhostButton, AccentButton, RoundBtn, ClausePreview, T } from './ui'
import { mortgageClause, emptyLien, makeAssignment, uid } from '../../../data/fulfillment'
import { hasBadDate } from '../../../components/DateInput'
import { fmtInstant } from '../../../lib/dates'
import { dropLienDraft, keepLienDraft, readLienDraft } from '../../../lib/lienDrafts'

// Two-up field grid helper.
const Pair = ({ children }) => <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">{children}</div>
const Minus = () => <span className="text-[15px] leading-none">−</span>

// Free-text repeater (subordinations).
function ListField({ title, items, onChange, placeholder, emptyText }) {
  const add = () => onChange([...items, { id: uid(), text: '' }])
  const set = (id, text) => onChange(items.map(i => i.id === id ? { ...i, text } : i))
  const rm  = (id) => onChange(items.filter(i => i.id !== id))
  return (
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: T.faint }}>{title}</span>
        <RoundBtn icon={Plus} title={`Add ${title.toLowerCase()}`} onClick={add} />
      </div>
      {items.length === 0 ? (
        <div className="text-[12px] italic px-2.5 py-2 rounded-md" style={{ color: T.dim, background: 'rgba(18,40,76,0.025)' }}>{emptyText}</div>
      ) : (
        <div className="space-y-2">
          {items.map(it => (
            <div key={it.id} className="flex items-center gap-2">
              <TextInput value={it.text} onChange={t => set(it.id, t)} placeholder={placeholder} />
              <RoundBtn icon={Minus} danger title="Remove" onClick={() => rm(it.id)} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// Structured assignment repeater (assignor/assignee/dates/book/page/instrument).
function AssignmentList({ items, onChange }) {
  const add = () => onChange([...items, makeAssignment()])
  const set = (id, patch) => onChange(items.map(i => i.id === id ? { ...i, ...patch } : i))
  const rm  = (id) => onChange(items.filter(i => i.id !== id))
  return (
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: T.faint }}>Assignments</span>
        <RoundBtn icon={Plus} title="Add assignment" onClick={add} />
      </div>
      {items.length === 0 ? (
        <div className="text-[12px] italic px-2.5 py-2 rounded-md" style={{ color: T.dim, background: 'rgba(18,40,76,0.025)' }}>No assignments added.</div>
      ) : (
        <div className="space-y-2.5">
          {items.map((a, i) => (
            <div key={a.id} className="rounded-lg p-2.5" style={{ background: T.card, border: `1px solid ${T.border}` }}>
              <div className="flex items-center justify-between mb-2">
                <span className="text-[10px] font-mono font-semibold" style={{ color: T.accentBright }}>ASGN {i + 1}</span>
                <RoundBtn icon={Minus} danger title="Remove" onClick={() => rm(a.id)} />
              </div>
              <Pair>
                <div><Label>Assignor</Label><TextInput value={a.assignor} onChange={v => set(a.id, { assignor: v })} /></div>
                <div><Label>Assignee</Label><TextInput value={a.assignee} onChange={v => set(a.id, { assignee: v })} /></div>
              </Pair>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
                <div><Label>Dated Date</Label><DateInput value={a.datedDate} onChange={v => set(a.id, { datedDate: v })} /></div>
                <div><Label>Rec Date</Label><DateInput value={a.recDate} onChange={v => set(a.id, { recDate: v })} /></div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-2">
                <div><Label>Book</Label><TextInput value={a.book} onChange={v => set(a.id, { book: v })} numeric /></div>
                <div><Label>Page</Label><TextInput value={a.page} onChange={v => set(a.id, { page: v })} numeric /></div>
                <div><Label>Instrument #</Label><TextInput value={a.instrument} onChange={v => set(a.id, { instrument: v })} numeric /></div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// Mortgage Lien drawer (§2.5). Edits a lien object; Save writes it back to the
// requirement row. Live clause preview renders the fixed-language §2.9 template.
// What is typed is also kept on this computer under `draftKey` until it is saved
// or discarded, and offered when the same lien is opened again.
export default function MortgageLienDrawer({ open, onClose, draftKey, lien, state, onSave, hasPayoff }) {
  const [draft, setDraft] = useState(emptyLien)
  const [base, setBase] = useState(draft)          // the lien as it was opened
  const [kept, setKept] = useState(null)           // unsaved changes found: waiting for the answer
  const [asking, setAsking] = useState(false)      // closing with unsaved changes
  const [shown, setShown] = useState(null)
  const form = useRef(null)

  // Another lien is opened: start from it. Not when the same one is merely passed
  // again, which would throw away what is being typed.
  const opened = open ? draftKey : null
  if (opened !== shown) {
    setShown(opened)
    if (opened) {
      const start = { ...emptyLien(), ...lien }, found = readLienDraft(opened)
      setDraft(start); setBase(start); setAsking(false)
      setKept(found && JSON.stringify({ ...emptyLien(), ...found.draft }) !== JSON.stringify(start) ? found : null)
    }
  }
  const dirty = JSON.stringify(draft) !== JSON.stringify(base)
  useEffect(() => {
    if (!open || kept) return
    if (dirty) keepLienDraft(draftKey, draft)
    else dropLienDraft(draftKey)
  }, [open, kept, dirty, draftKey, draft])

  const set = (k, val) => setDraft(d => ({ ...d, [k]: val }))
  const save = () => {
    if (hasBadDate(form.current)) return setAsking(false)
    dropLienDraft(draftKey); onSave(draft); onClose()
  }
  const discard = () => { dropLienDraft(draftKey); onClose() }
  const close = () => (dirty ? setAsking(true) : onClose())

  if (kept) return (
    <Drawer open={open} onClose={onClose} title="Mortgage Lien" subtitle="MTGX01 — Mortgage Payoff">
      <div className="rounded-lg p-3.5" style={{ background: 'rgba(196,164,78,0.12)', border: `1px solid ${T.border}` }}>
        <div className="text-[13px] font-semibold" style={{ color: T.text }}>There are unsaved changes to this mortgage</div>
        <p className="text-[12.5px] mt-1 mb-3" style={{ color: T.muted }}>Typed on this computer, last on {fmtInstant(kept.savedAt)}. They are not in the order yet.</p>
        <div className="flex items-center gap-2">
          <AccentButton onClick={() => { setDraft({ ...emptyLien(), ...kept.draft }); setKept(null) }}>Restore unsaved changes</AccentButton>
          <GhostButton onClick={() => { dropLienDraft(draftKey); setKept(null) }}>Discard</GhostButton>
        </div>
      </div>
    </Drawer>
  )

  return (
    <Drawer open={open} onClose={close} title="Mortgage Lien" subtitle="MTGX01 — Mortgage Payoff"
      footer={asking ? (
        <div role="alertdialog" aria-label="Unsaved changes">
          <div className="text-[12.5px] mb-2" style={{ color: T.text }}>This mortgage has unsaved changes. Save them to the requirement?</div>
          <div className="flex items-center justify-end gap-2">
            <GhostButton onClick={() => setAsking(false)} autoFocus>Keep editing</GhostButton>
            <GhostButton onClick={discard}>Discard changes</GhostButton>
            <AccentButton onClick={save}>Save</AccentButton>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-end gap-2">
          <GhostButton onClick={close}>Cancel</GhostButton>
          <AccentButton onClick={save}>Save to Requirement</AccentButton>
        </div>
      )}>
      <div className="space-y-4" ref={form}>
        <GhostButton icon={DownloadCloud} disabled={!hasPayoff}
          className={!hasPayoff ? 'opacity-40 cursor-not-allowed' : ''}
          title={hasPayoff ? 'Import values from payoff statement' : 'No payoff on file'}>
          Import From Payoff
        </GhostButton>

        <Pair>
          <div><Label>Lender</Label><TextInput value={draft.lender} onChange={v => set('lender', v)} placeholder="Lender name" /></div>
          <div><Label>Mortgagor / Borrower</Label><TextInput value={draft.mortgagor} onChange={v => set('mortgagor', v)} placeholder="Borrower name" /></div>
        </Pair>
        <Pair>
          <div><Label>Trustee</Label><TextInput value={draft.trustee} onChange={v => set('trustee', v)} placeholder="Deed of trust only" /></div>
          <div><Label>Instrument Name</Label><TextInput value={draft.instrumentName} onChange={v => set('instrumentName', v)} placeholder="e.g. Deed of Trust" /></div>
        </Pair>
        <Pair>
          <div><Label>Date of Mortgage</Label><DateInput value={draft.dateOfMortgage} onChange={v => set('dateOfMortgage', v)} /></div>
          <div><Label>Date Recorded</Label><DateInput value={draft.dateRecorded} onChange={v => set('dateRecorded', v)} /></div>
        </Pair>
        <Pair>
          <div><Label>Amount</Label><MoneyInput value={draft.amount} onChange={v => set('amount', v)} /></div>
          <div><Label>Instrument #</Label><TextInput value={draft.instrument} onChange={v => set('instrument', v)} numeric /></div>
        </Pair>
        <Pair>
          <div><Label>Book</Label><TextInput value={draft.book} onChange={v => set('book', v)} numeric /></div>
          <div><Label>Page</Label><TextInput value={draft.page} onChange={v => set('page', v)} numeric /></div>
        </Pair>
        <Pair>
          <div>
            <Label>Maturity Date</Label>
            <DateInput key={draft.maturityNA} value={draft.maturityDate} disabled={draft.maturityNA} placeholder={draft.maturityNA ? 'N/A' : 'mm/dd/yyyy'} onChange={v => set('maturityDate', v)} />
            <label className="flex items-center gap-1.5 mt-1.5 text-[12px]" style={{ color: T.muted }}>
              <input type="checkbox" checked={!!draft.maturityNA} onChange={e => setDraft(d => ({ ...d, maturityNA: e.target.checked, ...(e.target.checked && { maturityDate: '' }) }))} />
              Not available
            </label>
          </div>
          <div><Label>PUD / Condo</Label><TextInput value={draft.pudCondo} onChange={v => set('pudCondo', v)} placeholder="Leave empty if it does not apply" /></div>
        </Pair>
        <Pair>
          <div><Label>Cert. of Title #</Label><TextInput value={draft.certOfTitle} onChange={v => set('certOfTitle', v)} numeric /></div>
          <div><Label>Doc #</Label><TextInput value={draft.docNo} onChange={v => set('docNo', v)} numeric /></div>
        </Pair>
        <div>
          <Label hint="URL to recorded document">Hyperlink</Label>
          <div className="relative">
            <Link2 className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: T.faint }} />
            <TextInput value={draft.hyperlink} onChange={v => set('hyperlink', v)} placeholder="https://…" data-no-case className="!pl-7" />
          </div>
        </div>

        <div className="h-px" style={{ background: T.borderSoft }} />
        <AssignmentList items={draft.assignments || []} onChange={v => set('assignments', v)} />
        <ListField title="Subordinations" items={draft.subordinations || []} onChange={v => set('subordinations', v)}
          placeholder="Subordinated to … recorded in Book/Page or Instrument # …" emptyText="No subordinations added." />

        <div className="h-px" style={{ background: T.borderSoft }} />
        <ClausePreview text={mortgageClause(draft, state)} label="Generated requirement" />
      </div>
    </Drawer>
  )
}
