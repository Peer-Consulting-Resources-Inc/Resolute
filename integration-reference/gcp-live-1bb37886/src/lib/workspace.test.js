// Who may open which portal, where people land, and which orders on the
// production desk are theirs. The server decides permissions; this is display.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { canEnter, homeFor, landingFor, rememberWorkspace, forgetWorkspace, worksOnDesk } from './workspace'

const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) } }
beforeEach(() => { globalThis.sessionStorage = store() })
afterEach(() => { delete globalThis.sessionStorage })

describe('portals', () => {
  it('an admin may enter Admin and Production; everyone else only their own', () => {
    const table = Object.fromEntries(['admin', 'user', 'client'].map(role => [role, ['admin', 'user', 'client'].filter(area => canEnter(role, area))]))
    expect(table).toEqual({ admin: ['admin', 'user'], user: ['user'], client: ['client'] })
    expect(canEnter(undefined, 'user')).toBe(false)
  })

  it('an admin returns to the workspace used last in this tab, until signing out; nobody else is affected', () => {
    expect(homeFor('admin')).toBe('/admin')
    rememberWorkspace('user')
    expect([homeFor('admin'), homeFor('user'), homeFor('client')]).toEqual(['/user', '/user', '/client'])
    forgetWorkspace()
    expect(homeFor('admin')).toBe('/admin')
  })

  it('works without session storage', () => {
    delete globalThis.sessionStorage
    rememberWorkspace('user'); forgetWorkspace()
    expect(homeFor('admin')).toBe('/admin')
  })

  it('signing in goes to the page asked for only when that role may open it', () => {
    expect(landingFor('admin', '/user/orders/RTS-1?tab=messages')).toBe('/user/orders/RTS-1?tab=messages')
    expect(['/user', '/admin', '/user?x=1', '/'].map(from => landingFor('admin', from))).toEqual(['/user', '/admin', '/user?x=1', '/admin'])
    expect(landingFor('user', '/user/orders/RTS-1')).toBe('/user/orders/RTS-1')
    expect(landingFor('user', '/admin/orders/RTS-1')).toBe('/user')
    expect(landingFor('client', '/user/orders/RTS-1')).toBe('/client')
    expect(landingFor('admin', '/client/orders/RTS-1')).toBe('/admin')
    for (const odd of [undefined, null, 7, '', '/', '//evil.test/user/', 'https://evil.test/admin/', '/adminx/y']) expect(landingFor('admin', odd)).toBe('/admin')
  })
})

describe('the production desk', () => {
  const order = (over) => ({ status: 'typing', assignedTo: 'user', assignedUserId: 'u1', ...over })
  it('a production user works only their own orders', () => {
    const me = { id: 'u1', role: 'user' }
    expect(worksOnDesk(order(), me)).toBe(true)
    expect(worksOnDesk(order({ assignedUserId: 'u2' }), me)).toBe(false)
    expect(worksOnDesk(order({ assignedUserId: null }), me)).toBe(false)
    expect(worksOnDesk(order({ assignedTo: 'admin' }), me)).toBe(false)
  })
  it('an admin works any order on the desk, but not one parked with Admin or cancelled', () => {
    const admin = { id: 'a1', role: 'admin' }
    expect([order(), order({ assignedUserId: null })].every(o => worksOnDesk(o, admin))).toBe(true)
    expect([order({ assignedTo: 'admin' }), order({ assignedTo: null }), order({ status: 'cancelled' })].some(o => worksOnDesk(o, admin))).toBe(false)
  })
  it('a client works none', () => { expect(worksOnDesk(order(), { id: 'c1', role: 'client' })).toBe(false) })
})
