import React, { useRef, useState } from 'react'
import { Calendar } from 'lucide-react'
import { fmtDate, maskDate, maskTime, parseUsDate, parseUsTime, showTime } from '../lib/dates'

/** Is something typed in `root` that is not a real date or time? Goes to it, so that saving never drops it unseen. */
export const hasBadDate = (root) => {
  const field = root?.querySelector('[data-unread]')
  field?.focus()
  return !!field
}

// A text field over a stored value: shows `format(value)`, gives `parse(text)`
// as it is typed, and '' while the text is not (yet) a value -- which it then
// says, with `why(text)`, once the person moves on.
function Typed({ value, onChange, format, parse, mask, why, full, children, className = '', style, onBlur, ...rest }) {
  const stored = value ?? ''
  const [text, setText] = useState(() => format(stored))
  const [sent, setSent] = useState(stored)
  const [left, setLeft] = useState(false)
  // Changed from outside (another record, a restored draft): show that.
  if (stored !== sent) { setSent(stored); setText(format(stored)) }

  const put = (next, now = parse(next) || '') => {
    setText(next)
    if (!next || now) setLeft(false)
    if (now !== stored) { setSent(now); onChange?.(now) }
  }
  const unread = !!text && !stored
  const invalid = unread && (left || text.length >= full)
  return (
    <div className="relative">
      <input type="text" autoComplete="off" data-no-case className={className}
        style={{ ...style, ...(invalid && { borderColor: '#dc2626' }) }}
        value={text} aria-invalid={invalid || undefined} data-unread={unread || undefined}
        onChange={e => { const raw = e.target.value; put(mask(raw, raw.length > text.length && e.target.selectionStart === raw.length)) }}
        onBlur={e => { setLeft(true); if (stored) setText(format(stored)); onBlur?.(e) }} {...rest} />
      {children?.(put)}
      {invalid && <div role="alert" className="text-[11px] mt-1" style={{ color: '#dc2626' }}>{why(text)}</div>}
    </div>
  )
}

/**
 * A date typed as mm/dd/yyyy on every machine; a native date field follows the
 * browser's language instead. Takes and gives yyyy-mm-dd. The calendar is a
 * shortcut for the mouse; Tab goes from field to field.
 */
export default function DateInput({ value, style, disabled, ...rest }) {
  const picker = useRef(null)
  const open = () => { try { picker.current.showPicker() } catch { picker.current?.focus() } }
  return (
    <Typed value={value} disabled={disabled} style={{ ...style, paddingRight: 30 }} inputMode="numeric" placeholder="mm/dd/yyyy"
      format={fmtDate} parse={parseUsDate} mask={maskDate} full={10}
      why={t => (t.length >= 10 ? 'This date does not exist (month first: mm/dd/yyyy).' : 'Enter the date as mm/dd/yyyy.')} {...rest}>
      {put => !disabled && (
        <>
          <input ref={picker} type="date" tabIndex={-1} aria-hidden="true" value={/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : ''}
            onChange={e => { if (e.target.value) put(fmtDate(e.target.value), e.target.value) }}
            className="absolute pointer-events-none" style={{ right: 8, top: 8, width: 1, height: 16, opacity: 0, border: 0, padding: 0 }} />
          <button type="button" tabIndex={-1} title="Open calendar" aria-label="Open calendar" onClick={open}
            className="absolute" style={{ right: 9, top: 9, color: '#5C6E8C' }}>
            <Calendar className="w-3.5 h-3.5" />
          </button>
        </>
      )}
    </Typed>
  )
}

/** A time typed as h:mm AM/PM. Takes and gives HH:MM. */
export function TimeInput(props) {
  return (
    <Typed placeholder="h:mm AM/PM" format={showTime} parse={parseUsTime} mask={maskTime} full={99}
      why={t => (/^\s*\d{1,2}:?\d{2}\s*$/.test(t) ? 'Add AM or PM.' : 'Enter the time as h:mm AM/PM.')} {...props} />
  )
}
