import { useState, useEffect, useCallback } from 'react'
import { isSupabaseConfigured, backendName, fetchClientProfile, saveClientProfile } from './backend'

// The client-editable company profile (address / phone / website / logo), one
// row per company — the editable half of Company Settings (#13). Mock mode keeps
// it in an in-memory store so edits persist for the session.
// GCP mode: always the API, saved on the version read (`updatedAt`); a profile
// that could not be loaded is an error, never an empty form to save over it.
const EMPTY = { address: '', city: '', state: '', zip: '', phone: '', website: '', logoUrl: '' }
const mockStore = new Map()   // clientCode -> profile
const GCP = backendName === 'gcp'

export function useClientProfile(clientCode) {
  const [profile, setProfile] = useState(EMPTY)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [loaded, setLoaded] = useState(!GCP)

  const load = useCallback(async () => {
    if (!clientCode) { setProfile(EMPTY); return }
    if (!isSupabaseConfigured && !GCP) { setProfile(mockStore.get(clientCode) || EMPTY); return }
    setLoading(true)
    try {
      const row = await fetchClientProfile(clientCode)
      setProfile(row || EMPTY); setError(null); setLoaded(true)
    } catch (e) {
      setError(e.message); setLoaded(false)
    } finally { setLoading(false) }
  }, [clientCode])

  useEffect(() => { load() }, [load])

  const save = useCallback(async (next, updatedBy) => {
    if (!clientCode) return { ok: false }
    const p = { ...EMPTY, ...next }
    if (!isSupabaseConfigured && !GCP) { mockStore.set(clientCode, p); setProfile(p); return { ok: true } }
    if (GCP && !loaded) return { ok: false, error: 'The company profile has not been loaded, so it cannot be saved yet.' }
    const r = await saveClientProfile(clientCode, { ...p, updatedAt: profile.updatedAt || null, updatedBy })
    if (r && r.ok) { setProfile(r.profile || p); return { ok: true } }
    if (r?.stale && r.profile) setProfile(r.profile)
    return { ok: false, error: r?.error }
  }, [clientCode, loaded, profile.updatedAt])

  return { profile, loading, error, save }
}
