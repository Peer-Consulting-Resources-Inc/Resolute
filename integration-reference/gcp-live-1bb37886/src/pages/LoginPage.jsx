import React, { useState } from 'react'
import { useNavigate, useLocation, Link } from 'react-router-dom'
import { motion, AnimatePresence } from 'framer-motion'
import { useAuth, toErrorMessage } from '../context/AuthContext'
import { backendName, authConfigError, passwordResetAvailable, requestPasswordReset } from '../lib/backend'
import {
  ShieldCheck, Users,
  Eye, EyeOff, ArrowRight, CheckCircle2, AlertCircle
} from 'lucide-react'

// Dev/staging quick-login tiles — labelled by ROLE, never by person. Each pre-
// fills a generic account (no personal names, no emails like rajni@). "Admin" and
// "Super admin" both sign in as role `admin`; the super_admin flag on the account
// is what actually separates them (client details, payouts, billing) — the tile
// is only a prefill convenience.
const ROLES = [
  { key: 'admin', label: 'Admin',       icon: ShieldCheck, color: '#2441E5', desc: 'Operations · client codes only',             demo: 'admin@resolute.com',      pass: 'admin123' },
  { key: 'super', label: 'Super admin', icon: ShieldCheck, color: '#2441E5', desc: 'Full access · client details, payouts, billing', demo: 'superadmin@resolute.com', pass: 'admin123' },
  // Post-D3 (ADR 0001) the four stage login roles are retired: production staff
  // sign in as one `user` and work an order through every stage.
  { key: 'user',  label: 'Production',  icon: Users,       color: '#2441E5', desc: 'Standard desk · all stages, admin approved',  demo: 'operator@resolute.com',   pass: 'operator123' },
  // Client is intentionally excluded — clients sign in at /login (their own entry).
]

// The role picker + credential pre-fill are a LOCAL-DEV convenience only.
// Production builds must never advertise accounts or passwords, so they render
// a plain email/password sign-in instead. `import.meta.env.DEV` is true under
// `vite` (dev server) and false under `vite build`; set VITE_SHOW_DEMO_CREDS=true
// to force the demo picker on in a non-dev build (e.g. an internal staging URL).
const SHOW_DEMO = import.meta.env.DEV || import.meta.env.VITE_SHOW_DEMO_CREDS === 'true'
// GCP mode signs in against Firebase only: the demo accounts do not exist there,
// so their credentials are never offered.
const IS_GCP = backendName === 'gcp'

