import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react'
import { clientName as nameForCode } from '../data/mockData'
import { isSupabaseConfigured, backendName, messagingAvailable, fetchSupportMessages, insertSupportMessage, subscribeSupport } from '../lib/backend'
import { useAuth } from './AuthContext'
import { useOrders } from './OrderContext'

// Client ⇄ Admin messaging. Two flavours share one store (support_messages):
//   • General Support thread   — message.orderId == null
//   • Per-order "Client Inbox" — message.orderId == <order id>
//
// Persistence follows the app's isSupabaseConfigured seam:
//   • Supabase on  → support_messages table (RLS-scoped, realtime).
//   • Supabase off → flat message list persisted to localStorage (per-browser).
//   • GCP mode → the data API (/api/messages): loaded on sign-in and refreshed
//     on focus, navigation (Layout) and after a send, at most every few
//     seconds -- no realtime. A message appears only once the API has stored
//     it (never an optimistic copy), and a failed send says why. Without a
//     configured API (messagingAvailable false) nothing is sent and it says so.
// sendMessage resolves { ok, error } in every mode (the Supabase and demo paths
// behave exactly as before and resolve ok).
const SupportContext = createContext(null)
const API = backendName === 'gcp'
const REFRESH_MIN_MS = 5000
const newRequestId = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : null)
const STORE_KEY = 'resolute:support:v2'

