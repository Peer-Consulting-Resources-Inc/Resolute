import React, { createContext, useContext, useState, useEffect } from 'react'
import { stopUploads } from '../lib/uploads'
import { dropLienDrafts } from '../lib/lienDrafts'
import { isAuthConfigured, authConfigError, backendName, getCurrentUser, signIn, signOut, onAuthChange, onPasswordRecovery, updatePassword as backendUpdatePassword } from '../lib/backend'
import { DEMO_USER } from '../data/demoData'

const AuthContext = createContext(null)

// Coerce anything (string, Error, Supabase error object, empty object) into a
// human-readable message. Guards against rendering `{}`/`[object Object]` in the
// login error box when an auth failure carries no usable message string.
export function toErrorMessage(err) {
  if (typeof err === 'string') {
    const s = err.trim()
    return s && s !== '{}' && s !== '[object Object]' ? s : 'Invalid email or password. Please try again.'
  }
  if (err && typeof err === 'object') {
    const m = typeof err.message === 'string' ? err.message.trim() : ''
    if (m && m !== '{}') return m
  }
  return 'Invalid email or password. Please try again.'
}

const MOCK_USERS = {
  'rajni@resolute.com':     { password: 'admin123',     role: 'admin',    name: 'Rajni',         avatar: 'RJ', superAdmin: true },
  'saravanan@resolute.com': { password: 'admin123',     role: 'admin',    name: 'Saravanan',     avatar: 'SV', superAdmin: true },
  'vivek@resolute.com':     { password: 'vivek123',     role: 'admin',    name: 'Vivek',         avatar: 'VK', superAdmin: true },
  'admin@resolute.com':     { password: 'admin123',     role: 'admin',    name: 'Alex Morrison', avatar: 'AM', superAdmin: false },
  'superadmin@resolute.com':{ password: 'admin123',     role: 'admin',    name: 'Super Admin',   avatar: 'SA', superAdmin: true },
  // Post-D3 (ADR 0001) the stage login roles are retired; these former stage
  // staff are now production `user`s (mirrors seed.sql + the D3 migration).
  // Emails are kept so existing mock-mode logins still resolve.
  'screener@resolute.com':  { password: 'screener123',  role: 'user',     name: 'Sam Carter',    avatar: 'SC' },
  'examiner@resolute.com':  { password: 'examiner123',  role: 'user',     name: 'Jordan Lee',    avatar: 'JL' },
  'typer@resolute.com':     { password: 'typer123',     role: 'user',     name: 'Priya Nair',    avatar: 'PN' },
  'delivery@resolute.com':  { password: 'delivery123',  role: 'user',     name: 'Morgan Davis',  avatar: 'MD' },
  'client@resolute.com':    { password: 'client123',    role: 'client',   name: 'Taylor Brooks', avatar: 'TB', clientCode: 'CL01' },
  'operator@resolute.com':  { password: 'operator123',  role: 'user',     name: 'Jordan Blake',   avatar: 'JB' },
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  // Whether the stored session has been checked yet. Restoring it is async, so
  // on a cold load `user` is null for the first render — and a route guard that
  // reads null as "signed out" redirects before the session arrives. That is why
  // a refresh, a bookmark, or the "Approve and assign →" deep link in every
  // notification email landed on the login page instead of the order. Guards
  // must wait for this, not for `user`.
  // Mock mode has nothing to restore, so it starts ready.
  const [ready, setReady] = useState(!isAuthConfigured)
  // True after an invite / password-reset link is opened: the app must show a
  // "set your password" screen before the account is usable.
  const [recovery, setRecovery] = useState(false)
  // Why a stored session could not be restored (e.g. the API is unreachable),
  // shown on the sign-in page; null when there is nothing to say.
  const [sessionNotice, setSessionNotice] = useState(null)

  // With a configured backend: restore the session on load and track auth changes.
  useEffect(() => {
    if (!isAuthConfigured) return
    let unsub = () => {}
    // Only restore a session that has a resolved role; never auto-land on client.
    getCurrentUser()
      .then(u => setUser(u && u.role ? u : null))
      .catch(err => { setUser(null); if (err && err.code === 'api_unavailable') setSessionNotice(err.message) })
      .finally(() => setReady(true))
    unsub = onAuthChange(u => { setUser(u && u.role ? u : null); setReady(true) })
    const unsubRecovery = onPasswordRecovery(() => { setRecovery(true); setReady(true) })
    return () => { unsub(); unsubRecovery() }
  }, [])

  // Set the account's password from the recovery screen, then clear recovery so
  // the app routes the (now signed-in) user to their dashboard.
  const setPassword = async (pw) => {
    const r = await backendUpdatePassword(pw)
    if (!r.success) return r
    const u = await getCurrentUser()
    setUser(u && u.role ? u : null)
    // Only leave the recovery screen once the account has a resolved role. A
    // role-less profile (e.g. a mis-provisioned account) would otherwise land on
    // /login with no explanation; keeping recovery up lets SetPassword say why.
    if (u && u.role) setRecovery(false)
    return { ...r, role: u?.role ?? null }
  }

  const login = async (email, password) => {
    // GCP mode never falls back to the demo accounts: an unconfigured GCP build
    // refuses sign-in and says what is missing.
    if (backendName === 'gcp' && !isAuthConfigured) return { success: false, error: authConfigError }
    if (isAuthConfigured) {
      setSessionNotice(null)
      let res
      try {
        res = await signIn(email, password)
      } catch (err) {
        return { success: false, error: toErrorMessage(err) }
      }
      if (res.success && !res.user?.role) {
        await signOut()
        return { success: false, error: backendName === 'gcp'
          ? 'This account has no role assigned. Ask an administrator to check it.'
          : 'This account has no role assigned. In Supabase, set profiles.role for this user (see SUPABASE.md).' }
      }
      if (res.success) setUser(res.user)
      return { ...res, error: res.success ? undefined : toErrorMessage(res.error) }
    }
    const found = MOCK_USERS[email.toLowerCase()]
    if (found && found.password === password) {
      setUser({ email: email.toLowerCase(), role: found.role, name: found.name, avatar: found.avatar, superAdmin: !!found.superAdmin, clientCode: found.clientCode || null })
      return { success: true, role: found.role }
    }
    return { success: false, error: 'Invalid credentials' }
  }

  // Guest demo: an ephemeral client session that NEVER touches the backend
  // (no signIn, no Supabase session), so it can't reach real data and resets on
  // refresh. The demo client view reads its own fixture (see demoData.js).
  const loginAsDemo = () => setUser({ ...DEMO_USER })

  // Nothing of one person's is sent under another's sign-in.
  useEffect(() => stopUploads, [user?.id])

  const logout = async () => {
    if (user) dropLienDrafts(user.id || user.email)
    if (isAuthConfigured && !user?.demo) await signOut()
    setUser(null)
  }

  return (
    <AuthContext.Provider value={{ user, ready, recovery, sessionNotice, setPassword, login, loginAsDemo, logout }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
