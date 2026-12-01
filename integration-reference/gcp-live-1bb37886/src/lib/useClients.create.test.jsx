// createClient (src/lib/useClients.js): Admin match-or-create through the API.
// Pins: refused without sending when the build does not offer it or the name is
// empty / too long; created and matched re-read the directory (so useClients()
// consumers list the client) and return the server's answer; ambiguous creates
// nothing and does not re-read; a refusal is the server's reason, never success.
// useClients() still returns an array.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ available: true, create: null, fetch: null }))
vi.mock('./backend', () => ({
  get isSupabaseConfigured() { return false },
  get backendName() { return 'gcp' },
  get clientCreationAvailable() { return h.available },
  createAdminClient: (...a) => h.create(...a),
  fetchClients: (...a) => h.fetch(...a),
}))

let m
beforeEach(async () => {
  vi.resetModules()
  h.available = true
  h.create = vi.fn(async () => ({ status: 'created', code: 'CL09', name: 'Acme Title' }))
  h.fetch = vi.fn(async () => [{ code: 'CL01', name: 'Alpha' }, { code: 'CL09', name: 'Acme Title' }])
  m = await import('./useClients')
})
const rendered = () => { let rows; const P = () => { rows = m.useClients(); return null }; renderToStaticMarkup(<P />); return rows }

describe('createClient', () => {
  it('created: sends the trimmed fields, re-reads the directory, returns the server\'s answer', async () => {
    const r = await m.createClient({ company: '  Acme Title ', contact: ' Ann ', email: '' })
    expect(r).toEqual({ status: 'created', code: 'CL09', name: 'Acme Title' })
    expect(h.create).toHaveBeenCalledWith('Acme Title', 'Ann', null)
    expect(h.fetch).toHaveBeenCalledTimes(1)
    const rows = rendered()
    expect(Array.isArray(rows)).toBe(true)
    expect(rows.map((c) => c.code)).toEqual(['CL01', 'CL09'])
  })

  it('matched: the existing client, directory re-read', async () => {
    h.create = vi.fn(async () => ({ status: 'matched', code: 'CL01', name: 'Alpha' }))
    expect(await m.createClient({ company: 'alpha' })).toEqual({ status: 'matched', code: 'CL01', name: 'Alpha' })
    expect(h.fetch).toHaveBeenCalledTimes(1)
  })

  it('ambiguous: nothing created, no re-read, the candidates returned', async () => {
    h.create = vi.fn(async () => ({ status: 'ambiguous', codes: ['CL02', 'CL05'] }))
    expect(await m.createClient({ company: 'Harbor' })).toEqual({ status: 'ambiguous', codes: ['CL02', 'CL05'] })
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('refused before sending: not offered by this build, empty or too-long name', async () => {
    h.available = false
    await expect(m.createClient({ company: 'Acme' })).rejects.toThrow(/not available here — nothing was saved/)
    h.available = true
    await expect(m.createClient({ company: '   ' })).rejects.toThrow(/required/)
    await expect(m.createClient({})).rejects.toThrow(/required/)
    await expect(m.createClient({ company: 'x'.repeat(m.COMPANY_MAX + 1) })).rejects.toThrow(/200 characters/)
    expect(h.create).not.toHaveBeenCalled(); expect(h.fetch).not.toHaveBeenCalled()
  })

  it('a refusal or an unexpected answer is an error, never success, and nothing is re-read', async () => {
    h.create = vi.fn(async () => { throw new Error('Company not created: only an admin can create a client.') })
    await expect(m.createClient({ company: 'Acme' })).rejects.toThrow('Company not created: only an admin can create a client.')
    h.create = vi.fn(async () => ({ ok: true }))
    await expect(m.createClient({ company: 'Acme' })).rejects.toThrow(/unexpected answer/)
    expect(h.fetch).not.toHaveBeenCalled()
  })
})