const load = () => {
  try { const v = JSON.parse(localStorage.getItem(STORE_KEY) || '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
}
const save = (msgs) => { try { localStorage.setItem(STORE_KEY, JSON.stringify(msgs)) } catch { /* quota */ } }
const nowLabel = () => new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const mid = () => Math.random().toString(36).slice(2, 10)

// Group messages (optionally filtered) into per-client threads, newest-active first.
const threadsByClient = (msgs) => {
  const out = {}
  for (const m of msgs) {
    const code = m.clientCode
    if (!out[code]) out[code] = { clientCode: code, clientName: nameForCode(code) || code, messages: [] }
    out[code].messages.push(m)
    out[code].updatedAt = Math.max(out[code].updatedAt || 0, m.at || 0)
  }
  return Object.values(out).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

export function SupportProvider({ children }) {
  const { user } = useAuth()
  // Flat list: { id, clientCode, orderId, from, text, author, time, at }
  const { reportUnavailable } = useOrders() || {}
  const [messages, setMessages] = useState(() => (API || isSupabaseConfigured || !messagingAvailable ? [] : load()))
  const fromRow = (r) => ({ id: r.id, clientCode: r.clientCode, orderId: r.orderId || null, from: r.from, text: r.body, author: r.author, attachment: r.attachment || null, visibility: r.visibility, time: r.time, at: r.at })

  // ── GCP mode: the data API, refreshed (never pushed) ─────────────────────────
  const userKey = API && messagingAvailable && user && !user.demo ? `${user.id}|${user.role}` : null
  const lastLoad = useRef(0)
  const loadSeq = useRef(0)
  const lastFailed = useRef(null)   // { key, requestId } -- resending the same text reuses its request id
  const refreshMessages = useCallback(async ({ force = false } = {}) => {
    if (!userKey) return
    if (!force && Date.now() - lastLoad.current < REFRESH_MIN_MS) return
    lastLoad.current = Date.now()
    const seq = ++loadSeq.current
    const rows = await fetchSupportMessages()
    if (rows && seq === loadSeq.current) setMessages(rows.map(fromRow))
  }, [userKey])
  useEffect(() => {
    if (!API) return undefined
    loadSeq.current++
    lastLoad.current = 0
    setMessages([])                                   // another identity never sees the previous one's
    if (!userKey) return undefined
    refreshMessages({ force: true })
    const onFocus = () => refreshMessages()
    const onVisible = () => { if (document.visibilityState === 'visible') refreshMessages() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    // Messages from others while this page stays open: the change feed says when.
    const unsub = subscribeSupport(() => refreshMessages({ force: true }))
    return () => { unsub(); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onVisible) }
  }, [userKey, refreshMessages])

  // Supabase: hydrate + live updates once authenticated. Mock: persist locally.
  useEffect(() => {
    if (!isSupabaseConfigured || !user || user.demo) return
    let unsub = () => {}
    const reload = () => fetchSupportMessages().then(rows => {
      if (rows) setMessages(rows.map(fromRow))
    })
    reload()
    unsub = subscribeSupport(reload)
    return () => unsub()
    // Keyed on identity, not the whole `user` object: re-subscribe only when who's
    // logged in actually changes, never on every render that hands us a fresh ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.email, user?.demo])

  useEffect(() => { if (!API && !isSupabaseConfigured && messagingAvailable) save(messages) }, [messages])

  // Communication policy (enforced in RLS, mirrored here so the UI matches):
  //   • Clients write to their own thread, always client-visible.
  //   • ONLY admins reply to clients.
  //   • Every other staff role is read-only on the client conversation and may
  //     write 'internal' notes, which clients can never see.
  const isAdmin = user?.role === 'admin'
  const isStaff = Boolean(user?.role) && user.role !== 'client'
  const canReplyToClient = isAdmin
  const canAddInternalNote = isStaff

  // orderId null → general Support thread; set → that order's inbox.
  // A message may carry a single `attachment` ({ name, type, path }); a body OR
  // an attachment is enough to send.
  const sendMessage = async ({ clientCode, from, text, author, orderId = null, attachment = null, visibility = 'client' }) => {
    const body = (text || '').trim()
    if (!clientCode || (!body && !attachment)) return { ok: false, error: 'Nothing to send.' }
    if (!messagingAvailable) {
      const error = 'Portal messages are not connected in GCP mode — the message was not sent and nobody was notified.'
      reportUnavailable?.(error)
      return { ok: false, error }
    }
    // Guard before the write so a non-admin never sees a phantom reply that RLS
    // is going to reject anyway.
    if (from === 'support' && visibility === 'client' && !canReplyToClient) return { ok: false, error: 'Only Admin replies to clients.' }
    if (visibility === 'internal' && !canAddInternalNote) return { ok: false, error: 'Only staff add internal notes.' }
    if (API) {
      // The server decides the sender, author and client code; the message is
      // shown once it is stored. A resend of the text that just failed reuses
      // its request id, so a send that did land is not stored twice.
      const key = JSON.stringify([orderId, orderId ? null : clientCode, visibility, body, attachment?.documentId || null])
      const requestId = (lastFailed.current && lastFailed.current.key === key && lastFailed.current.requestId) || newRequestId()
      try {
        const stored = fromRow(await insertSupportMessage({ clientCode, body, orderId, attachment, visibility, requestId }))
        lastFailed.current = null
        setMessages(prev => [...prev.filter(m => m.id !== stored.id), stored])
        refreshMessages({ force: true })
        return { ok: true, message: stored }
      } catch (e) {
        lastFailed.current = { key, requestId }
        return { ok: false, error: e.message }
      }
    }
    const optimistic = { id: mid(), clientCode, orderId: orderId || null, from, text: body, author: author || null, attachment: attachment || null, visibility, time: nowLabel(), at: Date.now() }
    setMessages(prev => [...prev, optimistic])
    if (isSupabaseConfigured) {
      insertSupportMessage({ clientCode, sender: from, author, body, orderId, attachment, visibility })
        .then(() => fetchSupportMessages())
        .then(rows => { if (rows) setMessages(rows.map(r => ({ id: r.id, clientCode: r.clientCode, orderId: r.orderId || null, from: r.from, text: r.body, author: r.author, attachment: r.attachment || null, visibility: r.visibility, time: r.time, at: r.at }))) })
        // Rejected by RLS (or offline) — drop the optimistic row again.
        .catch(() => setMessages(prev => prev.filter(m => m.id !== optimistic.id)))
    }
    return { ok: true }
  }

  // ── General Support (untagged) ──────────────────────────────────────────────
  // Internal notes never count as part of the client conversation, so they
  // don't skew thread lists or the "awaiting reply" badge.
  const general = () => messages.filter(m => !m.orderId && m.visibility !== 'internal')
  const getThread = (clientCode) => {
    const msgs = general().filter(m => m.clientCode === clientCode).sort((a, b) => a.at - b.at)
    return msgs.length ? { clientCode, clientName: nameForCode(clientCode) || clientCode, messages: msgs } : null
  }
  const threadList = () => threadsByClient(general())
  const awaitingReply = (t) => { const m = t.messages[t.messages.length - 1]; return m && m.from === 'client' }
  const pendingCount = () => threadList().filter(awaitingReply).length

  // ── Per-order inbox ─────────────────────────────────────────────────────────
  // The client conversation on an order (what clients see; staff read-only
  // unless admin). Internal notes are requested separately.
  const getOrderThread = (orderId) =>
    messages.filter(m => m.orderId === orderId && m.visibility !== 'internal').sort((a, b) => a.at - b.at)
  const getOrderNotes = (orderId) =>
    messages.filter(m => m.orderId === orderId && m.visibility === 'internal').sort((a, b) => a.at - b.at)
  // Orders (by id) that have a client message awaiting a staff reply.
  const ordersAwaitingReply = () => {
    const byOrder = {}
    for (const m of messages.filter(m => m.orderId && m.visibility !== 'internal')) {
      if (!byOrder[m.orderId] || m.at > byOrder[m.orderId].at) byOrder[m.orderId] = m
    }
    return Object.entries(byOrder).filter(([, m]) => m.from === 'client').map(([id]) => id)
  }

  return (
    <SupportContext.Provider value={{
      messages, sendMessage, refreshMessages, getThread, threadList, awaitingReply, pendingCount,
      getOrderThread, getOrderNotes, ordersAwaitingReply,
      canReplyToClient, canAddInternalNote, messagingAvailable,
    }}>
      {children}
    </SupportContext.Provider>
  )
}

export const useSupport = () => useContext(SupportContext)
