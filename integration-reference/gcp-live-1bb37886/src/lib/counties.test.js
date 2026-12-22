// The county list, how a stored county is written, and the order-form field.
import { describe, it, expect, vi, afterEach } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import fs from 'node:fs'
import { countyLabel, countyOptions, placeLine } from './counties'
import { rowErrors } from '../pages/client/BulkImport'
import { US_STATES } from '../data/mockData'

const LIST = JSON.parse(fs.readFileSync(new URL('../../public/us-counties.json', import.meta.url), 'utf8'))

describe('the list', () => {
  it('has every county, parish, borough and independent city once', () => {
    expect(Object.keys(LIST).sort()).toEqual(US_STATES.map(s => s.code).sort())
    const n = Object.fromEntries(Object.entries(LIST).map(([k, v]) => [k, v.length]))
    expect(n).toMatchObject({ AK: 30, CT: 8, DC: 1, LA: 64, MD: 24, MO: 115, NV: 17, TX: 254, VA: 133 })
    expect(Object.values(n).reduce((a, b) => a + b)).toBe(3143)
    for (const names of Object.values(LIST)) { expect(new Set(names).size).toBe(names.length); expect(names.every(x => x && x === x.trim() && x.length <= 120)).toBe(true) }
  })
  it('offers each stored name with its kind, starting with the name', () => {
    for (const [state, names] of Object.entries(LIST)) for (const o of countyOptions(names, state)) expect(o.label.startsWith(o.value)).toBe(true)
    const label = (state, name) => countyOptions(LIST[state], state).find(o => o.value === name).label
    expect([label('TX', 'Harris'), label('LA', 'Orleans'), label('MD', 'Baltimore'), label('MD', 'Baltimore City'), label('VA', 'Alexandria'), label('AK', 'Anchorage')])
      .toEqual(['Harris County', 'Orleans Parish', 'Baltimore County', 'Baltimore City (independent city)', 'Alexandria (independent city)', 'Anchorage (municipality)'])
  })
})

describe('countyLabel', () => {
  it.each([
    ['Harris', 'TX', 'Harris County'], ['Miami-Dade', 'Florida', 'Miami-Dade County'], ['Hillsborough', 'FL', 'Hillsborough County'],
    ['Orleans', 'LA', 'Orleans Parish'], ['Orleans', 'Louisiana', 'Orleans Parish'],
    ['Juneau', 'AK', 'Juneau City and Borough'], ['Nome', 'AK', 'Nome Census Area'], ['Denali', 'AK', 'Denali Borough'], ['Anchorage', 'AK', 'Municipality of Anchorage'],
    ['Alexandria', 'VA', 'City of Alexandria'], ['Fairfax', 'VA', 'Fairfax County'], ['Fairfax City', 'VA', 'Fairfax City'], ['Charles City', 'VA', 'Charles City County'], ['James City', 'VA', 'James City County'],
    ['Carson City', 'NV', 'Carson City'], ['St. Louis', 'MO', 'St. Louis County'], ['St. Louis City', 'MO', 'St. Louis City'], ['District of Columbia', 'DC', 'District of Columbia'],
    ['Harris County', 'TX', 'Harris County'], ['harris county, TX', 'TX', 'harris county, TX'], ['Somewhere Else', '', 'Somewhere Else County'], ['Harris', undefined, 'Harris County'],
    ['', 'TX', ''], [null, 'TX', ''], [undefined, undefined, ''], ['  ', 'TX', ''],
  ])('%s, %s', (county, state, want) => { expect(countyLabel(county, state)).toBe(want) })
  it('placeLine joins only what there is', () => {
    expect([placeLine('Harris', 'TX'), placeLine('', 'TX'), placeLine('Harris', null), placeLine(null, undefined)]).toEqual(['Harris, TX', 'TX', 'Harris', ''])
  })
})

describe('Bulk Import', () => {
  it('accepts a county that is not on the list, and still needs one', () => {
    expect(rowErrors({ searchType: 'Full Search', state: 'TX', county: 'Nowhere Territory' })).toEqual([])
    expect(rowErrors({ searchType: 'Full Search', state: 'TX', county: ' ' })).toEqual(['county'])
  })
})

describe('CountyField', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })
  // A fresh module each time, with the list already read (or not).
  const field = async (props, response) => {
    vi.resetModules()
    vi.stubGlobal('fetch', async () => response ?? { ok: true, json: async () => LIST })
    const { loadCounties } = await import('./counties'); await loadCounties()
    const { default: CountyField } = await import('../components/CountyField')
    return renderToStaticMarkup(React.createElement(CountyField, { onChange() {}, value: '', ...props }))
  }
  it('lists the state\'s counties and "Other"', async () => {
    const out = await field({ state: 'LA', value: 'Orleans' })
    expect(out).toContain('<option value="Orleans" selected="">Orleans Parish</option>')
    expect(out).toContain('Other (type it)'); expect(out).not.toContain('<input'); expect(out).not.toContain('Harris County')
  })
  it('keeps a value that is not on the list as typed text', async () => {
    const out = await field({ state: 'TX', value: 'Harris County (north)' })
    expect(out).toMatch(/selected="">Other \(type it\)/); expect(out).toContain('value="Harris County (north)"')
  })
  it('waits for a state', async () => { expect(await field({ state: '' })).toMatch(/<select[^>]*disabled=""/) })
})
