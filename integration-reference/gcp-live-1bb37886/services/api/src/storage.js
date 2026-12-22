// Private Cloud Storage for order documents (gcp/terraform storage.tf: uniform
// access, public access prevention). The API is the only reader and writer:
// objects are never made public and no URL to one is ever handed out --
// downloads stream through the API after the database has authorized them, so
// the bucket's name never reaches a browser. Credentials are Application
// Default Credentials (the Cloud Run service account); none are configured or
// read here. The client library is loaded on first use; a test passes its own
// stand-in through `load` (the only substitution point -- there is no in-process
// fallback store, and an unconfigured bucket means document routes answer 503).

export class StorageMissing extends Error {}

// How every document object is stored: an attachment that is never cached.
const asDocument = (contentType) => ({ contentType, contentDisposition: 'attachment', cacheControl: 'private, no-store' })

export function gcsStorage(bucketName, load = () => import('@google-cloud/storage')) {
  if (!bucketName) throw new Error('gcsStorage: a bucket name is required')
  let bucketPromise = null
  const bucket = () => {
    bucketPromise ??= load()
      // Every call below may be repeated safely, so the library may retry them all.
      // Its default switches retries off for this whole process the first time
      // several deletes without a precondition run side by side (purge).
      .then(({ Storage, IdempotencyStrategy }) => new Storage({ retryOptions: { idempotencyStrategy: IdempotencyStrategy?.RetryAlways } }).bucket(bucketName))
      .catch((err) => { bucketPromise = null; throw err })
    return bucketPromise
  }
  return {
    // A write stream for a NEW object: never overwrites (ifGenerationMatch 0),
    // one request (no resumable session left behind), integrity-checked by the
    // library, and stored as an attachment that is never cached.
    async writer(name, contentType) {
      return (await bucket()).file(name).createWriteStream({
        resumable: false,
        contentType,
        metadata: asDocument(contentType),
        preconditionOpts: { ifGenerationMatch: 0 },
      })
    },
    // { size, stream } for an existing object; StorageMissing if there is none.
    async reader(name) {
      const file = (await bucket()).file(name)
      let meta
      try {
        [meta] = await file.getMetadata()
      } catch (err) {
        if (err && Number(err.code) === 404) throw new StorageMissing('object not found')
        throw err
      }
      return { size: Number(meta.size), stream: file.createReadStream() }
    },
    async remove(name) {
      await (await bucket()).file(name).delete({ ignoreNotFound: true })
    },

    // ── Uploads in parts (routes/documentParts.js) ─────────────────────────────
    // One part. A part sent again replaces the first copy.
    async partWriter(name) {
      return (await bucket()).file(name).createWriteStream({ resumable: false, contentType: 'application/octet-stream' })
    },
    // The live objects under a prefix, by name.
    async list(prefix) {
      const [files] = await (await bucket()).getFiles({ prefix })
      return files
        .map((f) => ({ name: f.name, size: Number(f.metadata.size), generation: String(f.metadata.generation), created: Date.parse(f.metadata.timeCreated) }))
        .sort((a, b) => (a.name < b.name ? -1 : 1))
    },
    // Join exactly these generations, in order, into a NEW document object. The
    // library's own combine() would drop the attachment and cache settings. The
    // name is new to the database, so "already there" is this call's own doing:
    // its answer was lost and the library asked again. The caller reads it back.
    async compose(name, contentType, parts) {
      const file = (await bucket()).file(name)
      await new Promise((resolve, reject) => {
        file.request({
          method: 'POST', uri: '/compose', qs: { ifGenerationMatch: 0 },
          json: { destination: asDocument(contentType), sourceObjects: parts.map((p) => ({ name: p.name, generation: p.generation })) },
        }, (err) => (err && Number(err.code) !== 412 ? reject(err) : resolve()))
      })
    },
    // Remove what is under a prefix for good: every version, each by its
    // generation (the bucket is versioned, so a plain delete keeps a copy).
    // `keep` spares names; `before` spares what was created since.
    async purge(prefix, { keep = () => false, before = Infinity } = {}) {
      const b = await bucket()
      const [files] = await b.getFiles({ prefix, versions: true })
      const gone = files.filter((f) => !keep(f.name) && !(Date.parse(f.metadata.timeCreated) >= before))
      await Promise.all(gone.map((f) => b.file(f.name, { generation: f.metadata.generation }).delete({ ignoreNotFound: true })))
      return gone.length
    },
    // A small marker object: true if created, false if it was already there.
    async mark(name, text) {
      try {
        await (await bucket()).file(name).save(text, { resumable: false, contentType: 'text/plain', preconditionOpts: { ifGenerationMatch: 0 } })
        return true
      } catch (err) {
        if (err && Number(err.code) === 412) return false
        throw err
      }
    },
    async readMark(name) {
      try {
        return (await (await bucket()).file(name).download())[0].toString('utf8')
      } catch (err) {
        if (err && Number(err.code) === 404) return null
        throw err
      }
    },
    // Start-up check (index.js): the bucket exists and these credentials may
    // list it -- one object at most, with the permission the API already
    // needs (objectAdmin has no storage.buckets.get, so not bucket.exists()).
    async probe() {
      try {
        await (await bucket()).getFiles({ maxResults: 1, autoPaginate: false })
      } catch (err) {
        const code = Number(err && err.code)
        if (code === 404) throw new Error('the documents bucket does not exist')
        if (code === 401 || code === 403) throw new Error('the service account may not use the documents bucket')
        throw new Error(`the documents bucket could not be reached (${(err && err.code) || 'unknown'})`)
      }
    },
  }
}
