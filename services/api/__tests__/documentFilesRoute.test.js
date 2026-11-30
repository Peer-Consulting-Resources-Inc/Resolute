// /api document routes restored from the deployed API
// (services/api/src/routes/documentFiles.js, reference 84eda073 + fileCheck.js
// ddc34f17). express is a recording Router stub (not installed for the root
// test run), withUserClaims a fake claims transaction, storage an in-memory
// stand-in; the repository, mapper and file rules are the real modules. Pins
// the route set, that an upload is refused BEFORE the database or a byte is
// read when the request is wrong, the download's headers and its refusals,
// the two-phase removal, the refusal contract and logs without details.
// Streamed uploads end to end run in documentFiles.integration.mjs.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PassThrough, Readable } from 'node:stream'

const h = vi.hoisted(() => ({ routes: [], queries: [], respond: null }))
vi.mock('express', () => ({
  Router: () => {
    const r = {}
    for (const m of ['get', 'post', 'patch', 'put', 'delete']) r[m] = (path, fn) => { h.routes.push({ method: m, path, fn }); return r }
    return r
  },
}))
vi.mock('../src/db.js', () => ({
  withUserClaims: vi.fn(async (_user, fn) => fn({ query: async (sql, params) => { h.queries.push({ sql, params }); return h.respond(sql, params) } })),
}))

const { documentFilesRouter } = await import('../src/routes/documentFiles.js')
const { withUserClaims } = await import('../src/db.js')
const { StorageMissing } = await import('../src/storage.js')

const ID = '0a1b2c3d-0000-4000-8000-0000000000d1'
const USER = { id: '0a1b2c3d-0000-4000-8000-0000000000c1', role: 'client', email: 'c@example.test' }
const ROW = { id: ID, order_id: 'RTS-1', kind: 'client', filename: 'deed.pdf', content_type: 'application/pdf', size_bytes: '1234',
  object_name: `orders/RTS-1/${ID}`, stored_at: '2026-11-30T10:00:00Z' }
const pgErr = (code, message) => Object.assign(new Error(message), { code })
let store
const fresh = (storage) => { h.routes.length = 0; documentFilesRouter(storage); return storage }
const route = (method, path) => h.routes.find((r) => r.method === method && r.path === path)
async function call(method, path, req = {}) {
  const res = { headers: {}, statusCode: null, body: null,
    set(k, v) { this.headers[k] = v; return this }, status(s) { this.statusCode = s; return this }, json(b) { this.body = b; if (this.statusCode === null) this.statusCode = 200; return this } }
  const next = vi.fn()
  await route(method, path).fn({ user: USER, params: { docId: ID, id: 'RTS-1' }, query: {}, complete: false, ...req }, res, next)
  return { res, next }
}
const kinds = () => h.queries.map(({ sql }) => (/document_begin_delete/.test(sql) ? 'begin' : /document_finish_delete/.test(sql) ? 'finish'
  : /document_abort_delete/.test(sql) ? 'abort' : /from public\.order_documents d where d\.id = \$1/.test(sql) ? 'get' : sql))

beforeEach(() => {
  h.queries.length = 0
  h.respond = (sql) => (/document_begin_delete/.test(sql) ? { rows: [{ object_name: ROW.object_name }] } : { rows: [ROW] })
  store = fresh({ remove: vi.fn(async () => {}), writer: vi.fn(), reader: vi.fn() })
  withUserClaims.mockClear()
})

