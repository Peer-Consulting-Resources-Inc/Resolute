import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dropLienDraft, dropLienDrafts, keepLienDraft, lienDraftKey, readLienDraft } from './lienDrafts'

// Object.keys(localStorage) lists the entries, as in a browser.
beforeEach(() => vi.stubGlobal('localStorage', Object.create({
  getItem(k) { return this[k] ?? null }, setItem(k, v) { this[k] = String(v) }, removeItem(k) { delete this[k] },
})))
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('one per person, order and requirement; signing out removes only one\'s own', () => {
  const mine = lienDraftKey('u1', 'RTS-1', 'r1'), theirs = lienDraftKey('u10', 'RTS-1', 'r1')
  keepLienDraft(mine, { lender: 'A' }); keepLienDraft(theirs, { lender: 'B' }); localStorage.setItem('other', 'x')
  expect([readLienDraft(mine).draft, readLienDraft(theirs).draft, readLienDraft(lienDraftKey('u1', 'RTS-1', 'r2'))]).toEqual([{ lender: 'A' }, { lender: 'B' }, null])
  dropLienDrafts('u1')
  expect(Object.keys(localStorage)).toEqual([theirs, 'other'])
  dropLienDraft(theirs)
  expect(Object.keys(localStorage)).toEqual(['other'])
})
it('a week old, damaged or unreadable: nothing', () => {
  const key = lienDraftKey('u1', 'RTS-1', 'r1')
  vi.useFakeTimers()
  keepLienDraft(key, { lender: 'A' }); vi.advanceTimersByTime(7 * 864e5)
  expect([readLienDraft(key), Object.keys(localStorage)]).toEqual([null, []])
  localStorage.setItem(key, '{'); expect([readLienDraft(key), Object.keys(localStorage)]).toEqual([null, []])
  vi.stubGlobal('localStorage', { getItem() { throw new Error('denied') }, setItem() { throw new Error('full') } })
  keepLienDraft(key, {}); dropLienDraft(key); dropLienDrafts('u1')
  expect(readLienDraft(key)).toBeNull()
})
