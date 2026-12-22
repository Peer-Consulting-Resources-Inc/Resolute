// County names: the list behind the order forms, and how a stored one is written.
//
// Orders store the bare name ("Harris", "Orleans"), or whatever was typed or
// imported. Louisiana has parishes, Alaska boroughs and census areas, and some
// cities belong to no county, so the word that follows a name depends on it.
import { stateCode } from '../data/mockData'

const words = (s) => new Set(s.split('|'))
// The cities of Virginia that are listed by their bare name. The four that share
// a county's name (Fairfax, Franklin, Richmond, Roanoke) are listed as "… City".
const VA_CITIES = words('Alexandria|Bristol|Buena Vista|Charlottesville|Chesapeake|Colonial Heights|Covington|Danville|Emporia|Falls Church|Fredericksburg|Galax|Hampton|Harrisonburg|Hopewell|Lexington|Lynchburg|Manassas|Manassas Park|Martinsville|Newport News|Norfolk|Norton|Petersburg|Poquoson|Portsmouth|Radford|Salem|Staunton|Suffolk|Virginia Beach|Waynesboro|Williamsburg|Winchester')
const AK_AREAS = words('Aleutians West|Bethel|Chugach|Copper River|Dillingham|Hoonah-Angoon|Kusilvak|Nome|Prince of Wales-Hyder|Southeast Fairbanks|Valdez-Cordova|Yukon-Koyukuk')
const AK_CITY_BOROUGHS = words('Juneau|Sitka|Wrangell|Yakutat')
const AK_MUNICIPALITIES = words('Anchorage|Skagway')

// Written out already: "Harris County", "Orleans Parish", "Baltimore City".
const WRITTEN = /\b(county|parish|borough|census area|municipality|city)(\s*,.*)?$/i
const isWritten = (name, code) => (WRITTEN.test(name) || (code === 'DC' && /^district of columbia$/i.test(name)))
  && !(code === 'VA' && /^(charles|james) city$/i.test(name))   // two counties so named

/** A county as it is written in a sentence: "Harris County", "Orleans Parish",
 *  "City of Alexandria". '' when there is none. */
export function countyLabel(county, state) {
  const name = String(county ?? '').trim(), code = stateCode(state)
  if (!name || isWritten(name, code)) return name
  if (code === 'LA') return `${name} Parish`
  if (code === 'VA' && VA_CITIES.has(name)) return `City of ${name}`
  if (code === 'AK') {
    if (AK_AREAS.has(name)) return `${name} Census Area`
    if (AK_CITY_BOROUGHS.has(name)) return `${name} City and Borough`
    return AK_MUNICIPALITIES.has(name) ? `Municipality of ${name}` : `${name} Borough`
  }
  return `${name} County`
}

/** "Harris, TX" -- only the parts there are. */
export const placeLine = (county, state) => [county, state].filter(Boolean).join(', ')

/** The list entries of one state for a <select>: the stored name, and that name
 *  first in the label so typing on the keyboard still finds it. */
export const countyOptions = (names, state) => names.map(name => {
  const label = countyLabel(name, state)
  const city = label.startsWith('City of ') || / City$/.test(label)
  return { value: name, label: city ? `${name} (independent city)` : label.startsWith(name) ? label : `${name} (municipality)` }
})

// { STATE: [names] } from public/, fetched once. A failed read is tried again by
// the next form that needs it; until then the county is typed.
let list = null, loading = null
export const countiesNow = () => list
export function loadCounties() {
  if (list) return Promise.resolve(list)
  loading ??= fetch(`${import.meta.env.BASE_URL}us-counties.json`)
    .then(r => (r.ok ? r.json() : null))
    .catch(() => null)
    .then(d => { loading = null; list = d; return d })
  return loading
}
