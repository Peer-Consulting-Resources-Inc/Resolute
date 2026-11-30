// Stored order documents end-to-end against a REAL Postgres: supertest -> the
// actual routes/documentFiles.js (reference 84eda073 + fileCheck.js ddc34f17)
// -> withUserClaims -> the SECURITY DEFINER document_* functions and the
// order_documents read policy. Storage is an in-memory stand-in with real
// streams (write-once like the bucket's ifGenerationMatch 0; switchable
// failures) -- no bucket, no credentials, nothing leaves the process.
//
// Covers authorized upload and download, cross-client and staff boundaries,
// name / type / content / size validation, a missing bucket failing closed,
// storage failures with clean-up, and the two-phase removal.
//
// Needs the production section 10 SQL (gcp/test/documents_api_functions.sql),
// which gcp/test/run.sh applies to a disposable copy before running this as
// resolute_app. order_documents is never read as service_role (it has no grant
// there): every check goes through the caller's own RLS or the real routes.
//
//   DB_HOST=127.0.0.1 DB_PORT=54322 DB_USER=postgres DB_PASSWORD=postgres DB_NAME=postgres \
//     node __tests__/documentFiles.integration.mjs

process.env.DB_HOST ??= '127.0.0.1'
process.env.DB_PORT ??= '54322'
process.env.DB_USER ??= 'postgres'
process.env.DB_PASSWORD ??= 'postgres'
process.env.DB_NAME ??= 'postgres'

const { Writable, Readable } = await import('node:stream')
const express = (await import('express')).default
const request = (await import('supertest')).default
const { documentFilesRouter } = await import('../src/routes/documentFiles.js')
const { StorageMissing } = await import('../src/storage.js')
const docs = await import('../src/repositories/documents.js')
const { withServiceRole, withUserClaims, closePool } = await import('../src/db.js')

