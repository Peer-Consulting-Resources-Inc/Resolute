import React, { useState, useRef } from 'react'
import { UploadCloud, FileText, File as FileIcon, Trash2, Eye, RefreshCw, AlertCircle, CheckCircle2 } from 'lucide-react'
import { openDocument } from '../lib/backend'
import { acceptsFor, describeRules, sortFiles, fmtSize, typeLabel } from '../lib/fileRules'
import { cancelUpload, retryUpload } from '../lib/uploads'

const INK = '#12284C', DIM = '#5C6E8C', RED = '#dc2626', BLUE = '#2441E5'

/** The list of an order's documents could not be read: say so, or what is shown looks complete. */
export const ListFailed = () => (
  <div role="alert" className="flex items-start gap-1.5 text-[12px]" style={{ color: '#a16207' }}><AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" /> <span>Some documents of this order may be missing here: the list could not be read. Trying again…</span></div>
)

/**
 * Drop or browse for files of one document kind. The good ones go to
 * onFiles(File[]); each refused one is named with its reason.
 */
export function FileDropZone({ kind, onFiles, multiple = false, room, accent = BLUE }) {
  const [drag, setDrag] = useState(false)
  const [refused, setRefused] = useState([])
  const inputRef = useRef(null)
  const handle = (list) => {
    if (!list?.length) return
    if (!multiple && list.length > 1) return setRefused(['Only one file can be added here. Nothing was added: choose the one to use.'])
    const { files, refused: no } = sortFiles(list, kind, room)
    setRefused(no)
    if (files.length) onFiles(files)
  }
  return (
    <div>
      <div role="button" tabIndex={0} aria-label="Add files"
        onClick={() => inputRef.current?.click()}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click() } }}
        onDragOver={e => { e.preventDefault(); setDrag(true) }}
        onDragLeave={() => setDrag(false)}
        onDrop={e => { e.preventDefault(); setDrag(false); handle(Array.from(e.dataTransfer.files)) }}
        className="rounded-xl flex flex-col items-center justify-center text-center py-5 px-4 cursor-pointer transition-all"
        style={{ border: `1.5px dashed ${drag ? accent : 'rgba(36,65,229,0.25)'}`, background: drag ? `${accent}12` : 'transparent' }}>
        <UploadCloud className="w-6 h-6 mb-1.5" style={{ color: drag ? accent : DIM }} />
        <div className="text-sm font-medium" style={{ color: INK }}>
          {drag ? 'Drop to upload' : <>Drag &amp; drop or <span style={{ color: accent }}>browse</span></>}
        </div>
        <div className="text-[11px] mt-0.5" style={{ color: DIM }}>{describeRules(kind)}{multiple ? ' · several at once' : ''}</div>
        <input ref={inputRef} type="file" accept={acceptsFor(kind)} multiple={multiple} className="hidden"
          onClick={e => e.stopPropagation()}
          onChange={e => { handle(Array.from(e.target.files)); e.target.value = '' }} />
      </div>
      {refused.length > 0 && (
        <div role="alert" className="mt-2 space-y-1">
          {refused.map(why => <FileError key={why}>{why}</FileError>)}
        </div>
      )}
    </div>
  )
}

export const FileError = ({ children }) => (
  <div className="flex items-start gap-1.5 text-[12px]" style={{ color: RED }}><AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" /> <span>{children}</span></div>
)

const TypeIcon = ({ type }) => {
  const Icon = type === 'pdf' || type === 'word' ? FileText : FileIcon
  return <Icon className="w-5 h-5 flex-shrink-0" style={{ color: type === 'pdf' ? RED : type === 'word' ? BLUE : DIM }} />
}

/** One file: name, size and type, or its progress, or why it failed; and its actions. */
export function FileRow({ file, note, onRemove, onRetry, checkbox, checked, onCheck }) {
  const { status = 'done', progress = 0 } = file
  const detail = [fmtSize(file.size), typeLabel(file)].filter(Boolean).join(' · ')
  return (
    <div className="flex items-center gap-3 px-3 py-2 rounded-lg" data-file={file.name}
      style={{ background: 'rgba(18,40,76,0.035)', border: '1px solid rgba(36,65,229,0.14)' }}>
      {checkbox && (
        <input type="checkbox" checked={checked} onChange={e => onCheck(e.target.checked)} aria-label={`Send ${file.name} to customer`}
          className="w-3.5 h-3.5 rounded flex-shrink-0" style={{ accentColor: '#1B34C4' }} />
      )}
      <TypeIcon type={file.type} />
      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-medium truncate" style={{ color: INK }} title={file.name}>{file.name}</div>
        {status === 'uploading' && (
          <div role="progressbar" aria-label={`Uploading ${file.name}`} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}
            className="mt-1 h-1 rounded-full overflow-hidden" style={{ background: 'rgba(18,40,76,0.08)' }}>
            <div className="h-full rounded-full transition-all" style={{ background: BLUE, width: `${progress}%` }} />
          </div>
        )}
        <div className="text-[11px] flex items-center gap-1.5 tabular-nums" style={{ color: status === 'error' ? RED : DIM }}>
          {status === 'uploading' ? (progress < 100 ? `Uploading… ${progress}%${file.size ? ` of ${fmtSize(file.size)}` : ''}` : 'Checking the file…')
            : status === 'waiting' ? `Waiting to upload · ${detail}`
            : status === 'staged' ? `Ready to send · ${detail}`
            : status === 'error' ? <><AlertCircle className="w-3 h-3 flex-shrink-0" /> <span>{file.error || 'Upload failed'}</span></>
            : <><CheckCircle2 className="w-3 h-3" style={{ color: BLUE }} /> Uploaded · {detail}{note ? ` · ${note}` : ''}</>}
        </div>
      </div>
      <div className="flex items-center gap-0.5 flex-shrink-0">
        {status === 'error' && onRetry && <IconAct title={`Retry ${file.name}`} onClick={onRetry}><RefreshCw className="w-4 h-4" /></IconAct>}
        {status === 'done' && (file.url || file.path || file.documentId) &&
          <IconAct title={`Preview ${file.name}`} onClick={() => openDocument(file)}><Eye className="w-4 h-4" /></IconAct>}
        {onRemove && <IconAct title={`${status === 'waiting' || status === 'uploading' ? 'Cancel' : 'Remove'} ${file.name}`} danger onClick={onRemove}><Trash2 className="w-4 h-4" /></IconAct>}
      </div>
    </div>
  )
}

/** Files still on their way (or that failed), with cancel and retry. */
export const UploadRows = ({ uploads }) => uploads.map(u => (
  <FileRow key={u.id} file={u} onRemove={() => cancelUpload(u.id)} onRetry={() => retryUpload(u.id)} />
))

const IconAct = ({ children, onClick, title, danger }) => (
  <button type="button" onClick={onClick} title={title} aria-label={title}
    className="w-7 h-7 rounded-md flex items-center justify-center transition-colors hover:bg-[rgba(18,40,76,0.06)]" style={{ color: danger ? RED : DIM }}>
    {children}
  </button>
)
