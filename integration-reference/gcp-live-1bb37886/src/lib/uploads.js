// Files on their way to an order, two at a time. Kept outside React, so opening
// another tab or page of the portal does not stop an upload, and progress never
// touches an order or a draft: those only ever hold documents already stored.
import { useMemo, useSyncExternalStore } from 'react'
import { documentsAvailable, documentsStored, uploadDocument } from './backend'
import { fileKind, uid } from '../data/fulfillment'

const AT_ONCE = 2
let items = []                 // { id, orderId, kind, name, size, type, status: 'waiting'|'uploading'|'error'|'done', progress, error, ref }
const jobs = new Map()         // id -> { file, onStored, resume, abort }
const settled = new Map()      // order id -> how many of its uploads have ended since the page was opened
const listeners = new Set()

const askBeforeLeaving = (e) => { e.preventDefault(); e.returnValue = '' }
const busy = (i) => i.status === 'waiting' || i.status === 'uploading'
function change(next) {
  const was = items.some(busy), is = next.some(busy)
  items = next
  if (was !== is && typeof window !== 'undefined') window[is ? 'addEventListener' : 'removeEventListener']('beforeunload', askBeforeLeaving)
  listeners.forEach((l) => l())
}
const patch = (id, extra) => change(items.map((i) => (i.id === id ? { ...i, ...extra } : i)))

/**
 * Upload files to an order as documents of this kind. `onStored(ref)` runs once
 * per stored file and takes it over; without it the file stays here as 'done'
 * until settle() -- for screens that show the server's own list.
 */
export function startUploads(orderId, kind, files, onStored) {
  change([...items, ...files.map((file) => {
    const id = uid()
    jobs.set(id, { file, onStored, resume: {}, abort: new AbortController() })
    return { id, orderId, kind, name: file.name, size: file.size, type: fileKind(file.name), status: 'waiting', progress: 0 }
  })])
  next()
}

function next() {
  while (items.filter((i) => i.status === 'uploading').length < AT_ONCE) {
    const item = items.find((i) => i.status === 'waiting')
    if (!item) return
    send(item)
  }
}

async function send({ id, orderId, kind, name, size, type }) {
  const job = jobs.get(id)
  patch(id, { status: 'uploading', progress: 0, error: null })
  const onProgress = (bytes) => {
    const progress = Math.min(100, Math.floor((bytes / size) * 100))
    if (jobs.get(id) === job && items.find((i) => i.id === id)?.progress !== progress) patch(id, { progress })
  }
  const ended = () => settled.set(orderId, (settled.get(orderId) || 0) + 1)
  try {
    // Only the Supabase-less demo keeps files in the browser; a backend without
    // document storage lets the upload fail, visibly.
    const answer = documentsStored || !documentsAvailable
      ? await uploadDocument(orderId, job.file, kind, { onProgress, signal: job.abort.signal, resume: job.resume })
      : { url: URL.createObjectURL(job.file) }
    if (jobs.get(id) !== job) return
    const ref = { id, name, size, type, progress: 100, url: null, ...answer, status: 'done' }
    ended()
    if (job.onStored) { job.onStored(ref); drop([id]) } else patch(id, { status: 'done', progress: 100, ref })
  } catch (e) {
    // Listed again too: a file whose answer was lost may be on the order after all.
    if (jobs.get(id) === job) { ended(); patch(id, { status: 'error', error: e.message }) }
  } finally {
    next()
  }
}

const drop = (ids) => { ids.forEach((id) => jobs.delete(id)); change(items.filter((i) => !ids.includes(i.id))) }

/** Send a failed file again; a large one continues where it stopped. */
export function retryUpload(id) { patch(id, { status: 'waiting', progress: 0, error: null }); next() }
/** Take a file back. What the server already has of it is removed there too. */
export function cancelUpload(id) { jobs.get(id)?.abort.abort(); drop([id]); next() }
/** These files are in the server's own list now. */
export const settleUploads = drop
/** Signing out: nothing of one person continues under another's sign-in. */
export function stopUploads() { jobs.forEach((j) => j.abort.abort()); settled.clear(); drop([...jobs.keys()]) }

const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener) }
/** This order's files, of one kind or all. */
export function useUploads(orderId, kind) {
  const all = useSyncExternalStore(subscribe, () => items, () => items)
  return useMemo(() => all.filter((i) => i.orderId === orderId && (!kind || i.kind === kind)), [all, orderId, kind])
}
/** What keeps a step from being submitted: 'busy', 'failed' or null. */
export function useUploadsPending(orderId, ...kinds) {
  const state = () => {
    const mine = items.filter((i) => i.orderId === orderId && kinds.includes(i.kind))
    return mine.some(busy) ? 'busy' : mine.some((i) => i.status === 'error') ? 'failed' : null
  }
  return useSyncExternalStore(subscribe, state, state)
}
/** Changes whenever an upload to this order has ended: the time to list its documents again. */
export const useSettledCount = (orderId) => useSyncExternalStore(subscribe, () => settled.get(orderId) || 0, () => 0)
