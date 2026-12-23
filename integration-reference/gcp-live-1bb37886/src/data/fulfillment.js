// ─────────────────────────────────────────────────────────────────────────
// Typer fulfillment — data model, default seeds, and clause generators.
// Mock persistence only (no backend). Shapes follow the build spec §2.7.
// ─────────────────────────────────────────────────────────────────────────

import { countyLabel, placeLine } from '../lib/counties'
import { fmtDate, fmtEffective, splitEffective } from '../lib/dates'
import { lineItemsOf } from './mockData'

export const uid = () => Math.random().toString(36).slice(2, 9)

// ── Formats ────────────────────────────────────────────────────────────────
export { fmtDate, fmtEffective }
export const fmtMoney = (n) => {
  const num = Number(n)
  if (isNaN(num)) return '$0.00'
  return num.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
}

// Placeholder token used inside generated clauses for empty values.
const tok = (label) => `‹${label}›`               // ‹label›
const v   = (val, label) => (val != null && String(val).trim() !== '' ? String(val) : tok(label))
const vd  = (iso, label) => (iso ? fmtDate(iso) : tok(label))
const va  = (amt, label) => (amt != null && String(amt).trim() !== '' ? fmtMoney(amt) : tok(label))

// ── Record factories ─────────────────────────────────────────────────────
export const makeDeed = () => ({
  id: uid(),
  deedType: '', consideration: '',
  grantor: '', grantee: '',
  dateOfDeed: '', recordedDate: '',
  book: '', page: '', instrument: '',
  certOfTitle: '', documentNo: '',
  comments: '',
})

export const makeAssignment = () => ({ id: uid(), assignor: '', assignee: '', datedDate: '', recDate: '', book: '', page: '', instrument: '' })

export const emptyLien = (county = '') => ({
  borrower: '', trustee: '', lender: '', mortgagor: '',
  instrumentName: '',
  dateOfMortgage: '', dateRecorded: '',
  amount: '', instrument: '',
  book: '', page: '',
  certOfTitle: '', docNo: '',
  maturityDate: '', maturityNA: false, pudCondo: '',   // maturityNA: the record gives none
  hyperlink: '',
  county,
  assignments: [],     // makeAssignment()
  subordinations: [],  // { id, text }
})

// ── Customer charges ───────────────────────────────────────────────────────
export const lineTotal = (li) => (Number(li.costPerUnit) || 0) * (Number(li.units) || 0)
export const chargesTotal = (inv) =>
  (inv?.services || []).reduce((a, li) => a + lineTotal(li), 0) +
  (inv?.additionalCosts || []).reduce((a, li) => a + (li.discount ? -1 : 1) * lineTotal(li), 0)

