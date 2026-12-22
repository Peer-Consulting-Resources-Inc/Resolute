// Order documents over 25 MB, sent in parts: Cloud Run refuses an HTTP/1 request
// over 32 MiB. The browser cuts the file, sends each part with its SHA-256, and
// asks for the document; the parts are joined inside the bucket.
//   PUT    /api/orders/:id/documents/uploads/:uploadId/parts/:n?kind=&filename=&size=&sha256=   raw bytes -> { part, size }
//   POST   /api/orders/:id/documents/uploads/:uploadId/complete?kind=&filename=&size=           -> 201 document
//   DELETE /api/orders/:id/documents/uploads/:uploadId                                          -> { removed }
// `uploadId` is a UUID the browser chooses. Parts are kept under the caller's own
// prefix, uploads/<user id>/<upload id>/, so nobody reaches another person's.
//
// The rules are the small upload's (documents.js). Each request asks the database
// whether the caller may add this document now, and nothing is recorded until
// every part is there: then the row is begun, the parts are joined under its
// name, the JOINED object is read back (size, SHA-256, type), and only then is it
// a document. Parts are removed after success, refusal or DELETE; what a closed
// tab leaves behind goes when that person next starts a large upload.
import { Router } from 'express'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHash, randomUUID } from 'node:crypto'
import { withUserClaims } from '../db.js'
import * as docs from '../repositories/documents.js'
import { toAppDocument } from '../mappers.js'
import { refuse, refusalOf, log } from './documents.js'
import {
  FileRejected, HEAD_BYTES, MAX_PART_BYTES, MAX_PARTS, cleanFilename, expectedType, checkHead, contentCheck, maxBytesFor,
} from '../fileCheck.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ABANDONED_MS = 24 * 60 * 60 * 1000
const STUCK_CLAIM_MS = 10 * 60 * 1000                      // finishing takes seconds; its request must have died
const MAX_WAITING_BYTES = 1024 * 1024 * 1024               // unfinished parts one person may leave waiting
const unavailable = 'document storage is not available'

const mine = (user) => `uploads/${user.id}/`
const prefixOf = (user, uploadId) => `${mine(user)}${uploadId.toLowerCase()}/`
const partName = (prefix, n) => `${prefix}part-${String(n).padStart(5, '0')}`

// The head and the rest of a file, checked wherever the chunks happen to fall.
function wholeFileCheck(type) {
  const content = contentCheck(type)
  let head = Buffer.alloc(0), proven = false
  const prove = () => { checkHead(head, type); proven = true }
  return {
    feed(chunk) {
      if (!proven) {
        head = Buffer.concat([head, chunk.subarray(0, HEAD_BYTES)])
        if (head.length >= HEAD_BYTES) prove()
      }
      content.feed(chunk)
    },
    finish() { if (!proven) prove(); content.finish() },
  }
}

// What the file is said to be; throws FileRejected.
function describe(req) {
  if (!UUID.test(req.params.uploadId)) throw new FileRejected(400, 'invalid upload id')
  const kind = String(req.query.kind || '')
  const filename = cleanFilename(req.query.filename)
  const type = expectedType(kind, filename)
  const size = /^[0-9]{1,12}$/.test(String(req.query.size || '')) ? Number(req.query.size) : 0
  if (!size) throw new FileRejected(400, 'the file size is required')
  const max = maxBytesFor(kind)
  if (size > max) throw new FileRejected(413, `the file is larger than ${max / 1024 / 1024} MB`)
  return { kind, filename, type, size, prefix: prefixOf(req.user, req.params.uploadId) }
}

