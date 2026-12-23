import { describe, expect, it } from 'vitest'
import { clauseHasContent, documentClauses, entryText, exceptionText, hydrateFulfillment, makeDefaultFulfillment, makeEntry, withEntryText } from './fulfillment'
import { buildCommitmentHtml } from '../components/CommitmentDocument'
import { commitmentDocDefinition } from '../lib/commitmentPdf'
import { SAVED_DRAFT, SAVED_ORDER, printedHtml, printedPdf } from '../test/savedDraft'

const entry = (type, over) => withEntryText({ ...makeEntry(type), ...over })

it('an entry reads heading, recording, notes -- only what was typed', () => {
  expect([
    { recordedDate: '2020-01-02', book: '10', page: '20', instrument: 'X1' }, { instrument: 'X1' }, { recordedDate: '2020-01-02', instrument: 'X1' }, { recordedDate: '2020-01-02' }, { page: '20' },
    { notes: '\r\nLine one\r\n\r\n  Line two \n' },
  ].map(o => entryText(entry('platmap', o)))).toEqual([
    'Plat Map\nRecorded 01/02/2020 in Book 10, Page 20, Instrument # X1.', 'Plat Map\nRecorded as Instrument # X1.', 'Plat Map\nRecorded 01/02/2020 as Instrument # X1.', 'Plat Map\nRecorded 01/02/2020.', 'Plat Map\nRecorded in Page 20.',
    'Plat Map\nLine one\n\n  Line two',
  ])
})
it('a heading alone is not printed, except "No CC&Rs" and one that was typed', () => {
  expect(['platmap', 'easement', 'noccr', 'row', 'other'].map(t => [entryText(makeEntry(t)), clauseHasContent(makeEntry(t))]))
    .toEqual([['', false], ['', false], ['No CC&Rs', true], ['', false], ['', false]])
  expect([entryText(entry('other', { heading: 'Mineral rights' })), entryText(entry('row', { heading: 'Utility right of way' })), entryText(entry('easement', { heading: '', notes: 'N' }))])
    .toEqual(['Mineral rights', 'Utility right of way', 'N'])
})

describe('in the document', () => {
  const f = { ...hydrateFulfillment(SAVED_ORDER, SAVED_DRAFT) }
  const added = [entry('row', { book: '3', page: '4', notes: 'North <side> & east\nup to 10 ft' }), makeEntry('easement'), makeEntry('noccr')]
  const print = (exceptions) => [printedHtml(buildCommitmentHtml(SAVED_ORDER, { ...f, exceptions })), printedPdf(commitmentDocDefinition(SAVED_ORDER, { ...f, exceptions }, null))]
  it('both forms print the same lines, in the order of the list, beside the older kinds', () => {
    for (const text of print([...added, ...f.exceptions])) {
      const b2 = text.split(/Schedule B-II — Exceptions\n/i)[1]
      expect(b2.startsWith('Right of Way\nRecorded in Book 3, Page 4.\nNorth <side> & east\nup to 10 ft\nNo CC&Rs\nTaxes for the current year.\nAny rights, easements')).toBe(true)
    }
    const [html] = print([added[2], added[0]])
    expect(html.indexOf('No CC&Rs')).toBeLessThan(html.indexOf('Right of Way'))
    expect(buildCommitmentHtml(SAVED_ORDER, { ...f, exceptions: added })).toContain('North &lt;side&gt; &amp; east<br>up to 10 ft')
  })
  it('the previous release, which knows only `text`, prints the same', () => {
    const before = (list) => documentClauses(list.map(e => (e.kind === 'entry' ? { ...e, kind: 'text' } : e)), exceptionText)
    expect(before(added)).toEqual(documentClauses(added, exceptionText))
  })
})
it('a new commitment starts without empty plat map and easement rows; saved ones keep theirs', () => {
  expect(makeDefaultFulfillment(SAVED_ORDER).exceptions.map(e => e.kind)).toEqual(['text'])
  expect(hydrateFulfillment(SAVED_ORDER, SAVED_DRAFT).exceptions).toEqual(SAVED_DRAFT.exceptions)
})