export const MAX_COST_LABEL = 120
const costLabel = (li) => Array.from(String(li.type ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim()).slice(0, MAX_COST_LABEL).join('') || (li.discount ? 'Discount' : 'Additional cost')
/**
 * The charges as the client's invoice lists them (order workflow.invoiceLines).
 * null when there is nothing beside the service itself, or more than the server
 * takes: the invoice then shows its one line and the same total.
 */
export function invoiceLines(inv) {
  const line = (li, kind) => ({ kind, label: costLabel(li), units: Number(li.units) || 0, costPerUnit: Number(li.costPerUnit) || 0, amount: Math.round((kind === 'discount' ? -1 : 1) * lineTotal(li) * 100) / 100 })
  const extra = (inv?.additionalCosts || []).map(li => line(li, li.discount ? 'discount' : 'cost')).filter(l => l.amount)
  const lines = [...(inv?.services || []).map(li => line(li, 'service')), ...extra]
  const fits = lines.length <= 50 && lines.every(l => [l.units, l.costPerUnit, l.amount].every(n => Math.abs(n) <= 1000000))
  return extra.length && fits ? lines : null
}

export const makeJudgment = () => ({
  id: uid(), instrumentName: '', caseNo: '', filedOn: '', recDate: '', book: '', page: '', amount: '', comments: '',
})

// No longer shown or printed; what drafts hold is kept as it is.
export const makeTax = () => ({
  assessedLand: '', assessedBuilding: '', totalAssessed: '',
  parcelNo: '', taxYear: '', status: '',
  firstHalfAmount: '', firstHalfPaidDate: '',
  secondHalfAmount: '', secondHalfPaidDate: '',
  comments: '',
})

// Compose a single "REC INFO" string from the structured Book/Page/Instrument.
export const recInfo = ({ book, page, instrument, documentNo, certOfTitle } = {}) => {
  const parts = []
  if (book || page) parts.push(`Book ${book || '—'}, Page ${page || '—'}`)
  if (instrument) parts.push(`Instr. ${instrument}`)
  if (documentNo) parts.push(`Doc ${documentNo}`)
  if (certOfTitle) parts.push(`Cert. ${certOfTitle}`)
  return parts.join(' · ')
}

// The same in a sentence. Book and Page are what a clause expects, so a missing
// one shows as a gap -- unless the record is known by its instrument number alone.
const recPhrase = (r = {}, paged = any(r.book, r.page)) => {
  if (any(r.instrument) && !paged) return `as Instrument # ${r.instrument}`
  return `in Book ${v(r.book, 'book')}, Page ${v(r.page, 'page')}${any(r.instrument) ? `, Instrument # ${r.instrument}` : ''}`
}

// Label for a deed tab by its index — first is always "Vesting".
export const deedLabel = (i) => (i === 0 ? 'Vesting' : `#${i + 1}`)

// ── Clause generators ──────────────────────────────────────────────────────
// Mortgage clause — fixed language (§2.9), only bracketed values vary.
export function mortgageClause(lien = {}, state) {
  let s =
    `A mortgage by ${v(lien.mortgagor, 'mortgagor')} to ${v(lien.lender, 'lender')} ` +
    `dated ${vd(lien.dateOfMortgage, 'date of mortgage')} in the original principal amount of ` +
    `${va(lien.amount, 'amount')} and recorded on ${vd(lien.dateRecorded, 'date recorded')} ` +
    `${recPhrase(lien)} in the official records of ` +
    `${countyLabel(lien.county, state) || `${tok('county')} County`} Register of Deeds, to be paid with proceeds of loan and released.`
  const asg = (lien.assignments || []).filter(a => any(a.assignor, a.assignee, a.instrument))
  const sub = (lien.subordinations || []).filter(a => a.text && a.text.trim())
  asg.forEach(a => { s += ` ${assignmentSentence(a)}` })
  sub.forEach(a => { s += ` ${a.text.trim().replace(/\.?$/, '.')}` })
  if (lien.maturityDate || lien.maturityNA) s += `\nMaturity Date: ${lien.maturityDate ? fmtDate(lien.maturityDate) : 'N/A'}`
  if (/[^\s—–-]/.test(lien.pudCondo || '')) s += `\nPUD / Condo: ${lien.pudCondo.trim()}`
  return s
}

export function assignmentSentence(a = {}) {
  let s = `Assigned by ${v(a.assignor, 'assignor')} to ${v(a.assignee, 'assignee')}`
  if (a.datedDate) s += ` dated ${fmtDate(a.datedDate)}`
  if (a.recDate) s += ` and recorded on ${fmtDate(a.recDate)}`
  if (any(a.book, a.page, a.instrument)) s += ` ${recPhrase({ ...a, book: a.book || '—', page: a.page || '—' }, any(a.book, a.page))}`
  return s + '.'
}

// Fixed disclaimer boilerplate that closes the Title Search Report.
export const DISCLAIMER = `The search was not conducted in the General District court unless they are transferred to circuit court.
This Title Search Report ("Report") is issued for the sole and exclusive use of the agent or company to whom it is addressed. This Report is to be used only by the agent or company for informational purposes only. If this Report is used for title insurance purposes, the agent or company reviewing this Report must follow all underwriting guidelines set forth in the underwriting Manual and Bulletins issued by the applicable insurance company. Matters affecting the above real estate, which do not appear among the land records, are not covered in this report. This report is not intended to be a commitment to insure nor is it intended to be a policy of title insurance. The tax information contained herein is for informational purposes only and is not to be relied upon as proof of payment and or status. Taxes are provided as a courtesy only.`

export function platmapsClause(maps = []) {
  const head = 'Any rights, easements, interests, or claims that may exist by reason of or be ' +
    'reflected by the facts shown on the following Plat Maps:'
  if (!maps.length) return `${head}\n  • ${tok('no plat maps added')}`
  const lines = maps.map(m =>
    `  • Plat Map recorded on ${vd(m.date, 'date')} in Book ${v(m.book, 'book')}, Page ${v(m.page, 'page')}.`
  )
  return `${head}\n${lines.join('\n')}`
}

export const easementClause = (e = {}) =>
  `Subject to the Easement recorded on ${vd(e.recordedDate, 'date')} in Book ${v(e.book, 'book')}, Page ${v(e.page, 'page')}.`

export const surveyClause = (s = {}) => {
  const by = s.surveyor ? ` made by ${s.surveyor}` : ''
  const on = s.surveyDate ? ` dated ${vd(s.surveyDate)}` : ''
  return `Facts disclosed by survey${by}${on}: ${s.encroachmentDescription || tok('encroachment description')}`
}

// Title Vesting auto-text from the Vesting deed (§2.4 item 4).
export function titleVestingAuto(deed = {}, county = '', state) {
  if (!deed.grantee && !deed.book && !deed.dateOfDeed && !deed.instrument) return ''
  return `${v(deed.grantee, 'owner')}, heirs and assigns forever by deed dated ` +
    `${vd(deed.dateOfDeed, 'date')} and recorded with ${countyLabel(county, state) || `${tok('county')} County`} Register of Deeds on ` +
    `${vd(deed.recordedDate, 'recorded date')} ${recPhrase(deed)}.`
}

// Quick entries (Schedule B-II): a heading, where it is recorded and notes, all as
// typed. Neutral headings only -- the standard wording is Resolute's to give.
export const ENTRY_TYPES = [
  { type: 'platmap', heading: 'Plat Map' }, { type: 'easement', heading: 'Easement' }, { type: 'noccr', heading: 'No CC&Rs' },
  { type: 'row', heading: 'Right of Way' }, { type: 'other', heading: '' },
]
export function entryText(e = {}) {
  const t = (x) => String(x ?? '').trim()
  const where = [t(e.book) && `Book ${t(e.book)}`, t(e.page) && `Page ${t(e.page)}`, t(e.instrument) && `Instrument # ${t(e.instrument)}`].filter(Boolean)
  const recorded = e.recordedDate || where.length
    ? `Recorded${e.recordedDate ? ` ${fmtDate(e.recordedDate)}` : ''}${where.length ? ` ${t(e.book) || t(e.page) ? 'in' : 'as'} ${where.join(', ')}` : ''}.` : ''
  const notes = String(e.notes ?? '').replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '')
  // A heading nobody added anything to says nothing yet, except that there are none.
  if (!recorded && !notes && e.entryType !== 'noccr' && ENTRY_TYPES.some(d => d.type === e.entryType && d.heading === t(e.heading))) return ''
  return [t(e.heading), recorded, notes].filter(Boolean).join('\n')
}
// `text` repeats the entry in words for the previous release, which prints that.
export const withEntryText = (e) => ({ ...e, text: entryText(e) })
export const makeEntry = (entryType) => withEntryText({
  id: uid(), kind: 'entry', entryType, heading: ENTRY_TYPES.find(d => d.type === entryType).heading,
  recordedDate: '', book: '', page: '', instrument: '', notes: '', overridden: false, overrideText: '',
})

