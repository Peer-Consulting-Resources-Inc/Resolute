// DOCUMENTS_BUCKET in services/api/src/config.js (the reference config.js rule,
// ddc34f17): unset means no bucket -- the document routes then answer 503 --,
// a valid name is used as given (trimmed), and an invalid one stops the
// process at start-up rather than being guessed at or ignored.
import { describe, it, expect, vi, afterEach } from 'vitest'

const saved = { ...process.env }
async function load(env) {
  vi.resetModules()
  process.env = { ...saved, DB_USER: 'test', DB_PASSWORD: 'test', DB_NAME: 'test', ...env }
  if (env.DOCUMENTS_BUCKET === undefined) delete process.env.DOCUMENTS_BUCKET
  return (await import('../src/config.js')).config
}
afterEach(() => { process.env = { ...saved } })

describe('config.documentsBucket', () => {
  it('is null when unset or blank', async () => {
    expect((await load({})).documentsBucket).toBe(null)
    expect((await load({ DOCUMENTS_BUCKET: '   ' })).documentsBucket).toBe(null)
  })
  it('takes a valid bucket name, trimmed', async () => {
    expect((await load({ DOCUMENTS_BUCKET: ' resolute-portal-documents ' })).documentsBucket).toBe('resolute-portal-documents')
    expect((await load({ DOCUMENTS_BUCKET: 'a1.b_c-d' })).documentsBucket).toBe('a1.b_c-d')
  })
  it('refuses an invalid name at start-up (no URL, path, upper case or gs:// prefix)', async () => {
    for (const bad of ['gs://resolute-docs', 'https://storage.googleapis.com/x', 'Resolute-Docs', 'docs/path', '-docs', 'ab']) {
      await expect(load({ DOCUMENTS_BUCKET: bad })).rejects.toThrow('DOCUMENTS_BUCKET is not a valid bucket name')
    }
  })
})
