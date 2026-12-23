// A draft saved by the previous release loads unchanged and prints as it did,
// except for the changes listed here -- each one asked for.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { clauseHasContent, completeness, hydrateFulfillment, importedRequirements, makeDefaultFulfillment, mortgageClause, requirementText, titleVestingAuto, vestingText } from './fulfillment'
import { buildCommitmentHtml } from '../components/CommitmentDocument'
import { commitmentDocDefinition } from '../lib/commitmentPdf'
import { SAVED_ORDER, SAVED_DRAFT, printedHtml, printedPdf } from '../test/savedDraft'

const before = fs.readFileSync(new URL('../test/savedDraft.txt', import.meta.url), 'utf8')
const CHANGES = [   // [printed before, printed now]
  ['12/02/2026, 8:00 AM', '12/02/2026 8:00 AM'],                                              // T2: as entered
  ['Assessment & Tax Information\nAssessed Land40000\nAssessed Building160000\nTotal Assessed200000\nTax Year2025\nStatusPaid\n1st Half900\n2nd Half900\n', ''],      // T3: not printed
  ['Assessment & Tax Information\nASSESSED LAND\n40000\nASSESSED BUILDING\n160000\nTOTAL ASSESSED\n200000\nTAX YEAR\n2025\nSTATUS\nPaid\n1ST HALF\n900\n2ND HALF\n900\n', ''],
  ['in Book 2590, Page 1234.', 'in Book 2590, Page 1234, Instrument # 2020-0456.'],         // T4
  ['Subordinated to Book 1, Page 2.', 'Subordinated to Book 1, Page 2.\nMaturity Date: 06/01/2050'],     // T8: it was typed but never printed
]
const expected = CHANGES.reduce((s, [was, now]) => { expect(s).toContain(was); return s.replaceAll(was, now) }, before)
const load = (order = SAVED_ORDER, draft = SAVED_DRAFT) => hydrateFulfillment(order, structuredClone(draft))
const print = (order, f) => `== HTML\n${printedHtml(buildCommitmentHtml(order, f))}\n== PDF\n${printedPdf(commitmentDocDefinition(order, f, null))}\n`

describe('a saved draft', () => {
  it('loads with every stored value as it was', () => { expect(load()).toEqual(SAVED_DRAFT) })
  it('prints as before', () => { expect(print(SAVED_ORDER, load())).toBe(expected) })
})

describe('an order without a county or state', () => {
  const order = { ...SAVED_ORDER, county: null, state: null }
  it('gets no invented place, and none is printed', () => {
    const f = makeDefaultFulfillment(order)
    expect(JSON.stringify(f)).not.toMatch(/Greenville|"SC"/)
    expect([f.meta.address, f.meta.county, f.meta.state]).toEqual(['', '', ''])
    expect(makeDefaultFulfillment({ ...order, state: 'LA', county: 'Orleans' }).meta.address).toBe('Parcel in Orleans Parish, LA')
    expect(makeDefaultFulfillment(SAVED_ORDER).meta.address).toBe('Parcel in Greenville County, SC')
  })
  it('loses the invented place its saved draft carries, but nothing that was typed', () => {
    const f = load(order, { ...SAVED_DRAFT, meta: { ...SAVED_DRAFT.meta, address: 'Parcel in Greenville County, SC' } })
    expect([f.meta.address, f.meta.county, f.meta.state, f.requirements[2].lien.county]).toEqual(['', '', '', ''])
    expect({ ...f.requirements[2].lien, county: 'Greenville' }).toEqual(SAVED_DRAFT.requirements[2].lien)
    expect(print(order, f)).not.toMatch(/Greenville/)
    expect(load(order).meta.address).toBe('12 Oak Street, Greenville, SC 29601')
  })
  it('rules a blank for the county in the document; the form still names what is missing', () => {
    const f = load(order)
    expect(vestingText(f)).toContain('recorded with __________ County Register of Deeds')
    expect(titleVestingAuto(f.deeds[0], '')).toContain('‹county› County Register of Deeds')
  })
  it('a county that the order does have is never touched', () => {
    expect(load({ ...SAVED_ORDER, state: null }).meta).toMatchObject({ county: 'Greenville', state: '' })
    expect(load({ ...SAVED_ORDER, county: '', state: 'NC' }, { ...SAVED_DRAFT, meta: { ...SAVED_DRAFT.meta, county: 'Wake', state: 'NC' } }).meta).toMatchObject({ county: 'Wake', state: 'NC' })
  })
})

it('clauses name a parish or an independent city as one', () => {
  expect(mortgageClause({ county: 'Orleans' }, 'LA')).toContain('official records of Orleans Parish Register of Deeds')
  expect(titleVestingAuto({ grantee: 'A' }, 'Alexandria', 'VA')).toContain('recorded with City of Alexandria Register of Deeds')
})