export function documentPartsRouter(storage) {
  const router = Router()
  const path = '/orders/:id/documents/uploads/:uploadId'

  router.put(`${path}/parts/:n`, async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!storage) return refuse(req, res, 503, unavailable)
    let file, n, sha256
    try {
      file = describe(req)
      n = /^[0-9]{1,2}$/.test(req.params.n) ? Number(req.params.n) : NaN
      if (!(n < MAX_PARTS)) throw new FileRejected(400, 'invalid part number')
      sha256 = String(req.query.sha256 || '')
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw new FileRejected(400, 'the checksum of the part is required')
      if (Number(req.headers['content-length']) > MAX_PART_BYTES) throw new FileRejected(413, 'the part is larger than 16 MB')
    } catch (err) {
      return refuse(req, res, err.status || 400, err.message)
    }
    try {
      await docs.assertMayUpload(req.user, withUserClaims, req.params.id, file.kind, file.filename, file.type)
    } catch (err) {
      const r = refusalOf(err)
      if (r) return refuse(req, res, ...r)
      log('part not authorized', err)
      return refuse(req, res, 500, 'internal error')
    }

    let writer
    try {
      if (n === 0) {
        await storage.purge(mine(req.user), { before: Date.now() - ABANDONED_MS })
          .catch((err) => log('could not remove abandoned parts', err))
        const waiting = (await storage.list(mine(req.user))).reduce((a, o) => a + o.size, 0)
        if (waiting + file.size > MAX_WAITING_BYTES) {
          return refuse(req, res, 429, 'too many unfinished uploads; let them finish or cancel them, then try again')
        }
      }
      writer = await storage.partWriter(partName(file.prefix, n))
    } catch (err) {
      log('storage unavailable', err)
      return refuse(req, res, 503, 'document storage is unavailable; nothing was stored')
    }

    const hash = createHash('sha256')
    const first = n === 0 ? wholeFileCheck(file.type) : null
    let size = 0
    const checker = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length
        if (size > MAX_PART_BYTES) return cb(new FileRejected(413, 'the part is larger than 16 MB'))
        hash.update(chunk)
        try { if (first) first.feed(chunk) } catch (err) { return cb(err) }
        return cb(null, chunk)
      },
      // An error here stops the write before the object exists.
      flush(cb) {
        if (!size) return cb(new FileRejected(400, 'the part is empty'))
        if (hash.digest('hex') !== sha256) return cb(new FileRejected(400, 'the part was damaged on the way; send it again'))
        return cb()
      },
    })
    let aborted = false
    const onAbort = () => { if (!req.readableEnded) { aborted = true; checker.destroy(new Error('client aborted')) } }
    req.on('close', onAbort)
    req.on('error', onAbort)
    if (req.destroyed) onAbort()                           // gone while storage was opening
    else req.pipe(checker)
    try {
      await pipeline(checker, writer)
      return res.json({ part: n, size })
    } catch (err) {
      req.unpipe(checker)
      if (aborted) return undefined
      if (err instanceof FileRejected) return refuse(req, res, err.status, err.message)
      log('part write failed', err)
      return refuse(req, res, 502, 'the part could not be stored; send it again')
    } finally {
      req.off('close', onAbort)
      req.off('error', onAbort)
    }
  })

  router.post(`${path}/complete`, async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!storage) return res.status(503).json({ error: unavailable })
    let file
    try {
      file = describe(req)
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message })
    }
    const { kind, filename, type, size, prefix } = file
    const claim = `${prefix}claim`, done = `${prefix}done`
    const purge = (opts) => storage.purge(prefix, opts).catch((err) => log('could not remove parts', err))

    // The claim keeps two requests from finishing one upload at the same time. It
    // carries this request's own token, so nobody removes another's, and a claim
    // whose confirmation was lost is still recognized as ours.
    const token = randomUUID()
    const held = async () => (await storage.readMark(claim)) === token
    const take = async () => (await storage.mark(claim, token)) || held()
    const release = async () => {
      try { if (await held()) await storage.purge(claim) } catch (err) { log('could not release an upload', err) }
    }
    // Asked again because the answer was lost: the same document, not a second one.
    const alreadyFinished = async () => {
      const id = await storage.readMark(done)
      if (!id) return false
      const row = UUID.test(id) ? await withUserClaims(req.user, (c) => docs.getDocument(c, id)) : null
      if (row) res.json(toAppDocument(row))
      else res.status(409).json({ error: 'this upload was already finished' })
      return true
    }
    let parts
    try {
      if (await alreadyFinished()) return undefined
      if (!(await take())) {
        await storage.purge(claim, { before: Date.now() - STUCK_CLAIM_MS })
        if (!(await take())) return res.status(409).json({ error: 'this upload is being finished; wait a moment', finishing: true })
      }
      // The request that held the claim before may have finished in between.
      if (await alreadyFinished()) { await release(); return undefined }
      parts = await storage.list(`${prefix}part-`)
    } catch (err) {
      log('storage unavailable', err)
      await release()
      return res.status(503).json({ error: 'document storage is unavailable; try again' })
    }

    const total = parts.reduce((a, p) => a + p.size, 0)
    if (!parts.length || total !== size || parts.some((p, i) => p.name !== partName(prefix, i))) {
      await release()
      return res.status(409).json({ error: 'the upload is incomplete; send the file again' })
    }

    let up
    try {
      up = await withUserClaims(req.user, (c) => docs.beginUpload(c, req.params.id, kind, filename, type))
    } catch (err) {
      const r = refusalOf(err)
      if (!r) { log('begin failed', err); await release(); return res.status(500).json({ error: 'internal error' }) }
      await purge()
      return res.status(r[0]).json({ error: r[1] })
    }
    // The object goes only once the database says it is no document: when the
    // answer to finishUpload is lost, the document may exist. True if undone.
    const undo = async () => {
      try {
        await withUserClaims(req.user, (c) => docs.failUpload(c, up.id))
      } catch (err) {
        log(`could not mark ${up.id} failed`, err)
        return false
      }
      await storage.purge(up.objectName).catch((err) => log(`could not remove the object of ${up.id}`, err))
      return true
    }
    const stored = async (row) => {
      await storage.mark(done, up.id).catch((err) => log('could not note a finished upload', err))
      await purge({ keep: (name) => name === done })
      return res.status(201).json(toAppDocument(row))
    }
    try {
      await storage.compose(up.objectName, type, parts)
      const hash = createHash('sha256'), check = wholeFileCheck(type)
      let read = 0, rejected = null
      const object = await storage.reader(up.objectName)
      await pipeline(object.stream, new Writable({
        write(chunk, _enc, cb) {
          read += chunk.length
          hash.update(chunk)
          // Read on after a refusal: the library closes every Cloud Storage
          // connection of this process when a read is cut short.
          try { if (!rejected) check.feed(chunk) } catch (err) { rejected = err }
          return cb()
        },
      }))
      if (rejected) throw rejected
      check.finish()
      if (read !== size || object.size !== size) throw Object.assign(new Error('size mismatch'), { code: 'SIZE_MISMATCH' })
      if (!(await held())) {                               // DELETE took it back meanwhile
        await undo()
        return res.status(409).json({ error: 'this upload was cancelled' })
      }
      return await stored(await withUserClaims(req.user, (c) => docs.finishUpload(c, up.id, size, hash.digest('hex'), type)))
    } catch (err) {
      if (!(await undo())) {
        const row = await withUserClaims(req.user, (c) => docs.getDocument(c, up.id)).catch(() => null)
        if (row) return stored(row)
      }
      const r = refusalOf(err)
      if (r) { await purge(); return res.status(r[0]).json({ error: r[1] }) }
      log('assembling failed', err)
      await release()                                      // the parts stay: asking again is enough
      return res.status(502).json({ error: 'the document could not be stored; nothing was saved — try again' })
    }
  })

  router.delete(path, async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!UUID.test(req.params.uploadId)) return res.status(400).json({ error: 'invalid upload id' })
    if (!storage) return res.status(503).json({ error: unavailable })
    const prefix = prefixOf(req.user, req.params.uploadId)
    try {
      if (await storage.readMark(`${prefix}done`)) return res.status(409).json({ error: 'this file is already on the order', finished: true })
      return res.json({ removed: await storage.purge(prefix) })
    } catch (err) {
      log('could not cancel an upload', err)
      return res.status(503).json({ error: 'document storage is unavailable' })
    }
  })

  return router
}
