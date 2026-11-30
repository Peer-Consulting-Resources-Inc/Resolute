// Portal messages and the activity trail against a REAL Postgres: supertest ->
// the actual messagesRouter and activityRouter (reference 44326462; rules
// commsRules.js, 348f5583), mounted in server.js's order next to the orders,
// payments and notifications routers -> withUserClaims -> RLS (the
// support_messages policies and guard, order_events_read /
// order_events_client_read) and the production triggers that record activity
// and raise notifications (02 §11, §12).
//
// What it proves, as the API's own restricted login:
//   * messages: a client reads and writes only its own company's conversations
//     and never an internal note; only Admin replies to a client; production
//     staff note only on their own work and never see a client person's name;
//     a thread the caller may not read is a 404, like a hidden order; the
//     server, never the request, decides sender, author and client code; a
//     retried requestId stores nothing twice;
//   * activity: read-only; staff read every non-billing event, Admin also the
//     billing ones, a client only the client-facing events of its own orders;
//     the actor's id and email are never readable;
//   * regressions: the notifications those messages raise, and the Payments
//     integration's billing trail, reach the same people as before.
//
// Needs the production SQL (gcp/test/payments_api_functions.sql: 02 §10, §11,
// §12 verbatim), which gcp/test/run.sh applies to a disposable copy before
// running this as resolute_app.
//
//   DB_HOST=127.0.0.1 DB_PORT=54322 DB_USER=postgres DB_PASSWORD=postgres DB_NAME=postgres \
//     node __tests__/messaging.integration.mjs

process.env.DB_HOST ??= '127.0.0.1'
process.env.DB_PORT ??= '54322'
process.env.DB_USER ??= 'postgres'
process.env.DB_PASSWORD ??= 'postgres'
process.env.DB_NAME ??= 'postgres'

const express = (await import('express')).default
const request = (await import('supertest')).default
const { ordersRouter } = await import('../src/routes/orders.js')
const { paymentsRouter } = await import('../src/routes/payments.js')
const { messagesRouter } = await import('../src/routes/messages.js')
const { activityRouter } = await import('../src/routes/activity.js')
const { notificationsRouter } = await import('../src/routes/notifications.js')
const { withServiceRole, withUserClaims, closePool } = await import('../src/db.js')

