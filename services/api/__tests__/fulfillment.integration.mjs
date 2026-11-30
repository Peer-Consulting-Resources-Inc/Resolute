// The typer's fulfillment draft end-to-end against a REAL Postgres: supertest ->
// the actual fulfillmentRouter (reference 84eda073) -> withUserClaims -> the
// fulfillments RLS policies (fulfillments_read, fulfillments_write_owner) and
// the fulfillments_stamp_author trigger -- all from this repository's own
// migrations, so it runs on both shapes unmodified. Then the real
// createServer()'s request-body wiring: the 1 MB limit on this path only, and
// malformed or oversized bodies answered as the client's 4xx.
//
//   DB_HOST=127.0.0.1 DB_PORT=54322 DB_USER=postgres DB_PASSWORD=postgres DB_NAME=postgres \
//     node __tests__/fulfillment.integration.mjs

process.env.DB_HOST ??= '127.0.0.1'
process.env.DB_PORT ??= '54322'
process.env.DB_USER ??= 'postgres'
process.env.DB_PASSWORD ??= 'postgres'
process.env.DB_NAME ??= 'postgres'

const express = (await import('express')).default
const request = (await import('supertest')).default
const { fulfillmentRouter } = await import('../src/routes/fulfillment.js')
const { createServer } = await import('../src/server.js')
const { withServiceRole, withUserClaims, closePool } = await import('../src/db.js')

