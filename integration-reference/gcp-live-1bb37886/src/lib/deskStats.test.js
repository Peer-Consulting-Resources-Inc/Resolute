import { test, expect } from 'vitest'
import { monthlyVolume, clientStats } from './deskStats'

test('monthly volume counts the rows per month, last six months up to today; empty is zeros', () => {
  const orders = [
    { created: '2026-10-02', status: 'delivered', completed: '2026-10-20' },
    { created: '2026-10-28T09:00:00Z', status: 'typing', completed: null },
    { created: '2026-09-30', status: 'delivered', completed: '2026-10-01' },
    { created: '2026-05-01', status: 'received' },                      // seven months ago: outside the window
    { created: '2027-01-01', status: 'received' },                      // the future: outside
  ]
  const v = monthlyVolume(orders, 6, '2026-10-29')
  expect(v.map(x => x.month)).toEqual(['May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct'])
  expect(v.at(-1)).toEqual({ month: 'Oct', orders: 2, delivered: 2 })
  expect(v.at(-2)).toEqual({ month: 'Sep', orders: 1, delivered: 0 })
  expect(v[0]).toEqual({ month: 'May', orders: 1, delivered: 0 })
  expect(monthlyVolume([], 3, '2026-01-15')).toEqual([
    { month: 'Nov', orders: 0, delivered: 0 }, { month: 'Dec', orders: 0, delivered: 0 }, { month: 'Jan', orders: 0, delivered: 0 }])
  expect(monthlyVolume(null, 1, '2026-10-29')).toEqual([{ month: 'Oct', orders: 0, delivered: 0 }])
})

test('client figures come from the client\'s own rows; none is an honest zero', () => {
  expect(clientStats([])).toMatchObject({ active: 0, completedYtd: 0, rush: 0, turnaround: '—' })
})
