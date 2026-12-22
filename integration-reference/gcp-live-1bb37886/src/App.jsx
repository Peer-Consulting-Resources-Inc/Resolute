import React, { lazy, Suspense, useEffect } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { AuthProvider, useAuth } from './context/AuthContext'
import { OrderProvider } from './context/OrderContext'
import { FulfillmentProvider } from './context/FulfillmentContext'
import { SupportProvider } from './context/SupportContext'
import { canEnter, homeFor, rememberWorkspace } from './lib/workspace'
import { isSupabaseConfigured, backendName, backendNotice, isAuthConfigured } from './lib/backend'
import LoginPage from './pages/LoginPage'
import SetPassword from './pages/SetPassword'
// Dashboards are route-split: a signed-in user downloads only their own portal,
// not all seven. This also stops a client's bundle from carrying the admin,
// billing, payout and fulfillment code (defence-in-depth + smaller client app).
const AdminDashboard     = lazy(() => import('./pages/admin/AdminDashboard'))
const ClientDashboard    = lazy(() => import('./pages/client/ClientDashboard'))
// The single production workspace (ADR 0001). The four stage portals
// (screener/examiner/typer/delivery) were retired in D3 — production staff log
// in as `user` and work every stage here, with the Admin approval gate kept.
const OperatorDashboard  = lazy(() => import('./pages/operator/OperatorDashboard'))

// Shown only while the stored session is being checked — a fraction of a second
// on a cold load. Rendering nothing here would flash the page white; redirecting
// (what used to happen) threw the user out of their own session.
function SessionGate() {
  return <div style={{ minHeight: '60vh', display: 'grid', placeItems: 'center', color: '#5C6E8C', fontSize: 13 }}>Loading…</div>
}

// A PRODUCTION build that lacks VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY runs
// entirely on mock data — sign-in only accepts demo accounts and nothing touches
// the real database. That used to fail silently (the console hint fires only in
// dev), so a misconfigured deploy looked live while being a demo. This banner
// makes that state impossible to miss. In dev, mock mode is intentional, so it
// stays quiet there.
function MockDataBanner() {
  if (import.meta.env.DEV || isSupabaseConfigured || backendName === 'gcp') return null
  return (
    <div role="alert" style={{
      position: 'fixed', top: 0, left: 0, right: 0, zIndex: 9999,
      background: '#b45309', color: '#fff', textAlign: 'center',
      fontSize: 12, fontWeight: 600, padding: '6px 12px', letterSpacing: '0.02em',
    }}>
      Demo data — backend not connected. This build is missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY, so sign-in and all data are mock only.
    </div>
  )
}

// GCP mode (VITE_BACKEND=gcp) is development-only: sign-in, user management and
// orders are live against the configured dev API; the rest is not connected.
// Always say so, in dev and in any build. A corner panel that clicks through,
// so it never sits over the sidebar's sign-out or blocks a control.
function GcpModeBanner() {
  if (backendName !== 'gcp' || !backendNotice || (import.meta.env.PROD && isAuthConfigured)) return null
  return (
    <div role="status" style={{
      position: 'fixed', bottom: 8, right: 8, zIndex: 9999, maxWidth: 460, pointerEvents: 'none',
      background: 'rgba(12,29,56,0.93)', color: '#fff', borderRadius: 8,
      fontSize: 11.5, fontWeight: 600, lineHeight: 1.45, padding: '7px 11px', letterSpacing: '0.01em',
    }}>
      {backendNotice}
    </div>
  )
}

function ProtectedRoute({ children, allowedRole }) {
  const { user, ready } = useAuth()
  const location = useLocation()
  // An admin's workspace is wherever they last went (the switch in the user menu).
  const entered = user?.role === 'admin' && canEnter(user.role, allowedRole)
  useEffect(() => { if (entered) rememberWorkspace(allowedRole) }, [entered, allowedRole])
  // Wait for the session check. Treating "not resolved yet" as "signed out" is
  // what made every refresh and every emailed deep link land on the login page.
  if (!ready) return <SessionGate />
  if (!user) {
    // Carry the destination through the login round-trip. Without this, a link
    // from a notification email ("Approve and assign →") drops the signed-out
    // recipient on their dashboard and they have to hunt for the order — which
    // makes deep links in mail pointless.
    const from = location.pathname + location.search
    return <Navigate to={allowedRole === 'client' ? '/login' : '/staff'} replace state={{ from }} />
  }
  if (!canEnter(user.role, allowedRole)) return <Navigate to={`/${user.role}`} replace />
  return children
}

function RoleRedirect() {
  const { user, ready } = useAuth()
  if (!ready) return <SessionGate />
  if (!user) return <Navigate to="/login" replace />
  return <Navigate to={homeFor(user.role)} replace />
}

// When an invite / password-reset link has been opened, take over the whole app
// with the set-password screen until the person chooses a password — otherwise
// the recovery session would silently drop them on a dashboard with a password
// they never set.
function RecoveryGate({ children }) {
  const { recovery } = useAuth()
  return recovery ? <SetPassword /> : children
}

export default function App() {
  return (
    <>
    <MockDataBanner />
    <GcpModeBanner />
    <AuthProvider>
      <OrderProvider>
      <FulfillmentProvider>
      <SupportProvider>
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <Suspense fallback={<SessionGate />}>
        <RecoveryGate>
        <Routes>
          <Route path="/login" element={<LoginPage variant="client" />} />
          <Route path="/staff" element={<LoginPage variant="staff" />} />
          <Route path="/" element={<RoleRedirect />} />
          <Route path="/admin/*" element={
            <ProtectedRoute allowedRole="admin"><AdminDashboard /></ProtectedRoute>
          } />
          <Route path="/client/*" element={
            <ProtectedRoute allowedRole="client"><ClientDashboard /></ProtectedRoute>
          } />
          <Route path="/user/*" element={
            <ProtectedRoute allowedRole="user"><OperatorDashboard /></ProtectedRoute>
          } />
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
        </RecoveryGate>
        </Suspense>
      </BrowserRouter>
      </SupportProvider>
      </FulfillmentProvider>
      </OrderProvider>
    </AuthProvider>
    </>
  )
}