let failures = 0
const check = (name, pass, detail = '') => {
  console.log(`  ${pass ? '✓' : '*** FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!pass) failures++
}
const svc = (text, params) => withServiceRole((c) => c.query(text, params))
const one = async (text, params) => (await svc(text, params)).rows[0] || {}

// Minimal app: req.user from a header (stands in for the Firebase gate, which
// createServer wires in prod). Everything downstream is the real code path.
const app = express()
app.use(express.json({ limit: '1mb' }))
app.use((req, _res, next) => { const h = req.header('x-test-user'); if (h) req.user = JSON.parse(h); next() })
app.use('/api/orders', fulfillmentRouter)
app.use((err, _req, res, _next) => { console.error('[it]', err?.code || err?.name || 'error'); res.status(500).json({ error: 'internal' }) })
const get = (u, id) => request(app).get(`/api/orders/${id}/fulfillment`).set('x-test-user', JSON.stringify(u))
const put = (u, id, body) => request(app).put(`/api/orders/${id}/fulfillment`).set('x-test-user', JSON.stringify(u)).send(body)

const F1 = 'RTS-GCPIT-FUL1', F2 = 'RTS-GCPIT-FUL2'
const wipe = async () => {
  for (const id of [F1, F2]) {
    await svc('delete from public.notification_outbox where order_id = $1', [id])
    await svc('delete from public.order_events where order_id = $1', [id])
    await svc('delete from public.orders where id = $1', [id])   // its fulfillment cascades
  }
}
let admin
// The stored draft as staff read it (fulfillments_read), never as service_role.
const stored = (id) => withUserClaims(admin, async (c) => (await c.query(
  `select data, updated_by::text as updated_by, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as v
     from public.fulfillments where order_id = $1`, [id])).rows[0] || null)

try {
  const prof = (email) => one(`select id, role, client_code, email from public.profiles where email = $1`, [email])
  const clientP = await prof('client@resolute.com')
  const adminP = await prof('admin@resolute.com')
  const ownerP = await prof('operator@resolute.com')
  const otherP = await prof('typer@resolute.com')
  for (const [n, p] of [['client', clientP], ['admin', adminP], ['owner', ownerP], ['other', otherP]]) {
    if (!p.id) { console.log(`*** FAIL  missing demo profile: ${n}`); process.exit(1) }
  }
  const user = (p) => ({ id: p.id, role: p.role, email: p.email })
  const client = user(clientP), owner = user(ownerP), other = user(otherP)
  admin = user(adminP)
  check('sanity: demo roles are client / admin / user / user', client.role === 'client' && admin.role === 'admin' && owner.role === 'user'
    && other.role === 'user' && owner.id !== other.id)
  const cc2 = (await one(`select code from public.clients where code <> $1 order by code limit 1`, [clientP.client_code])).code

  await wipe()
  // F1: the client's order on the production owner's desk (typing). F2: another
  // client's order still with Admin.
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, assigned_user_id, progress, created, completed_dates)
    values ($1,$2,'FL','Ful','Full Search','typing','user',$3,50,current_date,'{"screener":"2026-11-01","examiner":"2026-11-02"}'::jsonb)`,
    [F1, clientP.client_code, ownerP.id])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created)
    values ($1,$2,'FL','Ful','Full Search','received','admin',5,current_date)`, [F2, cc2])

  console.log('── GET / PUT /api/orders/:id/fulfillment ──')
  const first = await get(owner, F1)
  check('nothing saved yet: 200 { data: null }, uncached', first.status === 200 && first.body.data === null && first.headers['cache-control'] === 'no-store',
    `HTTP ${first.status} ${JSON.stringify(first.body)}`)
  const draft = { sections: { legal: 'Lot 4, Block 2', vesting: 'Jane Doe', requirements: ['Payoff', 'Release'] }, version: 1 }
  const save = await put(owner, F1, { data: draft })
  const s1 = await stored(F1)
  check('the production owner saves the draft (200 ok)', save.status === 200 && save.body.ok === true, `HTTP ${save.status} ${JSON.stringify(save.body)}`)
  check('... stored as given, stamped with the owner as author by the database', JSON.stringify(s1?.data?.sections) === JSON.stringify(draft.sections)
    && s1?.updated_by === owner.id, JSON.stringify(s1))
  check('... and read back by staff', JSON.stringify((await get(other, F1)).body.data?.sections) === JSON.stringify(draft.sections)
    && (await get(admin, F1)).status === 200)
  const next = { ...draft, sections: { ...draft.sections, vesting: 'Jane Doe and John Doe' }, version: 2 }
  const resave = await put(owner, F1, { data: next })
  const s2 = await stored(F1)
  check('a later save replaces the draft (one document per order)', resave.status === 200 && s2.data.version === 2
    && s2.data.sections.vesting === 'Jane Doe and John Doe' && s2.v > s1.v
    && (await withUserClaims(admin, async (c) => (await c.query('select count(*)::int n from public.fulfillments where order_id = $1', [F1])).rows[0].n)) === 1)
  const intruder = await put(other, F1, { data: { sections: { legal: 'overwritten' } } })
  check('another production user cannot edit the owner\'s draft (403); unchanged', intruder.status === 403
    && intruder.body.error === 'only the order\'s production owner (or an admin) edits its fulfillment' && (await stored(F1)).v === s2.v)
  check('a client neither reads nor writes a draft (403 staff only), even on its own order', (await get(client, F1)).status === 403
    && (await put(client, F1, { data: {} })).status === 403 && (await stored(F1)).v === s2.v)
  check('the owner cannot write a draft on an order that is not on its desk (403)', (await put(owner, F2, { data: { a: 1 } })).status === 403
    && (await stored(F2)) === null)
  const byAdmin = await put(admin, F2, { data: { sections: { legal: 'Admin note' } } })
  check('an admin writes any order\'s draft (200), stamped as the admin', byAdmin.status === 200 && (await stored(F2))?.updated_by === admin.id)
  check('an unknown order is 404 for read and write', (await get(admin, 'RTS-NOPE')).status === 404 && (await put(admin, 'RTS-NOPE', { data: {} })).status === 404)
  for (const [what, body] of [['no data', {}], ['a list', { data: [] }], ['text', { data: 'x' }], ['null', { data: null }]]) {
    check(`${what} -> 400, nothing written`, (await put(owner, F1, body)).status === 400 && (await stored(F1)).v === s2.v)
  }

  console.log('\n── createServer(): request bodies (no token -- parsing precedes the auth gate) ──')
  const srv = createServer()
  const big = JSON.stringify({ data: { blob: 'x'.repeat(500_000) } })
  const huge = JSON.stringify({ data: { blob: 'x'.repeat(1_100_000) } })
  const send = (method, path, body) => request(srv)[method](path).set('content-type', 'application/json').send(body)
  check('a 500 kB draft passes the body limit on the fulfillment path (then 401: no token)', (await send('put', `/api/orders/${F1}/fulfillment`, big)).status === 401)
  const tooBig = await send('put', `/api/orders/${F1}/fulfillment`, huge)
  check('over 1 MB on the fulfillment path is 413, the client\'s error -- no internals', tooBig.status === 413 && tooBig.body.error === 'invalid request body',
    `HTTP ${tooBig.status} ${JSON.stringify(tooBig.body)}`)
  check('the default 100 kB limit still applies to every other path (413)', (await send('patch', `/api/orders/${F1}`, big)).status === 413)
  const bad = await send('post', '/api/orders', '{"state": "FL",')
  check('a malformed JSON body is 400, not a server error', bad.status === 400 && bad.body.error === 'invalid request body', `HTTP ${bad.status}`)

  await wipe()
} catch (err) {
  console.error('\n*** integration error:', err?.stack || err?.message || err)
  failures++
} finally {
  await closePool()
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
