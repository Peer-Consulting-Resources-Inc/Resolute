// /api/notifications wired into the REAL server (services/api/src/server.js):
// the real auth gate, the real notifications router, repository, rules and
// mapper, in their registration order. express is replaced by a small
// recording app + Router that dispatch like Express (path-prefix `use` with the
// mount path stripped for routers, error handlers after next(err)) because it is
// not installed for the root test run. Firebase verification, identity
// resolution and the claims transaction are mocked; every other router is a
// pass-through. Pins: the routes sit behind the gate (401/403 before any
// database work), run in the gate-resolved caller's claims -- never an identity
// from the request -- and a database failure is a generic 500.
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
      const r = routes.find((x) => x.method === req.method.toLowerCase() && x.path === req.url)
      return r ? r.fn(req, res, next) : next()
    }
    for (const m of ['get', 'post', 'patch', 'put', 'delete']) router[m] = (path, fn) => { routes.push({ method: m, path, fn }); return router }
    return router
  }
  return { default: express, Router }
})
vi.mock('../src/auth.js', () => ({
  verifyBearer: vi.fn(async (authz) => (authz === 'Bearer valid' ? h.decoded : null)),
  resolveAppUser: vi.fn(async () => h.appUser),
}))
vi.mock('../src/db.js', () => ({
  withUserClaims: vi.fn(async (user, fn) => {
    h.claimed.push(user)
    if (h.dbError) throw h.dbError
    return fn({ query: async (sql, params) => {
      h.queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
      if (/from public\.notifications n order by/.test(sql)) {
        return { rows: [{ id: '41', kind: 'message.reply', order_id: 'RTS-9', target: 'messages', title: 'New message from Resolute on RTS-9',
          body: 'hello', created_at: '2026-11-30T10:00:00.000000Z', read_at: null }] }
      }
      if (/as unread from public\.notifications/.test(sql)) return { rows: [{ unread: 1 }] }
      if (/notifications_mark_read/.test(sql)) return { rows: [{ n: 1 }] }
      if (/notifications_mark_all_read/.test(sql)) return { rows: [{ n: 0 }] }
      throw new Error(`unscripted query: ${sql}`)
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
vi.mock('../src/routes/messages.js', () => ({ messagesRouter: pass }))
vi.mock('../src/routes/activity.js', () => ({ activityRouter: pass }))

const { createServer } = await import('../src/server.js')
const db = await import('../src/db.js')

async function request(app, { method = 'GET', url, headers = {}, body = {} }) {
  const [path, qs] = url.split('?')
  const req = { method, url: path, path, headers, body, query: Object.fromEntries(new URLSearchParams(qs || '')) }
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
let app
beforeEach(() => {
  Object.assign(h, { decoded: { uid: 'fb-uid', email: 'client@example.test' }, appUser: { id: ID, role: 'client', email: 'client@example.test' },
    dbError: null, claimed: [], queries: [] })
  db.withUserClaims.mockClear()
  app = createServer()
})
const authed = { authorization: 'Bearer valid' }

describe('/api/notifications in the server', () => {
  it('is mounted after the auth gate', () => {
    const gate = app.layers.findIndex((l) => l.kind === 'use' && l.path === '/api')
    const mount = app.layers.findIndex((l) => l.kind === 'use' && l.path === '/api/notifications')
    expect(gate).toBeGreaterThan(-1)
    expect(mount).toBeGreaterThan(gate)
  })
  it('401 without a valid bearer token, for every route -- before any database work', async () => {
    for (const [method, url] of [['GET', '/api/notifications'], ['POST', '/api/notifications/read'], ['POST', '/api/notifications/read-all']]) {
      for (const headers of [{}, { authorization: 'Bearer forged' }]) {
        const res = await request(app, { method, url, headers, body: { ids: [1] } })
        expect([res.statusCode, res.body]).toEqual([401, { error: 'unauthenticated' }])
      }
    }
    expect(h.claimed).toEqual([])
  })
  it('403 for an account without a provisioned profile -- before any database work', async () => {
    h.appUser = null
    const res = await request(app, { url: '/api/notifications', headers: authed })
    expect([res.statusCode, res.body]).toEqual([403, { error: 'no profile for this account' }])
    expect(h.claimed).toEqual([])
  })
  it('GET runs in the gate-resolved caller\'s claims; identity in the request is ignored', async () => {
    const res = await request(app, { url: '/api/notifications?limit=20', headers: { ...authed, 'x-user-id': 'someone-else' } })
    expect([res.statusCode, res.headers['Cache-Control']]).toEqual([200, 'no-store'])
    expect(res.body).toEqual({ unread: 1, notifications: [{ id: '41', kind: 'message.reply', orderId: 'RTS-9', target: 'messages',
      title: 'New message from Resolute on RTS-9', body: 'hello', createdAt: '2026-11-30T10:00:00.000000Z', readAt: null, read: false }] })
    expect(h.claimed).toEqual([h.appUser])
    expect(h.queries[0].params).toEqual([20])
    expect(db.withServiceRole).not.toHaveBeenCalled()
  })
  it('POST /read and /read-all reach their routes as the caller', async () => {
    const read = await request(app, { method: 'POST', url: '/api/notifications/read', headers: authed, body: { ids: ['41'] } })
    const all = await request(app, { method: 'POST', url: '/api/notifications/read-all', headers: authed })
    expect([read.statusCode, read.body, all.statusCode, all.body]).toEqual([200, { updated: 1 }, 200, { updated: 0 }])
    expect(h.claimed).toEqual([h.appUser, h.appUser])
  })
  it('a malformed request is 400 from the route, not the error handler', async () => {
    const res = await request(app, { method: 'POST', url: '/api/notifications/read', headers: authed, body: { ids: 'all' } })
    expect([res.statusCode, res.body]).toEqual([400, { error: 'ids must be a list' }])
    expect(h.claimed).toEqual([])
  })
  it('a database failure is a generic 500 -- no details leak, never an empty list', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.dbError = Object.assign(new Error('relation "public.notifications" does not exist on 10.20.0.5'), { code: '42P01' })
    const res = await request(app, { url: '/api/notifications', headers: authed })
    expect([res.statusCode, res.body]).toEqual([500, { error: 'internal error' }])
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})