// `variant` splits the entry surfaces: 'client' (external, /login) never shows
// the role picker or any account hints; 'staff' (internal, /staff) keeps the
// role convenience — but only in dev/staging via SHOW_DEMO. Both post to the
// same auth backend; the split is UX + not advertising internal roles to clients.
export default function LoginPage({ variant = 'client' }) {
  const navigate = useNavigate()
  const location = useLocation()
  const { login, loginAsDemo, sessionNotice } = useAuth()

  // Where to land after signing in. ProtectedRoute stashes the page the user
  // was trying to reach (a notification's deep link, typically); honour it only
  // when it belongs to the role that just signed in, otherwise ProtectedRoute
  // would immediately bounce them and the redirect would be a wasted hop.
  const destinationFor = (role) => {
    const from = location.state?.from
    return (typeof from === 'string' && from.startsWith(`/${role}/`)) ? from : `/${role}`
  }
  const isStaff = variant === 'staff'
  const showPicker = isStaff && SHOW_DEMO && !IS_GCP
  const [selectedRole, setSelectedRole] = useState(null)
  const [email, setEmail]     = useState('')
  const [password, setPassword] = useState('')
  const [showPass, setShowPass]  = useState(false)
  const [error, setError]        = useState('')
  const [loading, setLoading]    = useState(false)
  // GCP: "set or reset your password" -- Firebase emails the link itself.
  const [resetOpen, setResetOpen] = useState(false)
  const [resetMsg, setResetMsg]   = useState('')
  const [resetBusy, setResetBusy] = useState(false)
  const sendReset = async () => {
    setResetBusy(true); setResetMsg('')
    try {
      const r = await requestPasswordReset(email)
      setResetMsg(r.success
        ? `If an account exists for ${email.trim()}, Firebase will email a link to set a new password. You can sign in once your account is active.`
        : toErrorMessage(r.error))
    } finally { setResetBusy(false) }
  }

  const handleRoleSelect = (role) => {
    setSelectedRole(role)
    setEmail(role.demo)
    setPassword(role.pass)
    setError('')
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setLoading(true)
    setError('')
    try {
      await new Promise(r => setTimeout(r, 250))
      const result = await login(email, password)
      if (result?.success) navigate(destinationFor(result.role), { replace: true })
      else setError(toErrorMessage(result?.error))
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex overflow-hidden relative" style={{ background: '#F3F5F8' }}>
      {/* Ambient blobs */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div className="absolute -top-48 -left-48 w-96 h-96 rounded-full blur-3xl animate-pulse-slow"
          style={{ background: 'rgba(36,65,229,0.22)' }} />
        <div className="absolute -bottom-48 -right-48 w-96 h-96 rounded-full blur-3xl animate-pulse-slow"
          style={{ background: 'rgba(36,65,229,0.15)', animationDelay: '2s' }} />
        <div className="absolute top-1/3 right-1/4 w-64 h-64 rounded-full blur-3xl"
          style={{ background: 'rgba(196,164,78,0.08)' }} />
        {/* Subtle grid */}
        <div className="absolute inset-0" style={{
          backgroundImage:
            'linear-gradient(rgba(36,65,229,0.04) 1px, transparent 1px),' +
            'linear-gradient(90deg, rgba(36,65,229,0.04) 1px, transparent 1px)',
          backgroundSize: '64px 64px',
        }} />
      </div>

      {/* ── Left hero panel ── */}
      <div className="hidden lg:flex flex-col justify-between w-1/2 p-16 relative z-10">
        <div>
          {/* Logo — official vertical brand lockup */}
          <div className="mb-14">
            <img src="/logo-vertical.png" alt="Resolute Title Services"
              style={{ height: 140, width: 'auto' }} />
          </div>

          <h1 className="text-5xl font-bold leading-tight mb-6">
            <span style={{ color: '#12284C' }}>Human-Verified</span><br />
            <span className="gradient-text">Title Intelligence</span>
          </h1>
          <p className="text-lg leading-relaxed max-w-md" style={{ color: '#3D5171' }}>
            Your unified portal for managing title searches across all 50 states
            with real-time tracking and instant delivery.
          </p>

          <div className="mt-10 space-y-4">
            {['50-State Coverage', '3,140+ Counties', '98.4% On-Time Delivery', 'Real-Time Tracking'].map(f => (
              <div key={f} className="flex items-center gap-3">
                <CheckCircle2 className="w-4 h-4 flex-shrink-0" style={{ color: '#2441E5' }} />
                <span className="text-sm font-medium" style={{ color: '#3D5171' }}>{f}</span>
              </div>
            ))}
          </div>
        </div>

        <p className="text-sm" style={{ color: 'rgba(18,40,76,0.18)' }}>
          © 2026 Resolute Title Services. All rights reserved.
        </p>
      </div>

      {/* ── Right sign-in panel ── */}
      <div className="flex-1 flex items-center justify-center p-6 relative z-10">
        <div className="w-full max-w-md">
          {/* Mobile logo — official horizontal brand lockup */}
          <div className="mb-8 lg:hidden">
            <img src="/logo-horizontal.png" alt="Resolute Title Services"
              style={{ height: 38, width: 'auto', maxWidth: '100%' }} />
          </div>

          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
            className="glass-card p-8">
            <h2 className="text-2xl font-bold mb-1" style={{ color: '#12284C' }}>{isStaff ? 'Staff sign in' : 'Sign in'}</h2>
            <p className="text-sm mb-8" style={{ color: '#5C6E8C' }}>{showPicker ? 'Select your role to continue' : isStaff ? 'Internal team access' : 'Sign in to your account'}</p>

            {showPicker && (<>
            {/* Role grid */}
            <div className="grid grid-cols-3 gap-2 mb-8">
              {ROLES.map(role => {
                const Icon   = role.icon
                const active = selectedRole?.key === role.key
                return (
                  <motion.button key={role.key}
                    whileHover={{ scale: 1.06 }} whileTap={{ scale: 0.96 }}
                    onClick={() => handleRoleSelect(role)}
                    className="flex flex-col items-center gap-1.5 p-3 rounded-xl border transition-all duration-200"
                    style={{
                      background: active ? `${role.color}1a` : 'rgba(18,40,76,0.04)',
                      borderColor: active ? `${role.color}55` : 'rgba(18,40,76,0.08)',
                    }}>
                    <Icon className="w-5 h-5" style={{ color: active ? role.color : '#5C6E8C' }} />
                    <span className="text-xs font-medium"
                      style={{ color: active ? '#12284C' : '#5C6E8C' }}>
                      {role.label}
                    </span>
                  </motion.button>
                )
              })}
            </div>

            {/* Role description strip */}
            <AnimatePresence>
              {selectedRole && (
                <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }} className="overflow-hidden mb-5">
                  <div className="flex items-center gap-2 px-3 py-2.5 rounded-xl"
                    style={{ background: `${selectedRole.color}16`, border: `1px solid ${selectedRole.color}2e` }}>
                    <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: selectedRole.color }} />
                    <span className="text-sm font-semibold" style={{ color: selectedRole.color }}>
                      {selectedRole.label}
                    </span>
                    <span className="text-xs ml-auto" style={{ color: '#5C6E8C' }}>
                      {selectedRole.desc}
                    </span>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
            </>)}

            {IS_GCP && (authConfigError || sessionNotice) && (
              <div role="alert" className="flex items-start gap-2 text-sm px-4 py-3 rounded-xl mb-5"
                style={{ background: 'rgba(180,83,9,0.10)', border: '1px solid rgba(180,83,9,0.25)', color: '#92400e' }}>
                <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" /> {authConfigError || sessionNotice}
              </div>
            )}

            {/* Form */}
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider mb-1.5"
                  style={{ color: '#5C6E8C' }}>Email</label>
                <input type="email" value={email} onChange={e => setEmail(e.target.value)}
                  placeholder="Enter your email" className="input-field" required />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider mb-1.5"
                  style={{ color: '#5C6E8C' }}>Password</label>
                <div className="relative">
                  <input type={showPass ? 'text' : 'password'} value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="Enter your password" className="input-field pr-12" required />
                  <button type="button" onClick={() => setShowPass(!showPass)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 transition-colors"
                    style={{ color: '#5C6E8C' }}>
                    {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <AnimatePresence>
                {error && (
                  <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                    className="flex items-center gap-2 text-sm px-4 py-3 rounded-xl"
                    style={{ background: 'rgba(220,60,60,0.10)', border: '1px solid rgba(220,60,60,0.22)', color: '#dc2626' }}>
                    <AlertCircle className="w-4 h-4 flex-shrink-0" /> {error}
                  </motion.div>
                )}
              </AnimatePresence>

              <motion.button type="submit" disabled={loading}
                whileHover={{ scale: 1.01 }} whileTap={{ scale: 0.99 }}
                className="w-full btn-primary flex items-center justify-center gap-2 mt-1"
                style={{ opacity: loading ? 0.6 : 1 }}>
                {loading
                  ? <div className="w-5 h-5 border-2 rounded-full animate-spin"
                      style={{ borderColor: '#5C6E8C', borderTopColor: '#12284C' }} />
                  : <><span>Sign in</span><ArrowRight className="w-4 h-4" /></>}
              </motion.button>
            </form>

            {showPicker && (
              <p className="text-center text-xs mt-6" style={{ color: '#5C6E8C' }}>
                Demo credentials pre-filled · Select a role above
              </p>
            )}

            {IS_GCP && passwordResetAvailable && (
              <div className="mt-5 text-sm" style={{ color: '#5C6E8C' }}>
                {!resetOpen ? (
                  <button type="button" onClick={() => { setResetOpen(true); setResetMsg('') }}
                    style={{ color: '#2441E5', fontWeight: 600 }}>Set or reset your password</button>
                ) : (
                  <div className="space-y-2">
                    <p>We will ask Firebase to email a password link to the address above.</p>
                    <button type="button" disabled={resetBusy || !email.trim()} onClick={sendReset}
                      className="px-3 py-2 rounded-lg font-semibold"
                      style={{ background: 'rgba(36,65,229,0.10)', border: '1px solid rgba(36,65,229,0.30)', color: '#2441E5', opacity: resetBusy || !email.trim() ? 0.6 : 1 }}>
                      {resetBusy ? 'Sending…' : 'Email me a password link'}
                    </button>
                    {resetMsg && <p role="status" style={{ color: '#12284C' }}>{resetMsg}</p>}
                  </div>
                )}
              </div>
            )}

            {/* Guest demo — client entry only, no signup, no backend. Not in GCP
                mode: a GCP build shows live data only, never the demo fixture. */}
            {!isStaff && !IS_GCP && (
              <>
                <div className="flex items-center gap-3 my-5">
                  <div className="flex-1 h-px" style={{ background: 'rgba(18,40,76,0.10)' }} />
                  <span className="text-[11px] uppercase tracking-wider" style={{ color: '#9AA8BF' }}>or</span>
                  <div className="flex-1 h-px" style={{ background: 'rgba(18,40,76,0.10)' }} />
                </div>
                <button type="button" onClick={() => { loginAsDemo(); navigate('/client') }}
                  className="w-full py-2.5 rounded-xl text-sm font-semibold transition-all"
                  style={{ background: 'rgba(36,65,229,0.10)', border: '1px solid rgba(36,65,229,0.30)', color: '#2441E5' }}>
                  Try the live demo — no sign-up
                </button>
              </>
            )}

            {/* The staff entry (/staff) is intentionally NOT advertised on the
                client portal — internal tooling shouldn't be linked from the
                public customer surface. Staff reach it by its known URL. Only
                the staff page links back to the client portal. */}
            {isStaff && (
              <p className="text-center text-xs mt-5" style={{ color: '#5C6E8C' }}>
                <Link to="/login" style={{ color: '#2441E5', fontWeight: 600 }}>← Back to client portal</Link>
              </p>
            )}
          </motion.div>
        </div>
      </div>
    </div>
  )
}
