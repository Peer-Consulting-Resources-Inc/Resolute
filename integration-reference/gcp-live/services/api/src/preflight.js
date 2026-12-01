// Start-up checks, run by index.js before the service listens. On Cloud Run a
// revision whose container exits before listening never receives traffic, so a
// misconfigured deploy fails here -- with the reason in the log -- while the
// previous revision keeps serving. Each check is bounded in time; the reasons
// name what is wrong, never a credential.
//   * the database: the login works, is not privileged, and the bootstrap ran
//   * the documents bucket, when one is configured: it exists and is usable
//   * Firebase Admin: initialised for the configured project (no network call)
const within = (ms, what, p) => Promise.race([
  p,
  new Promise((_, reject) => { setTimeout(() => reject(new Error(`${what}: no answer within ${ms / 1000}s`)), ms).unref() }),
])

export async function preflight({ checkDatabase, storage, initFirebase, timeoutMs = 20000 }) {
  const failures = []
  const run = async (what, fn) => {
    try { await within(timeoutMs, what, fn()) } catch (err) { failures.push(`${what}: ${(err && err.message) || err}`) }
  }
  await run('database', checkDatabase)
  if (storage) await run('documents bucket', () => storage.probe())
  await run('Firebase Admin', initFirebase)
  if (failures.length) throw new Error(failures.join('; '))
}
