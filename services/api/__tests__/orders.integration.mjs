// Orders integration: the GCP orders API end-to-end against a REAL Postgres --
// supertest -> the actual ordersRouter (reference 84eda073, with orderRules /
// commsRules / messages / companies / callerAuthority from 348f5583) ->
// withUserClaims -> RLS, the order triggers and the SECURITY DEFINER client
// functions. Covers reads (payment report masked from production staff,
// PostgREST date strings, a lossless optimistic-lock version), placing an
// order, the optimistic-lock edit (409 when stale), Admin's note to the client
// and the client's written clarification answer stored in the SAME transaction
// as the change, and that a refused or failed request leaves nothing behind.
//
// Needs the production SQL the API relies on (gcp/test/orders_api_functions.sql:
// 02 §11.1 message guard, §12.2 guard_payment_writes, §14 archived_at), which
// gcp/test/run.sh applies to a disposable copy before running this as resolute_app.
//
//   cd services/api && npm install
//   DB_HOST=127.0.0.1 DB_PORT=54322 DB_USER=postgres DB_PASSWORD=postgres DB_NAME=postgres \
//     node __tests__/orders.integration.mjs

process.env.DB_HOST ??= '127.0.0.1'
process.env.DB_PORT ??= '54322'
process.env.DB_USER ??= 'postgres'
process.env.DB_PASSWORD ??= 'postgres'
process.env.DB_NAME ??= 'postgres'

const express = (await import('express')).default
const request = (await import('supertest')).default
const { ordersRouter } = await import('../src/routes/orders.js')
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
app.use(express.json())
app.use((req, _res, next) => { const h = req.header('x-test-user'); if (h) req.user = JSON.parse(h); next() })
app.use('/api/orders', ordersRouter)
app.use((err, _req, res, _next) => { console.error('[it]', err?.message || err); res.status(500).json({ error: 'internal' }) })

const send = (user, method, path, body) => request(app)[method](path).set('x-test-user', JSON.stringify(user)).send(body)
const get = (user, path) => request(app).get(path).set('x-test-user', JSON.stringify(user))

const Q = 'RTS-GCPIT-ORDQ', P = 'RTS-GCPIT-ORDP', O = 'RTS-GCPIT-ORDO', N = 'RTS-GCPIT-ORDN'
const FIXED = [Q, P, O, N]
const MADE = 'OrdIT-Placed'   // the county every order this suite places carries
const PAYMENT = { status: 'unpaid', method: 'check', reference: 'CHK-77' }
// jsonb normalises key order, so compare the report field by field.
const isPayment = (p) => !!p && Object.keys(p).length === 3 && Object.keys(PAYMENT).every((k) => p[k] === PAYMENT[k])
const wipe = async () => {
  const placed = (await svc('select id from public.orders where county = $1', [MADE])).rows.map((r) => r.id)
  for (const id of [...FIXED, ...placed]) {
    await svc('delete from public.notification_outbox where order_id = $1', [id])
    await svc('delete from public.order_events where order_id = $1', [id])
    await svc('delete from public.orders where id = $1', [id])   // its messages cascade
  }
}
const row = (id) => one(`select status::text as status, priority::text as priority, assigned_to::text as assigned_to, clarification,
  client_file_no, workflow, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as v, current_date::text as today
  from public.orders where id = $1`, [id])
const events = async (id, like) => (await one(`select count(*)::int n from public.order_events where order_id = $1 and action ilike $2`, [id, like])).n
const placedCount = async () => (await one('select count(*)::int n from public.orders where county = $1', [MADE])).n
let admin
// Messages are read the way Admin reads them (RLS: support_staff_read), never as service_role.
const messages = (id) => withUserClaims(admin, async (c) => (await c.query(
  `select sender, visibility, body, author_id::text as author_id, client_code from public.support_messages where order_id = $1 order by created_at, id`, [id])).rows)

