// The Production workspace as a production user and as an admin see it.
import { describe, it, expect, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

const ORDERS = [
  { id: 'RTS-MINE', type: 'Full Search', state: 'TX', county: 'Harris', status: 'screening', assignedTo: 'user', assignedUserId: 'u1', clientCode: 'CL01', completedDates: {}, workflow: {} },
  { id: 'RTS-THEIRS', type: 'Full Search', state: 'TX', county: 'Harris', status: 'screening', assignedTo: 'user', assignedUserId: 'u2', clientCode: 'CL01', completedDates: {}, workflow: {} },
  { id: 'RTS-PARKED', type: 'Full Search', state: 'TX', county: 'Harris', status: 'screening', assignedTo: 'admin', assignedUserId: null, clientCode: 'CL01', completedDates: {}, workflow: {} },
]
const h = vi.hoisted(() => ({ user: null }))
vi.mock('../../components/Layout', () => ({ default: ({ children }) => <main>{children}</main> }))
vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: h.user }) }))
vi.mock('../../context/OrderContext', () => ({ useOrders: () => ({ orders: ORDERS }), useOrderActivity: () => [] }))
vi.mock('../../context/SupportContext', () => ({ useSupport: () => ({ getOrderThread: () => [], getOrderNotes: () => [] }) }))
vi.mock('../../context/FulfillmentContext', () => ({ useFulfillmentStore: () => ({ byOrder: {}, ensure: () => {} }) }))
vi.mock('../../lib/useProfiles', () => ({ useProfiles: () => [{ id: 'u1', name: 'Uma One' }, { id: 'u2', name: 'Ugo Two' }] }))

const { default: OperatorDashboard } = await import('./OperatorDashboard')
const at = (path, user) => {
  h.user = user
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}><Routes><Route path="/user/*" element={<OperatorDashboard />} /></Routes></MemoryRouter>)
}
const USER = { id: 'u1', role: 'user', name: 'Uma One' }, ADMIN = { id: 'a1', role: 'admin', name: 'Ada' }

describe('desk', () => {
  it('a production user sees only their own orders and today\'s wording', () => {
    const out = at('/user', USER)
    expect(out).toContain('RTS-MINE')
    expect(out).not.toContain('RTS-THEIRS'); expect(out).not.toContain('Assigned to'); expect(out).toContain('Orders assigned to you.')
  })
  it('an admin sees every order on the desk with its owner, not those parked with Admin', () => {
    const out = at('/user', ADMIN)
    expect(out).toContain('RTS-MINE'); expect(out).toContain('RTS-THEIRS'); expect(out).not.toContain('RTS-PARKED')
    expect(out).toContain('Assigned to Ugo Two')
  })
})

describe('order page', () => {
  it('another person\'s order is view-only for a production user', () => {
    const out = at('/user/orders/RTS-THEIRS', USER)
    expect(out).toContain('View only'); expect(out).not.toContain('Assign search to')
  })
  it('an admin may work it, told whose it is and whose name is recorded', () => {
    const out = at('/user/orders/RTS-THEIRS', ADMIN)
    expect(out).toContain('Assign search to'); expect(out).toContain('This stage is assigned to Ugo Two'); expect(out).toContain('recorded under your name')
  })
  it('the owner is not shown that note', () => {
    const out = at('/user/orders/RTS-MINE', USER)
    expect(out).toContain('Assign search to'); expect(out).not.toContain('recorded under your name')
  })
  it('an order parked with Admin is view-only for an admin here too', () => {
    expect(at('/user/orders/RTS-PARKED', ADMIN)).toContain('View only')
  })
})
