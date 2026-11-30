// Cloud Run entrypoint: build the app and listen on $PORT (8080). Documents use
// the private bucket named by DOCUMENTS_BUCKET (storage.js, Application Default
// Credentials); without one, the document routes answer 503.
import { createServer } from './server.js'
import { config } from './config.js'
import { gcsStorage } from './storage.js'

const storage = config.documentsBucket ? gcsStorage(config.documentsBucket) : null

createServer({ storage }).listen(config.port, () => {
  console.log(`[api] listening on :${config.port}; documents bucket ${config.documentsBucket ? 'configured' : '(none: document routes answer 503)'}`)
})
