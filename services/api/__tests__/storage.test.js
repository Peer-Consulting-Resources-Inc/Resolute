// The private Cloud Storage adapter (services/api/src/storage.js, reference
// 84eda073) against a stand-in client passed through its `load` hook -- no
// @google-cloud/storage, no bucket, no credentials. Pins what keeps documents
// private: Application Default Credentials only (no key material), objects
// written once as non-cached attachments and never made public, a missing
// object told apart from an outage, and error text that never names the bucket.
import { describe, it, expect, vi } from 'vitest'
import { gcsStorage, StorageMissing } from '../src/storage.js'

const BUCKET = 'resolute-test-documents-bucket'
function fakeClient({ metaErr, size = 42, filesErr } = {}) {
  const calls = { storageArgs: [], buckets: [], files: [], write: [], meta: 0, read: 0, del: [], getFiles: [], madePublic: 0 }
  const file = (name) => {
    calls.files.push(name)
    return {
      createWriteStream: (opts) => { calls.write.push(opts); return { kind: 'writer', name } },
      getMetadata: async () => { calls.meta++; if (metaErr) throw metaErr; return [{ size: String(size) }] },
      createReadStream: () => { calls.read++; return { kind: 'reader', name } },
      delete: async (opts) => { calls.del.push(opts) },
      makePublic: async () => { calls.madePublic++ },
    }
  }
  class Storage {
    constructor(...args) { calls.storageArgs.push(args) }
    bucket(name) { calls.buckets.push(name); return { file, getFiles: async (opts) => { calls.getFiles.push(opts); if (filesErr) throw filesErr } } }
  }
  return { calls, load: vi.fn(async () => ({ Storage })) }
}

describe('gcsStorage', () => {
  it('requires a bucket and loads the client lazily, once, with Application Default Credentials', async () => {
    expect(() => gcsStorage('')).toThrow('a bucket name is required')
    const { calls, load } = fakeClient()
    const s = gcsStorage(BUCKET, load)
    expect(load).not.toHaveBeenCalled()
    await s.remove('orders/RTS-1/a'); await s.remove('orders/RTS-1/b')
    expect(load).toHaveBeenCalledTimes(1)
    expect(calls.storageArgs).toEqual([[]])          // new Storage() -- no key file, no credentials object
    expect(calls.buckets).toEqual([BUCKET])
  })
  it('retries loading after a failure instead of caching it', async () => {
    const { load } = fakeClient()
    const real = await load()
    load.mockReset()
    load.mockRejectedValueOnce(new Error('load failed')).mockResolvedValue(real)
    const s = gcsStorage(BUCKET, load)
    await expect(s.remove('x')).rejects.toThrow('load failed')
    await expect(s.remove('x')).resolves.toBeUndefined()
    expect(load).toHaveBeenCalledTimes(2)
  })
  it('writes a NEW object once, as a non-cached attachment, never public', async () => {
    const { calls, load } = fakeClient()
    const w = await gcsStorage(BUCKET, load).writer('orders/RTS-1/doc', 'application/pdf')
    expect(w).toEqual({ kind: 'writer', name: 'orders/RTS-1/doc' })
    expect(calls.write).toEqual([{
      resumable: false,
      contentType: 'application/pdf',
      metadata: { contentType: 'application/pdf', contentDisposition: 'attachment', cacheControl: 'private, no-store' },
      preconditionOpts: { ifGenerationMatch: 0 },
    }])
    expect(calls.madePublic).toBe(0)
  })
  it('reads an object\'s size and stream; a missing object is StorageMissing, an outage is not', async () => {
    const ok = fakeClient({ size: 1234 })
    expect(await gcsStorage(BUCKET, ok.load).reader('orders/RTS-1/doc')).toEqual({ size: 1234, stream: { kind: 'reader', name: 'orders/RTS-1/doc' } })
    const missing = fakeClient({ metaErr: Object.assign(new Error('No such object'), { code: 404 }) })
    await expect(gcsStorage(BUCKET, missing.load).reader('x')).rejects.toBeInstanceOf(StorageMissing)
    expect(missing.calls.read).toBe(0)
    const outage = fakeClient({ metaErr: Object.assign(new Error('backend error'), { code: 503 }) })
    const err = await gcsStorage(BUCKET, outage.load).reader('x').catch((e) => e)
    expect(err).not.toBeInstanceOf(StorageMissing)
    expect(err.code).toBe(503)
  })
  it('removes idempotently', async () => {
    const { calls, load } = fakeClient()
    await gcsStorage(BUCKET, load).remove('orders/RTS-1/doc')
    expect(calls.files).toEqual(['orders/RTS-1/doc'])
    expect(calls.del).toEqual([{ ignoreNotFound: true }])
  })
  it('probes with one object listing; its errors never name the bucket', async () => {
    const ok = fakeClient()
    await expect(gcsStorage(BUCKET, ok.load).probe()).resolves.toBeUndefined()
    expect(ok.calls.getFiles).toEqual([{ maxResults: 1, autoPaginate: false }])
    for (const [code, msg] of [[404, 'does not exist'], [403, 'may not use'], [401, 'may not use'], ['ECONNRESET', 'could not be reached (ECONNRESET)']]) {
      const f = fakeClient({ filesErr: Object.assign(new Error(`gs://${BUCKET}: denied`), { code }) })
      const err = await gcsStorage(BUCKET, f.load).probe().catch((e) => e)
      expect(err.message).toContain(msg)
      expect(err.message).not.toContain(BUCKET)
    }
  })
})
