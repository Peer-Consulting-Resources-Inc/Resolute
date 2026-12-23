import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import process from 'node:process'
import { fmtDate, fmtEffective, joinEffective, maskDate, parseUsDate, parseUsTime, showTime, splitEffective } from './dates'

// What a browser in that time zone shows (the zone is fixed when a process starts).
const ZONES = ['America/Los_Angeles', 'America/New_York', 'UTC', 'Asia/Kolkata']
const inEveryZone = (fn, values) => ZONES.map((TZ) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
  `import * as d from ${JSON.stringify(new URL('./dates.js', import.meta.url).href)}; console.log(JSON.stringify(${JSON.stringify(values)}.map(d.${fn})))`], { env: { ...process.env, TZ } })))

describe('stored dates are shown as mm/dd/yyyy', () => {
  it('the same day in every time zone; anything else as it is', () => {
    expect(inEveryZone('fmtDate', ['2026-12-02', '2026-12-02T23:59:00Z', '', null, 'on receipt'])).toEqual(Array(4).fill(['12/02/2026', '12/02/2026', '', '', 'on receipt']))
    expect(fmtDate(undefined)).toBe('')
  })
  it('moments in the reader\'s own time zone', () => {
    expect(inEveryZone('fmtInstant', ['2026-12-22T18:05:00Z', null, 'Just now']))
      .toEqual(['12/22/2026 10:05 AM', '12/22/2026 1:05 PM', '12/22/2026 6:05 PM', '12/22/2026 11:35 PM'].map((t) => [t, '', 'Just now']))
  })
})

describe('a date being typed', () => {
  const typed = (keys) => [...keys].reduce((t, k) => maskDate(t + k), '')
  it('gets its slashes by itself, or takes those typed', () => {
    expect([typed('12022026'), typed('12/02/2026'), typed('1/5/2026'), typed('5/6/2026'), typed('31122026'), typed('12-2-2026'), typed('120220269')])
      .toEqual(['12/02/2026', '12/02/2026', '01/05/2026', '05/06/2026', '31/12/2026', '12/02/2026', '12/02/2026'])
  })
  it('can be corrected: nothing is moved when something is deleted or changed inside', () => {
    expect([maskDate('12/02/', false), maskDate('12/02', false), maskDate('12/3/2026', false), maskDate('1x2/02/2026', false)]).toEqual(['12/02/', '12/02', '12/3/2026', '12/02/2026'])
  })
  it('pasted in the stored form is turned round', () => { expect(maskDate(' 2026-01-05T08:00')).toBe('01/05/2026') })
  it('is stored only when that day exists', () => {
    expect(['02/29/2028', '1/5/2026', '12/31/1899'].map(parseUsDate)).toEqual(['2028-02-29', '2026-01-05', '1899-12-31'])
    expect(['02/29/2026', '13/01/2026', '22/12/2026', '00/10/2026', '04/31/2026', '12/02/202', '12/02/26', '05/06/0202', '05/06/2202', '', null].map(parseUsDate)).toEqual(Array(11).fill(null))
  })
})

it('a typed time needs its half of the day', () => {
  expect(['8:30 am', '8:30 PM', '830p', '8a', '12:00 am', '12:15 pm', '14:30', '0015'].map(parseUsTime)).toEqual(['08:30', '20:30', '20:30', '08:00', '00:00', '12:15', '14:30', '00:15'])
  expect(['8:30', '08:00', '8', '13:00 pm', '8:75 am', '24:00', ''].map(parseUsTime)).toEqual(Array(7).fill(null))
  expect(['00:00', '08:05', '12:00', '23:59', ''].map(showTime)).toEqual(['12:00 AM', '8:05 AM', '12:00 PM', '11:59 PM', ''])
})

describe('the search effective date and time', () => {
  it('reads and prints as entered, in every time zone -- also a time the clocks skip', () => {
    expect(inEveryZone('fmtEffective', ['2026-12-02T08:00', '2026-03-08T02:30', '2026-12-02T00:00:00.000Z', '2026-12-22', '2026-12-22T', 'T08:30', '', null]))
      .toEqual(Array(4).fill(['12/02/2026 8:00 AM', '03/08/2026 2:30 AM', '12/02/2026 12:00 AM', '12/22/2026', '12/22/2026', '8:30 AM', '', '']))
  })
  it('is stored as before, and either half alone survives', () => {
    for (const s of ['', '2026-12-02T08:00', '2026-12-22T', 'T08:30']) { const { date, time } = splitEffective(s); expect(joinEffective(date, time)).toBe(s) }
    expect(fmtEffective('December 2')).toBe('December 2')
  })
})
