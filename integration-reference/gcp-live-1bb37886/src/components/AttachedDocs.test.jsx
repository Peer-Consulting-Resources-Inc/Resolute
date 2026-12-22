import { describe, it, expect, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('../lib/backend', () => ({ documentsAvailable: true, documentsStored: true, serverDocumentRefs: true, openDocument: vi.fn(), listOrderDocuments: async () => null, discardDocument: vi.fn(), uploadDocument: vi.fn() }))
import AttachedDocs, { stageDocuments } from './AttachedDocs'
import DocUpload from './DocUpload'
import { documentsOf } from '../lib/orderDocuments'

const ref = (n, over) => ({ id: `d${n}`, documentId: `d${n}`, name: `${n}.pdf`, type: 'pdf', size: 10, status: 'done', ...over })
// As orders have been stored so far: one file named per stage.
const OLD = { id: 'RTS-1', updatedAt: 'v1', workflow: { screenerDoc: ref(1), examinerDoc: { id: 'x', name: 'old.pdf', type: 'pdf', path: 'orders/x' }, commitmentDoc: ref(3), clientDocs: [ref(4), ref(5)] } }

describe('the documents of an order', () => {
  it('an order with one file per stage shows what it always did', () => {
    expect(stageDocuments(OLD, null).map((d) => [d.label, d.file.name])).toEqual([
      ['Screener · Search Document', '1.pdf'], ['Examiner · Researched Document', 'old.pdf'], ['Typer · Title Commitment', '3.pdf']])
    const out = renderToStaticMarkup(<AttachedDocs order={OLD} />)
    for (const name of ['1.pdf', 'old.pdf', '3.pdf']) expect(out).toContain(name)
    expect(renderToStaticMarkup(<AttachedDocs order={{ id: 'RTS-2' }} />)).toBe('')
  })

  it('further files follow the named one, each once; other kinds are not mixed in', () => {
    const listed = [ref(6, { kind: 'screener' }), ref(1, { kind: 'screener' }), ref(7, { kind: 'supplementary' }), ref(8, { kind: 'examiner' })]
    expect(stageDocuments(OLD, listed).map((d) => d.file.name)).toEqual(['1.pdf', '6.pdf', 'old.pdf', '8.pdf', '3.pdf'])
    expect(documentsOf(OLD, 'client', [ref(5, { kind: 'client' })]).map((d) => d.name)).toEqual(['4.pdf', '5.pdf'])
    expect(documentsOf({}, 'screener', listed).map((d) => d.name)).toEqual(['6.pdf', '1.pdf'])
  })

  it('offers Remove only for one\'s own document that was not submitted yet', () => {
    const docs = { documents: [ref(1, { mine: true }), ref(2, { mine: true }), ref(3, { mine: false })], uploads: [], remove: vi.fn(), total: 3 }
    const out = renderToStaticMarkup(<DocUpload orderId="RTS-1" kind="examiner" docs={docs} keep={(d) => (d.id === 'd1' ? 'already submitted with this order' : null)} />)
    expect(out.match(/title="Remove [^"]*"/g)).toEqual(['title="Remove 2.pdf"'])
    expect(out).toContain('already submitted with this order')
    expect(out).toContain('multiple=""')
  })
})
