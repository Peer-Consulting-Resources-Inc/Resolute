// In-app notifications from the server (GCP mode: /api/notifications), for the
// bell in Layout. The database creates them alongside the event or message they
// announce and keeps each user's read state; this only reads them and asks the
// server to mark the caller's own as read.
//
// Loaded on sign-in and refreshed on window focus, when the tab becomes visible,
// on navigation (Layout calls refresh) and when the change feed reports new or
// read notifications while the page stays open -- the same strategy as orders. A read failure keeps what is
// shown and says so; an item is shown as read only once the server confirms it.
// Where the backend has no server notifications the hook is inert and Layout
// keeps its activity-derived bell, exactly as before.
import { useCallback, useEffect, useRef, useState } from 'react'
import { serverNotifications, fetchNotifications, markNotificationsRead, markAllNotificationsRead, subscribeNotifications } from './backend'

const REFRESH_MIN_MS = 5000
const EMPTY = { list: [], unread: 0, error: null }

export function useServerNotifications(user) {
  const key = serverNotifications && user && !user.demo ? `${user.id}|${user.role}` : null
  const [state, setState] = useState(EMPTY)
  const last = useRef(0)
  const seq = useRef(0)

  const refresh = useCallback(async ({ force = false } = {}) => {
    if (!key) return
    if (!force && Date.now() - last.current < REFRESH_MIN_MS) return
    last.current = Date.now()
    const mine = ++seq.current
    const r = await fetchNotifications()
    if (mine !== seq.current) return
    if (r) setState({ list: r.notifications, unread: r.unread, error: null })
    else setState(s => ({ ...s, error: 'Notifications could not be loaded — they are retried when you return to this tab or open another page.' }))
  }, [key])

  useEffect(() => {
    seq.current++
    last.current = 0
    setState(EMPTY)                                   // another identity never sees the previous one's
    if (!key) return undefined
    refresh({ force: true })
    const onFocus = () => refresh()
    const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    const unsub = subscribeNotifications(() => refresh({ force: true }))
    return () => { unsub(); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onVisible) }
  }, [key, refresh])

  const apply = (ids) => setState(s => {
    const hit = new Set(ids)
    const changed = s.list.filter(n => hit.has(n.id) && !n.read).length
    return { ...s, error: null, unread: Math.max(0, s.unread - changed), list: s.list.map(n => (hit.has(n.id) ? { ...n, read: true } : n)) }
  })
  const markRead = async (n) => {
    if (!key || !n || n.read) return
    try { await markNotificationsRead([n.id]); apply([n.id]) }
    catch (e) { setState(s => ({ ...s, error: e.message })) }
  }
  const markAllRead = async () => {
    if (!key) return
    try { await markAllNotificationsRead(); setState(s => ({ ...s, error: null, unread: 0, list: s.list.map(n => ({ ...n, read: true })) })) }
    catch (e) { setState(s => ({ ...s, error: e.message })) }
  }

  return { enabled: !!key, notifications: state.list, unread: state.unread, error: state.error, refresh, markRead, markAllRead }
}
