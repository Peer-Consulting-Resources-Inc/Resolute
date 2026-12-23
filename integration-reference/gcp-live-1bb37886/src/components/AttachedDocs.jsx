import React from 'react'
import { FileText, Eye, Paperclip } from 'lucide-react'
import { openDocument } from '../lib/backend'
import { ListFailed } from './FileDrop'
import { documentsOf, useOrderDocuments } from '../lib/orderDocuments'

/** Documents attached by earlier stages, so they travel with the order to Admin
 *  and to every downstream assignee: every file of screening and examination
 *  (`listed` is the server's document list), then the commitment. */
export const stageDocuments = (order, listed) => [
  ...documentsOf(order, 'screener', listed).map(file => ({ label: 'Screener · Search Document', file })),
  ...documentsOf(order, 'examiner', listed).map(file => ({ label: 'Examiner · Researched Document', file })),
  ...(order?.workflow?.commitmentDoc ? [{ label: 'Typer · Title Commitment', file: order.workflow.commitmentDoc }] : []),
]

export default function AttachedDocs({ order, className = '' }) {
  const [listed, , failed] = useOrderDocuments(order)
  const items = stageDocuments(order, listed)
  if (!items.length && !failed) return null
  return (
    <div className={`rounded-xl p-3 ${className}`} style={{ background: '#F9FBFD', border: '1px solid #DDE3EC' }}>
      <div className="flex items-center gap-1.5 mb-2">
        <Paperclip className="w-3.5 h-3.5" style={{ color: '#3D5171' }} />
        <span className="text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: '#3D5171' }}>Attached Documents</span>
      </div>
      <div className="space-y-1.5">
        {failed && <ListFailed />}
        {items.map(({ label, file }) => (
          <div key={file.documentId || file.id || label} className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg" style={{ background: '#ffffff', border: '1px solid #DDE3EC' }}>
            <FileText className="w-4 h-4 flex-shrink-0" style={{ color: file.type === 'pdf' ? '#dc2626' : '#2441E5' }} />
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] font-medium truncate" style={{ color: '#12284C' }} title={file.name}>{file.name}</div>
              <div className="text-[10px] uppercase tracking-wide" style={{ color: '#5C6E8C' }}>{label}</div>
            </div>
            {(file.url || file.path || file.documentId) && (
              <button onClick={() => openDocument(file)} title="Preview / download"
                className="w-7 h-7 rounded-lg flex items-center justify-center transition-colors" style={{ color: '#3D5171' }}
                onMouseOver={e => e.currentTarget.style.background = '#EDF0F5'}
                onMouseOut={e => e.currentTarget.style.background = 'transparent'}>
                <Eye className="w-4 h-4" />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
