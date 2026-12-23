import React, { useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { documentsAvailable, serverDocumentRefs } from '../lib/backend'
import { startUploads } from '../lib/uploads'
import { MAX_FILES_PER_ORDER } from '../lib/fileRules'
import { useAuth } from '../context/AuthContext'
import { FileDropZone, FileError, FileRow, ListFailed, UploadRows } from './FileDrop'

/**
 * The documents of one kind on an order: what is stored, what is on its way, and
 * where to add more. `docs` is useDocumentsOfKind(order, kind). A file counts as
 * uploaded only once the server has confirmed it. `keep(doc)` says why a document
 * can no longer be removed.
 */
export default function DocUpload({ orderId, kind, docs, accent, keep = () => null, onStored }) {
  const [err, setErr] = useState('')
  const { documents, uploads, remove, total, failed } = docs
  const isAdmin = useAuth()?.user?.role === 'admin'
  const take = (doc) => { setErr(''); return remove(doc).catch(e => setErr(e.message)) }
  // The file a stage needs is let through while the server has room for it.
  const first = kind === 'examiner' && !documents.length && !uploads.length ? 1 : 0
  // Without a server list of documents an order can only name one per stage.
  const multiple = serverDocumentRefs || kind === 'client'
  return (
    <div className="space-y-2">
      {failed && <ListFailed />}
      {documents.map(d => (
        <FileRow key={d.documentId || d.id} file={{ ...d, status: 'done' }} note={keep(d)}
          onRemove={keep(d) || (d.mine === false && !isAdmin) ? null : () => take(d)} />
      ))}
      <UploadRows uploads={uploads} />
      {err && <div role="alert"><FileError>{err}</FileError></div>}
      {!documentsAvailable ? <DocsUnavailable />
        : (multiple || !(documents.length || uploads.length)) && (
          <FileDropZone kind={kind} multiple={multiple} accent={accent} room={Math.max(first, MAX_FILES_PER_ORDER - total - uploads.length)}
            onFiles={files => startUploads(orderId, kind, files, onStored)} />
        )}
    </div>
  )
}

// Shown where a document would be attached when the backend has no storage yet.
export function DocsUnavailable() {
  return (
    <div role="note" className="rounded-xl px-4 py-3 text-[12.5px] flex items-start gap-2"
      style={{ border: '1px dashed rgba(180,83,9,0.45)', background: 'rgba(245,158,11,0.08)', color: '#92400e' }}>
      <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
      <span>Document upload is not available in GCP mode yet — no file can be attached here, and a step that requires one cannot be completed.</span>
    </div>
  )
}
