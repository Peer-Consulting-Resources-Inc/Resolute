// Additional fees + client creation on the GCP PRODUCTION activity model, end to
// end against a REAL Postgres: supertest -> chargesRouter / clientCreationRouter, and
// production's own activityRouter / notificationsRouter for reading back ->
// withUserClaims as the restricted app login -> RLS + gcp_raise_order_charge /
// gcp_resolve_order_charge / admin_create_client (gcp/migrations/20261124000000
// + 20261201000000) + the orders_charge_activity / guard_charge_resolution
// triggers.
//
// Needs a database on the production model (gcp/02_post_migrate.sql §10-§12:
// structured order_events, no INSERT on it for session roles, in-app
// notifications) with both migrations applied. Fixture setup and the outbox
// count use the SCHEMA OWNER connection (GCP_IT_OWNER_USER / _PASSWORD), never
// service_role: production gives service_role no rights on these tables.
// Everything a user sees is read as that user, through RLS.
//
//   DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME=resolute_gcp_test_x DB_USER=resolute_app DB_PASSWORD=... \
//   GCP_IT_OWNER_USER=cloudsql_owner GCP_IT_OWNER_PASSWORD=... node __tests__/fees.gcp.integration.mjs

for (const k of ['DB_NAME', 'DB_USER', 'DB_PASSWORD', 'GCP_IT_OWNER_USER', 'GCP_IT_OWNER_PASSWORD']) {
  if (!process.env[k]) { console.error(`set ${k}`); process.exit(2) }
}
if (!/^resolute_gcp_test/.test(process.env.DB_NAME)) {
  console.error(`refusing to run against database "${process.env.DB_NAME}" (disposable resolute_gcp_test* only)`); process.exit(2)
}
process.env.DB_HOST ??= '127.0.0.1'
process.env.DB_PORT ??= '5432'

const express = (await import('express')).default
const request = (await import('supertest')).default
const pg = (await import('pg')).default
const { chargesRouter } = await import('../src/routes/charges.js')
const { clientCreationRouter } = await import('../src/routes/clientCreation.js')
const { activityRouter } = await import('../src/routes/activity.js')
const { notificationsRouter } = await import('../src/routes/notifications.js')
const { withUserClaims, closePool } = await import('../src/db.js')

