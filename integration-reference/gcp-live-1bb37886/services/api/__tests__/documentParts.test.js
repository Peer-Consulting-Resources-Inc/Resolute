// Document uploads and downloads as the server mounts them: files over 25 MB in
// parts (src/routes/documentParts.js), and the single request (documents.js). Firebase and the database are stubbed; storage is in memory. The
// database's own decisions run in corrections.replica.test.js, Cloud Storage's
// requests are pinned in documents.test.js.
import { test, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'

process.env.DB_USER ??= 'unit_test_app'
process.env.DB_PASSWORD ??= 'unit-test-placeholder'
process.env.DB_NAME ??= 'unit_test'

const h = vi.hoisted(() => ({ user: null, rows: [], refuse: null, begins: 0, answerLost: false }))
vi.mock('../src/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  verifyBearer: async (header) => (header === 'Bearer ok' ? { uid: 'x' } : null),
  resolveAppUser: async () => h.user,
}))
// One transaction at a time: a throw puts the rows back, as ROLLBACK would.
vi.mock('../src/db.js', async (importOriginal) => ({
  ...(await importOriginal()),
  withUserClaims: async (user, fn) => {
    const before = structuredClone(h.rows)
    let out
    try { out = await fn({ user }) } catch (err) { h.rows = before; throw err }
    if (h.answerLost && out?.status === 'stored') { h.answerLost = false; throw new Error('Connection terminated unexpectedly') }   // committed, but nobody was told
    return out
  },
}))
vi.mock('../src/repositories/documents.js', async (importOriginal) => {
  const real = await importOriginal()
  const beginUpload = async (c, orderId, kind, filename, contentType) => {
    h.begins++
    if (h.refuse) throw h.refuse
    const row = { id: crypto.randomUUID(), order_id: orderId, kind, filename, content_type: contentType, status: 'uploading', by: c.user.id }
    row.object_name = `orders/${orderId}/${row.id}`
    h.rows.push(row)
    return { id: row.id, objectName: row.object_name }
  }
  return {
    ...real,
    beginUpload,
    assertMayUpload: async (user, withClaims, ...upload) => {
      const undo = Symbol('undo')
      await withClaims(user, async (c) => { await beginUpload(c, ...upload); throw undo }).catch((e) => { if (e !== undo) throw e })
    },
    finishUpload: async (_c, id, size, sha256) => Object.assign(h.rows.find((r) => r.id === id), { status: 'stored', size_bytes: size, sha256, stored_at: '2026-12-22T10:00:00Z', mine: true }),
    failUpload: async (_c, id) => {
      const row = h.rows.find((r) => r.id === id)
      if (row.status === 'stored') throw Object.assign(new Error('documents: upload not found'), { code: 'P0002' })
      row.status = 'failed'
    },
    getDocument: async (_c, id) => h.rows.find((r) => r.id === id && r.status === 'stored') || null,
  }
})

// Cloud Storage's behaviour, versions included.
const objects = new Map(), gone = []
let failCompose = 0, corrupt = false, generation = 0
const put = (name, data, created = Date.now()) => objects.set(name, { data, generation: String(++generation), created })
const storage = {
  async writer(name) { const c = []; return new Writable({ write(b, _e, cb) { c.push(b); cb() }, final(cb) { put(name, Buffer.concat(c)); cb() } }) },
  async partWriter(name) { const c = []; return new Writable({ write(b, _e, cb) { c.push(b); cb() }, final(cb) { put(name, Buffer.concat(c)); cb() } }) },
  async list(prefix) { return [...objects].filter(([n]) => n.startsWith(prefix)).map(([name, o]) => ({ name, size: o.data.length, generation: o.generation, created: o.created })).sort((a, b) => (a.name < b.name ? -1 : 1)) },
  async compose(name, _type, parts) {
    if (failCompose > 0) { failCompose--; throw Object.assign(new Error('unavailable'), { code: 503 }) }
    if (objects.has(name)) throw Object.assign(new Error('exists'), { code: 412 })
    const data = Buffer.concat(parts.map((p) => { const o = objects.get(p.name); assert.equal(o.generation, p.generation); return o.data }))
    put(name, corrupt ? data.subarray(0, -1) : data)
  },
  async reader(name) { const o = objects.get(name); return { size: o.data.length, stream: Readable.from(chunks(o.data, 65536)) } },
  async remove(name) { gone.push(name); objects.delete(name) },
  async purge(prefix, { keep = () => false, before = Infinity } = {}) {
    const names = [...objects].filter(([n, o]) => n.startsWith(prefix) && !keep(n) && o.created < before).map(([n]) => n)
    names.forEach((n) => objects.delete(n)); return names.length
  },
  async mark(name, text) { if (objects.has(name)) return false; put(name, Buffer.from(text)); return true },
  async readMark(name) { return objects.has(name) ? objects.get(name).data.toString() : null },
}
const chunks = (buf, n) => Array.from({ length: Math.ceil(buf.length / n) }, (_, i) => buf.subarray(i * n, (i + 1) * n))