let failures = 0
const check = (name, pass, detail = '') => {
  console.log(`  ${pass ? '✓' : '*** FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!pass) failures++
}
const svc = (text, params) => withServiceRole((c) => c.query(text, params))
const one = async (text, params) => (await svc(text, params)).rows[0] || {}

// The private bucket, in memory.
const objects = new Map()
const storage = {
  failOpen: false, failMidWrite: false, failRemove: false, opened: 0, removed: [],
  async writer(name, contentType) {
    if (this.failOpen) throw Object.assign(new Error('gs://secret-bucket unavailable'), { code: 503 })
    if (objects.has(name)) throw Object.assign(new Error('precondition failed'), { code: 412 })
    this.opened++
    const self = this, chunks = []
    let n = 0
    return new Writable({
      write(chunk, _enc, cb) {
        n += chunk.length
        if (self.failMidWrite && n > 4096) return cb(Object.assign(new Error('gs://secret-bucket write failed'), { code: 500 }))
        chunks.push(chunk); return cb()
      },
      final(cb) { objects.set(name, { data: Buffer.concat(chunks), contentType }); cb() },
    })
  },
  async reader(name) {
    const o = objects.get(name)
    if (!o) throw new StorageMissing('object not found')
    return { size: o.data.length, stream: Readable.from([o.data]) }
  },
  async remove(name) {
    if (this.failRemove) throw Object.assign(new Error('gs://secret-bucket down'), { code: 503 })
    this.removed.push(name); objects.delete(name)
  },
}
const appWith = (store) => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { const h = req.header('x-test-user'); if (h) req.user = JSON.parse(h); next() })
  app.use('/api', documentFilesRouter(store))
  app.use((err, _req, res, _next) => { console.error('[it]', err?.code || err?.name || 'error'); res.status(500).json({ error: 'internal' }) })
  return app
}
const app = appWith(storage)
const as = (u) => JSON.stringify(u)
const call = (u, method, path, a = app) => request(a)[method](path).set('x-test-user', as(u))
const upload = (u, orderId, kind, filename, body, a = app) => request(a)
  .post(`/api/orders/${encodeURIComponent(orderId)}/documents?${new URLSearchParams(filename === undefined ? { kind } : { kind, filename })}`)
  .set('x-test-user', as(u)).set('content-type', 'application/octet-stream').send(body)
const download = (u, id, a = app) => request(a).get(`/api/documents/${id}/content`).set('x-test-user', as(u))
  .buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))) })

// Real file heads (and a body big enough to arrive in several chunks).
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n'), Buffer.alloc(70000, 0x20), Buffer.from('\n%%EOF\n')])
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)])
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`..[Content_Types].xml..${'y'.repeat(90000)}..word/document.xml..`, 'latin1')])
const EPUB = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`mimetype application/epub+zip ${'z'.repeat(9000)}`, 'latin1')])
const HTML = Buffer.from('<html><script>alert(1)</script></html>')

const D1 = 'RTS-GCPIT-DOC1', D2 = 'RTS-GCPIT-DOC2', D3 = 'RTS-GCPIT-DOC3'
const IDS = [D1, D2, D3]
const SHA = 'a'.repeat(64)
const wipe = async () => {
  for (const id of IDS) {
    await svc('delete from public.notification_outbox where order_id = $1', [id])
    await svc('delete from public.order_events where order_id = $1', [id])
    await svc('delete from public.orders where id = $1', [id])   // its documents cascade
  }
}
const clientDocs = async (id) => (await one('select workflow from public.orders where id = $1', [id])).workflow?.clientDocs || []
// A stored document through the production two-phase functions directly.
async function stored(u, orderId, kind, filename, type = 'application/pdf', data = PDF) {
  const up = await withUserClaims(u, (c) => docs.beginUpload(c, orderId, kind, filename, type))
  objects.set(up.objectName, { data, contentType: type })
  const row = await withUserClaims(u, (c) => docs.finishUpload(c, up.id, data.length, SHA, type))
  return { ...up, row }
}
const codeOf = async (fn) => { try { await fn(); return 'ok' } catch (err) { return err.code || err.message } }
const objectsOf = (orderId) => [...objects.keys()].filter((k) => k.startsWith(`orders/${orderId}/`)).length

try {
  const prof = (email) => one(`select id, role, client_code, email from public.profiles where email = $1`, [email])
  const clientP = await prof('client@resolute.com')
  const adminP = await prof('admin@resolute.com')
  const ownerP = await prof('operator@resolute.com')
  const otherP = await prof('typer@resolute.com')
  for (const [n, p] of [['client', clientP], ['admin', adminP], ['owner', ownerP], ['other', otherP]]) {
    if (!p.id) { console.log(`*** FAIL  missing demo profile: ${n}`); process.exit(1) }
  }
  const user = (p) => ({ id: p.id, role: p.role, email: p.email })
  const client = user(clientP), admin = user(adminP), owner = user(ownerP), other = user(otherP)
  check('sanity: demo roles are client / admin / user / user', client.role === 'client' && admin.role === 'admin' && owner.role === 'user'
    && other.role === 'user' && owner.id !== other.id)
  const cc2 = (await one(`select code from public.clients where code <> $1 order by code limit 1`, [clientP.client_code])).code

  await wipe()
  // D1: the client's queued order. D2: the client's order on the production
  // owner's desk, due at the typer stage. D3: another client's order.
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created)
    values ($1,$2,'FL','Doc','Full Search','received','admin',5,current_date)`, [D1, clientP.client_code])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, assigned_user_id, progress, created, completed_dates)
    values ($1,$2,'FL','Doc','Full Search','typing','user',$3,50,current_date,'{"screener":"2026-11-01","examiner":"2026-11-02"}'::jsonb)`,
    [D2, clientP.client_code, ownerP.id])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created)
    values ($1,$2,'FL','Doc','Full Search','received','admin',5,current_date)`, [D3, cc2])

  console.log('── upload (POST /api/orders/:id/documents) ──')
  const up1 = await upload(client, D1, 'client', 'deed scan.pdf', PDF)
  const d1 = up1.body || {}
  const obj1 = objects.get(`orders/${D1}/${d1.documentId}`)
  check('a client uploads a PDF to its own order (201)', up1.status === 201 && up1.headers['cache-control'] === 'no-store' && d1.orderId === D1
    && d1.kind === 'client' && d1.name === 'deed scan.pdf' && d1.type === 'pdf' && d1.size === PDF.length && d1.status === 'done', `HTTP ${up1.status} ${JSON.stringify(up1.body).slice(0, 160)}`)
  check('... stored byte-for-byte under the server\'s object name, never echoed back', !!obj1 && obj1.data.equals(PDF) && obj1.contentType === 'application/pdf'
    && !JSON.stringify(d1).includes('orders/') && !('objectName' in d1))
  check('... and listed on the order as a reference built from the record', (await clientDocs(D1)).some((r) => r.documentId === d1.documentId && r.name === 'deed scan.pdf'))
  const up2 = await upload(client, D1, 'client', 'Résumé déed.png', PNG)
  check('an image attachment is accepted (201)', up2.status === 201 && up2.body.type === 'other' && up2.body.name === 'Résumé déed.png', `HTTP ${up2.status}`)
  const t1 = await upload(owner, D2, 'title_search', 'search.docx', DOCX)
  check('the production owner uploads a Word search document for its due stage (201)', t1.status === 201 && t1.body.type === 'word' && t1.body.kind === 'title_search',
    `HTTP ${t1.status} ${JSON.stringify(t1.body).slice(0, 120)}`)
  check('another production user may not add to the owner\'s order (403)', (await upload(other, D2, 'title_search', 's.pdf', PDF)).status === 403)
  check('a client may not add a search document (403)', (await upload(client, D1, 'title_search', 's.pdf', PDF)).status === 403)
  check('another client\'s order is the same 404 as a missing one', (await upload(client, D3, 'client', 'x.pdf', PDF)).status === 404
    && (await upload(client, 'RTS-NOPE', 'client', 'x.pdf', PDF)).status === 404 && objectsOf(D3) === 0)

  console.log('\n── validation: refused, nothing kept ──')
  const opened = storage.opened, before = objects.size
  const refusals = [
    ['a web page renamed .pdf', upload(client, D1, 'client', 'invoice.pdf', HTML), 415],
    ['a real PDF named .png', upload(client, D1, 'client', 'photo.png', PDF), 415],
    ['an executable by its extension', upload(client, D1, 'client', 'setup.exe', Buffer.from('MZ\x90\x00')), 415],
    ['a commitment that is not a PDF', upload(admin, D1, 'commitment', 'tc.docx', DOCX), 415],
    ['an unknown kind', upload(client, D1, 'invoice', 'x.pdf', PDF), 400],
    ['a path in the name', upload(client, D1, 'client', '../../etc/passwd.pdf', PDF), 400],
    ['no name', upload(client, D1, 'client', undefined, PDF), 400],
    ['an empty file', upload(client, D1, 'client', 'empty.pdf', Buffer.alloc(0)), 400],
  ]
  for (const [what, req, status] of refusals) {
    const r = await req
    check(`${what} -> ${status}`, r.status === status && typeof r.body?.error === 'string', `HTTP ${r.status} ${JSON.stringify(r.body)}`)
  }
  check('... none of them opened storage or left an object', storage.opened === opened && objects.size === before)
  const epub = await upload(client, D1, 'client', 'book.docx', EPUB)
  check('a ZIP that is not a Word document is refused after streaming (415) ...', epub.status === 415, `HTTP ${epub.status}`)
  check('... and its object is discarded', objects.size === before && storage.removed.some((n) => n.startsWith(`orders/${D1}/`)))
  const big = await upload(client, D1, 'client', 'huge.pdf', Buffer.concat([PDF, Buffer.alloc(25 * 1024 * 1024 + 1 - PDF.length, 0x20)])).catch((e) => e.response || { status: e.code })
  check('a file over 25 MB is refused (413), nothing stored', big.status === 413 && objects.size === before, `HTTP ${big.status}`)

  console.log('\n── download (GET /api/documents/:id/content) ──')
  const dl = await download(client, d1.documentId)
  check('the client downloads its own file, byte-for-byte (200)', dl.status === 200 && Buffer.isBuffer(dl.body) && dl.body.equals(PDF), `HTTP ${dl.status}`)
  check('... as a sandboxed, uncached, non-sniffable attachment', dl.headers['content-type'] === 'application/pdf'
    && dl.headers['content-length'] === String(PDF.length) && /^attachment; filename="deed scan\.pdf"/.test(dl.headers['content-disposition'] || '')
    && dl.headers['x-content-type-options'] === 'nosniff' && dl.headers['content-security-policy'] === "default-src 'none'; sandbox"
    && dl.headers['cache-control'] === 'no-store' && dl.headers['cross-origin-resource-policy'] === 'same-origin', JSON.stringify(dl.headers))
  const dl2 = await download(client, up2.body.documentId)
  check('a non-ASCII name downloads under a safe header (ASCII fallback + RFC 5987)', dl2.status === 200
    && dl2.headers['content-disposition'] === `attachment; filename="R_sum_ d_ed.png"; filename*=UTF-8''R%C3%A9sum%C3%A9%20d%C3%A9ed.png`)
  check('a client never downloads an internal search document (404)', (await download(client, t1.body.documentId)).status === 404)
  check('staff download it (production 200, the same bytes)', (await download(other, t1.body.documentId)).body?.equals?.(DOCX) === true)
  const foreign = await upload(admin, D3, 'client', 'theirs.pdf', PDF)
  check('another client\'s file is 404 to this client -- metadata and content', foreign.status === 201
    && (await download(client, foreign.body.documentId)).status === 404 && (await call(client, 'get', `/api/documents/${foreign.body.documentId}`)).status === 404)
  check('a malformed or unknown id is 404', (await download(admin, 'not-a-uuid')).status === 404
    && (await download(admin, '00000000-0000-4000-8000-000000000000')).status === 404)
  const victim = await stored(admin, D1, 'examiner', 'gone.pdf')
  objects.delete(victim.objectName)
  check('a stored object missing from the bucket is 502, never an empty file', (await download(admin, victim.id)).status === 502)
  const swapped = await stored(admin, D1, 'screener', 'swapped.pdf')
  objects.set(swapped.objectName, { data: Buffer.from('%PDF-short'), contentType: 'application/pdf' })
  check('an object that disagrees with its record is 502', (await download(admin, swapped.id)).status === 502)

  console.log('\n── missing bucket and storage failures ──')
  const none = appWith(null)
  check('no bucket: upload and download fail closed (503); metadata still answers', (await upload(client, D1, 'client', 'x.pdf', PDF, none)).status === 503
    && (await download(client, d1.documentId, none)).status === 503 && (await call(client, 'get', `/api/documents/${d1.documentId}`, none)).status === 200)
  const listed = (await clientDocs(D1)).length, count = objects.size
  storage.failOpen = true
  const off = await upload(client, D1, 'client', 'off.pdf', PDF)
  storage.failOpen = false
  check('storage unreachable on upload: 503, nothing stored, nothing listed', off.status === 503 && off.body.error === 'document storage is unavailable; nothing was stored'
    && objects.size === count && (await clientDocs(D1)).length === listed, `HTTP ${off.status}`)
  storage.failMidWrite = true
  const mid = await upload(client, D1, 'client', 'mid.pdf', PDF)
  storage.failMidWrite = false
  check('storage failing mid-write: 502, the object discarded, nothing listed', mid.status === 502 && objects.size === count
    && (await clientDocs(D1)).length === listed && !JSON.stringify(mid.body).includes('secret-bucket'), `HTTP ${mid.status}`)
  const again = await upload(client, D1, 'client', 'mid.pdf', PDF)
  check('a retry after the failures succeeds (201)', again.status === 201 && objects.has(`orders/${D1}/${again.body.documentId}`))

  console.log('\n── the upload contract in the database ──')
  check('another client\'s order is not found (P0002)', (await codeOf(() => withUserClaims(client, (c) => docs.beginUpload(c, D3, 'client', 'x.pdf', 'application/pdf')))) === 'P0002')
  check('the database re-checks the name, the type and the kind (22023)', (await codeOf(() => withUserClaims(client, (c) => docs.beginUpload(c, D1, 'client', '../x.pdf', 'application/pdf')))) === '22023'
    && (await codeOf(() => withUserClaims(client, (c) => docs.beginUpload(c, D1, 'client', 'x.html', 'text/html')))) === '22023'
    && (await codeOf(() => withUserClaims(client, (c) => docs.beginUpload(c, D1, 'invoice', 'x.pdf', 'application/pdf')))) === '22023')
  check('the production owner may not add another stage\'s document (42501)', (await codeOf(() => withUserClaims(owner, (c) => docs.beginUpload(c, D2, 'screener', 's.pdf', 'application/pdf')))) === '42501')
  const half = await withUserClaims(client, (c) => docs.beginUpload(c, D1, 'client', 'half.pdf', 'application/pdf'))
  check('only the uploader finishes an upload (P0002 for anyone else)', (await codeOf(() => withUserClaims(admin, (c) => docs.finishUpload(c, half.id, 10, SHA, 'application/pdf')))) === 'P0002')
  check('a failed upload returns its object name and can no longer be finished (55000)', (await withUserClaims(client, (c) => docs.failUpload(c, half.id))) === half.objectName
    && (await codeOf(() => withUserClaims(client, (c) => docs.finishUpload(c, half.id, 10, SHA, 'application/pdf')))) === '55000')
  check('... and is not a document (404)', (await call(client, 'get', `/api/documents/${half.id}`)).status === 404)

  console.log('\n── DELETE /api/documents/:id (two-phase, private storage) ──')
  const tId = t1.body.documentId, tObj = `orders/${D2}/${tId}`
  check('a client cannot see, so cannot remove, a search document (404); the object stays', (await call(client, 'delete', `/api/documents/${tId}`)).status === 404 && objects.has(tObj))
  const deny = await call(other, 'delete', `/api/documents/${tId}`)
  check('another production user may see but not remove it (403, the rule\'s own words)', deny.status === 403 && deny.body.error === 'you may not remove this document' && objects.has(tObj))
  storage.failRemove = true
  const down = await call(owner, 'delete', `/api/documents/${tId}`)
  storage.failRemove = false
  check('storage refusing the removal is 502 and the document is available again', down.status === 502 && objects.has(tObj)
    && (await download(owner, tId)).status === 200, `HTTP ${down.status}`)
  const gone = await call(owner, 'delete', `/api/documents/${tId}`)
  check('the uploader removes it (200), the object is gone, the record no longer a document', gone.status === 200 && gone.body.status === 'deleted'
    && !objects.has(tObj) && (await call(owner, 'get', `/api/documents/${tId}`)).status === 404 && (await call(owner, 'delete', `/api/documents/${tId}`)).status === 404)
  await svc(`update public.orders set workflow = jsonb_set(coalesce(workflow, '{}'::jsonb), '{screenerDoc}', jsonb_build_object('documentId', $2::text), true) where id = $1`, [D1, swapped.id])
  const held = await call(admin, 'delete', `/api/documents/${swapped.id}`)
  check('a document the order still references is part of the record (409)', held.status === 409 && held.body.error === 'the order references this document')
  const own = await call(client, 'delete', `/api/documents/${d1.documentId}`)
  check('a client removes its own attachment, which is unlisted from the order', own.status === 200 && !objects.has(`orders/${D1}/${d1.documentId}`)
    && !(await clientDocs(D1)).some((r) => r.documentId === d1.documentId), `HTTP ${own.status}`)
  await withUserClaims(client, (c) => c.query('select public.client_cancel_order($1)', [D1]))
  check('once the order is closed its attachments are part of the record (409), and no new ones are accepted (403)',
    (await call(client, 'delete', `/api/documents/${up2.body.documentId}`)).status === 409 && (await upload(client, D1, 'client', 'late.pdf', PDF)).status === 403)
  check('without storage, removal is 503 before anything changes', (await call(client, 'delete', `/api/documents/${up2.body.documentId}`, none)).status === 503
    && (await download(client, up2.body.documentId)).status === 200)

  await wipe()
} catch (err) {
  console.error('\n*** integration error:', err?.stack || err?.message || err)
  failures++
} finally {
  await closePool()
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