let failures = 0
const check = (name, pass, detail = '') => {
  console.log(`  ${pass ? '✓' : '*** FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!pass) failures++
}
const owner = new pg.Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.GCP_IT_OWNER_USER, password: process.env.GCP_IT_OWNER_PASSWORD })
await owner.connect()
const own = async (text, params) => (await owner.query(text, params)).rows
const one = async (text, params) => (await own(text, params))[0] || {}
const codeOf = async (fn) => { try { await fn(); return 'ok' } catch (err) { return err.code || err.message } }

const app = express()
app.use(express.json())
app.use((req, _res, next) => { const h = req.header('x-test-user'); if (h) req.user = JSON.parse(h); next() })
app.use('/api/orders/:orderId/charges', chargesRouter)
app.use('/api/clients', clientCreationRouter)
app.use('/api', activityRouter)
app.use('/api/notifications', notificationsRouter)
app.use((err, _req, res, _next) => { console.error('[it]', err?.code || err?.name || 'error', err?.message); res.status(500).json({ error: 'internal' }) })
const as = (u) => ({ 'x-test-user': JSON.stringify(u) })
const raise = (u, id, body) => request(app).post(`/api/orders/${id}/charges`).set(as(u)).send(body)
const resolve = (u, id, chg, decision) => request(app).post(`/api/orders/${id}/charges/${chg}/resolve`).set(as(u)).send({ decision })
const trail = async (u, id) => { const r = await request(app).get(`/api/orders/${id}/activity`).set(as(u)); return { status: r.status, events: r.body.events || [] } }
const bell = async (u, id) => ((await request(app).get('/api/notifications?limit=100').set(as(u))).body.notifications || []).filter((n) => n.orderId === id)
const outbox = (id, type) => one('select count(*)::int n from public.notification_outbox where order_id = $1 and type_key = $2', [id, type]).then((r) => r.n)
// Fee notifications only: admins also (correctly) hold production's order.new for each fixture order.
const fee = (rows) => rows.some((n) => n.kind.startsWith('charge.'))
const charges = (id) => one('select workflow from public.orders where id = $1', [id]).then((r) => r.workflow?.pendingCharges || [])

const F1 = 'RTS-GCPIT-FEE1', F2 = 'RTS-GCPIT-FEE2', FB = 'RTS-GCPIT-FEEB'
const IDS = [F1, F2, FB]
// Re-runnable on one database: the trail outlives an order (no cascade), and the
// company this suite creates is real data -- remove exactly what the suite made.
const wipe = async () => {
  await owner.query('delete from public.notification_outbox where order_id = any($1)', [IDS])
  await owner.query('delete from public.order_events where order_id = any($1)', [IDS])
  await owner.query('delete from public.orders where id = any($1)', [IDS])
  await owner.query(`delete from public.clients c where public.client_name_key(c.name) = public.client_name_key('Harborview Abstract LLC')
                       and not exists (select 1 from public.orders o where o.client_code = c.code)`)
}
try {
  const prof = (email) => one('select id, role, name, status, client_code, email from public.profiles where email = $1', [email])
  const P = {
    alex: await prof('admin@resolute.com'), rajni: await prof('rajni@resolute.com'), client: await prof('client@resolute.com'),
    clientB: await prof('client.b@gcp-test.invalid'), owner: await prof('operator@resolute.com'), typer: await prof('typer@resolute.com'),
    former: await prof('former.admin@gcp-test.invalid'),
  }
  for (const [n, p] of Object.entries(P)) if (!p.id) { console.log(`*** FAIL  missing demo profile: ${n}`); process.exit(1) }
  const user = (p) => ({ id: p.id, role: p.role, email: p.email })
  const alex = user(P.alex), rajni = user(P.rajni), client = user(P.client), clientB = user(P.clientB)
  const prodOwner = user(P.owner), typer = user(P.typer), former = user(P.former)
  const admins = (await one(`select count(*)::int n from public.profiles where role = 'admin' and status = 'active'`)).n
  const onModel = (await one(`select count(*)::int n from pg_trigger where tgname in ('order_events_structured','orders_charge_activity','guard_charge_resolution') and not tgisinternal`)).n
  check('the database is on the production activity model with 20261201000000 applied', onModel === 3)

  await wipe()
  await owner.query(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, assigned_user_id, progress, created, completed_dates, workflow)
    values ($1,$2,'FL','Fee','Full Search','typing','user',$3,50,current_date,'{"screener":"2026-11-01","examiner":"2026-11-02"}','{"payment":{"status":"unpaid","method":"ach"}}')`,
    [F1, P.client.client_code, P.owner.id])
  await owner.query(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created, workflow)
    values ($1,$2,'FL','Fee','Full Search','received','admin',0,current_date,'{"payment":{"status":"unpaid","method":"ach"}}')`, [F2, P.client.client_code])
  await owner.query(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created)
    values ($1,$2,'TX','Fee','Current Owner','received','admin',0,current_date)`, [FB, P.clientB.client_code])

  console.log('── raise (staff) ──')
  const r1 = await raise(alex, F2, { label: 'Extra county', amount: 25 })
  const c1 = (r1.body?.workflow?.pendingCharges || []).at(-1) || {}
  check('Admin raises a fee: 201 with the fresh order; the server built the charge', r1.status === 201 && r1.body.id === F2
    && /^chg_[0-9a-f]{16}$/.test(c1.id) && c1.label === 'Extra county' && Number(c1.amount) === 25 && c1.raisedBy === P.alex.name
    && c1.raisedByRole === 'admin' && /^\d{4}-\d{2}-\d{2}$/.test(c1.raisedAt) && c1.status === 'pending' && c1.resolvedAt === null, `HTTP ${r1.status} ${JSON.stringify(c1)}`)
  const evClient = (await trail(client, F2)).events.filter((e) => e.kind === 'charge.raised')
  const evStaff = (await trail(typer, F2)).events.filter((e) => e.kind === 'charge.raised')
  check('one structured audit event, client-visible, naming no staff member', evClient.length === 1 && evStaff.length === 1
    && evClient[0].actor === 'Resolute' && evClient[0].action === `Additional fee of $25.00 requested on ${F2} — awaiting approval`
    && evClient[0].meta?.chargeId === c1.id && evClient[0].type === 'status', JSON.stringify(evClient[0]))
  check('another company cannot read that order\'s trail (404)', (await trail(clientB, F2)).status === 404)
  const nC = await bell(client, F2)
  check('the client is told in-app (charge.raised, target order)', nC.some((n) => n.kind === 'charge.raised' && n.target === 'order'
    && n.title === `Additional fee awaiting your approval on ${F2}` && n.body === 'Extra county — $25.00'), JSON.stringify(nC))
  check('nobody else is told of a raise: not the raiser, other admins, production, or another company',
    !fee(await bell(alex, F2)) && !fee(await bell(rajni, F2)) && !fee(await bell(typer, F2)) && !fee(await bell(clientB, F2)))
  check('a raise mails nobody (no outbox row)', (await outbox(F2, 'charge.approved')) + (await outbox(F2, 'charge.declined')) === 0)

  const r2 = await raise(prodOwner, F1, { label: 'Copies', amount: 12.5 })
  check('the order\'s production owner raises on its own order (201)', r2.status === 201
    && (r2.body.workflow.pendingCharges || []).at(-1)?.raisedByRole === 'user', `HTTP ${r2.status}`)
  const n0 = (await charges(F1)).length
  const refusals = [
    ['a production user not on the order', typer, F1, { label: 'x', amount: 1 }, 403],
    ['a client', client, F1, { label: 'x', amount: 1 }, 403],
    ['an empty label', alex, F1, { label: '  ', amount: 1 }, 422],
    ['a zero amount', alex, F1, { label: 'x', amount: 0 }, 422],
    ['an amount over the limit', alex, F1, { label: 'x', amount: 1000001 }, 422],
    ['an unknown order', alex, 'RTS-GCPIT-NONE', { label: 'x', amount: 1 }, 404],
  ]
  for (const [what, u, id, body, st] of refusals) {
    const r = await raise(u, id, body)
    check(`raise by/with ${what} -> ${st}`, r.status === st, `HTTP ${r.status} ${JSON.stringify(r.body)}`)
  }
  check('... and none of them added a charge', (await charges(F1)).length === n0)

  console.log('\n── approve / decline (owning client) ──')
  const pay0 = (await one('select workflow->\'payment\' p from public.orders where id = $1', [F2])).p
  const a1 = await resolve(client, F2, c1.id, 'approved')
  const after = (a1.body?.workflow?.pendingCharges || []).find((c) => c.id === c1.id) || {}
  check('the client approves (200): approved with a date -- consent to bill, never payment', a1.status === 200 && after.status === 'approved'
    && /^\d{4}-\d{2}-\d{2}$/.test(after.resolvedAt || '') && JSON.stringify(a1.body.workflow.payment) === JSON.stringify(pay0), `HTTP ${a1.status} ${JSON.stringify(a1.body)}`)
  const evA = (await trail(rajni, F2)).events.filter((e) => e.kind === 'charge.approved')
  check('one structured audit event for the decision (actor Client, client-visible)', evA.length === 1 && evA[0].actor === 'Client'
    && evA[0].action === `Client approved an additional fee of $25.00 on ${F2}` && evA[0].meta?.chargeId === c1.id
    && (await trail(client, F2)).events.some((e) => e.kind === 'charge.approved'), JSON.stringify(evA))
  const told = (await own(`select count(distinct recipient_id)::int n from public.notifications where order_id = $1 and kind = 'charge.approved'`, [F2]))[0].n
  check('every active admin is told in-app (charge.approved) -- exactly once each', told === admins
    && (await bell(alex, F2)).filter((n) => n.kind === 'charge.approved').length === 1 && (await bell(rajni, F2)).some((n) => n.kind === 'charge.approved'))
  check('... never the client, production, another company, or a disabled admin', !(await bell(client, F2)).some((n) => n.kind === 'charge.approved')
    && (await bell(typer, F2)).length === 0 && (await bell(clientB, F2)).length === 0
    && (await withUserClaims(former, async (c) => (await c.query('select count(*)::int n from public.notifications where order_id = $1', [F2])).rows[0].n)) === 0)
  check('the admin tier\'s email is queued exactly as before (B1 §6): one outbox row per active admin, none to the client',
    (await outbox(F2, 'charge.approved')) === admins
    && (await one(`select count(*)::int n from public.notification_outbox where order_id = $1 and recipient_role = 'client'`, [F2])).n === 0)
  check('a replayed approval is 409 and adds nothing', (await resolve(client, F2, c1.id, 'approved')).status === 409
    && (await trail(alex, F2)).events.filter((e) => e.kind === 'charge.approved').length === 1 && (await outbox(F2, 'charge.approved')) === admins)
  check('staff cannot resolve (403); another company cannot (404); a bad decision is 422; an unknown charge is 409',
    (await resolve(alex, F2, c1.id, 'approved')).status === 403 && (await resolve(clientB, F2, c1.id, 'approved')).status === 404
    && (await resolve(client, F2, c1.id, 'maybe')).status === 422 && (await resolve(client, F2, 'chg_nope', 'approved')).status === 409)
  const r3 = await raise(alex, F2, { label: 'Courier', amount: 40 })
  const c3 = r3.body.workflow.pendingCharges.at(-1)
  const d1 = await resolve(client, F2, c3.id, 'declined')
  check('decline: 200, declined, one charge.declined event, admins told, email queued',
    d1.status === 200 && d1.body.workflow.pendingCharges.find((c) => c.id === c3.id)?.status === 'declined'
    && (await trail(client, F2)).events.filter((e) => e.kind === 'charge.declined' && e.meta?.chargeId === c3.id).length === 1
    && (await bell(alex, F2)).some((n) => n.kind === 'charge.declined') && (await outbox(F2, 'charge.declined')) === admins)

  console.log('\n── the database enforces the rules for every writer ──')
  const r4 = await raise(alex, F2, { label: 'Rush', amount: 15 })
  const c4 = r4.body.workflow.pendingCharges.at(-1)
  const flip = await codeOf(() => withUserClaims(alex, (c) => c.query(
    `update public.orders set workflow = jsonb_set(workflow, '{pendingCharges}', (select jsonb_agg(case when x->>'id' = $2 then x || '{"status":"approved"}' else x end) from jsonb_array_elements(workflow->'pendingCharges') x)) where id = $1`,
    [F2, c4.id])))
  check('staff cannot approve on the client\'s behalf even by writing the order directly (42501)', flip === '42501'
    && (await charges(F2)).find((c) => c.id === c4.id)?.status === 'pending', flip)
  const evBefore = (await trail(alex, F1)).events.filter((e) => e.kind === 'charge.raised').length
  const direct = await codeOf(() => withUserClaims(alex, (c) => c.query(
    `update public.orders set workflow = jsonb_set(workflow, '{pendingCharges}', coalesce(workflow->'pendingCharges','[]') || '[{"id":"chg_direct0000000001","label":"Manual","amount":5,"status":"pending"}]') where id = $1`, [F1])))
  check('a staff whole-order save that adds a fee is still audited and tells the client', direct === 'ok'
    && (await trail(alex, F1)).events.filter((e) => e.kind === 'charge.raised').length === evBefore + 1
    && (await bell(client, F1)).some((n) => n.kind === 'charge.raised' && n.body === 'Manual — $5.00'), direct)
  for (const [what, sql] of [['insert an event', `insert into public.order_events (order_id, kind, type, audience, action, actor) values ('${F2}', 'charge.raised', 'status', 'all', 'forged', 'x')`],
    ['insert a notification', `insert into public.notifications (recipient_id, kind, title, dedupe_key) values (auth.uid(), 'charge.raised', 'x', 'forged')`],
    ['run the activity trigger function', 'select public.orders_charge_activity()'],
    ['read who raised a fee (actor_email)', `select actor_email from public.order_events where order_id = '${F2}'`]]) {
    const code = await codeOf(() => withUserClaims(alex, (c) => c.query(sql)))
    check(`authenticated (even Admin) cannot ${what} (42501)`, code === '42501', code)
  }

  console.log('\n── concurrency ──')
  const before2 = (await charges(FB)).length
  const [x, y] = await Promise.all([raise(alex, FB, { label: 'A', amount: 1 }), raise(rajni, FB, { label: 'B', amount: 2 })])
  check('two concurrent raises both land, each audited once', x.status === 201 && y.status === 201 && (await charges(FB)).length === before2 + 2
    && (await trail(alex, FB)).events.filter((e) => e.kind === 'charge.raised').length === 2)
  const cB = (await charges(FB))[0]
  const [p, q] = await Promise.all([resolve(clientB, FB, cB.id, 'approved'), resolve(clientB, FB, cB.id, 'approved')])
  check('two concurrent approvals: exactly one wins (200 + 409), one event, one notification per admin',
    [p.status, q.status].sort().join() === '200,409' && (await trail(alex, FB)).events.filter((e) => e.kind === 'charge.approved').length === 1
    && (await own(`select count(*)::int n from public.notifications where order_id = $1 and kind = 'charge.approved'`, [FB]))[0].n === admins
    && (await outbox(FB, 'charge.approved')) === admins)

  console.log('\n── client creation (B2) on the same database ──')
  const k1 = await request(app).post('/api/clients').set(as(alex)).send({ company: 'Harborview Abstract LLC', contact: 'Sam Lee', email: 'sam@harborview.test' })
  const k2 = await request(app).post('/api/clients').set(as(rajni)).send({ company: 'HARBORVIEW ABSTRACT, L.L.C.' })
  check('Admin creates a company (created), the same name again matches it', [200, 201].includes(k1.status) && k1.body.status === 'created'
    && [200, 201].includes(k2.status) && k2.body.status === 'matched' && k2.body.code === k1.body.code, `${k1.status} ${JSON.stringify(k1.body)} / ${k2.status} ${JSON.stringify(k2.body)}`)
  check('a client and a production user cannot create companies (403)', (await request(app).post('/api/clients').set(as(client)).send({ company: 'X Co' })).status === 403
    && (await request(app).post('/api/clients').set(as(prodOwner)).send({ company: 'Y Co' })).status === 403)

  await wipe()
} catch (err) {
  console.error('\n*** integration error:', err?.stack || err?.message || err)
  failures++
} finally {
  await owner.end()
  await closePool()
}
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