describe('document routes: registration', () => {
  it('registers upload, metadata, download and removal -- not the conflicting list', () => {
    expect(h.routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual([
      'DELETE /documents/:docId', 'GET /documents/:docId', 'GET /documents/:docId/content', 'POST /orders/:id/documents',
    ])
  })
})

describe('POST /orders/:id/documents -- refused before any byte is read', () => {
  const up = (query, headers = {}) => call('post', '/orders/:id/documents', { query, headers })
  it('without storage it is 503 before the database', async () => {
    fresh(null)
    const { res } = await up({ kind: 'client', filename: 'deed.pdf' })
    expect([res.statusCode, res.body.error]).toEqual([503, 'document storage is not available'])
    expect([res.headers['Cache-Control'], res.headers.Connection]).toEqual(['no-store', 'close'])
    expect(withUserClaims).not.toHaveBeenCalled()
  })
  it('a bad kind, name or type, an oversized or empty declared body: refused before the database', async () => {
    for (const [query, headers, status] of [
      [{ kind: 'invoice', filename: 'x.pdf' }, {}, 400],
      [{ kind: 'client', filename: '../x.pdf' }, {}, 400],
      [{ kind: 'client' }, {}, 400],
      [{ kind: 'client', filename: 'run.exe' }, {}, 415],
      [{ kind: 'commitment', filename: 'tc.docx' }, {}, 415],
      [{ kind: 'client', filename: 'deed.pdf' }, { 'content-length': String(25 * 1024 * 1024 + 1) }, 413],
      [{ kind: 'client', filename: 'deed.pdf' }, { 'content-length': '0' }, 400],
    ]) {
      const { res } = await up(query, headers)
      expect(res.statusCode).toBe(status)
    }
    expect(withUserClaims).not.toHaveBeenCalled()
    expect(store.writer).not.toHaveBeenCalled()
  })
  it('the database\'s refusal comes first, before reading the file; hidden and absent are 404', async () => {
    for (const [err, status, msg] of [
      [pgErr('P0002', 'documents: order not found'), 404, 'not found'],
      [pgErr('42501', 'documents: you may not add this document to this order now'), 403, 'you may not add this document to this order now'],
      [pgErr('55000', 'documents: this order already has the maximum number of documents'), 409, 'this order already has the maximum number of documents'],
    ]) {
      h.respond = () => { throw err }
      const { res } = await up({ kind: 'client', filename: 'deed.pdf' })
      expect([res.statusCode, res.body.error]).toEqual([status, msg])
    }
    expect(h.queries.every((q) => /document_begin_upload/.test(q.sql))).toBe(true)
    expect(h.queries[0].params).toEqual(['RTS-1', 'client', 'deed.pdf', 'application/pdf'])
    expect(store.writer).not.toHaveBeenCalled()
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.respond = () => { throw pgErr('XX000', 'relation secret_table detail') }
    const { res } = await up({ kind: 'client', filename: 'deed.pdf' })
    expect([res.statusCode, res.body.error]).toEqual([500, 'internal error'])
    expect(JSON.stringify(logs.mock.calls)).not.toContain('secret_table')
    logs.mockRestore()
  })
})

describe('GET /documents/:docId/content -- private download', () => {
  function streamRes() {
    const res = new PassThrough()
    Object.assign(res, { headers: {}, statusCode: null, body: null,
      set(k, v) { if (typeof k === 'object') Object.assign(this.headers, k); else this.headers[k] = v; return this },
      status(s) { this.statusCode = s; return this }, json(b) { this.body = b; if (this.statusCode === null) this.statusCode = 200; this.end(); return this } })
    return res
  }
  async function download(storage, docId = ID) {
    fresh(storage)
    const res = streamRes(), chunks = []
    res.on('data', (c) => chunks.push(c))
    const next = vi.fn()
    await route('get', '/documents/:docId/content').fn({ user: USER, params: { docId } }, res, next)
    return { res, next, data: Buffer.concat(chunks) }
  }
  it('streams the stored object the DATABASE named, as a sandboxed, uncached attachment', async () => {
    const pdf = Buffer.from('%PDF-1.7 hello')
    h.respond = () => ({ rows: [{ ...ROW, filename: 'Résumé déed.pdf', size_bytes: String(pdf.length) }] })
    const reader = vi.fn(async () => ({ size: pdf.length, stream: Readable.from([pdf]) }))
    const { res, data } = await download({ reader })
    expect(reader).toHaveBeenCalledWith(`orders/RTS-1/${ID}`)
    expect(res.statusCode).toBe(200)
    expect(data.equals(pdf)).toBe(true)
    expect(res.headers).toMatchObject({
      'Cache-Control': 'no-store', 'Content-Type': 'application/pdf', 'Content-Length': String(pdf.length),
      'Content-Disposition': `attachment; filename="R_sum_ d_ed.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20d%C3%A9ed.pdf`,
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin',
    })
  })
  it('a malformed id is 404; no storage is 503; hidden or absent is 404 -- none touch storage', async () => {
    const reader = vi.fn()
    expect((await download({ reader }, 'not-a-uuid')).res.statusCode).toBe(404)
    expect((await download(null)).res.statusCode).toBe(503)
    h.respond = () => ({ rows: [] })
    expect((await download({ reader })).res.body).toEqual({ error: 'not found' })
    expect(reader).not.toHaveBeenCalled()
  })
  it('a missing object is 502, an outage 503, a size that disagrees with the record 502 -- never partial bytes', async () => {
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await download({ reader: async () => { throw new StorageMissing('object not found') } })).res.statusCode).toBe(502)
    expect((await download({ reader: async () => { throw Object.assign(new Error('gs://secret-bucket down'), { code: 503 }) } })).res.statusCode).toBe(503)
    const stream = Readable.from([Buffer.from('short')])
    const destroy = vi.spyOn(stream, 'destroy')
    const mismatch = await download({ reader: async () => ({ size: 5, stream }) })
    expect(mismatch.res.statusCode).toBe(502)
    expect(mismatch.res.body.error).toBe('the stored file does not match its record; it cannot be downloaded')
    expect(destroy).toHaveBeenCalled()
    expect(JSON.stringify(logs.mock.calls)).not.toContain('secret-bucket')
    logs.mockRestore()
  })
})

