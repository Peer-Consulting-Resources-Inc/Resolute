// /api/messages, /api/activity and /api/orders/:id/activity wired into the REAL
// server (services/api/src/server.js): the real auth gate and the real messages
// and activity routers, repositories, rules and mappers, in registration order.
// express is replaced by a recording app + Router that dispatch like Express
// (path-prefix `use` with the mount path stripped for routers, `:param`
// segments, error handlers after next(err)) because it is not installed for the
// root test run. Firebase verification, identity resolution and the claims
// transaction are mocked; every other router is a pass-through. Pins: the
// routes sit behind the gate (401/403 before any database work), run in the
// gate-resolved caller's claims, and a database failure is a generic 500.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ decoded: null, appUser: null, dbError: null, claimed: [], queries: [] }))

vi.mock('express', () => {
  const express = () => {
    const app = { layers: [] }
    app.use = (...a) => { app.layers.push(typeof a[0] === 'string' ? { kind: 'use', path: a[0], fn: a[1] } : { kind: 'use', path: '', fn: a[0] }); return app }
    app.get = (path, fn) => { app.layers.push({ kind: 'get', path, fn }); return app }
    return app
  }
  express.json = () => (_req, _res, next) => next()
  const Router = () => {
    const routes = []
    const router = async (req, res, next) => {
      for (const r of routes) {
        if (r.method !== req.method.toLowerCase()) continue
        const m = r.re.exec(req.url)
        if (!m) continue
        req.params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]))
        return r.fn(req, res, next)
      }
      return next()
    }
    for (const m of ['get', 'post', 'patch', 'put', 'delete']) {
      router[m] = (path, fn) => {
        const keys = []
        const re = new RegExp(`^${path.replace(/:([A-Za-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)' })}$`)
        routes.push({ method: m, re, keys, fn })
        return router
      }
    }
    return router
  }
  return { default: express, Router }
})
vi.mock('../src/auth.js', () => ({
  verifyBearer: vi.fn(async (authz) => (authz === 'Bearer valid' ? h.decoded : null)),
  resolveAppUser: vi.fn(async () => h.appUser),
}))
const ORDER = { id: 'RTS-1', client_code: 'CL01', status: 'typing', priority: 'normal', progress: 50, created: '2026-11-01',
  workflow: {}, completed_dates: {}, completed_by: {}, updated_at: '2026-11-30T10:00:00.000001Z' }
vi.mock('../src/db.js', () => ({
  withUserClaims: vi.fn(async (user, fn) => {
    h.claimed.push(user)
    if (h.dbError) throw h.dbError
    return fn({ query: async (sql, params) => {
      const q = sql.replace(/\s+/g, ' ').trim()
      h.queries.push({ sql: q, params })
      if (/^select public\.is_admin\(\) as admin, public\.can_work_production\(\)/.test(q)) return { rows: [{ admin: false, production: false, client_code: 'CL01' }] }
      if (/order_is_my_work\(\$1\) as ok$/.test(q)) return { rows: [{ ok: true }] }
      if (/from public\.orders o left join public\.clients c/.test(q)) return { rows: [ORDER] }
      if (/from public\.order_events e/.test(q)) {
        return { rows: [{ id: '9', order_id: 'RTS-1', kind: 'order.placed', type: 'new', action: 'Order RTS-1 placed', actor: 'Client', meta: {}, created_at: '2026-11-30T10:00:00.000000Z' }] }
      }
      if (/support_messages/.test(q)) {
        return { rows: [{ id: '0a1b2c3d-0000-4000-8000-0000000000e1', client_code: 'CL01', order_id: 'RTS-1', sender: 'client', visibility: 'client',
          body: 'hi', author: 'Taylor Brooks', mine: true, created_at: '2026-11-30T10:00:00.000000Z' }] }
      }
      throw new Error(`unscripted query: ${q}`)
    } })
  }),
  withServiceRole: vi.fn(() => { throw new Error('service_role must not be used') }),
}))
const pass = (_req, _res, next) => next()
vi.mock('../src/routes/orders.js', () => ({ ordersRouter: pass }))
vi.mock('../src/routes/charges.js', () => ({ chargesRouter: pass }))
vi.mock('../src/routes/clients.js', () => ({ clientsRouter: pass }))
vi.mock('../src/routes/adminUsers.js', () => ({ adminUsersRouter: pass }))
vi.mock('../src/routes/documents.js', () => ({ documentsRouter: pass }))
vi.mock('../src/routes/documentFiles.js', () => ({ documentFilesRouter: () => pass }))
vi.mock('../src/routes/fulfillment.js', () => ({ fulfillmentRouter: pass }))
vi.mock('../src/routes/payments.js', () => ({ paymentsRouter: pass }))
vi.mock('../src/routes/notifications.js', () => ({ notificationsRouter: pass }))

const { createServer } = await import('../src/server.js')
const db = await import('../src/db.js')

