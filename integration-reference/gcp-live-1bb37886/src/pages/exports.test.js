// The files people download and feed to other tools keep the stored formats:
// dates as yyyy-mm-dd, whatever the screens show.
import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ csv: [] }))
vi.mock('../lib/exportCsv', () => ({ downloadCsv: (...a) => h.csv.push(a) }))
import { exportOrdersCsv } from './admin/AdminDashboard'
import { exportRow } from './client/ClientDashboard'
import { SAVED_ORDER } from '../test/savedDraft'

const order = { ...SAVED_ORDER, completed: '2026-12-20' }

describe('exports', () => {
  it('orders.csv', () => {
    exportOrdersCsv([order], { superAdmin: true })
    const [[name, columns]] = h.csv
    expect(name).toBe('orders.csv')
    const row = Object.fromEntries(columns.map((c) => [c.label, c.get(order)]))
    expect(row).toMatchObject({ Created: '2026-12-01', ETA: '2026-12-28', Completed: '2026-12-20' })
  })
  it('resolute-my-orders.xlsx', () => { expect(exportRow(order).Placed).toBe('2026-12-01') })
})
