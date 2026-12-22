// A draft saved by the previous release loads unchanged and prints as it did,
// except for the changes listed here -- each one asked for.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { hydrateFulfillment, makeDefaultFulfillment, mortgageClause, titleVestingAuto, vestingText } from './fulfillment'
import { buildCommitmentHtml } from '../components/CommitmentDocument'
import { commitmentDocDefinition } from '../lib/commitmentPdf'
import { SAVED_ORDER, SAVED_DRAFT, printedHtml, printedPdf } from '../test/savedDraft'

const before = fs.readFileSync(new URL('../test/savedDraft.txt', import.meta.url), 'utf8')
const CHANGES = []   // [printed before, printed now]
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
