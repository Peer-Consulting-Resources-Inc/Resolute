// The upload queue: two at a time, progress kept away from orders and drafts,
// cancel, retry with what was already sent, and nothing left at sign-out.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ calls: [] }))
vi.mock('./backend', () => ({
  documentsAvailable: true, documentsStored: true, serverDocumentRefs: true,
  uploadDocument: (orderId, file, kind, opts) => new Promise((resolve, reject) => { h.calls.push({ orderId, name: file.name, kind, opts, resolve, reject }) }),
}))
let U
beforeEach(async () => { vi.resetModules(); h.calls = []; U = await import('./uploads') })

const file = (name) => ({ name, size: 200 })
const settle = () => new Promise((r) => { setTimeout(r) })
const seen = (orderId, kind) => { let v; renderToStaticMarkup(createElement(() => { v = U.useUploads(orderId, kind); return null })); return v }
const pending = (orderId, ...kinds) => { let v; renderToStaticMarkup(createElement(() => { v = U.useUploadsPending(orderId, ...kinds); return null })); return v }
const states = (...a) => seen(...a).map((u) => [u.name, u.status])

describe('uploads', () => {
  it('sends two at a time, in order; hands each stored file over once and forgets it', async () => {
    const got = []
    U.startUploads('RTS-1', 'supplementary', [file('a.pdf'), file('b.txt'), file('c.docx')], (ref) => got.push(ref))
    expect(states('RTS-1')).toEqual([['a.pdf', 'uploading'], ['b.txt', 'uploading'], ['c.docx', 'waiting']])
    expect(pending('RTS-1', 'supplementary', 'title_search')).toBe('busy')
    expect([pending('RTS-1', 'title_search'), pending('RTS-2', 'supplementary'), seen('RTS-2').length]).toEqual([null, null, 0])
    h.calls[0].opts.onProgress(101)
    expect(seen('RTS-1')[0].progress).toBe(50)
    h.calls[0].resolve({ documentId: 'd1', name: 'a.pdf', type: 'pdf', size: 200, url: null, path: null })
    await settle()
    expect(h.calls.map((c) => c.name)).toEqual(['a.pdf', 'b.txt', 'c.docx'])
    // exactly what a draft has always stored for a finished file
    expect(got).toEqual([{ id: expect.any(String), documentId: 'd1', name: 'a.pdf', size: 200, type: 'pdf', progress: 100, status: 'done', url: null, path: null }])
    expect(states('RTS-1')).toEqual([['b.txt', 'uploading'], ['c.docx', 'uploading']])
  })

  it('without a taker a stored file stays until the server\'s list has it', async () => {
    U.startUploads('RTS-1', 'examiner', [file('a.pdf')])
    h.calls[0].resolve({ documentId: 'd1' })
    await settle()
    const [u] = seen('RTS-1', 'examiner')
    expect([u.status, u.ref.documentId, pending('RTS-1', 'examiner')]).toEqual(['done', 'd1', null])
    U.settleUploads([u.id])
    expect(seen('RTS-1')).toEqual([])
  })

  it('a failure keeps its reason and blocks the step; retry goes on with the same upload', async () => {
    U.startUploads('RTS-1', 'examiner', [file('big.pdf')])
    h.calls[0].opts.resume.id = 'half-sent'
    h.calls[0].reject(new Error('Not uploaded: storage is unavailable.'))
    await settle()
    expect(seen('RTS-1')[0]).toMatchObject({ status: 'error', error: 'Not uploaded: storage is unavailable.' })
    expect(pending('RTS-1', 'examiner')).toBe('failed')
    U.retryUpload(seen('RTS-1')[0].id)
    expect([h.calls.length, h.calls[1].opts.resume.id, states('RTS-1')]).toEqual([2, 'half-sent', [['big.pdf', 'uploading']]])
  })

  it('cancel aborts it and frees its place; signing out stops everything', async () => {
    const got = vi.fn()
    U.startUploads('RTS-1', 'client', ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'].map(file), got)
    U.cancelUpload(seen('RTS-1')[0].id)
    expect([h.calls[0].opts.signal.aborted, h.calls.length, states('RTS-1').length]).toEqual([true, 3, 3])
    h.calls[0].resolve({ documentId: 'late' })                               // the provider removes what did arrive
    await settle()
    expect(got).not.toHaveBeenCalled()
    U.stopUploads()
    expect([h.calls.every((c) => c.opts.signal.aborted), seen('RTS-1'), h.calls.length]).toEqual([true, [], 3])
    h.calls.forEach((c) => c.reject(new Error('cancelled')))
    await settle()
    expect([got.mock.calls.length, h.calls.length]).toEqual([0, 3])
  })
})