it('a mortgage prints its maturity date, N/A when there is none to be had, and nothing when left empty', () => {
  const line = (lien) => mortgageClause(lien, 'SC').split('released.')[1]
  expect([{}, { maturityDate: '2050-06-01' }, { maturityNA: true }, { maturityDate: '2050-06-01', maturityNA: true }].map(line))
    .toEqual(['', '\nMaturity Date: 06/01/2050', '\nMaturity Date: N/A', '\nMaturity Date: 06/01/2050'])
  expect(clauseHasContent({ kind: 'mortgage', lien: { maturityNA: true } })).toBe(false)
})

it('PUD / Condo is printed only when it was filled in', () => {
  const line = (pudCondo) => mortgageClause({ pudCondo, maturityNA: true }, 'SC').split('N/A')[1]
  expect([undefined, '', ' ', '—', '-', 'PUD', ' Condo '].map(line)).toEqual(['', '', '', '', '', '\nPUD / Condo: PUD', '\nPUD / Condo: Condo'])
  expect(print(SAVED_ORDER, makeDefaultFulfillment(SAVED_ORDER))).not.toMatch(/PUD|Condo/i)
})

describe('how a record is cited', () => {
  const cited = (r, clause) => clause(r).match(/ on [^ ]+ (.*?)(?: in the official|\.$)/)[1]
  const vesting = (r) => titleVestingAuto({ grantee: 'A', recordedDate: '2020-01-02', ...r }, 'Greenville', 'SC')
  const CASES = [
    [{ book: '10', page: '20' }, 'in Book 10, Page 20'],
    [{ book: '10', page: '20', instrument: '2020-123' }, 'in Book 10, Page 20, Instrument # 2020-123'],
    [{ instrument: '2020-123' }, 'as Instrument # 2020-123'],
    [{ book: '10', instrument: 'X1' }, 'in Book 10, Page ‹page›, Instrument # X1'],
    [{ book: '', page: null, instrument: ' ' }, 'in Book ‹book›, Page ‹page›'],
  ]
  it('in the title vesting', () => {
    for (const [r, text] of CASES) expect(cited(r, vesting)).toBe(text)
    expect(titleVestingAuto({ instrument: '5' }, 'Greenville', 'SC')).toMatch(/as Instrument # 5\.$/)
    expect(titleVestingAuto({}, 'Greenville', 'SC')).toBe('')
    expect(vestingText({ deeds: [{ grantee: 'A', instrument: '5' }], titleVesting: { isAuto: false, text: 'Typed.' } })).toBe('Typed.')
  })
  it('in a mortgage and its assignments', () => {
    for (const [r, text] of CASES) expect(cited(r, (x) => mortgageClause({ dateRecorded: '2020-01-02', county: 'Greenville', ...x }, 'SC'))).toBe(text)
    const assigned = (a) => mortgageClause({ assignments: [{ assignor: 'A', assignee: 'B', ...a }] }, 'SC').split('released. ')[1]
    expect([{}, { book: '1', page: '2' }, { book: '1' }, { instrument: '9' }, { book: '1', page: '2', instrument: '9' }].map(assigned))
      .toEqual(['Assigned by A to B.', 'Assigned by A to B in Book 1, Page 2.', 'Assigned by A to B in Book 1, Page —.', 'Assigned by A to B as Instrument # 9.', 'Assigned by A to B in Book 1, Page 2, Instrument # 9.'])
    const only = { kind: 'mortgage', lien: { assignments: [{ instrument: '9' }] } }
    expect([clauseHasContent(only), requirementText(only, 'SC')]).toEqual([true, expect.stringContaining('as Instrument # 9.')])
    expect(requirementText({ ...only, overridden: true, overrideText: 'Typed.' })).toBe('Typed.')
  })
})

describe('seller, buyer and parcel given with the order', () => {
  const given = { seller: ' Sam  Seller ', buyer: 'Bea Buyer', parcelNumberAPN: '99-1' }
  const withIntake = (intake, over = {}) => ({ ...SAVED_ORDER, workflow: { ...SAVED_ORDER.workflow, intake }, ...over })
  const deedText = (f) => f.requirements.find(r => /^Documents satisfactory/.test(r.text)).text.split('\n')[1].trim()
  const anon = (f) => JSON.parse(JSON.stringify(f, (k, v) => (k === 'id' ? 0 : v)))
  const untouched = (order) => makeDefaultFulfillment({ ...order, workflow: SAVED_ORDER.workflow })     // what the previous release saved on first opening

  it('fill a new commitment', () => {
    const f = makeDefaultFulfillment(withIntake(given))
    expect(deedText(f)).toBe('Duly authorized and executed Deed from Sam Seller to Bea Buyer to be executed and recorded at closing.')
    expect([f.meta.seller, f.meta.buyer, f.parcels.map(p => p.value)]).toEqual(['Sam Seller', 'Bea Buyer', ['99-1']])
  })
  it('fill a draft saved before with the default wording, keeping its rows', () => {
    const order = withIntake(given), draft = untouched(order), copy = structuredClone(draft)
    const f = hydrateFulfillment(order, draft)
    expect(anon(f)).toEqual(anon(makeDefaultFulfillment(order)))
    expect([f.parcels[0].id, f.requirements.map(r => r.id)]).toEqual([draft.parcels[0].id, draft.requirements.map(r => r.id)])
    expect(draft).toEqual(copy)
    expect(hydrateFulfillment(order, structuredClone(f))).toEqual(f)
  })
  it('never replace what was typed', () => {
    const typed = structuredClone(SAVED_DRAFT)
    typed.meta.buyer = 'Typed Buyer'; typed.requirements[1].text = typed.requirements[1].text.replace('the Seller of record', 'Typed Seller')
    expect(hydrateFulfillment(withIntake(given), typed)).toEqual({ ...typed, intakeFilled: true, meta: { ...typed.meta, seller: 'Sam Seller' } })
    const f = hydrateFulfillment(withIntake(given), SAVED_DRAFT)
    expect(f.parcels).toEqual(SAVED_DRAFT.parcels)
  })
  it('fill one side when only one is known', () => {
    expect(deedText(hydrateFulfillment(withIntake({ buyer: 'Bea Buyer', seller: null }), untouched(SAVED_ORDER)))).toContain('Deed from the Seller of record to Bea Buyer')
  })
  it('fill once: what is cleared or worded differently afterwards stays that way', () => {
    const order = withIntake(given), f = hydrateFulfillment(order, untouched(SAVED_ORDER))
    f.parcels = [{ ...f.parcels[0], value: '' }]
    f.requirements = f.requirements.map(r => ({ ...r, ...(r.text && { text: r.text.replace('Bea Buyer', 'the Proposed Insured') }) }))
    expect(hydrateFulfillment(order, structuredClone(f))).toEqual(f)
    expect(completeness(hydrateFulfillment(order, f)).items[0].done).toBe(false)
  })
  it('name a party of a combined order only when it is the same for every property', () => {
    const rows = [{ n: 1, parcelId: 'A', buyer: 'Bea Buyer', seller: 'Sam Seller' }, { n: 2, parcelId: 'B', buyer: 'Bea Buyer', seller: 'Pat Poe' }]
    const f = makeDefaultFulfillment(withIntake({ ...given, lineItems: rows }))
    expect([f.meta.buyer, f.meta.seller, deedText(f), f.parcels.map(p => p.value)])
      .toEqual(['Bea Buyer', 'the Seller of record', 'Duly authorized and executed Deed from the Seller of record to Bea Buyer to be executed and recorded at closing.', ['A', 'B']])
  })
  it('give a combined order one row per parcel', () => {
    const f = makeDefaultFulfillment(withIntake({ parcelNumberAPN: 'A', lineItems: [{ n: 1, parcelId: 'A' }, { n: 2, parcelId: null }, { n: 3, parcelId: 'C' }] }))
    expect(f.parcels.map(p => p.value)).toEqual(['A', 'C'])
  })
  it('change nothing when none is given, or once typing is complete -- and apply again after a rejection', () => {
    const draft = untouched(SAVED_ORDER)
    for (const intake of [undefined, {}, { buyer: '', seller: null, parcelNumberAPN: null }]) expect(hydrateFulfillment(withIntake(intake), draft)).toEqual(draft)
    const done = withIntake(given, { completedDates: { typer: '2026-12-04' } })
    expect(hydrateFulfillment(done, draft)).toEqual(draft)
    expect(deedText(hydrateFulfillment({ ...done, completedDates: {} }, draft))).toContain('Sam Seller')
  })
  it('do not travel to another order by Import', () => {
    const src = makeDefaultFulfillment(withIntake(given))
    const copied = importedRequirements(src)
    expect(JSON.stringify(copied)).not.toMatch(/Sam Seller|Bea Buyer/)
    expect(anon(copied)).toEqual(anon(untouched(SAVED_ORDER).requirements))
    expect(anon(importedRequirements(SAVED_DRAFT))).toEqual(anon(SAVED_DRAFT.requirements))
    expect(importedRequirements(SAVED_DRAFT, 'Orleans').map(r => r.lien?.county)).toEqual([undefined, undefined, 'Orleans', 'Orleans'])
  })
})

it('the effective date: empty by default; a date alone completes it, a time alone does not', () => {
  const done = (searchEffectiveAt) => completeness({ searchEffectiveAt }).items[1].done
  expect(makeDefaultFulfillment(SAVED_ORDER).searchEffectiveAt).toBe('')
  expect([done('2026-12-02T08:00'), done('2026-12-02T'), done('T08:00'), done('')]).toEqual([true, true, false, false])
})

it('completeness survives a parcel row without text', () => {
  expect(completeness({ parcels: [{ id: 'x', value: null }, { id: 'y' }] }).items[0].done).toBe(false)
})
