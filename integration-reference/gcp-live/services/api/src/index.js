// Cloud Run entrypoint: check the configuration and what it points at, then
// listen on $PORT (8080). Any problem is logged in one line and the process
// exits non-zero before listening, so Cloud Run never routes traffic to a
// misconfigured revision (the previous one keeps serving).
const fail = (err) => {
  console.error(`[api] not starting: ${(err && err.message) || err}`)
  process.exit(1)
}

try {
  const { config, describeConfig } = await import('./config.js')   // throws on a missing or unsafe setting
  const { createServer } = await import('./server.js')
  const { checkDatabase, closePool } = await import('./db.js')
  const { getFirebaseAuth } = await import('./auth.js')
  const { gcsStorage } = await import('./storage.js')
  const { preflight } = await import('./preflight.js')

  console.log(`[api] configuration: ${describeConfig(config)}`)
  const storage = config.documentsBucket ? gcsStorage(config.documentsBucket) : null
  await preflight({ checkDatabase: () => checkDatabase(), storage, initFirebase: () => getFirebaseAuth() })

  const server = createServer({ storage }).listen(config.port, () => {
    console.log(`[api] listening on :${config.port}`)
  })
  // Cloud Run sends SIGTERM before stopping an instance: finish what is in
  // flight, then close the pool.
  process.once('SIGTERM', () => {
    server.close(() => { closePool().catch(() => {}).finally(() => process.exit(0)) })
  })
} catch (err) {
  fail(err)
}
