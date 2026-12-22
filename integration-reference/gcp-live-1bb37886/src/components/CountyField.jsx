import React, { useEffect, useState } from 'react'
import { countiesNow, countyOptions, loadCounties } from '../lib/counties'
import { stateCode } from '../data/mockData'

const OTHER = '__other__'
export const COUNTY_MAX = 120   // the server's limit

// The county of an order: the counties of the chosen state, or any text through
// "Other (type it)". A value that is not on the list (typed, imported, older)
// shows as typed text. Without the list the field is plain text.
export default function CountyField({ state, value, onChange, className = 'input-field text-sm', required }) {
  const [list, setList] = useState(countiesNow)
  const [failed, setFailed] = useState(false)
  const [typing, setTyping] = useState(false)
  useEffect(() => {
    if (list) return undefined
    let alive = true
    loadCounties().then(d => { if (alive) { setList(d); setFailed(!d) } })
    return () => { alive = false }
  }, [list])
  // Another state is another list: start from the dropdown again.
  const [shownState, setShownState] = useState(state)
  if (shownState !== state) { setShownState(state); setTyping(false) }

  const names = list?.[stateCode(state)]
  const plain = failed || (list && state && !names)
  const other = typing || (!!value && !!names && !names.includes(value))
  const type = (e) => { setTyping(true); onChange(e.target.value) }
  const text = (props) => (
    <input value={value} onChange={type} maxLength={COUNTY_MAX} disabled={!state} required={required} className={className}
      placeholder={state ? 'Type the county' : 'Select a state first'} {...props} />
  )
  if (plain) return text({ 'aria-label': 'County' })
  return (
    <>
      <select aria-label="County" value={other ? OTHER : value} disabled={!state || !names} required={required} className={className}
        onChange={e => { const v = e.target.value; setTyping(v === OTHER); onChange(v === OTHER ? '' : v) }}>
        <option value="">{!state ? 'Select a state first' : names ? 'Select county…' : 'Loading counties…'}</option>
        {names && countyOptions(names, state).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        {names && <option value={OTHER}>Other (type it)</option>}
      </select>
      {other && <div className="mt-2">{text({ 'aria-label': 'County (typed)', autoFocus: typing && !value })}</div>}
    </>
  )
}
