// Corrections release (L1, O1, O2, S1-S3, T12) against a DISPOSABLE PostgreSQL
// built like resolute_live (see fees.replica.test.js for how), with the
// migration 20261222000000 applied and gcp/test/identities.sql loaded.
// Production's own routes, through withUserClaims as the API's restricted login:
// every trigger, policy and definer function decides. Storage is in memory.
//
// Skipped unless pointed at a disposable database (name resolute_gcp_test*):
//   DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME=resolute_gcp_test_x DB_USER=<app login> DB_PASSWORD=... \
//   GCP_IT_OWNER_USER=<schema owner> GCP_IT_OWNER_PASSWORD=... npx vitest run services/api/__tests__/corrections.replica.test.js
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'

const ON = /^resolute_gcp_test/.test(process.env.DB_NAME || '') && !!process.env.GCP_IT_OWNER_USER

describe.skipIf(!ON)('corrections on the production trigger set (disposable replica)', () => {
  const U = (n, role) => ({ id: `a0000000-0000-4000-8000-0000000000${n}`, role })
  const ADMIN = U('04', 'admin'), TYPER = U('08', 'user'), OTHER = U('06', 'user'), CLIENT = U('10', 'client')
  const DAY = '2026-12-22', PDF = Buffer.from('%PDF-1.7\nreplica\n')
  const made = []
  let owner, server, base, closePool, objects = new Map()
  const sha = (b) => createHash('sha256').update(b).digest('hex')
  const put = (name, data) => objects.set(name, { data, generation: String(objects.size + 1), created: Date.now() })
  const storage = {
    async writer(name) { const c = []; return new Writable({ write(b, _e, cb) { c.push(b); cb() }, final(cb) { put(name, Buffer.concat(c)); cb() } }) },
    async reader(name) { const { data } = objects.get(name); return { size: data.length, stream: Readable.from([data]) } },
    async remove(name) { objects.delete(name) },
    async list(prefix) { return [...objects].filter(([n]) => n.startsWith(prefix)).map(([name, o]) => ({ name, size: o.data.length, generation: o.generation, created: o.created })).sort((a, b) => (a.name < b.name ? -1 : 1)) },
    async compose(name, _t, parts) { put(name, Buffer.concat(parts.map((p) => objects.get(p.name).data))) },
    async purge(prefix, { keep = () => false, before = Infinity } = {}) { for (const [n, o] of [...objects]) if (n.startsWith(prefix) && !keep(n) && o.created < before) objects.delete(n); return 0 },
    async mark(name, text) { if (objects.has(name)) return false; put(name, Buffer.from(text)); return true },
    async readMark(name) { return objects.has(name) ? objects.get(name).data.toString() : null },
  }
  storage.partWriter = storage.writer

  const call = async (who, method, path, body, raw) => {
    const res = await fetch(base + path, { method, headers: { 'x-test-user': JSON.stringify(who), 'content-type': raw ? 'application/octet-stream' : 'application/json' },
      body: raw || (body === undefined ? undefined : JSON.stringify(body)) })
    return { status: res.status, headers: res.headers, body: await res.clone().json().catch(() => null), bytes: Buffer.from(await res.arrayBuffer()) }
  }
  const order = async (id, who = ADMIN) => (await call(who, 'GET', `/api/orders/${id}`)).body
  const patch = async (who, id, change) => { const o = await order(id); return call(who, 'PATCH', `/api/orders/${id}`, { updatedAt: o.updatedAt, ...change(o) }) }
  const upload = (who, id, kind, name = 'x.pdf', data = PDF) => call(who, 'POST', `/api/orders/${id}/documents?kind=${kind}&filename=${encodeURIComponent(name)}`, undefined, data)
  const large = async (who, id, kind, name, data, size = 8 * 1024 * 1024) => {
    const up = randomUUID(), q = `kind=${kind}&filename=${encodeURIComponent(name)}&size=${data.length}`
    for (let n = 0; n * size < data.length; n++) {
      const p = data.subarray(n * size, (n + 1) * size)
      const r = await call(who, 'PUT', `/api/orders/${id}/documents/uploads/${up}/parts/${n}?${q}&sha256=${sha(p)}`, undefined, p)
      if (r.status !== 200) return r
    }
    return call(who, 'POST', `/api/orders/${id}/documents/uploads/${up}/complete?${q}`)
  }
  const place = async (who, over = {}) => {
    const r = await call(who, 'POST', '/api/orders', { state: 'LA', county: 'Orleans', type: 'Full Search', ...(who.role === 'admin' ? { clientCode: 'CL01' } : {}), ...over })
    if (r.status === 201) made.push(r.body.id)
    return r
  }
  const refOf = (d) => ({ id: d.id, documentId: d.id, name: d.name, type: d.type, size: d.size, status: 'done' })
  const step = (stage, status, doc) => (o) => ({ status, completedDates: { ...o.completedDates, [stage]: DAY }, completedBy: { ...o.completedBy, [stage]: 'Admin' },
    ...(doc ? { workflow: { ...o.workflow, [`${stage}Doc`]: doc } } : {}) })

  beforeAll(async () => {
    const { createRequire } = await import('node:module')
    const require = createRequire(new URL('../package.json', import.meta.url))
    const express = require('express'), pg = require('pg')
    owner = new pg.Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME, user: process.env.GCP_IT_OWNER_USER, password: process.env.GCP_IT_OWNER_PASSWORD })
    await owner.connect()
    const { ordersRouter } = await import('../src/routes/orders.js'), { fulfillmentRouter } = await import('../src/routes/fulfillment.js'), { chargesRouter } = await import('../src/routes/charges.js')
    const { documentsRouter } = await import('../src/routes/documents.js'), { documentPartsRouter } = await import('../src/routes/documentParts.js'), { messagesRouter } = await import('../src/routes/messages.js')
    ;({ closePool } = await import('../src/db.js'))
    const app = express()
    app.use('/api/orders/:id/fulfillment', express.json({ limit: '1mb' }))
    app.use(express.json())
    app.use((req, _res, next) => { req.user = JSON.parse(req.headers['x-test-user']); next() })
    app.use('/api/orders/:orderId/charges', chargesRouter)
    app.use('/api/orders', ordersRouter)
    app.use('/api/orders', fulfillmentRouter)
    app.use('/api', documentsRouter(storage))
    app.use('/api', documentPartsRouter(storage))
    app.use('/api/messages', messagesRouter)
    app.use((err, _req, res, _next) => res.status(500).json({ error: String(err.message || err) }))
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
    base = `http://127.0.0.1:${server.address().port}`
  })
  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r))
    if (owner) await owner.end()
    if (closePool) await closePool()
  })

  it('O1/O2: a client and an admin place orders with a typed county, buyer, seller and parcel; all come back as sent, and old orders without them load', async () => {
    const people = { buyer: 'Ann Buyer', seller: 'Sam O\'Seller', parcelNumberAPN: '0123-45-678' }
    for (const who of [CLIENT, ADMIN]) {
      const r = await place(who, { county: 'Doña Ana (typed)', state: 'NM', intake: { source: 'web', propertyAddress: '1 Main St', ...people } })
      expect(r.status).toBe(201)
      const o = await order(r.body.id, who)
      expect(o.county).toBe('Doña Ana (typed)')
      expect(o.workflow.intake).toMatchObject(people)
    }
    const old = await place(CLIENT, { intake: { source: 'web', propertyAddress: '2 Main St' } })
    expect(old.status).toBe(201)
    expect(Object.keys((await order(old.body.id)).workflow.intake)).not.toContain('buyer')
  })

  it('L1: an admin performs every production action, recorded under their own name; the assigned production user still can, another cannot', async () => {
    const { body: { id } } = await place(ADMIN)
    expect((await patch(ADMIN, id, () => ({ status: 'screening', assignedTo: 'user', assignedUserId: TYPER.id }))).status).toBe(200)
    // The order stays on the production user's desk while the admin works it.
    const s = await upload(ADMIN, id, 'screener')
    expect(s.status).toBe(201)
    expect((await patch(ADMIN, id, step('screener', 'examining', refOf(s.body)))).status).toBe(200)
    const e = await upload(ADMIN, id, 'examiner', 'exam.txt', Buffer.from('BOOK 10 PAGE 20\r\n'))
    expect([e.status, e.body.contentType, e.body.type]).toEqual([201, 'text/plain', 'other'])
    expect((await patch(ADMIN, id, step('examiner', 'typing', refOf(e.body)))).status).toBe(200)
    expect((await call(ADMIN, 'PUT', `/api/orders/${id}/fulfillment`, { data: { meta: { address: 'x' }, tax: { taxYear: '2024' } } })).status).toBe(200)
    expect((await call(ADMIN, 'GET', `/api/orders/${id}/fulfillment`)).body).toMatchObject({ data: { tax: { taxYear: '2024' } } })
    for (const kind of ['title_search', 'supplementary', 'commitment']) expect((await upload(ADMIN, id, kind)).status).toBe(201)
    expect((await call(ADMIN, 'POST', `/api/orders/${id}/charges`, { label: 'Replica', amount: 5 })).status).toBe(201)
    expect((await call(ADMIN, 'POST', '/api/messages', { orderId: id, text: 'note', visibility: 'internal' })).status).toBeLessThan(300)
    const o = await order(id)
    expect([o.assignedTo, o.assignedUserId, o.completedBy.screener]).toEqual(['user', TYPER.id, 'Admin'])
    expect((await order(id, TYPER)).id).toBe(id)
    const seen = async (who) => (await call(who, 'GET', `/api/orders/${id}/documents`)).body.documents.map((d) => d.mine)
    expect([await seen(ADMIN), await seen(TYPER)]).toEqual([Array(5).fill(true), Array(5).fill(false)])
    expect([(await upload(OTHER, id, 'supplementary')).status, (await call(OTHER, 'PATCH', `/api/orders/${id}`, { updatedAt: o.updatedAt, status: 'delivery' })).status]).toEqual([403, 403])
    expect((await upload(TYPER, id, 'supplementary')).status).toBe(201)
    expect((await call(CLIENT, 'PATCH', `/api/orders/${id}`, { updatedAt: o.updatedAt, status: 'delivered' })).status).toBe(403)
  })

  it('S1-S3: 26 MB, 60 MB and exactly 100 MB arrive in parts for each order document kind; .txt too; messages and check scans keep 25 MB and no .txt', async () => {
    const { body: { id } } = await place(CLIENT)
    const pdf = (mb) => Buffer.concat([PDF, Buffer.alloc(mb * 1024 * 1024 - PDF.length, 7)])
    for (const [who, kind, mb] of [[CLIENT, 'client', 26], [ADMIN, 'supplementary', 60], [ADMIN, 'title_search', 100]]) {
      const file = pdf(mb), r = await large(who, id, kind, `${mb}.pdf`, file)
      expect([kind, r.status, r.body.size]).toEqual([kind, 201, file.length])
      const got = await call(who, 'GET', `/api/documents/${r.body.id}/content`)
      expect([got.status, got.bytes.equals(file), got.headers.get('content-length')]).toEqual([200, true, mb > 30 ? null : String(file.length)])
    }
    const txt = await upload(CLIENT, id, 'client', 'Notes.txt', Buffer.from('Doña Ana\r\n'))
    expect(txt.status).toBe(201)
    const got = await call(CLIENT, 'GET', `/api/documents/${txt.body.id}/content`)
    expect([got.headers.get('content-type'), got.headers.get('x-content-type-options'), got.bytes.toString()]).toEqual(['text/plain; charset=utf-8', 'nosniff', 'Doña Ana\r\n'])
    expect((await upload(CLIENT, id, 'message', 'n.txt', Buffer.from('x'))).status).toBe(415)
    expect((await large(CLIENT, id, 'message', 'm.pdf', pdf(26))).status).toBe(413)
    // The order itself lists the client's files, large ones included; whose they are is known.
    const o = await order(id, CLIENT)
    expect(o.workflow.clientDocs.map((d) => d.name)).toEqual(['26.pdf', 'Notes.txt'])
    const list = (await call(CLIENT, 'GET', `/api/orders/${id}/documents`)).body.documents
    expect(list.filter((d) => d.kind === 'client').every((d) => d.mine === true)).toBe(true)
    // Not theirs: the parts are refused as the small upload is.
    expect((await large(CLIENT, id, 'supplementary', 's.pdf', pdf(1))).status).toBe(403)
    expect([...objects.keys()].filter((n) => n.startsWith('uploads/') && !n.endsWith('/done'))).toEqual([])
    const { rows } = await owner.query('select status, count(*)::int n from public.order_documents where order_id = $1 group by 1', [id])
    expect(rows).toEqual([{ status: 'stored', n: 4 }])                      // nothing recorded for a refused upload
  }, 60000)

  it('T12: the typer stamps the total and its lines when completing typing; the total\'s own guard still applies; nobody edits them in passing', async () => {
    const { body: { id } } = await place(ADMIN)
    for (const [stage, next] of [['screener', 'examining'], ['examiner', 'typing']]) {
      const d = await upload(ADMIN, id, stage)
      expect((await patch(ADMIN, id, step(stage, next, refOf(d.body)))).status).toBe(200)
    }
    expect((await patch(ADMIN, id, () => ({ assignedTo: 'user', assignedUserId: TYPER.id }))).status).toBe(200)
    const lines = [{ kind: 'service', label: 'Full Search', units: 1, costPerUnit: 125, amount: 125 }, { kind: 'cost', label: 'Courier to courthouse', units: 3, costPerUnit: 12.5, amount: 37.5 }]
    expect((await upload(TYPER, id, 'title_search')).status).toBe(201)
    const c = await upload(TYPER, id, 'commitment')
    expect(c.status).toBe(201)
    const typed = (amount, over = {}) => (o) => ({ status: 'delivery', assignedTo: 'admin', assignedUserId: null, completedDates: { ...o.completedDates, typer: DAY }, completedBy: { ...o.completedBy, typer: 'T' },
      workflow: { ...o.workflow, invoiceAmount: amount, invoiceLines: lines, invoicedAt: DAY, commitmentDoc: refOf(c.body), ...over } })
    expect((await patch(TYPER, id, (o) => ({ progress: 60, workflow: { ...o.workflow, invoiceLines: lines } }))).status).toBe(403)
    expect((await patch(TYPER, id, typed(162.5, { invoiceLines: [{ ...lines[0], kind: 'x' }] }))).status).toBe(400)
    const over = await patch(TYPER, id, typed(1000001))
    expect([over.status, over.body.error]).toEqual([400, expect.stringContaining('invoiceAmount out of range')])
    expect((await order(id)).workflow.invoiceLines).toBeUndefined()
    expect((await patch(TYPER, id, typed(162.5))).status).toBe(200)
    const o = await order(id)
    expect([o.workflow.invoiceAmount, o.workflow.invoiceLines]).toEqual([162.5, lines])
    // An admin save that carries the order as it is, and one from a web that never knew the lines.
    expect((await patch(ADMIN, id, (x) => ({ workflow: { ...x.workflow, invoiceVisibleToClient: true } }))).status).toBe(200)
    expect((await order(id)).workflow.invoiceLines).toEqual(lines)
  })
})