async function request(app, { method = 'GET', url, headers = {}, body = {} }) {
  const [path, qs] = url.split('?')
  const req = { method, url: path, path, headers, body, params: {}, query: Object.fromEntries(new URLSearchParams(qs || '')) }
  const res = { statusCode: 200, headers: {}, body: undefined,
    set(k, v) { this.headers[k] = v; return this }, status(s) { this.statusCode = s; return this }, json(b) { this.body = b; return this } }
  let err = null
  for (const layer of app.layers) {
    if (res.body !== undefined) break
    const matches = layer.kind === 'get' ? method === 'GET' && path === layer.path : path.startsWith(layer.path)
    if (!matches) continue
    const isErrorHandler = layer.fn.length === 4
    if (!!err !== isErrorHandler) continue
    let called = false
    const next = (e) => { called = true; if (e) err = e }
    req.url = layer.kind === 'use' ? path.slice(layer.path.length) || '/' : path
    await (isErrorHandler ? layer.fn(err, req, res, next) : layer.fn(req, res, next))
    if (!called && res.body === undefined) break
  }
  return res
}

const ID = '0a1b2c3d-0000-4000-8000-0000000000c1'
const ROUTES = [['GET', '/api/messages'], ['GET', '/api/messages?orderId=RTS-1'], ['POST', '/api/messages'],
  ['GET', '/api/activity'], ['GET', '/api/orders/RTS-1/activity']]
let app
beforeEach(() => {
  Object.assign(h, { decoded: { uid: 'fb-uid', email: 'client@example.test' }, appUser: { id: ID, role: 'client', email: 'client@example.test' },
    dbError: null, claimed: [], queries: [] })
  app = createServer()
})
const authed = { authorization: 'Bearer valid' }

describe('/api/messages and the activity trail in the server', () => {
  it('are mounted after the auth gate, in the deployed order (messages, activity, then notifications)', () => {
    const at = (p) => app.layers.findIndex((l) => l.kind === 'use' && l.path === p)
    const gate = at('/api')
    const messages = at('/api/messages')
    const activity = app.layers.findIndex((l, i) => i > messages && l.kind === 'use' && l.path === '/api')
    const notifications = at('/api/notifications')
    expect(gate).toBeGreaterThan(-1)
    expect([messages > gate, activity > messages, notifications > activity]).toEqual([true, true, true])
  })
  it('401 without a valid bearer token, for every route -- before any database work', async () => {
    for (const [method, url] of ROUTES) {
      for (const headers of [{}, { authorization: 'Bearer forged' }]) {
        const res = await request(app, { method, url, headers, body: { orderId: 'RTS-1', text: 'x' } })
        expect([res.statusCode, res.body]).toEqual([401, { error: 'unauthenticated' }])
      }
    }
    expect(h.claimed).toEqual([])
  })
  it('403 for an account without a provisioned profile -- before any database work', async () => {
    h.appUser = null
    for (const [method, url] of ROUTES) {
      const res = await request(app, { method, url, headers: authed, body: { orderId: 'RTS-1', text: 'x' } })
      expect([res.statusCode, res.body]).toEqual([403, { error: 'no profile for this account' }])
    }
    expect(h.claimed).toEqual([])
  })
  it('each route answers as the gate-resolved caller (never an identity from the request)', async () => {
    const list = await request(app, { url: '/api/messages?orderId=RTS-1', headers: { ...authed, 'x-user-id': 'someone-else' } })
    const sent = await request(app, { method: 'POST', url: '/api/messages', headers: authed, body: { orderId: 'RTS-1', text: 'hi' } })
    const trail = await request(app, { url: '/api/orders/RTS-1/activity', headers: authed })
    const recent = await request(app, { url: '/api/activity?limit=5', headers: authed })
    expect([list.statusCode, list.body.messages.length, sent.statusCode, sent.body.from, trail.statusCode, trail.body.events[0].kind,
      recent.statusCode, recent.body.events.length]).toEqual([200, 1, 201, 'client', 200, 'order.placed', 200, 1])
    expect(h.claimed).toEqual([h.appUser, h.appUser, h.appUser, h.appUser])
    expect(h.queries.find((q) => /from public\.order_events e where e\.kind is not null/.test(q.sql)).params).toEqual([5])
    expect(db.withServiceRole).not.toHaveBeenCalled()
  })
  it('a malformed request is the route\'s 400, not the error handler, and touches no database', async () => {
    const res = await request(app, { method: 'POST', url: '/api/messages', headers: authed, body: { orderId: 'RTS-1', text: 'x', sender: 'support' } })
    expect([res.statusCode, res.body]).toEqual([400, { error: 'sender is decided by the server from your account, not by the request' }])
    expect(h.claimed).toEqual([])
  })
  it('a database failure is a generic 500 -- no details leak, never an empty list', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.dbError = Object.assign(new Error('relation "public.support_messages" does not exist on 10.20.0.5'), { code: '42P01' })
    for (const url of ['/api/messages', '/api/activity', '/api/orders/RTS-1/activity']) {
      const res = await request(app, { url, headers: authed })
      expect([res.statusCode, res.body]).toEqual([500, { error: 'internal error' }])
    }
    spy.mockRestore()
  })
})