let failures = 0
const check = (name, pass, detail = '') => {
  console.log(`  ${pass ? '✓' : '*** FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!pass) failures++
}
// Fixture setup only. A pooled connection that already ran a withUserClaims
// transaction keeps request.jwt.claims as '' (not NULL) once that transaction
// ends, and this schema's auth.uid() cannot parse '' -- so every setup
// transaction states "no user" explicitly ('{}' -> auth.uid() NULL, exactly as
// on a fresh connection). API requests never take this path.
const svc = (text, params) => withServiceRole(async (c) => {
  await c.query("select set_config('request.jwt.claims', '{}', true)")
  return c.query(text, params)
})
const codeOf = async (fn) => { try { await fn(); return 'ok' } catch (err) { return err.code || err.message } }

// The routers in server.js's mount order, so real Express decides whether
// /api/orders/:id/activity reaches the activity router.
const app = express()
app.use(express.json())
app.use((req, _res, next) => { const h = req.header('x-test-user'); if (h) req.user = JSON.parse(h); next() })
app.use('/api/orders', ordersRouter)
app.use('/api/orders', paymentsRouter)
app.use('/api/messages', messagesRouter)
app.use('/api', activityRouter)
app.use('/api/notifications', notificationsRouter)
app.use((err, _req, res, _next) => { console.error('[it]', err?.code || err?.name || 'error'); res.status(500).json({ error: 'internal' }) })
const as = (u) => ({ 'x-test-user': JSON.stringify(u) })
const get = (u, url) => request(app).get(url).set(as(u))
const send = (u, body) => request(app).post('/api/messages').set(as(u)).send(body)
const thread = async (u, orderId) => {
  const r = await get(u, `/api/messages${orderId ? `?orderId=${encodeURIComponent(orderId)}` : ''}`)
  return { status: r.status, body: r.body, messages: r.body?.messages || [] }
}
const trail = (u, orderId) => get(u, `/api/orders/${encodeURIComponent(orderId)}/activity`)
const feed = (u) => get(u, '/api/activity?limit=200')
const bell = async (u) => (await get(u, '/api/notifications?limit=100')).body.notifications

const M1 = 'RTS-GCPIT-MSG1', M2 = 'RTS-GCPIT-MSG2', MP = 'RTS-GCPIT-MSGP'
const IDS = [M1, M2, MP]
const MSG_KEYS = ['id', 'clientCode', 'orderId', 'from', 'visibility', 'text', 'author', 'mine', 'attachment', 'createdAt']
const EVT_KEYS = ['id', 'orderId', 'kind', 'type', 'action', 'actor', 'meta', 'createdAt']
const keysOf = (o) => JSON.stringify(Object.keys(o || {}))

try {
  const prof = (email) => svc('select id, role, name, client_code, email from public.profiles where email = $1', [email]).then((r) => r.rows[0] || {})
  const P = {
    client: await prof('client@resolute.com'), clientB: await prof('client.b@gcp-test.invalid'), alex: await prof('admin@resolute.com'),
    owner: await prof('operator@resolute.com'), typer: await prof('typer@resolute.com'), vivek: await prof('vivek@resolute.com'),
  }
  for (const [n, p] of Object.entries(P)) if (!p.id) { console.log(`*** FAIL  missing demo profile: ${n}`); process.exit(1) }
  const user = (p) => ({ id: p.id, role: p.role, email: p.email })
  const client = user(P.client), clientB = user(P.clientB), alex = user(P.alex), owner = user(P.owner), typer = user(P.typer), billing = user(P.vivek)
  check('sanity: two client companies, an admin, a production owner and a second production user',
    P.client.client_code !== P.clientB.client_code && P.alex.role === 'admin' && P.owner.role === 'user' && P.typer.role === 'user')

  for (const id of IDS) {
    await svc('delete from public.notification_outbox where order_id = $1', [id])
    await svc('delete from public.orders where id = $1', [id])   // documents, messages and notifications cascade
  }
  // M1: the client's order on the production owner's desk. M2: the other
  // company's order, still with Admin. MP: the client's delivered invoice.
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, assigned_user_id, progress, created, completed_dates)
    values ($1,$2,'FL','Msg','Full Search','typing','user',$3,50,current_date,'{"screener":"2026-11-01","examiner":"2026-11-02"}'::jsonb)`,
    [M1, P.client.client_code, P.owner.id])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created)
    values ($1,$2,'TX','Msg','Current Owner','received','admin',0,current_date)`, [M2, P.clientB.client_code])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created, completed, completed_dates)
    values ($1,$2,'FL','Msg','Full Search','delivered',null,100,current_date,current_date,
      '{"screener":"2026-11-01","examiner":"2026-11-02","typer":"2026-11-03","delivery":"2026-11-04"}'::jsonb)`, [MP, P.client.client_code])

  console.log('── POST /api/messages: who may write what ──')
  const c1 = await send(client, { orderId: M1, text: '  Any update on the search?  ' })
  check('a client writes on its own order (201): server-decided sender, author and company; the 10-field contract',
    c1.status === 201 && keysOf(c1.body) === JSON.stringify(MSG_KEYS) && c1.body.from === 'client' && c1.body.clientCode === P.client.client_code
    && c1.body.orderId === M1 && c1.body.author === P.client.name && c1.body.mine === true && c1.body.attachment === null
    && c1.body.text === 'Any update on the search?' && c1.body.visibility === 'client' && /Z$/.test(c1.body.createdAt), JSON.stringify(c1.body))
  const RID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
  const c2 = await send(client, { text: 'General question about invoices', requestId: RID.toUpperCase() })
  check('... and in its own support conversation (no order): the database sets its company', c2.status === 201 && c2.body.orderId === null
    && c2.body.clientCode === P.client.client_code)
  const c2b = await send(client, { text: 'General question about invoices', requestId: RID })
  check('a retried requestId is 200 with the stored message, not a second one', c2b.status === 200 && c2b.body.id === c2.body.id)
  const refusals = [
    ['a client internal note', client, { orderId: M1, text: 'x', visibility: 'internal' }, 403, 'clients cannot write internal notes'],
    ['a client naming a conversation', client, { clientCode: P.clientB.client_code, text: 'x' }, 400, 'a client writes to its own conversation: leave clientCode out'],
    ['another company on the order', clientB, { orderId: M1, text: 'x' }, 404, 'not found'],
    ['a production reply to a client', owner, { orderId: M1, text: 'x' }, 403, 'only Admin replies to a client — add an internal note instead'],
    ['a production note with no order', owner, { text: 'x', visibility: 'internal' }, 403, 'production users write only on the conversations of their own orders'],
    ['a production note on another\'s order', owner, { orderId: M2, text: 'x', visibility: 'internal' }, 404, 'not found'],
    ['a production note by a user not on the order', typer, { orderId: M1, text: 'x', visibility: 'internal' }, 404, 'not found'],
    ['Admin opening a conversation no client started', alex, { clientCode: P.clientB.client_code, text: 'x' }, 404, 'not found'],
    ['Admin with neither order nor conversation', alex, { text: 'x' }, 400, 'orderId or clientCode is required'],
    ['an unknown order', alex, { orderId: 'RTS-GCPIT-NONE', text: 'x' }, 404, 'not found'],
    ['a forged sender', client, { orderId: M1, text: 'x', sender: 'support' }, 400, 'sender is decided by the server from your account, not by the request'],
    ['an attachment', client, { orderId: M1, text: 'x', attachment: { name: 'a.pdf' } }, 400, 'message attachments are not available yet'],
    ['4001 characters', client, { orderId: M1, text: 'x'.repeat(4001) }, 400, 'a message must be 1 to 4000 characters'],
    ['a control character', client, { orderId: M1, text: 'a\u0000b' }, 400, 'the message contains control characters'],
    ['an unknown field', client, { orderId: M1, text: 'x', urgent: true }, 400, 'unknown field: urgent'],
  ]
  const before = (await svc('select count(*)::int n from public.orders where id = any($1)', [IDS])).rows[0].n
  for (const [what, u, body, status, error] of refusals) {
    const r = await send(u, body)
    check(`${what} -> ${status}`, r.status === status && r.body.error === error, `HTTP ${r.status} ${JSON.stringify(r.body)}`)
  }
  check('(sanity) the refused sends left the orders in place', (await svc('select count(*)::int n from public.orders where id = any($1)', [IDS])).rows[0].n === before)
  const a1 = await send(alex, { orderId: M1, text: 'Expected Friday.' })
  const a2 = await send(alex, { orderId: M1, text: 'Abstractor delayed.', visibility: 'internal' })
  const a3 = await send(alex, { clientCode: P.client.client_code, text: 'Invoices go out monthly.' })
  const o1 = await send(owner, { orderId: M1, text: 'Waiting on the county.', visibility: 'internal' })
  check('Admin replies on the order and in the conversation, and notes; the owner notes on its own work (201 each)',
    [a1, a2, a3, o1].every((r) => r.status === 201) && a1.body.from === 'support' && a2.body.visibility === 'internal'
    && a3.body.orderId === null && a3.body.clientCode === P.client.client_code && o1.body.from === 'support' && o1.body.mine === true)

  console.log('\n── GET /api/messages: who reads what ──')
  const ct = await thread(client, M1)
  check('the client\'s order thread: its message and Admin\'s reply, oldest first -- never an internal note',
    ct.status === 200 && JSON.stringify(ct.messages.map((m) => m.id)) === JSON.stringify([c1.body.id, a1.body.id])
    && ct.messages.every((m) => m.visibility === 'client') && ct.messages[1].mine === false && ct.messages[1].author === P.alex.name)
  const ca = await thread(client)
  check('the client\'s full list: its company only, no internal notes, both conversations', ca.status === 200
    && ca.messages.every((m) => m.clientCode === P.client.client_code && m.visibility === 'client')
    && [c1.body.id, c2.body.id, a1.body.id, a3.body.id].every((id) => ca.messages.some((m) => m.id === id))
    && !ca.messages.some((m) => [a2.body.id, o1.body.id].includes(m.id)))
  const bt = await thread(clientB, M1)
  const ba = await thread(clientB)
  check('another company: the order\'s thread is 404 and nothing of the first company is listed', bt.status === 404 && bt.body.error === 'not found'
    && ba.status === 200 && !ba.messages.some((m) => m.clientCode === P.client.client_code || m.orderId === M1))
  const ot = await thread(owner, M1)
  check('the production owner reads the whole thread incl. internal notes; the client person is masked',
    ot.status === 200 && ot.messages.length === 4 && ot.messages.find((m) => m.id === c1.body.id)?.author === null
    && ot.messages.find((m) => m.id === a1.body.id)?.author === P.alex.name && ot.messages.find((m) => m.id === o1.body.id)?.mine === true)
  const oa = await thread(owner)
  check('... and lists only its own work: no support conversation, no other order', oa.status === 200 && oa.messages.length >= 4
    && oa.messages.every((m) => m.orderId === M1 || (m.orderId && m.orderId !== M2 && !IDS.includes(m.orderId))))
  const tt = await thread(typer, M1)
  const ta = await thread(typer)
  check('a production user not on the order: its thread is 404 and nothing of it is listed', tt.status === 404
    && ta.status === 200 && !ta.messages.some((m) => m.orderId === M1 || m.orderId === null))
  const at = await thread(alex, M2)
  const aa = await thread(alex)
  check('Admin reads any order\'s thread (an empty one too) and every conversation', at.status === 200 && at.messages.length === 0
    && [c1, c2, a1, a2, a3, o1].every((r) => aa.messages.some((m) => m.id === r.body.id)))
  check('an unknown order is 404; a malformed orderId is 400', (await thread(alex, 'RTS-GCPIT-NONE')).status === 404
    && (await thread(alex, 'bad id')).status === 400)
  const direct = await codeOf(() => withUserClaims(client, (c) => c.query(
    `insert into public.support_messages (order_id, client_code, sender, visibility, body, author) values ($1, $2, 'support', 'client', 'x', 'Vivek')`,
    [M1, P.client.client_code])))
  check('even directly, a client cannot set the author column (column privilege, 42501)', direct === '42501', direct)

  console.log('\n── notifications those messages raised (regression) ──')
  const nAlex = await bell(alex), nOwner = await bell(owner), nClient = await bell(client), nB = await bell(clientB), nTyper = await bell(typer)
  check('the client\'s order message told Admin and the owner (message.client, target messages)',
    nAlex.some((n) => n.orderId === M1 && n.kind === 'message.client' && n.target === 'messages')
    && nOwner.some((n) => n.orderId === M1 && n.kind === 'message.client'))
  check('the client\'s support message told Admin once (target support), not the owner -- the retry told no one again',
    nAlex.filter((n) => n.orderId === null && n.kind === 'message.client' && n.target === 'support' && n.body === 'General question about invoices').length === 1
    && !nOwner.some((n) => n.target === 'support'))
  check('Admin\'s replies told the client (message.reply), the note told the owner, not the client (message.note)',
    nClient.filter((n) => n.kind === 'message.reply' && (n.orderId === M1 || n.target === 'support')).length === 2
    && nOwner.some((n) => n.orderId === M1 && n.kind === 'message.note') && !nClient.some((n) => n.kind === 'message.note'))
  check('nobody outside: not the other company, not a production user off the order',
    !nB.some((n) => IDS.includes(n.orderId) || n.target === 'support') && !nTyper.some((n) => n.orderId === M1))

  console.log('\n── GET /api/orders/:id/activity and /api/activity: who sees which events ──')
  await svc(`update public.orders set payment = 'ACH' where id = $1`, [M1])   // a staff-audience event
  const rep = await request(app).post(`/api/orders/${MP}/payment`).set(as(client)).send({ method: 'ACH', reference: 'T-MSG-1' })
  check('setup: the client reports a payment on its invoice (a billing-audience event)', rep.status === 200, `HTTP ${rep.status}`)
  const kinds = (r) => (r.body?.events || []).map((e) => e.kind)
  const aT = await trail(alex, M1)
  check('Admin: the order\'s events, newest first, through real Express routing (not the orders router\'s GET /:id)',
    aT.status === 200 && Array.isArray(aT.body.events) && JSON.stringify(kinds(aT)) === JSON.stringify(['order.payment_method', 'order.placed'])
    && keysOf(aT.body.events[0]) === JSON.stringify(EVT_KEYS) && aT.body.events[1].actor === 'System' && /Z$/.test(aT.body.events[0].createdAt),
    JSON.stringify(aT.body))
  check('the client: only the client-facing events of its own order', JSON.stringify(kinds(await trail(client, M1))) === JSON.stringify(['order.placed']))
  check('production staff (the owner, and a user off the order): every non-billing event',
    JSON.stringify(kinds(await trail(owner, M1))) === JSON.stringify(kinds(aT)) && JSON.stringify(kinds(await trail(typer, M1))) === JSON.stringify(kinds(aT)))
  check('another company\'s order, and an unknown one, are 404', (await trail(clientB, M1)).status === 404
    && (await trail(clientB, M1)).body.error === 'not found' && (await trail(alex, 'RTS-GCPIT-NONE')).status === 404)
  check('billing events: the client and Admin read them; production never does',
    kinds(await trail(client, MP)).includes('payment.reported') && kinds(await trail(alex, MP)).includes('payment.reported')
    && !kinds(await trail(owner, MP)).includes('payment.reported') && kinds(await trail(owner, MP)).includes('order.placed'))
  check('the Payments audit is intact: exactly one payment.reported event for the report', kinds(await trail(alex, MP)).filter((k) => k === 'payment.reported').length === 1)
  const fC = await feed(client), fB = await feed(clientB), fA = await feed(alex), fO = await feed(owner)
  const of = (r, id) => (r.body.events || []).filter((e) => e.orderId === id).map((e) => e.kind)
  check('the feed for the client: its orders\' client-facing and billing events, nothing staff-only, nothing of the other company',
    fC.status === 200 && JSON.stringify(of(fC, M1)) === JSON.stringify(['order.placed']) && of(fC, MP).includes('payment.reported') && of(fC, M2).length === 0)
  check('the feed for the other company: nothing of the first company', fB.status === 200 && of(fB, M1).length === 0 && of(fB, MP).length === 0 && of(fB, M2).length === 1)
  check('the feed for Admin: everything, billing included', of(fA, M1).length === 2 && of(fA, M2).length === 1 && of(fA, MP).includes('payment.reported'))
  check('the feed for production: no billing event', fO.status === 200 && of(fO, M1).length === 2 && !of(fO, MP).includes('payment.reported'))
  check('events never carry the actor\'s id, email or audience', [aT, fA, fC].every((r) => r.body.events.every((e) => keysOf(e) === JSON.stringify(EVT_KEYS))))
  check('the feed limit is validated (400)', (await get(alex, '/api/activity?limit=0')).status === 400)

  console.log('\n── activity is read-only ──')
  for (const [what, sql] of [['read actor_email', 'select actor_email from public.order_events limit 1'],
    ['read actor_id', 'select actor_id from public.order_events limit 1'],
    ['insert an event', `insert into public.order_events (order_id, kind, type, audience, action, actor) values ('${M1}', 'order.placed', 'new', 'all', 'forged', 'x')`],
    ['delete an event', `delete from public.order_events where order_id = '${M1}'`]]) {
    const code = await codeOf(() => withUserClaims(alex, (c) => c.query(sql)))
    check(`authenticated (even Admin) cannot ${what} (42501)`, code === '42501', code)
  }
  const pa = await request(app).post('/api/activity').set(as(alex)).send({ kind: 'order.placed' })
  const po = await request(app).post(`/api/orders/${M1}/activity`).set(as(alex)).send({ kind: 'order.placed' })
  check('no route writes an event (POST is 404)', pa.status === 404 && po.status === 404)
  check('... and the trail is unchanged', JSON.stringify(kinds(await trail(alex, M1))) === JSON.stringify(kinds(aT)))

  for (const id of IDS) {
    await svc('delete from public.notification_outbox where order_id = $1', [id])
    await svc('delete from public.orders where id = $1', [id])
  }
} catch (err) {
  console.error('\n*** integration error:', err?.stack || err?.message || err)
  failures++
} finally {
  await closePool()
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
