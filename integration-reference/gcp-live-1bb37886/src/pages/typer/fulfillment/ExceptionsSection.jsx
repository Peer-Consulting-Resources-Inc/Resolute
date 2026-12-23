import React, { useState } from 'react'
import ClauseList from './ClauseList'
import ExceptionDrawer from './ExceptionDrawer'
import { ENTRY_TYPES, entryText, exceptionText, makeEntry, uid } from '../../../data/fulfillment'

export default function ExceptionsSection({ exceptions, noneFlag, onChange, onToggleNone }) {
  const [openId, setOpenId] = useState(null)
  const openItem = exceptions.find(e => e.id === openId)

  const addOptions = [
    { label: 'Custom exception', hint: 'Free-form editable text', make: () => ({ id: uid(), kind: 'text', text: '' }) },
    { label: 'Survey / Encroachment', hint: 'Structured drawer', drawer: true,
      make: () => ({ id: uid(), kind: 'survey', surveyDate: '', surveyor: '', encroachmentDescription: '', overridden: false, overrideText: '' }) },
  ]
  const quickOptions = ENTRY_TYPES.map(({ type, heading }) => ({ label: heading || 'Other', drawer: true, make: () => makeEntry(type) }))

  return (
    <>
      <ClauseList
        items={exceptions} onChange={onChange} resolveText={e => exceptionText(e) || e.heading || (e.kind === 'entry' ? 'New exception' : '')}
        hintOf={e => (e.kind === 'entry' && !e.overridden && !entryText(e) ? 'Not printed until details are added' : null)}
        quickOptions={quickOptions}
        noneFlag={noneFlag} onToggleNone={onToggleNone} noneLabel="No exceptions"
        addOptions={addOptions} addLabel="Add Exception"
        onOpenDrawer={item => setOpenId(item.id)} />
      <ExceptionDrawer
        open={!!openItem} onClose={() => setOpenId(null)}
        exception={openItem}
        onSave={updated => onChange(exceptions.map(e => e.id === openId ? { ...updated, overridden: false } : e))} />
    </>
  )
}
