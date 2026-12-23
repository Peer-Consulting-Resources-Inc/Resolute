// Dates as people here read and type them: mm/dd/yyyy, times h:mm AM/PM. Stored
// values stay as they are (yyyy-mm-dd, timestamps); only what is shown or typed
// goes through here. Imported by the GCP provider, so it must run in plain Node.

/** A stored date, or the date in a longer stored value, as mm/dd/yyyy. Never through Date: that would move the day. */
export const fmtDate = (stored) => {
  const s = stored == null ? '' : String(stored)
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  return m ? `${m[2].padStart(2, '0')}/${m[3].padStart(2, '0')}/${m[1]}` : s
}

const two = (n) => String(n).padStart(2, '0')
/** 24-hour hours and minutes as h:mm AM/PM. */
export const fmtTime = (h, min) => `${h % 12 || 12}:${two(min)} ${h < 12 ? 'AM' : 'PM'}`

/** A moment (timestamp, Date or epoch ms) in this browser's time zone: mm/dd/yyyy h:mm AM/PM. */
export const fmtInstant = (at) => {
  if (at == null || at === '') return ''
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return String(at)
  return `${two(d.getMonth() + 1)}/${two(d.getDate())}/${d.getFullYear()} ${fmtTime(d.getHours(), d.getMinutes())}`
}
/** Today where the person sits, as stored. */
export const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}` }

/** mm/dd/yyyy as typed -> yyyy-mm-dd, or null when it is not (yet) a real date. */
export const parseUsDate = (text) => {
  const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/.exec(text || '')
  if (!m) return null
  const [month, day, year] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const d = new Date(Date.UTC(year, month - 1, day))
  // Outside these years it is a slip, such as 0202 or 2202.
  return year >= 1600 && year < 2200 && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? `${m[3]}-${two(month)}-${two(day)}` : null
}

/**
 * What a date field shows while it is typed in. Slashes come by themselves after
 * two digits; 1/5/2026, 01-05-2026 and a pasted 2026-01-05 work too. A day typed
 * first (31122026) is never turned into another date: it stays, and is refused.
 * `reflow` is false when something was deleted or changed in the middle: then
 * only stray characters go.
 */
export const maskDate = (text, reflow = true) => {
  const iso = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(text)
  if (iso) return `${two(iso[2])}/${two(iso[3])}/${iso[1]}`
  const s = text.replace(/[-. ]/g, '/').replace(/[^\d/]/g, '')
  if (!reflow) return s.slice(0, 12)
  const part = ['', '', '']
  let i = 0
  const close = () => { part[i] = part[i].padStart(2, '0'); i += 1 }
  for (const ch of s) {
    if (ch === '/') { if (i < 2 && part[i]) close() }
    else if (i === 2) part[2] = (part[2] + ch).slice(0, 4)
    else {
      part[i] += ch
      if (part[i].length === 2) close()
    }
  }
  return part.slice(0, i + 1).join('/')
}

/** A stored HH:MM as h:mm AM/PM. */
export const showTime = (hhmm) => { const m = /^(\d{2}):(\d{2})$/.exec(hhmm || ''); return m ? fmtTime(Number(m[1]), m[2]) : String(hhmm ?? '') }
/** A time as typed (8:30 am, 8a, 830p, 14:30) -> HH:MM, or null. 8:30 alone could be either half of the day: null. */
export const parseUsTime = (text) => {
  const half = /^\s*(\d{1,2})(?::?(\d{2}))?\s*([ap])\.?\s*(?:m\.?)?\s*$/i.exec(text || '')
  const day = /^\s*(\d{1,2}):?(\d{2})\s*$/.exec(text || '')
  const m = half || day
  if (!m) return null
  let h = Number(m[1])
  const min = m[2] || '00'
  if (Number(min) > 59) return null
  if (half) { if (h < 1 || h > 12) return null; h = (h % 12) + (/a/i.test(m[3]) ? 0 : 12) } else if (h > 23 || (h > 0 && h < 13)) return null
  return `${two(h)}:${min}`
}
export const maskTime = (text) => text.toUpperCase().replace(/[^\dAPM:. ]/g, '').slice(0, 10)

/**
 * The search effective date and time: the wall-clock reading as entered, never
 * converted between time zones. Stored as before, yyyy-mm-ddThh:mm; with only a
 * date 'yyyy-mm-ddT', with only a time 'Thh:mm'. A value of another form is kept
 * and shown as it is.
 */
export const splitEffective = (stored) => {
  const s = String(stored ?? '')
  const m = /^(\d{4}-\d{2}-\d{2})?(?:[T ](\d{2}:\d{2})?.*)?$/.exec(s)
  return m ? { date: m[1] || '', time: m[2] || '' } : { date: s, time: '' }
}
export const joinEffective = (date, time) => (date || time ? `${date}T${time}` : '')
export const fmtEffective = (stored) => {
  const { date, time } = splitEffective(stored)
  return [fmtDate(date), showTime(time)].filter(Boolean).join(' ')
}