// Resolve the display/stored text for a requirement or exception row. `state` is
// the order's: how a county is written depends on it.
export function requirementText(req, state) {
  if (req.overridden) return req.overrideText
  if (req.kind === 'mortgage') return mortgageClause(req.lien, state)
  return req.text || ''
}
export function exceptionText(ex) {
  if (ex.overridden) return ex.overrideText
  switch (ex.kind) {
    case 'survey':   return surveyClause(ex)
    case 'platmaps': return platmapsClause(ex.maps)
    case 'easement': return easementClause(ex)
    case 'entry':    return entryText(ex)
    default:         return ex.text || ''
  }
}

// ── What the document may print ─────────────────────────────────────────────
// The ‹label› tokens above exist so the typer can see, in the form, what a
// clause is still missing. They must never reach the client. An untouched
// fulfillment printed this into the commitment PDF:
//
//   5. A mortgage by ‹mortgagor› to ‹lender› dated ‹date of mortgage› in the
//      original principal amount of ‹amount› …
//   2. Any rights, easements, interests, or claims … the following Plat Maps:
//        • ‹no plat maps added›
//
// Two situations, two answers:
//  - A conditional clause carrying no data at all does not apply to this order,
//    so the document leaves it out. Schedule B-I and B-II already print "None."
//    when nothing is left, and the same goes for the deeds table, which used to
//    print six column headers over one row of em-dashes because the default
//    fulfillment seeds a single blank deed.
//  - A clause the typer part-filled stays in, with its gaps drawn the way a
//    title document draws a gap — a ruled blank — not as a software token.
const TOKEN_RE = () => /‹[^›]*›/g
const BLANK = '__________'
export const stripTokens = (s) => String(s ?? '').replace(TOKEN_RE(), BLANK)
// The vesting sentence as the document prints it.
export const vestingText = (f) => (f?.titleVesting?.isAuto
  ? stripTokens(titleVestingAuto(f.deeds?.[0] || {}, f.meta?.county, f.meta?.state)) : (f?.titleVesting?.text || ''))