describe('GET /documents/:docId', () => {
  it('returns the app\'s document reference -- never the object name or checksum', async () => {
    const { res } = await call('get', '/documents/:docId')
    expect(res.statusCode).toBe(200)
    expect(res.headers['Cache-Control']).toBe('no-store')
    expect(res.body).toEqual({ id: ID, documentId: ID, orderId: 'RTS-1', kind: 'client', name: 'deed.pdf', type: 'pdf',
      contentType: 'application/pdf', size: 1234, status: 'done', uploadedAt: '2026-11-30T10:00:00Z' })
    expect(h.queries[0].params).toEqual([ID])
  })
  it('a malformed id is 404 without a query; absent or hidden is the same 404; a failure goes to the handler', async () => {
    expect((await call('get', '/documents/:docId', { params: { docId: "x' or 1=1" } })).res.statusCode).toBe(404)
    expect(withUserClaims).not.toHaveBeenCalled()
    h.respond = () => ({ rows: [] })
    expect((await call('get', '/documents/:docId')).res.body).toEqual({ error: 'not found' })
    h.respond = () => { throw pgErr('XX000', 'internal detail') }
    const { next } = await call('get', '/documents/:docId')
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'XX000' }))
  })
})

describe('DELETE /documents/:docId', () => {
  it('without storage it is 503 before the database; a malformed id is 404', async () => {
    fresh(null)
    expect((await call('delete', '/documents/:docId')).res.statusCode).toBe(503)
    expect(withUserClaims).not.toHaveBeenCalled()
    store = fresh({ remove: vi.fn() })
    expect((await call('delete', '/documents/:docId', { params: { docId: 'nope' } })).res.statusCode).toBe(404)
    expect(store.remove).not.toHaveBeenCalled()
  })
  it('marks it deleting, removes the object the DATABASE named, then records the removal', async () => {
    const { res } = await call('delete', '/documents/:docId', { body: { objectName: 'orders/OTHER/evil' } })
    expect([res.statusCode, res.body]).toEqual([200, { id: ID, status: 'deleted' }])
    expect(kinds()).toEqual(['begin', 'finish'])
    expect(store.remove).toHaveBeenCalledWith(`orders/RTS-1/${ID}`)
  })
  it('maps the database\'s refusals; hidden and absent are one 404', async () => {
    for (const [err, status, msg] of [
      [pgErr('P0002', 'documents: document not found'), 404, 'not found'],
      [pgErr('42501', 'documents: you may not remove this document'), 403, 'you may not remove this document'],
      [pgErr('42501', 'permission denied for function document_begin_delete'), 403, 'not allowed'],
      [pgErr('55000', 'documents: the order references this document'), 409, 'the order references this document'],
      [pgErr('22023', 'bad'), 400, 'invalid request'],
    ]) {
      h.respond = () => { throw err }
      const { res } = await call('delete', '/documents/:docId')
      expect([res.statusCode, res.body.error]).toEqual([status, msg])
    }
    expect(store.remove).not.toHaveBeenCalled()
    h.respond = () => { throw pgErr('XX000', 'boom') }
    expect((await call('delete', '/documents/:docId')).next).toHaveBeenCalledTimes(1)
  })
  it('storage refusing puts the document back (502); logs carry codes, never details', async () => {
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {})
    store.remove.mockRejectedValue(Object.assign(new Error('gs://secret-bucket/orders/RTS-1 denied'), { code: 403 }))
    const { res } = await call('delete', '/documents/:docId')
    expect(res.statusCode).toBe(502)
    expect(res.body.error).toBe('the document could not be removed from storage; it is still available')
    expect(kinds()).toEqual(['begin', 'abort'])
    expect(JSON.stringify(logs.mock.calls)).not.toContain('secret-bucket')
    h.queries.length = 0
    h.respond = (sql) => { if (/document_abort_delete/.test(sql)) throw pgErr('XX000', 'abort failed'); return { rows: [{ object_name: ROW.object_name }] } }
    expect((await call('delete', '/documents/:docId')).res.statusCode).toBe(502)
    logs.mockRestore()
  })
  it('an object removed but not recorded is 500 and left for reconciliation', async () => {
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.respond = (sql) => { if (/document_finish_delete/.test(sql)) throw pgErr('40001', 'serialization'); return { rows: [{ object_name: ROW.object_name }] } }
    const { res } = await call('delete', '/documents/:docId')
    expect([res.statusCode, res.body.error]).toEqual([500, 'the file was removed but the removal could not be recorded; it will be reconciled'])
    expect(store.remove).toHaveBeenCalledTimes(1)
    logs.mockRestore()
  })
})
