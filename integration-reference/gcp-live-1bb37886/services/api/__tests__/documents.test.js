// Document upload rules (src/fileCheck.js), the Cloud Storage adapter
// (src/storage.js, with the client library replaced through its `load`
// parameter) and the document mapper. No database, network or real bucket.
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Readable, Writable } from 'node:stream'
import {
  FileRejected, MAX_DOCUMENT_BYTES, cleanFilename, expectedType, sniffType, checkHead, wordMarkers, contentDisposition,
} from '../src/fileCheck.js'
import { gcsStorage, StorageMissing } from '../src/storage.js'
import { toAppDocument } from '../src/mappers.js'

const rejects = (fn, status, re) => assert.throws(fn, (e) => e instanceof FileRejected && e.status === status && (!re || re.test(e.message)))
const PDF = Buffer.from('%PDF-1.7\n')
const DOC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

test('file names: the browser\'s name is kept only if it is a safe, plain name', () => {
  assert.equal(cleanFilename(' Title Search – Harris.pdf '), 'Title Search – Harris.pdf')
  for (const bad of ['../etc/passwd.pdf', 'a/b.pdf', 'a\\b.pdf', 'C:evil.pdf', '.htaccess', 'x\u0000.pdf', 'x\n.pdf', 'a<b>.pdf',
    'report..pdf', '', '   ', 'x'.repeat(201), undefined, 42]) {
    rejects(() => cleanFilename(bad), 400)
  }
})

test('kinds and extensions: each kind accepts only its types; the name decides the expected type', () => {
  assert.equal(expectedType('examiner', 'research.PDF'), 'application/pdf')
  assert.equal(expectedType('screener', 'notes.doc'), 'application/msword')
  assert.equal(expectedType('title_search', 'search.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(expectedType('client', 'deed scan.TIFF'), 'image/tiff')
  assert.equal(expectedType('commitment', 'commitment.pdf'), 'application/pdf')
  rejects(() => expectedType('commitment', 'commitment.docx'), 415, /must be a PDF/)
  assert.equal(expectedType('check', 'cheque 1042.jpg'), 'image/jpeg')
  assert.equal(expectedType('check', 'cheque.pdf'), 'application/pdf')
  rejects(() => expectedType('check', 'cheque.docx'), 415, /check scan must be a PDF or an image/)
  rejects(() => expectedType('examiner', 'photo.png'), 415)
  for (const name of ['page.html', 'run.exe', 'x.svg', 'x.js', 'x.pdf.exe', 'archive.zip', 'noextension']) rejects(() => expectedType('client', name), 415)
  rejects(() => expectedType('malware', 'x.pdf'), 400)
})

test('signatures: the first bytes must prove the type; renamed files and HTML are refused', () => {
  assert.equal(sniffType(PDF), 'application/pdf')
  assert.equal(sniffType(DOC), 'application/msword')
  assert.equal(sniffType(PNG), 'image/png')
  checkHead(PDF, 'application/pdf')
  rejects(() => checkHead(Buffer.from('<html><script>alert(1)</script>'), 'application/pdf'), 415)
  rejects(() => checkHead(Buffer.from('MZ\x90\x00\x03\x00\x00\x00'), 'application/pdf'), 415)       // a Windows executable named .pdf
  rejects(() => checkHead(PDF, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 415)
  rejects(() => checkHead(ZIP, 'application/pdf'), 415)
  rejects(() => checkHead(Buffer.alloc(0), 'application/pdf'), 400, /empty/)
  assert.equal(MAX_DOCUMENT_BYTES, 25 * 1024 * 1024)
})

test('a .docx must carry the Word package entries -- found across chunk boundaries', () => {
  const w = wordMarkers()
  for (const part of ['PK\x03\x04....[Content_', 'Types].xml....word/docu', 'ment.xml....']) w.feed(Buffer.from(part, 'latin1'))
  assert.equal(w.complete(), true)
  const zipOnly = wordMarkers()
  zipOnly.feed(Buffer.from('PK\x03\x04....[Content_Types].xml....xl/workbook.xml', 'latin1'))
  assert.equal(zipOnly.complete(), false)
})

test('downloads are attachments with a safe name', () => {
  assert.equal(contentDisposition('Résumé "final".pdf'), 'attachment; filename="R_sum_ _final_.pdf"; filename*=UTF-8\'\'R%C3%A9sum%C3%A9%20%22final%22.pdf')
})

// A stand-in for @google-cloud/storage: records calls, keeps objects in memory.
function fakeLibrary() {
  const calls = [], objects = new Map()
  class Storage {
    bucket(name) {
      calls.push(['bucket', name])
      return {
        file: (object) => ({
          createWriteStream(opts) {
            calls.push(['write', object, opts])
            const chunks = []
            return new Writable({ write(c, _e, cb) { chunks.push(c); cb() }, final(cb) { objects.set(object, Buffer.concat(chunks)); cb() } })
          },
          async getMetadata() {
            if (!objects.has(object)) throw Object.assign(new Error('No such object'), { code: 404 })
            return [{ size: String(objects.get(object).length) }]
          },
          createReadStream: () => Readable.from([objects.get(object)]),
          async delete(opts) { calls.push(['delete', object, opts]); objects.delete(object) },
        }),
      }
    }
  }
  return { calls, objects, load: async () => ({ Storage }) }
}

test('storage adapter: private, never-overwriting single-request writes; reads report a missing object; deletes tolerate one', async () => {
  const lib = fakeLibrary()
  const s = gcsStorage('zt-private-bucket', lib.load)
  const w = await s.writer('orders/ZT-1/abc', 'application/pdf')
  await new Promise((resolve) => w.end(PDF, resolve))
  assert.deepEqual(lib.calls[1], ['write', 'orders/ZT-1/abc', { resumable: false, contentType: 'application/pdf',
    metadata: { contentType: 'application/pdf', contentDisposition: 'attachment', cacheControl: 'private, no-store' },
    preconditionOpts: { ifGenerationMatch: 0 } }])
  const r = await s.reader('orders/ZT-1/abc')
  assert.equal(r.size, PDF.length)
  await assert.rejects(s.reader('orders/ZT-1/missing'), StorageMissing)
  await s.remove('orders/ZT-1/abc')
  assert.deepEqual(lib.calls.at(-1), ['delete', 'orders/ZT-1/abc', { ignoreNotFound: true }])
  assert.equal(lib.calls.filter((c) => c[0] === 'bucket').length, 1)       // one client, created on first use
  assert.throws(() => gcsStorage(''), /bucket name is required/)
})

test('a document as the app sees it: no object name, checksum or uploader', () => {
  const d = toAppDocument({ id: 'u1', order_id: 'RTS-1', kind: 'examiner', filename: 'r.pdf', content_type: 'application/pdf',
    size_bytes: '42', object_name: 'orders/RTS-1/u1', sha256: 'x', uploaded_by: 'p', stored_at: '2026-10-28T10:00:00Z' })
  assert.deepEqual(d, { id: 'u1', documentId: 'u1', orderId: 'RTS-1', kind: 'examiner', name: 'r.pdf', type: 'pdf',
    contentType: 'application/pdf', size: 42, status: 'done', uploadedAt: '2026-10-28T10:00:00Z' })
})
