// The backend seam's fee and client-creation names (src/lib/backend.js): both
// providers define every one, so neither re-exports undefined; the Supabase
// provider offers neither capability and refuses the calls.
import { describe, it, expect, vi } from 'vitest'

vi.mock('../lib/supabase', () => ({ supabase: null, isSupabaseConfigured: false }))

const NAMES = ['feesAvailable', 'raiseOrderCharge', 'resolveOrderCharge', 'clientCreationAvailable', 'createAdminClient']

describe('backend contract: fees + client creation', () => {
  it('both providers define every name', async () => {
    const supabase = await import('./backends/supabase')
    const gcp = await import('./backends/gcp')
    for (const n of NAMES) {
      expect(supabase[n], `supabase.${n}`).not.toBeUndefined()
      expect(gcp[n], `gcp.${n}`).not.toBeUndefined()
    }
  })

  it('the seam re-exports them (default build: the Supabase provider, both off)', async () => {
    const backend = await import('./backend')
    for (const n of NAMES) expect(backend[n], `backend.${n}`).not.toBeUndefined()
    expect([backend.feesAvailable, backend.clientCreationAvailable]).toEqual([false, false])
  })

  it('Supabase: the calls refuse', async () => {
    const s = await import('./backends/supabase')
    await expect(s.raiseOrderCharge('RTS-1', { label: 'x', amount: 5 })).rejects.toThrow(/not available on this backend/)
    await expect(s.resolveOrderCharge('RTS-1', 'chg_1', 'approved')).rejects.toThrow(/not available on this backend/)
    await expect(s.createAdminClient('Acme')).rejects.toThrow(/not available on this backend/)
  })
})