export const hasToken = (s) => /‹[^›]*›/.test(String(s ?? ''))

const any = (...vals) => vals.some(x => x != null && String(x).trim() !== '')

// Does this requirement/exception carry anything the client needs to read?
export function clauseHasContent(it = {}) {
  if (it.overridden) return any(it.overrideText)
  switch (it.kind) {
    case 'mortgage': {
      const l = it.lien || {}
      return any(l.mortgagor, l.lender, l.borrower, l.trustee, l.instrumentName, l.amount,
                 l.book, l.page, l.instrument, l.docNo, l.certOfTitle,
                 l.dateOfMortgage, l.dateRecorded, l.maturityDate)
        || (l.assignments || []).some(a => any(a.assignor, a.assignee, a.book, a.page, a.instrument))
        || (l.subordinations || []).some(x => any(x.text))
    }
    case 'platmaps': return (it.maps || []).some(m => any(m.date, m.book, m.page))
    case 'easement': return any(it.recordedDate, it.book, it.page)
    case 'survey':   return any(it.surveyor, it.surveyDate, it.encroachmentDescription)
    case 'entry':    return any(entryText(it))
    default:         return any(it.text)
  }
}

// The clause list as the document should print it: nothing empty, no tokens.
export const documentClauses = (items, resolve) =>
  (items || []).filter(clauseHasContent).map(it => stripTokens(resolve(it)).trim()).filter(Boolean)

export const deedHasContent = (d = {}) =>
  any(d.deedType, d.grantor, d.grantee, d.dateOfDeed, d.recordedDate,
      d.book, d.page, d.instrument, d.documentNo, d.certOfTitle, d.consideration, d.comments)

export const judgmentHasContent = (j = {}) =>
  any(j.instrumentName, j.caseNo, j.filedOn, j.recDate, j.book, j.page, j.amount, j.comments)

// Clauses the document will print with a ruled blank in them, so the typer can
// be told before the client is.
export const unfilledClauses = (f) => [
  ...(f?.requirements || []).map(it => ({ it, resolve: (r) => requirementText(r, f?.meta?.state), part: 'Requirement' })),
  ...(f?.exceptions   || []).map(it => ({ it, resolve: exceptionText,   part: 'Exception' })),
].filter(({ it, resolve }) => clauseHasContent(it) && hasToken(resolve(it)))

// Who the parties are until an order says otherwise.
const NO_BUYER = 'the Proposed Insured'
const NO_SELLER = 'the Seller of record'
const deedRequirementText = (seller, buyer) =>
  'Documents satisfactory to the Company that convey the Title or create the Mortgage to be insured ' +
  'must be properly authorized, executed, delivered, and recorded in the Public Records.\n' +
  `    Duly authorized and executed Deed from ${seller} to ${buyer} to be executed and recorded at closing.`

// ── Default seeds (Schedule B-I / B-II, paraphrased per spec) ────────────────
function defaultRequirements(county) {
  return [
    { id: uid(), kind: 'text', text:
      'The Proposed Insured must notify the Company in writing of any party not referred to in this ' +
      'Commitment who will obtain an interest in the Land or make a loan on it; the Company may then ' +
      'make additional Requirements or Exceptions.' },
    { id: uid(), kind: 'text', text: 'Pay the agreed amount for the estate or interest to be insured.' },
    { id: uid(), kind: 'text', text: 'Pay the premiums, fees, and charges for the Policy to the Company.' },
    { id: uid(), kind: 'text', text: deedRequirementText(NO_SELLER, NO_BUYER) },
    { id: uid(), kind: 'mortgage', lien: emptyLien(county), overridden: false, overrideText: '' },
    { id: uid(), kind: 'text', text:
      `Release of the Lis Pendens filed on ${tok('date')} as in No. ${tok('number')} at or before closing.` },
  ]
}

function defaultExceptions() {
  return [
    { id: uid(), kind: 'text', text:
      'Any defect, lien, encumbrance, adverse claim, or other matter that first appears in the Public ' +
      'Records or is created, attaches, or is disclosed between the Commitment Date and the date on which ' +
      'all of the Schedule B, Part I-Requirements are met.' },
  ]
}