let contacts = []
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
    && other.role === 'user' && owner.id !== other.id, `${client.role}/${admin.role}/${owner.role}/${other.role}`)
  const CC = clientP.client_code
  const cc2 = (await one(`select code from public.clients where code <> $1 order by code limit 1`, [CC])).code

  await wipe()
  // Q: the client's queued order. P: in progress on the production owner's desk,
  // with a payment report and a pending clarification. O: another client's.
  // N: an order with no client, where a message cannot be stored.
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created, workflow)
    values ($1,$2,'FL','Ord','Full Search','received','admin',5,current_date,$3::jsonb)`, [Q, CC, JSON.stringify({ payment: PAYMENT })])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, assigned_user_id, progress, created, clarification, completed_dates, workflow)
    values ($1,$2,'FL','Ord','Full Search','typing','user',$3,50,current_date,'pending','{"screener":"2026-11-01","examiner":"2026-11-02"}'::jsonb,$4::jsonb)`,
    [P, CC, ownerP.id, JSON.stringify({ payment: PAYMENT, stageNote: 'keep me' })])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created, clarification)
    values ($1,$2,'FL','Ord','Full Search','received','admin',5,current_date,'pending')`, [O, cc2])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created)
    values ($1,null,'FL','Ord','Full Search','received','admin',5,current_date)`, [N])
  // Directory contacts (written as Admin, through RLS): a live one and an
  // archived one of this client, and one of another client.
  contacts = await withUserClaims(admin, async (c) => (await c.query(
    `insert into public.client_contacts (client_code, name, email, title) values
       ($1, 'Pat Placer', 'pat@example.test', 'Closer'), ($1, 'Old Contact', 'old@example.test', null), ($2, 'Other Co', 'o@example.test', null)
     returning id::text as id, name`, [CC, cc2])).rows)
  const [live, archived, foreign] = contacts
  await withUserClaims(admin, (c) => c.query('update public.client_contacts set archived_at = now() where id = $1', [archived.id]))

  console.log('── reads: the production projection under RLS ──')
  const cl = await get(client, '/api/orders')
  const mine = Array.isArray(cl.body) ? cl.body : []
  check('client list is 200 with no-store', cl.status === 200 && cl.headers['cache-control'] === 'no-store', `HTTP ${cl.status} ${cl.headers['cache-control']}`)
  check('client list holds its own orders and never another client\'s', mine.some((o) => o.id === Q) && mine.some((o) => o.id === P) && !mine.some((o) => o.id === O)
    && mine.every((o) => o.clientCode === CC))
  const dbP = await row(P)
  const apiP = mine.find((o) => o.id === P) || {}
  check('dates are PostgREST date strings', apiP.created === dbP.today && apiP.eta === null && apiP.completed === null, `${apiP.created} vs ${dbP.today}`)
  check('updatedAt is the exact stored version (UTC, microseconds)', apiP.updatedAt === dbP.v && /\.\d{6}Z$/.test(apiP.updatedAt || ''), `${apiP.updatedAt} vs ${dbP.v}`)
  check('client sees its own payment report', isPayment(apiP.workflow?.payment), JSON.stringify(apiP.workflow?.payment))
  const ownName = (await one('select name from public.clients where code = $1', [CC])).name
  check('client sees its own company name (clients_read: its own row)', !!ownName && apiP.client === ownName, `${apiP.client} vs ${ownName}`)
  const ord = mine.map((o) => o.id)
  check('newest first, id descending on the same day', ord.indexOf(Q) < ord.indexOf(P), JSON.stringify(ord.filter((x) => FIXED.includes(x))))
  const adm = await get(admin, `/api/orders/${P}`)
  check('admin reads the payment report', adm.status === 200 && isPayment(adm.body.workflow?.payment), JSON.stringify(adm.body.workflow?.payment))
  const own = await get(owner, `/api/orders/${P}`)
  check('production owner reads the order without the payment report', own.status === 200 && own.body.workflow && !('payment' in own.body.workflow)
    && own.body.workflow.stageNote === 'keep me', JSON.stringify(own.body.workflow))
  check('production staff see the client code, never the name', own.body.client === CC, own.body.client)
  check('another client\'s order and an unknown one are both 404', (await get(client, `/api/orders/${O}`)).status === 404 && (await get(client, '/api/orders/RTS-NOPE')).status === 404)

  console.log('\n── POST / : placing an order ──')
  const before = await placedCount()
  const place = (u, body) => send(u, 'post', '/api/orders', body)
  const base = { state: 'FL', county: MADE, type: 'Full Search' }
  check('a production user cannot place an order (403)', (await place(owner, base)).status === 403)
  check('unknown field -> 400', (await place(client, { ...base, status: 'delivered' })).status === 400)
  check('state must be a two-letter code -> 400', (await place(client, { ...base, state: 'Florida' })).status === 400)
  check('a portal caller cannot claim the email intake source -> 400', (await place(client, { ...base, intake: { source: 'email' } })).status === 400)
  check('only an administrator places on a client\'s behalf -> 403', (await place(client, { ...base, intake: { placedByAdmin: 'x' } })).status === 403)
  check('a client places only for its own account -> 403', (await place(client, { ...base, clientCode: cc2 })).status === 403)
  check('placed by another company\'s contact -> 400', (await place(client, { ...base, intake: { placedBy: { id: foreign.id } } })).status === 400)
  check('placed by an archived contact -> 400', (await place(client, { ...base, intake: { placedBy: { id: archived.id } } })).status === 400)
  check('Admin must name the client -> 400; an unknown client -> 400', (await place(admin, base)).status === 400
    && (await place(admin, { ...base, clientCode: 'ZZ99' })).status === 400)
  check('every refused placement left no order', (await placedCount()) === before, `${await placedCount()} vs ${before}`)
  const made = await place(client, { ...base, priority: 'rush', payment: 'ACH', clientFileNo: 'CF-9',
    intake: { propertyAddress: '1 Main St', placedBy: { id: live.id, name: 'Forged Name', email: 'forged@example.test', title: 'CEO' } } })
  const m = made.body || {}
  check('client places an order (201) in the initial Admin state', made.status === 201 && /^RTS-\d+$/.test(m.id || '') && m.status === 'received'
    && m.assignedTo === 'admin' && m.progress === 5 && m.assignedUserId === null, `HTTP ${made.status} ${JSON.stringify(made.body).slice(0, 160)}`)
  check('... for its own account, with its fields and today\'s date', m.clientCode === CC && m.priority === 'rush' && m.payment === 'ACH'
    && m.clientFileNo === 'CF-9' && m.created === (await row(P)).today)
  check('... "placed by" is the directory\'s contact, not the request\'s values', m.workflow?.intake?.placedBy?.name === 'Pat Placer'
    && m.workflow.intake.placedBy.email === 'pat@example.test' && m.workflow.intake.source === 'web', JSON.stringify(m.workflow?.intake?.placedBy))
  check('... stored, with its created event', (await row(m.id)).status === 'received' && (await one('select count(*)::int n from public.order_events where order_id = $1', [m.id])).n >= 1)
  const byAdmin = await place(admin, { ...base, clientCode: cc2, intake: { placedByAdmin: 'Admin' } })
  check('Admin places an order for any client (201)', byAdmin.status === 201 && byAdmin.body.clientCode === cc2, `HTTP ${byAdmin.status}`)
  check('exactly the two accepted placements exist', (await placedCount()) === before + 2)

  console.log('\n── PATCH /:id : the optimistic-lock edit ──')
  const patch = (u, id, body) => send(u, 'patch', `/api/orders/${id}`, body)
  const vQ = (await row(Q)).v
  check('a client cannot edit (403) and nothing changed', (await patch(client, Q, { updatedAt: vQ, priority: 'rush' })).status === 403 && (await row(Q)).v === vQ)
  check('updatedAt is required -> 400', (await patch(admin, Q, { priority: 'rush' })).status === 400)
  check('identity fields cannot be changed -> 400', (await patch(admin, Q, { updatedAt: vQ, state: 'GA' })).status === 400)
  const e1 = await patch(admin, Q, { updatedAt: vQ, priority: 'rush', clientFileNo: 'CF-1' })
  const vQ2 = (await row(Q)).v
  check('Admin edits at the version read (200)', e1.status === 200 && e1.body.priority === 'rush' && e1.body.clientFileNo === 'CF-1'
    && e1.body.updatedAt === vQ2 && vQ2 !== vQ, `HTTP ${e1.status}`)
  const stale = await patch(admin, Q, { updatedAt: vQ, priority: 'normal', clientMessage: 'should never be stored' })
  check('a stale edit is 409 with the current order', stale.status === 409 && stale.body.stale === true && stale.body.order?.updatedAt === vQ2, `HTTP ${stale.status}`)
  check('... and changed nothing, stored no message', (await row(Q)).priority === 'rush' && (await row(Q)).v === vQ2 && (await messages(Q)).length === 0)
  check('a note with control characters -> 400, nothing changed', (await patch(admin, Q, { updatedAt: vQ2, priority: 'normal', clientMessage: 'bad\u0007' })).status === 400
    && (await row(Q)).v === vQ2)
  const note = await patch(admin, Q, { updatedAt: vQ2, eta: '2026-12-01', clientMessage: '  We moved your date.  ' })
  const qMsgs = await messages(Q)
  check('Admin edit + note to the client (200)', note.status === 200 && note.body.eta === '2026-12-01', `HTTP ${note.status}`)
  check('... the note is stored once, client-visible, from Admin, for this client', qMsgs.length === 1 && qMsgs[0].sender === 'support'
    && qMsgs[0].visibility === 'client' && qMsgs[0].body === 'We moved your date.' && qMsgs[0].author_id === admin.id && qMsgs[0].client_code === CC, JSON.stringify(qMsgs))
  const vN = (await row(N)).v
  const torn = await patch(admin, N, { updatedAt: vN, priority: 'rush', clientMessage: 'this note cannot be stored' })
  check('when the note cannot be stored the edit fails ...', torn.status >= 500, `HTTP ${torn.status}`)
  check('... and is rolled back: no change, no message', (await row(N)).priority === 'normal' && (await row(N)).v === vN && (await messages(N)).length === 0)
  check('only Admin writes to the client (production 403)', (await patch(owner, P, { updatedAt: (await row(P)).v, clientMessage: 'hi' })).status === 403)

  const vP = (await row(P)).v
  check('production cannot re-prioritise (403)', (await patch(owner, P, { updatedAt: vP, priority: 'rush' })).status === 403 && (await row(P)).v === vP)
  const w = { ...own.body.workflow, stageNote: 'typed page 1' }
  const save = await patch(owner, P, { updatedAt: vP, workflow: w })
  const dbP3 = await row(P)
  check('production owner saves its workflow (200), the payment still hidden', save.status === 200 && save.body.workflow?.stageNote === 'typed page 1'
    && !('payment' in (save.body.workflow || {})), `HTTP ${save.status} ${JSON.stringify(save.body).slice(0, 160)}`)
  check('... and the stored payment report is kept (guard_payment_writes)', isPayment(dbP3.workflow?.payment) && dbP3.workflow.stageNote === 'typed page 1', JSON.stringify(dbP3.workflow))
  check('production cannot write a payment (403)', (await patch(owner, P, { updatedAt: dbP3.v, workflow: { ...w, payment: { status: 'confirmed' } } })).status === 403
    && (await row(P)).v === dbP3.v)
  const aP = (await get(admin, `/api/orders/${P}`)).body
  check('nor can Admin by editing the order (403)', (await patch(admin, P, { updatedAt: aP.updatedAt, workflow: { ...aP.workflow, payment: { ...PAYMENT, status: 'confirmed' } } })).status === 403
    && isPayment((await row(P)).workflow?.payment))
  check('email delivery is refused (400)', (await patch(admin, P, { updatedAt: aP.updatedAt, workflow: { ...aP.workflow, deliveryMethod: 'email' } })).status === 400)
  check('assignments must name active production users (400)', (await patch(admin, P, { updatedAt: aP.updatedAt, assignedUserId: client.id })).status === 400
    && (await row(P)).v === aP.updatedAt)
  const intruder = await patch(other, P, { updatedAt: aP.updatedAt, workflow: { ...own.body.workflow, stageNote: 'not mine' } })
  check('another production user cannot edit the owner\'s order (403/404)', [403, 404].includes(intruder.status) && (await row(P)).v === aP.updatedAt, `HTTP ${intruder.status}`)
  const noop = await patch(admin, P, { updatedAt: aP.updatedAt })
  check('an edit with no fields returns the order unchanged (200)', noop.status === 200 && (await row(P)).v === aP.updatedAt)

  console.log('\n── POST /:id/clarification-response ──')
  const answer = (u, id, body) => send(u, 'post', `/api/orders/${id}/clarification-response`, body)
  check('staff cannot answer for the client (403)', (await answer(admin, P, {})).status === 403 && (await answer(owner, P, {})).status === 403)
  check('a reply with control characters -> 400, nothing changed', (await answer(client, P, { text: 'bell\u0007' })).status === 400
    && (await row(P)).clarification === 'pending' && (await messages(P)).length === 0)
  check('another client\'s order is 404, untouched, no message', (await answer(client, O, { text: 'mine?' })).status === 404
    && (await row(O)).clarification === 'pending' && (await withUserClaims(admin, async (c) => (await c.query('select count(*)::int n from public.support_messages where order_id = $1', [O])).rows[0].n)) === 0)
  const ans = await answer(client, P, { text: '  The parcel is 12-345.  ' })
  const pMsgs = await messages(P)
  check('the client answers with a written reply (200)', ans.status === 200 && ans.body.id === P && ans.body.clarification === 'responded', `HTTP ${ans.status}`)
  check('... reply stored once, from the client, in the same change', pMsgs.length === 1 && pMsgs[0].sender === 'client' && pMsgs[0].visibility === 'client'
    && pMsgs[0].body === 'The parcel is 12-345.' && pMsgs[0].author_id === client.id && (await events(P, '%responded to the clarification%')) === 1, JSON.stringify(pMsgs))
  const twice = await answer(client, P, {})
  check('answering again without text is a no-op (200, no new activity or message)', twice.status === 200
    && (await events(P, '%responded to the clarification%')) === 1 && (await messages(P)).length === 1)

  console.log('\n── POST /:id/cancel ──')
  check('staff cannot use the client cancel (403)', (await send(admin, 'post', `/api/orders/${Q}/cancel`)).status === 403
    && (await send(owner, 'post', `/api/orders/${P}/cancel`)).status === 403)
  const notMine = await send(client, 'post', `/api/orders/${O}/cancel`)
  check('another client\'s order is the same 404 as a missing one, untouched', notMine.status === 404 && (await send(client, 'post', '/api/orders/RTS-NOPE/cancel')).status === 404
    && (await row(O)).status === 'received')
  const cq = await send(client, 'post', `/api/orders/${Q}/cancel`)
  check('queued order cancels immediately (200 mode cancelled)', cq.status === 200 && cq.body.mode === 'cancelled' && cq.body.order?.status === 'cancelled', `HTTP ${cq.status}`)
  check('stored: cancelled, off every desk, activity recorded', (await row(Q)).status === 'cancelled' && (await row(Q)).assigned_to === null
    && (await events(Q, '%cancelled%before screening%')) === 1)
  check('a cancelled order can no longer be cancelled (409)', (await send(client, 'post', `/api/orders/${Q}/cancel`)).status === 409)
  const cp = await send(client, 'post', `/api/orders/${P}/cancel`)
  check('in-progress order becomes a request for Admin (200 mode requested)', cp.status === 200 && cp.body.mode === 'requested'
    && cp.body.order?.status === 'typing' && !!cp.body.order?.workflow?.cancelRequested?.by, `HTTP ${cp.status}`)
  check('stored: still in progress, payment report kept', (await row(P)).status === 'typing' && isPayment((await row(P)).workflow?.payment))

  await wipe()
} catch (err) {
  console.error('\n*** integration error:', err?.stack || err?.message || err)
  failures++
} finally {
  try {
    if (contacts.length) await withUserClaims(admin, (c) => c.query('delete from public.client_contacts where id = any($1::uuid[])', [contacts.map((x) => x.id)]))
  } catch (err) { console.error('[cleanup]', err?.message || err) }
  await closePool()
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
