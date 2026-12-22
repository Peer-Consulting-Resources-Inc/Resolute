// Document upload rules (src/fileCheck.js), the Cloud Storage adapter
// (src/storage.js, with the client library replaced through its `load`
// parameter) and the document mapper. No database, network or real bucket.
import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable, Writable } from 'node:stream'
import {
  FileRejected, MAX_DOCUMENT_BYTES, cleanFilename, expectedType, sniffType, checkHead, wordMarkers, contentDisposition,
  contentCheck, downloadType, maxBytesFor,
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

test('plain text: order documents only; anything binary named .txt is refused', () => {
  for (const kind of ['client', 'screener', 'examiner', 'title_search', 'supplementary']) assert.equal(expectedType(kind, 'Notes.TXT'), 'text/plain')
  rejects(() => expectedType('message', 'notes.txt'), 415, /only PDF, Word \(\.doc, \.docx\) or image/)
  rejects(() => expectedType('check', 'notes.txt'), 415)
  rejects(() => expectedType('commitment', 'notes.txt'), 415)
  const read = (...chunks) => { checkHead(chunks[0], 'text/plain'); const c = contentCheck('text/plain'); chunks.forEach((x) => c.feed(x)); c.finish() }
  read(Buffer.from('BOOK 10, PAGE 20\r\nDoña Ana – 1/2 int.\r\n'))
  read(Buffer.from([0x44, 0x6f, 0xf1, 0x61]))                                             // Windows-1252, not UTF-8
  read(Buffer.from([0xff, 0xfe, 0x41, 0x00]), Buffer.from([0x42, 0x00]))                  // Notepad "Unicode"
  read(Buffer.from([0xfe]), Buffer.from([0xff, 0x00, 0x41]))                              // its mark split across chunks
  rejects(() => read(PDF), 415, /not a plain text file/)
  rejects(() => read(ZIP), 415)
  rejects(() => read(Buffer.from('MZ\x90\x00\x03\x00', 'latin1')), 415)
  rejects(() => read(Buffer.from('looks fine at first'), Buffer.from([0x20, 0x00])), 415)   // binary further on
  rejects(() => read(Buffer.alloc(0)), 400, /empty/)
  assert.equal(downloadType('text/plain'), 'text/plain; charset=utf-8')
  assert.equal(downloadType('application/pdf'), 'application/pdf')
})

test('size per kind: 100 MB for order documents; messages, check scans and the commitment keep 25 MB', () => {
  for (const kind of ['client', 'screener', 'examiner', 'title_search', 'supplementary']) assert.equal(maxBytesFor(kind), 104857600)
  for (const kind of ['message', 'check', 'commitment', 'other']) assert.equal(maxBytesFor(kind), 26214400)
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

test('storage adapter: parts are joined by generation into a new attachment, and removed for good, old versions included', async () => {
  const calls = []
  const at = (name, generation, timeCreated) => ({ name, metadata: { size: '3', generation, timeCreated } })
  let files = [at('uploads/u/x/part-00001', 12, '2026-12-22T10:00:01Z'), at('uploads/u/x/part-00000', 11, '2026-12-22T10:00:00Z')]
  const taken = new Set()
  class Storage {
    bucket() {
      return {
        getFiles: async (q) => { calls.push(['list', q]); return [files] },
        file: (name, opts) => ({
          request: (o, cb) => { calls.push(['request', name, o]); cb(taken.has(name) ? Object.assign(new Error('x'), { code: 412 }) : null); taken.add(name) },
          delete: async (o) => { calls.push(['delete', name, opts, o]) },
          save: async (text, o) => { calls.push(['save', name, text, o]); if (taken.has(name)) throw Object.assign(new Error('x'), { code: 412 }); taken.add(name) },
          download: async () => { if (!taken.has(name)) throw Object.assign(new Error('x'), { code: 404 }); return [Buffer.from('id')] },
        }),
      }
    }
  }
  const s = gcsStorage('zt-private-bucket', async () => ({ Storage }))
  const parts = await s.list('uploads/u/x/')
  assert.deepEqual(parts.map((p) => [p.name, p.size, p.generation]), [['uploads/u/x/part-00000', 3, '11'], ['uploads/u/x/part-00001', 3, '12']])
  await s.compose('orders/ZT-1/abc', 'text/plain', parts)
  assert.deepEqual(calls.at(-1), ['request', 'orders/ZT-1/abc', { method: 'POST', uri: '/compose', qs: { ifGenerationMatch: 0 }, json: {
    destination: { contentType: 'text/plain', contentDisposition: 'attachment', cacheControl: 'private, no-store' },
    sourceObjects: [{ name: 'uploads/u/x/part-00000', generation: '11' }, { name: 'uploads/u/x/part-00001', generation: '12' }] } }])
  await s.compose('orders/ZT-1/abc', 'text/plain', parts)                   // repeated after a lost answer: it is there already
  assert.equal(await s.mark('uploads/u/x/claim', ''), true)
  assert.equal(await s.mark('uploads/u/x/claim', ''), false)
  assert.equal(await s.readMark('uploads/u/x/claim'), 'id')
  assert.equal(await s.readMark('uploads/u/x/done'), null)
  calls.length = 0
  assert.equal(await s.purge('uploads/u/x/', { keep: (n) => n.endsWith('0'), before: Date.parse('2026-12-23T00:00:00Z') }), 1)
  assert.deepEqual(calls, [['list', { prefix: 'uploads/u/x/', versions: true }], ['delete', 'uploads/u/x/part-00001', { generation: 12 }, { ignoreNotFound: true }]])
  assert.equal(await s.purge('uploads/u/x/', { before: Date.parse('2026-12-22T10:00:01Z') }), 1)          // only what is older
})

test('removing several objects leaves the library\'s automatic retries on (the real library, a local server)', async () => {
  const files = Array.from({ length: 5 }, (_, i) => ({ name: `uploads/u/x/part-${i}`, generation: String(i + 1), size: '3', timeCreated: '2026-12-22T10:00:00Z' }))
  let failures = 1, asked = 0
  const server = http.createServer((req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end()
    asked++
    if (failures-- > 0) return res.writeHead(503).end('{}')
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ items: files }))
  }).listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  vi.stubEnv('STORAGE_EMULATOR_HOST', `http://127.0.0.1:${server.address().port}`)
  try {
    const s = gcsStorage('zt-private-bucket')
    assert.equal(await s.purge('uploads/u/x/'), 5)
    failures = 1; asked = 0
    assert.equal((await s.list('uploads/u/x/')).length, 5)                  // one 503 on the way is not an error for anyone
    assert.equal(asked, 2)
  } finally { vi.unstubAllEnvs(); server.closeAllConnections(); server.close() }
}, 20_000)

test('a document says whether the caller added it, when the query knows', () => {
  const row = { id: 'u1', order_id: 'RTS-1', kind: 'client', filename: 'n.txt', content_type: 'text/plain', size_bytes: '4', stored_at: null }
  assert.equal(toAppDocument({ ...row, mine: true }).mine, true)
  assert.equal(toAppDocument({ ...row, mine: false }).mine, false)
  assert.equal('mine' in toAppDocument(row), false)
  assert.equal(toAppDocument(row).type, 'other')                    // as document_ref() names it in the database
})

test('a document as the app sees it: no object name, checksum or uploader', () => {
  const d = toAppDocument({ id: 'u1', order_id: 'RTS-1', kind: 'examiner', filename: 'r.pdf', content_type: 'application/pdf',
    size_bytes: '42', object_name: 'orders/RTS-1/u1', sha256: 'x', uploaded_by: 'p', stored_at: '2026-10-28T10:00:00Z' })
  assert.deepEqual(d, { id: 'u1', documentId: 'u1', orderId: 'RTS-1', kind: 'examiner', name: 'r.pdf', type: 'pdf',
    contentType: 'application/pdf', size: 42, status: 'done', uploadedAt: '2026-10-28T10:00:00Z' })
})