// The address shown until one is typed.
const parcelIn = (county, state) => {
  const place = placeLine(countyLabel(county, state), state)
  return place && `Parcel in ${place}`
}

// ── Top-level fulfillment factory ────────────────────────────────────────────
export function makeDefaultFulfillment(order = {}) {
  const county = order.county || ''
  return applyIntakePrefill(order, {
    meta: {
      address:       order.address || parcelIn(county, order.state),
      purpose:       'Purchase / New Loan',
      buyer: NO_BUYER, seller: NO_SELLER,
      parcelId:      '',
      underwriter:   'Old Republic National Title',
      county,
      state:         order.state || '',
      clientOrderNo: order.id || '',
      productType:   order.type || '',
      recordOwner:   '',
      searchDate:    '',
    },
    tax: makeTax(),
    judgments: [],
    namesSearched: [{ id: uid(), value: '' }],
    additionalInfo: [{ id: uid(), value: '' }],
    disclaimer: DISCLAIMER,
    parcels: [{ id: uid(), value: '' }],
    searchEffectiveAt: '',
    deeds: [makeDeed()],
    titleVesting: { text: '', isAuto: true, autoText: '' },
    legalDescription: '',
    estateType: 'Fee Simple',
    titleSearchDoc: null,
    supplementaryDocs: [],
    requirements: defaultRequirements(county),
    requirementsNone: false,
    exceptions: defaultExceptions(),
    exceptionsNone: false,
    invoice: {
      services: [{
        id: uid(),
        type: order.type ? `${order.type} Plus Update` : 'Title Search Plus Update',
        // The price Admin agreed with the client at confirmation, when there is
        // one. This was the constant 125, so the typer's Finalize stamped 125
        // over whatever had been negotiated: a client told "confirmed — $150.00"
        // at intake was invoiced $125 on delivery, and the number Admin agreed
        // was thrown away without anyone touching the invoice.
        costPerUnit: Number(order.workflow?.invoiceAmount) > 0
          ? Number(order.workflow.invoiceAmount) : 125,
        units: 1, locked: true,
      }],
      additionalCosts: [],
      chargeOnCancel: false,
    },
  })
}

// The buyer, seller and parcel numbers given with the order fill the places
// nobody has typed in: the default wording and blank parcel rows, matched
// exactly. Once per draft (`intakeFilled`), so that what the typer clears or words
// differently afterwards stays that way; and never when typing is complete.
// Nothing is written by loading: the values are saved with the next edit or on
// Submit, and give the same result on every load until then.
export function applyIntakePrefill(order, f) {
  if (order.completedDates?.typer || f.intakeFilled) return f
  const intake = order.workflow?.intake || {}
  const text = (s) => (typeof s === 'string' || typeof s === 'number' ? String(s).replace(/\s+/g, ' ').trim() : '')
  const items = lineItemsOf(order)
  // Several properties in one order: a party only when it is the same for all.
  const party = (key) => {
    const names = items.length > 1 ? items.map(p => text(p?.[key])) : [text(intake[key])]
    return names.every(n => n === names[0]) ? names[0] : ''
  }
  const buyer = party('buyer'), seller = party('seller')
  const parcels = (items.length > 1 ? items.map(p => text(p?.parcelId)) : [text(intake.parcelNumberAPN)]).filter(Boolean)
  if (!buyer && !seller && !parcels.length) return f
  const out = { ...f, intakeFilled: true }
  if (buyer || seller) {
    const sentence = deedRequirementText(seller || NO_SELLER, buyer || NO_BUYER)
    const generated = [NO_SELLER, seller].flatMap(s => [NO_BUYER, buyer].map(b => deedRequirementText(s, b)))
    out.meta = { ...f.meta, buyer: partyName(f.meta?.buyer, buyer), seller: partyName(f.meta?.seller, seller) }
    if (Array.isArray(f.requirements)) {
      out.requirements = f.requirements.map(r => (r?.kind === 'text' && !r.overridden && generated.includes(r.text) ? { ...r, text: sentence } : r))
    }
  }
  if (parcels.length && Array.isArray(f.parcels) && !f.parcels.some(p => text(p?.value))) {
    out.parcels = parcels.map((value, i) => ({ id: f.parcels[i]?.id || uid(), value }))
  }
  return out
}
/** A party as saved, or as given with the order while the draft names nobody. */
export const partyName = (saved, given) => ((saved === NO_BUYER || saved === NO_SELLER) && given ? given : saved)