const { createServer } = await import('../src/server.js')
let server, base
beforeAll(async () => {
  server = createServer({ storage }).listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}`
})
afterAll(() => new Promise((r) => server.close(r)))
const USER = { id: 'a0000000-0000-4000-8000-000000000008', role: 'user' }
beforeEach(() => { h.user = USER; h.rows = []; h.refuse = null; h.begins = 0; h.answerLost = false; vi.restoreAllMocks(); objects.clear(); gone.length = 0; failCompose = 0; corrupt = false; vi.spyOn(console, 'error').mockImplementation(() => {}) })

const MB = 1024 * 1024
const sha = (b) => createHash('sha256').update(b).digest('hex')
const pdf = (n) => Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(n - 9)])
const send = async (method, path, body, auth = 'Bearer ok') => {
  const res = await fetch(base + path, { method, body, headers: { ...(auth ? { authorization: auth } : {}), ...(body ? { 'content-type': 'application/octet-stream' } : {}) } })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const q = (file) => new URLSearchParams({ kind: file.kind || 'supplementary', filename: file.name || 'big.pdf', size: String(file.size ?? file.data.length) })
const root = (id, order = 'RTS-1') => `/api/orders/${order}/documents/uploads/${id}`
const part = (id, n, data, file, extra = {}) => send('PUT', `${root(id)}/parts/${n}?${q(file)}&sha256=${extra.sha256 ?? sha(data)}`, data, extra.auth)
const complete = (id, file) => send('POST', `${root(id)}/complete?${q(file)}`)
async function sendAll(id, file, size = 8 * MB) {
  const all = chunks(file.data, size)
  for (const [n, data] of all.entries()) assert.deepEqual(await part(id, n, data, file), { status: 200, body: { part: n, size: data.length } })
}
const left = () => [...objects.keys()].filter((n) => n.startsWith('uploads/'))

test('a 60 MB file becomes one document, byte for byte; its parts are gone; asking again returns the same document', async () => {
  const file = { data: pdf(60 * MB) }, id = randomUUID()
  await sendAll(id, file)
  assert.equal(h.rows.length, 0)                                            // no document before every part is there
  const r = await complete(id, file)
  assert.equal(r.status, 201)
  assert.deepEqual([r.body.name, r.body.size, r.body.kind, r.body.status, r.body.mine], ['big.pdf', 60 * MB, 'supplementary', 'done', true])
  assert.equal(h.rows[0].sha256, sha(file.data))
  assert.ok(objects.get(`orders/RTS-1/${r.body.id}`).data.equals(file.data))
  assert.deepEqual(left(), [`uploads/${USER.id}/${id}/done`])               // a few bytes, swept with the next large upload
  const again = await complete(id, file)
  assert.deepEqual([again.status, again.body.id, h.rows.length], [200, r.body.id, 1])
})

test('nothing without a sign-in; nothing the database refuses; nobody reaches another person\'s parts', async () => {
  const file = { data: pdf(MB) }, id = randomUUID()
  assert.equal((await part(id, 0, file.data, file, { auth: null })).status, 401)
  h.refuse = Object.assign(new Error('documents: only the assigned person may add this'), { code: '42501' })
  assert.deepEqual(await part(id, 0, file.data, file), { status: 403, body: { error: 'only the assigned person may add this' } })
  h.refuse = Object.assign(new Error('documents: order not found'), { code: 'P0002' })
  assert.deepEqual(await part(id, 0, file.data, file), { status: 404, body: { error: 'not found' } })
  assert.equal(objects.size, 0)
  h.refuse = null
  await sendAll(id, file)
  h.user = { ...USER, id: 'b0000000-0000-4000-8000-000000000009' }
  assert.equal((await complete(id, file)).status, 409)                      // that upload id is empty for anyone else
  assert.equal((await send('DELETE', root(id))).body.removed, 0)
  h.user = USER
  assert.equal(left().length, 1)
  // Authority is asked again at the end: the order may have moved on meanwhile.
  h.refuse = Object.assign(new Error('documents: the order has moved on'), { code: '55000' })
  assert.deepEqual(await complete(id, file), { status: 409, body: { error: 'the order has moved on' } })
  assert.deepEqual([left(), h.rows], [[], []])
})

test('limits: 100 MB per document, 25 MB for messages, 16 MB per part, 32 parts, types per kind', async () => {
  const file = { data: pdf(1000) }, id = randomUUID()
  const at = (over) => part(id, 0, file.data, { ...file, ...over })
  assert.equal((await at({ size: 100 * MB })).status, 200)
  assert.deepEqual(await at({ size: 100 * MB + 1 }), { status: 413, body: { error: 'the file is larger than 100 MB' } })
  assert.equal((await at({ size: 26 * MB, kind: 'message' })).status, 413)
  assert.equal((await at({ name: 'x.exe' })).status, 415)
  assert.equal((await at({ size: '' })).status, 400)
  assert.equal((await at({ name: '../x.pdf' })).status, 400)
  assert.equal((await part(id, 32, file.data, file)).status, 400)
  assert.equal((await part('not-a-uuid', 0, file.data, file)).status, 400)
  assert.equal((await part(id, 1, file.data, file, { sha256: 'nope' })).status, 400)
  const big = Buffer.alloc(16 * MB + 1, 1)
  assert.equal((await part(id, 1, big, { size: 40 * MB })).status, 413)
  assert.equal((await part(id, 1, big.subarray(1), { size: 40 * MB })).status, 200)
})

test('a damaged part is refused and can be sent again; a missing or short part stops the finish without a document', async () => {
  const file = { data: pdf(3000) }, id = randomUUID(), [a, b, c] = chunks(file.data, 1000)
  const damaged = await part(id, 0, a, file, { sha256: sha(b) })
  assert.equal(damaged.status, 400); assert.match(damaged.body.error, /send it again/)
  assert.equal(objects.size, 0)
  await part(id, 0, a, file); await part(id, 2, c, file)
  assert.deepEqual(await complete(id, file), { status: 409, body: { error: 'the upload is incomplete; send the file again' } })
  await part(id, 1, b.subarray(1), file)
  assert.equal((await complete(id, file)).status, 409)
  await part(id, 1, b, file)                                                // the same part again replaces it
  assert.equal((await complete(id, file)).status, 201)
  assert.ok(objects.get(`orders/RTS-1/${h.rows[0].id}`).data.equals(file.data))
})

test('content is proven: the first part must start like its type, the whole file must hold it; nothing refused is kept', async () => {
  let id = randomUUID()
  const exe = { data: Buffer.concat([Buffer.from('MZ\x90\x00', 'latin1'), Buffer.alloc(2000, 1)]) }
  assert.equal((await part(id, 0, exe.data, exe)).status, 415)
  // plain text whose second part is binary
  const txt = { data: Buffer.concat([Buffer.alloc(5000, 'legal description\r\n'), Buffer.from([0, 1, 2])]), name: 'notes.txt' }
  await sendAll(id, txt, 2500)
  const r = await complete(id, txt)
  assert.equal(r.status, 415); assert.match(r.body.error, /plain text/)
  assert.deepEqual([left(), h.rows.map((x) => x.status), [...objects.keys()]], [[], ['failed'], []])
  // a zip that is no Word document
  id = randomUUID()
  const zip = { data: Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(3000, 2)]), name: 'a.docx' }
  await sendAll(id, zip, 2000)
  assert.equal((await complete(id, zip)).status, 415)
  assert.deepEqual(left(), [])
  // the same text file without the binary tail is fine, tiny parts included
  const good = { data: Buffer.from('ok\r\n'), name: 'notes.txt' }
  await sendAll(id, good, 1)
  assert.equal((await complete(id, good)).status, 201)
})

test('storage trouble while joining: no document, the parts stay, asking again finishes it', async () => {
  const file = { data: pdf(5000) }, id = randomUUID()
  await sendAll(id, file, 2000)
  failCompose = 1
  assert.deepEqual(await complete(id, file), { status: 502, body: { error: 'the document could not be stored; nothing was saved — try again' } })
  assert.deepEqual([h.rows.map((x) => x.status), left().length], [['failed'], 3])      // the claim was released
  corrupt = true                                                            // joined object comes back wrong
  assert.equal((await complete(id, file)).status, 502)
  assert.equal([...objects.keys()].filter((n) => n.startsWith('orders/')).length, 0)
  corrupt = false
  assert.equal((await complete(id, file)).status, 201)
  assert.deepEqual(h.rows.map((x) => x.status), ['failed', 'failed', 'stored'])
})

test('one finish at a time; a stuck one is released after ten minutes', async () => {
  const file = { data: pdf(5000) }, id = randomUUID()
  await sendAll(id, file)
  const two = await Promise.all([complete(id, file), complete(id, file)])
  assert.equal(h.rows.filter((x) => x.status === 'stored').length, 1)
  assert.ok(two.some((r) => r.status === 201)); assert.ok(two.every((r) => [200, 201, 409].includes(r.status)))
  const other = randomUUID()
  await sendAll(other, file)
  put(`uploads/${USER.id}/${other}/claim`, Buffer.alloc(0), Date.now() - 5 * 60000)
  assert.deepEqual(await complete(other, file), { status: 409, body: { error: 'this upload is being finished; wait a moment', finishing: true } })
  put(`uploads/${USER.id}/${other}/claim`, Buffer.alloc(0), Date.now() - 11 * 60000)
  assert.equal((await complete(other, file)).status, 201)
})

// Run `fn` once, just before the storage call `name` is carried out.
const before = (name, fn) => vi.spyOn(storage, name).mockImplementationOnce(async (...args) => { await fn(...args); vi.restoreAllMocks(); vi.spyOn(console, 'error').mockImplementation(() => {}); return storage[name](...args) })

test('asking twice at once never makes two documents, and never denies the one there is', async () => {
  const file = { data: pdf(5000) }, id = randomUUID(), at = `uploads/${USER.id}/${id}`
  await sendAll(id, file, 2000)
  // the first request finishes between the second one's look and its claim
  let first
  before('mark', async () => { vi.restoreAllMocks(); vi.spyOn(console, 'error').mockImplementation(() => {}); first = await complete(id, file) })
  const second = await complete(id, file)
  assert.deepEqual([first.status, second.status, second.body.id === first.body.id, h.rows.length], [201, 200, true, 1])
  assert.deepEqual(left(), [`${at}/done`])
  // a storage error in one request leaves the other's claim alone
  const other = randomUUID(), claim = `uploads/${USER.id}/${other}/claim`
  await sendAll(other, file)
  put(claim, Buffer.from('the other request'))
  vi.spyOn(storage, 'readMark').mockRejectedValueOnce(Object.assign(new Error('unavailable'), { code: 503 }))
  assert.equal((await complete(other, file)).status, 503)
  assert.ok(objects.has(claim))
  assert.equal((await complete(other, file)).body.finishing, true)
})

test('a lost answer: a claim that did arrive is ours; a document that was recorded keeps its file', async () => {
  const file = { data: pdf(5000) }
  let id = randomUUID()
  await sendAll(id, file)
  before('mark', async (name, text) => { put(name, Buffer.from(text)) })     // created; the library's own repeat then finds it there
  assert.equal((await complete(id, file)).status, 201)
  id = randomUUID()
  await sendAll(id, file)
  h.answerLost = true
  const r = await complete(id, file)
  assert.deepEqual([r.status, h.rows.map((x) => x.status)], [201, ['stored', 'stored']])
  assert.ok(objects.get(`orders/RTS-1/${r.body.id}`).data.equals(file.data))
  assert.equal((await complete(id, file)).body.id, r.body.id)
})

test('cancel while it is being finished leaves no document; once finished it says so', async () => {
  const file = { data: pdf(5000) }, id = randomUUID()
  await sendAll(id, file)
  before('reader', async () => { assert.equal((await send('DELETE', root(id))).status, 200) })
  assert.deepEqual(await complete(id, file), { status: 409, body: { error: 'this upload was cancelled' } })
  assert.deepEqual([h.rows.map((x) => x.status), [...objects.keys()]], [['failed'], []])
  await sendAll(id, file)
  assert.equal((await complete(id, file)).status, 201)
  const late = await send('DELETE', root(id))
  assert.deepEqual([late.status, late.body.finished, h.rows.at(-1).status], [409, true, 'stored'])
})

test('cancel removes the parts; what was abandoned a day ago goes with the next large upload; waiting parts are bounded', async () => {
  const file = { data: pdf(3000) }, id = randomUUID(), mine = `uploads/${USER.id}/`
  await sendAll(id, file, 1000)
  assert.deepEqual((await send('DELETE', root(id))).body, { removed: 3 })
  put(`${mine}old/part-00000`, Buffer.alloc(10), Date.now() - 25 * 3600000)
  put(`${mine}new/part-00000`, Buffer.alloc(10), Date.now() - 3600000)
  put('uploads/someone-else/old/part-00000', Buffer.alloc(10), Date.now() - 25 * 3600000)
  await part(id, 0, file.data, file)
  assert.deepEqual(left().sort(), [`${mine}${id}/part-00000`, `${mine}new/part-00000`, 'uploads/someone-else/old/part-00000'].sort())
  const list = storage.list
  storage.list = async () => [{ size: 1000 * MB }]
  try { assert.equal((await part(randomUUID(), 0, file.data, { ...file, size: 50 * MB })).status, 429) } finally { storage.list = list }
})

test('one request, up to 25 MB: the whole file must hold its type; nothing refused is kept', async () => {
  const post = (name, data, kind = 'client') => send('POST', `/api/orders/RTS-1/documents?${new URLSearchParams({ kind, filename: name })}`, data)
  const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(3000, 2)])
  assert.equal((await post('a.docx', zip)).status, 415)
  assert.equal((await post('n.txt', Buffer.concat([Buffer.alloc(9000, 'a'), Buffer.from([0])]))).status, 415)
  assert.equal((await post('n.txt', Buffer.from('ok'), 'message')).status, 415)
  assert.deepEqual([objects.size, h.rows.map((r) => r.status)], [0, ['failed', 'failed']])
  const text = Buffer.from('Lot 12\r\ncaf\u00e9')
  const r = await post('n.txt', text)
  assert.deepEqual([r.status, r.body.name, r.body.size, r.body.mine], [201, 'n.txt', text.length, true])
  assert.ok(objects.get(`orders/RTS-1/${r.body.id}`).data.equals(text))
})

test('downloads: the length is announced up to what Cloud Run may answer in one piece, and left out above it', async () => {
  const get = async (size, type, name) => {
    const id = randomUUID(), data = Buffer.alloc(size, 'a')
    h.rows.push({ id, order_id: 'RTS-1', kind: 'client', filename: name, content_type: type, size_bytes: String(size), status: 'stored', object_name: `orders/RTS-1/${id}` })
    put(`orders/RTS-1/${id}`, data)
    const res = await fetch(`${base}/api/documents/${id}/content`, { headers: { authorization: 'Bearer ok' } })
    assert.equal((await res.arrayBuffer()).byteLength, size)
    return ['content-length', 'content-type', 'content-disposition', 'x-content-type-options'].map((k) => res.headers.get(k))
  }
  assert.deepEqual(await get(MB, 'application/pdf', 'a.pdf'), [String(MB), 'application/pdf', 'attachment; filename="a.pdf"; filename*=UTF-8\'\'a.pdf', 'nosniff'])
  assert.deepEqual((await get(40 * MB, 'text/plain', 'n.txt')).slice(0, 2), [null, 'text/plain; charset=utf-8'])
})
