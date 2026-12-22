// Admin's Place Order: the "+ New client…" option. Pins: offered only when the
// build enables client creation; what happens after the server answers --
// created selects the new client, matched selects the existing one and says so,
// ambiguous lists the candidates and selects nothing, anything else is an error.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ available: true }))
vi.mock('../../lib/backend', () => ({
  get clientCreationAvailable() { return h.available },
  get isSupabaseConfigured() { return false },
  get backendName() { return 'gcp' },
  createAdminClient: async () => ({ status: 'created', code: 'CL09', name: 'X' }),
  fetchClients: async () => [],
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../../context/OrderContext', () => ({ useOrders: () => ({ createOrder: vi.fn() }) }))
vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'a', role: 'admin', name: 'Ada' } }) }))
vi.mock('../../lib/useContacts', () => ({ useContacts: () => ({ contacts: [], save: vi.fn() }) }))

const CLIENTS = [{ code: 'CL02', name: 'Harbor Title' }, { code: 'CL05', name: null }]
let mod
beforeEach(async () => {
  vi.resetModules()
  h.available = true
  vi.doMock('../../lib/useClients', async (importOriginal) => ({ ...(await importOriginal()), useClients: () => CLIENTS }))
  mod = await import('./AdminPlaceOrder')
})
const page = () => renderToStaticMarkup(<mod.default />)

describe('"+ New client…" in the Client list', () => {
  it('is offered when the build enables client creation, after the existing clients', () => {
    const out = page()
    expect(out).toContain(`<option value="${mod.NEW_CLIENT}">+ New client…</option>`)
    expect(out.indexOf('Harbor Title (CL02)')).toBeLessThan(out.indexOf('+ New client…'))
  })

  it('has the optional Seller, Buyer and Parcel No. fields', () => {
    const out = page()
    for (const label of ['Seller', 'Buyer', 'Parcel No.']) expect(out).toContain(`aria-label="${label}"`)
  })

  it('is not offered otherwise', () => {
    h.available = false
    expect(page()).not.toContain('New client')
  })
})

describe('clientCreationOutcome', () => {
  const clientCreationOutcome = (...a) => mod.clientCreationOutcome(...a)

  it('created: select the new client', () => {
    const o = clientCreationOutcome({ status: 'created', code: 'CL09', name: 'Acme Title' }, CLIENTS, 'Acme Title')
    expect(o).toMatchObject({ select: 'CL09', tone: 'ok' }); expect(o.text).toContain('Created Acme Title (CL09)')
  })

  it('matched: select the existing client and say so', () => {
    const o = clientCreationOutcome({ status: 'matched', code: 'CL02', name: 'Harbor Title' }, CLIENTS, 'harbor title')
    expect(o).toMatchObject({ select: 'CL02', tone: 'info' })
    expect(o.text).toMatch(/Harbor Title \(CL02\) already exists — selected the existing client\. Nothing new was created\./)
  })

  it('ambiguous: list the candidates (name where visible, else the code) and select nothing', () => {
    const o = clientCreationOutcome({ status: 'ambiguous', codes: ['CL02', 'CL05'] }, CLIENTS, 'Harbor')
    expect(o.select).toBeNull(); expect(o.tone).toBe('warn'); expect(o.codes).toEqual(['CL02', 'CL05'])
    expect(o.text).toContain('Several existing clients match “Harbor”: Harbor Title (CL02), CL05.')
    expect(o.text).toContain('Nothing was created')
  })

  it('anything else is an error that selects nothing', () => {
    for (const r of [null, {}, { status: 'created' }, { status: 'ambiguous' }, { status: 'weird', code: 'CL1' }]) {
      expect(clientCreationOutcome(r, CLIENTS, 'X')).toMatchObject({ select: null, tone: 'error' })
    }
  })
})