// Requirements copied from another order: its parties and county are not this order's.
export const importedRequirements = (src, county) => {
  const theirs = [NO_SELLER, src.meta?.seller].flatMap(s => [NO_BUYER, src.meta?.buyer].map(b => deedRequirementText(s, b)))
  return src.requirements.map(r => ({ ...r, id: uid(), ...(r.lien && county && { lien: { ...r.lien, county } }), ...(theirs.includes(r.text) && { text: deedRequirementText(NO_SELLER, NO_BUYER) }) }))
}

// Merge a stored row over the default shape.
//
// A stored fulfillment is whatever shape the row happens to hold — an older
// build's, a partial write, or a payload someone truncated. The form reads
// f.meta.address and comp.items[0] directly, so a row missing a section threw
// and blanked the entire page: a row holding only {"legalDescription": ""}
// unmounted FulfillmentBody with "Cannot read properties of undefined (reading
// 'address')". Filling the gaps from the defaults turns a missing section into
// an empty one, which the typer can see and fix.
//
// Stored values always win, including empty strings and empty arrays — the
// typer may legitimately have deleted every deed — so only absent keys are
// filled. Object-shaped sections merge one level deep so a row written before a
// field existed still gets that field's default.
export function hydrateFulfillment(order = {}, stored) {
  const def = makeDefaultFulfillment(order)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return def
  const out = { ...def, ...stored }
  for (const k of Object.keys(def)) {
    const d = def[k], s = stored[k]
    if (s == null) { out[k] = d; continue }
    const plain = (x) => x && typeof x === 'object' && !Array.isArray(x)
    if (plain(d) && plain(s)) out[k] = { ...d, ...s }
  }
  if (!stored.intakeFilled) delete out.intakeFilled      // that is the default's: this draft was not filled yet
  return applyIntakePrefill(order, withoutInventedPlace(order, out))
}

// An order without a county or state used to be given 'Greenville' and 'SC', and
// drafts were saved with them. Where the order still has none, neither does its
// draft: a county nobody entered must not reach the client's document.
function withoutInventedPlace(order, f) {
  if (order.county && order.state) return f
  const county = (c) => (!order.county && c === 'Greenville' ? '' : c)
  const m = f.meta
  const invented = `Parcel in ${order.county || 'Greenville'} County, ${order.state || 'SC'}`
  return {
    ...f,
    meta: {
      ...m, county: county(m.county), state: !order.state && m.state === 'SC' ? '' : m.state,
      address: m.address === invented ? parcelIn(order.county, order.state) : m.address,
    },
    requirements: Array.isArray(f.requirements)
      ? f.requirements.map(r => (r?.lien && county(r.lien.county) !== r.lien.county ? { ...r, lien: { ...r.lien, county: '' } } : r))
      : f.requirements,
  }
}

// ── Completeness — 8 required sections (§2.3 "N of 8") ───────────────────────
export function completeness(f) {
  if (!f) return { items: [], done: 0, total: 8 }
  const vest = f.deeds?.[0] || {}
  const vestText = f.titleVesting?.isAuto ? titleVestingAuto(vest, f.meta?.county, f.meta?.state) : f.titleVesting?.text
  const items = [
    { key: 'parcels',     label: 'Parcel IDs',            done: (f.parcels || []).some(p => String(p?.value ?? '').trim()) },
    { key: 'effective',   label: 'Search Effective Date', done: !!splitEffective(f.searchEffectiveAt).date },
    { key: 'deeds',       label: 'Deeds',                 done: !!(vest.grantor?.trim() && vest.grantee?.trim()) },
    { key: 'vesting',     label: 'Title Vesting',         done: !!(vestText && vestText.trim()) },
    { key: 'legal',       label: 'Legal Description',     done: !!f.legalDescription?.trim() },
    { key: 'estate',      label: 'Estate Type',           done: !!f.estateType?.trim() },
    { key: 'searchdoc',   label: 'Title Search Document', done: !!f.titleSearchDoc && !['uploading', 'error'].includes(f.titleSearchDoc.status) },
    { key: 'requirements',label: 'Commitment Requirements', done: f.requirementsNone || (f.requirements || []).length > 0 },
  ]
  return { items, done: items.filter(i => i.done).length, total: items.length }
}

// File validation shared by both upload sections (§2.6).
export const fileKind = (name = '') =>
  /\.pdf$/i.test(name) ? 'pdf' : /\.docx?$/i.test(name) ? 'word' : 'other'
