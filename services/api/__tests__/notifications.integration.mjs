// In-app notifications and portal messaging against a REAL Postgres: supertest
// -> the actual notificationsRouter (reference 84eda073; request rules
// commsRules.js, 348f5583) and paymentsRouter -> withUserClaims ->
// RLS (notifications_own, the support_messages policies) and the production
// SECURITY DEFINER functions and triggers that raise notifications
// (02 §11: messages, activity, notifications; §12: the billing trail).
//
// What it proves, as the API's own restricted login:
//   * each recipient sees exactly their own notifications -- by role, by client
//     company, by ownership of the order -- and never the actor's own action;
//   * read state changes only through notifications_mark_read / _mark_all_read,
//     only for the caller's own rows, idempotently; nothing else can write it;
//   * the existing messaging operations (repositories/messages.js, which the
//     orders routes already use) keep the comms rules: only Admin replies to a
//     client, production staff write internal notes on their own work only,
//     clients never see internal notes or another company's thread;
//   * regressions: order intake, delivery, client documents and the Payments
//     integration's billing notifications still reach the same people.
//
// Needs the production SQL (gcp/test/payments_api_functions.sql: 02 §10, §11,
// §12 verbatim), which gcp/test/run.sh applies to a disposable copy before
// running this as resolute_app. Notifications are read only as their
// recipients, through RLS -- service_role has no privilege on them at all.
//
//   DB_HOST=127.0.0.1 DB_PORT=54322 DB_USER=postgres DB_PASSWORD=postgres DB_NAME=postgres \
//     node __tests__/notifications.integration.mjs

process.env.DB_HOST ??= '127.0.0.1'
process.env.DB_PORT ??= '54322'
process.env.DB_USER ??= 'postgres'
process.env.DB_PASSWORD ??= 'postgres'
process.env.DB_NAME ??= 'postgres'

const express = (await import('express')).default
const request = (await import('supertest')).default
const { notificationsRouter } = await import('../src/routes/notifications.js')
const { paymentsRouter } = await import('../src/routes/payments.js')
const msgs = await import('../src/repositories/messages.js')
const docs = await import('../src/repositories/documents.js')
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
const one = async (text, params) => (await svc(text, params)).rows[0] || {}
const codeOf = async (fn) => { try { await fn(); return 'ok' } catch (err) { return err.code || err.message } }

const app = express()
app.use(express.json())
app.use((req, _res, next) => { const h = req.header('x-test-user'); if (h) req.user = JSON.parse(h); next() })
app.use('/api/notifications', notificationsRouter)
app.use('/api/orders', paymentsRouter)
app.use((err, _req, res, _next) => { console.error('[it]', err?.code || err?.name || 'error'); res.status(500).json({ error: 'internal' }) })
const as = (u) => ({ 'x-test-user': JSON.stringify(u) })
const list = (u, qs = '') => request(app).get(`/api/notifications${qs}`).set(as(u))
const markRead = (u, body) => request(app).post('/api/notifications/read').set(as(u)).send(body)
const markAll = (u) => request(app).post('/api/notifications/read-all').set(as(u))
const report = (u, id, body) => request(app).post(`/api/orders/${id}/payment`).set(as(u)).send(body)
const verify = (u, id, body) => request(app).post(`/api/orders/${id}/payment/verify`).set(as(u)).send(body)

const N1 = 'RTS-GCPIT-NTF1', N2 = 'RTS-GCPIT-NTF2', NP = 'RTS-GCPIT-NTFP'
const IDS = [N1, N2, NP]
const wipe = async () => {
  for (const id of IDS) {
    await svc('delete from public.notification_outbox where order_id = $1', [id])
    await svc('delete from public.orders where id = $1', [id])   // documents, messages and notifications cascade
  }
}
// Everything the API would show this caller, for our orders only.
const mine = async (u, ids = IDS) => {
  const r = await list(u, '?limit=100')
  if (r.status !== 200) throw new Error(`GET /api/notifications as ${u.email}: HTTP ${r.status}`)
  return r.body.notifications.filter((n) => ids.includes(n.orderId))
}
const kinds = (rows, orderId) => rows.filter((n) => n.orderId === orderId).map((n) => n.kind).sort()
const has = (rows, orderId, kind) => rows.some((n) => n.orderId === orderId && n.kind === kind)

try {
  const prof = (email) => one('select id, role, status, client_code, email, can_confirm_payments from public.profiles where email = $1', [email])
  const P = {
    client: await prof('client@resolute.com'), clientB: await prof('client.b@gcp-test.invalid'),
    alex: await prof('admin@resolute.com'), rajni: await prof('rajni@resolute.com'), vivek: await prof('vivek@resolute.com'),
    owner: await prof('operator@resolute.com'), typer: await prof('typer@resolute.com'), former: await prof('former.admin@gcp-test.invalid'),
  }
  for (const [n, p] of Object.entries(P)) if (!p.id) { console.log(`*** FAIL  missing demo profile: ${n}`); process.exit(1) }
  const user = (p) => ({ id: p.id, role: p.role, email: p.email })
  const client = user(P.client), clientB = user(P.clientB), alex = user(P.alex), rajni = user(P.rajni), billing = user(P.vivek)
  const owner = user(P.owner), typer = user(P.typer), former = user(P.former)
  const activeAdmins = (await one(`select count(*)::int n from public.profiles where role = 'admin' and status = 'active'`)).n
  check('sanity: two client companies, an active billing owner, a production owner and a second production user, a disabled admin',
    P.client.client_code !== P.clientB.client_code && P.vivek.can_confirm_payments && P.owner.role === 'user' && P.typer.role === 'user'
    && P.former.role === 'admin' && P.former.status !== 'active' && activeAdmins >= 3)

  await wipe()
  // N1: the client's order on the production owner's desk. N2: the other
  // company's order, still with Admin. NP: the client's delivered invoice.
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, assigned_user_id, progress, created, completed_dates)
    values ($1,$2,'FL','Ntf','Full Search','typing','user',$3,50,current_date,'{"screener":"2026-11-01","examiner":"2026-11-02"}'::jsonb)`,
    [N1, P.client.client_code, P.owner.id])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created)
    values ($1,$2,'TX','Ntf','Current Owner','received','admin',0,current_date)`, [N2, P.clientB.client_code])
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created, completed, completed_dates)
    values ($1,$2,'FL','Ntf','Full Search','delivered',null,100,current_date,current_date,
      '{"screener":"2026-11-01","examiner":"2026-11-02","typer":"2026-11-03","delivery":"2026-11-04"}'::jsonb)`, [NP, P.client.client_code])

  console.log('── GET /api/notifications: who sees what (order intake) ──')
  const a0 = await mine(alex)
  check('every active admin is told of each new order (order.new, target order)', [N1, N2, NP].every((id) => has(a0, id, 'order.new'))
    && a0.filter((n) => n.kind === 'order.new').every((n) => n.target === 'order' && n.read === false && n.readAt === null && /^New order /.test(n.title)))
  check('... Rajni and the billing owner too (one row each, per order)', (await mine(rajni)).filter((n) => n.kind === 'order.new').length === 3
    && (await mine(billing)).filter((n) => n.kind === 'order.new').length === 3)
  check('clients and production users are not told of intake', (await mine(client)).length === 0 && (await mine(clientB)).length === 0
    && (await mine(owner)).length === 0 && (await mine(typer)).length === 0)
  const formerRows = await withUserClaims(former, async (c) => (await c.query(
    'select count(*)::int n from public.notifications where order_id = any($1)', [IDS])).rows[0].n)
  check('a disabled admin is never a recipient', formerRows === 0)
  const shape = (await list(alex, '?limit=1')).body
  check('response contract: { notifications: [{ id, kind, orderId, target, title, body, createdAt, readAt, read }], unread }',
    Array.isArray(shape.notifications) && shape.notifications.length === 1 && Number.isInteger(shape.unread)
    && JSON.stringify(Object.keys(shape.notifications[0])) === JSON.stringify(['id', 'kind', 'orderId', 'target', 'title', 'body', 'createdAt', 'readAt', 'read'])
    && /^[1-9][0-9]*$/.test(shape.notifications[0].id) && /Z$/.test(shape.notifications[0].createdAt))
  check('unread counts ALL of the caller\'s unread, not just the page (limit=1)', shape.unread >= 3)
  const ownOnly = await withUserClaims(alex, async (c) => (await c.query(
    'select count(*)::int n from public.notifications where recipient_id <> auth.uid()')).rows[0].n)
  check('RLS: an admin -- even reading the table directly -- sees no one else\'s rows', ownOnly === 0)

  console.log('\n── messaging: comms rules and the notifications they raise ──')
  const cm = await withUserClaims(client, (c) => msgs.insertMessage(c, { orderId: N1, clientCode: null, text: 'Any update?', visibility: 'client', requestId: null }))
  check('the client writes on its own order: the server decides sender, author and client code', !cm.duplicate && cm.row.sender === 'client'
    && cm.row.client_code === P.client.client_code && cm.row.mine === true)
  check('... admins and the order\'s production owner are told (message.client, target messages)', has(await mine(alex), N1, 'message.client')
    && (await mine(owner)).some((n) => n.orderId === N1 && n.kind === 'message.client' && n.target === 'messages' && n.body === 'Any update?'))
  check('... never the writer, another company, or a production user the order is not assigned to',
    !has(await mine(client), N1, 'message.client') && (await mine(clientB)).length === 0 && !has(await mine(typer), N1, 'message.client'))
  check('another company cannot write on (or see) the order: P0002, empty thread',
    await codeOf(() => withUserClaims(clientB, (c) => msgs.insertMessage(c, { orderId: N1, clientCode: null, text: 'hi', visibility: 'client', requestId: null }))) === 'P0002'
    && (await withUserClaims(clientB, (c) => msgs.listMessages(c, { orderId: N1 }))).length === 0)
  check('a client cannot write an internal note (RLS, 42501)',
    await codeOf(() => withUserClaims(client, (c) => msgs.insertMessage(c, { orderId: N1, clientCode: null, text: 'x', visibility: 'internal', requestId: null }))) === '42501')
  check('a production user cannot reply to a client -- only Admin does (42501)',
    await codeOf(() => withUserClaims(owner, (c) => msgs.insertMessage(c, { orderId: N1, clientCode: null, text: 'x', visibility: 'client', requestId: null }))) === '42501')
  check('a production user not on the order can neither read its thread nor note on it',
    (await withUserClaims(typer, (c) => msgs.listMessages(c, { orderId: N1 }))).length === 0
    && await withUserClaims(typer, (c) => msgs.threadVisible(c, N1)) === false
    && await codeOf(() => withUserClaims(typer, (c) => msgs.insertMessage(c, { orderId: N1, clientCode: null, text: 'x', visibility: 'internal', requestId: null }))) === '42501')
  const note = await withUserClaims(owner, (c) => msgs.insertMessage(c, { orderId: N1, clientCode: null, text: 'Waiting on the county.', visibility: 'internal', requestId: null }))
  check('the owner notes on its own work; admins are told (message.note), the client is not',
    note.row.visibility === 'internal' && has(await mine(alex), N1, 'message.note') && !has(await mine(client), N1, 'message.note')
    && !has(await mine(owner), N1, 'message.note'))
  const rid = '1b2c3d4e-0000-4000-8000-00000000ab01'
  const reply = await withUserClaims(alex, (c) => msgs.insertMessage(c, { orderId: N1, clientCode: null, text: 'Expected Friday.', visibility: 'client', requestId: rid }))
  check('Admin replies to the client: only that company\'s client users are told (message.reply)', reply.row.sender === 'support'
    && (await mine(client)).some((n) => n.orderId === N1 && n.kind === 'message.reply' && n.target === 'messages')
    && (await mine(clientB)).length === 0 && !has(await mine(alex), N1, 'message.reply'))
  const again = await withUserClaims(alex, (c) => msgs.insertMessage(c, { orderId: N1, clientCode: null, text: 'Expected Friday.', visibility: 'client', requestId: rid }))
  check('a retried send (same requestId) returns the stored message and tells no one twice', again.duplicate && again.row.id === reply.row.id
    && (await mine(client)).filter((n) => n.orderId === N1 && n.kind === 'message.reply').length === 1)
  const thread = await withUserClaims(client, (c) => msgs.listMessages(c, { orderId: N1 }))
  check('the client\'s thread: its message and the reply, never the internal note', thread.length === 2
    && thread.every((m) => m.visibility === 'client') && thread.some((m) => m.id === cm.row.id) && thread.some((m) => m.id === reply.row.id))
  const staffThread = await withUserClaims(owner, (c) => msgs.listMessages(c, { orderId: N1 }))
  check('production staff see the client\'s message without the client person (author masked)', staffThread.length === 3
    && staffThread.find((m) => m.id === cm.row.id)?.author === null)

  console.log('\n── document delivery and order delivery ──')
  const up = await withUserClaims(client, (c) => docs.beginUpload(c, N1, 'client', 'deed.pdf', 'application/pdf'))
  await withUserClaims(client, (c) => docs.finishUpload(c, up.id, 4096, 'c'.repeat(64), 'application/pdf'))
  check('a client document stored on the order tells admins and the owner (document.client), not the client or others',
    has(await mine(alex), N1, 'document.client') && has(await mine(owner), N1, 'document.client')
    && !has(await mine(client), N1, 'document.client') && !has(await mine(typer), N1, 'document.client') && (await mine(clientB)).length === 0)
  await svc(`update public.orders set status = 'delivered', progress = 100, assigned_to = null, assigned_user_id = null, completed = current_date,
    completed_dates = completed_dates || '{"typer":"2026-11-03","delivery":"2026-11-04"}'::jsonb where id = $1`, [N1])
  check('delivery tells the client and the admins (order.delivered); not the other company',
    has(await mine(client), N1, 'order.delivered') && has(await mine(alex), N1, 'order.delivered') && (await mine(clientB)).length === 0)

  console.log('\n── Payments integration regression: billing notifications ──')
  const rep = await report(client, NP, { method: 'ACH', reference: 'T-NTF-1' })
  check('the client reports a payment (200, marked)', rep.status === 200 && rep.body?.workflow?.payment?.status === 'marked', `HTTP ${rep.status}`)
  const vivekRows = await mine(billing, [NP])
  check('only the billing owner is told (payment.reported, target billing)',
    vivekRows.some((n) => n.kind === 'payment.reported' && n.target === 'billing')
    && !has(await mine(alex, [NP]), NP, 'payment.reported') && !has(await mine(rajni, [NP]), NP, 'payment.reported')
    && !has(await mine(client, [NP]), NP, 'payment.reported'))
  const v = (await one(`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as v from public.orders where id = $1`, [NP])).v
  const conf = await verify(billing, NP, { decision: 'confirmed', updatedAt: v })
  check('the billing owner confirms (200)', conf.status === 200 && conf.body?.workflow?.payment?.status === 'confirmed', `HTTP ${conf.status}`)
  check('... the client is told (payment.confirmed); the other company and the other admins are not',
    has(await mine(client, [NP]), NP, 'payment.confirmed') && (await mine(clientB)).length === 0
    && !has(await mine(alex, [NP]), NP, 'payment.confirmed') && !has(await mine(billing, [NP]), NP, 'payment.confirmed'))

  console.log('\n── POST /api/notifications/read and /read-all ──')
  const before = await mine(alex)
  const target = before.find((n) => n.orderId === N2 && n.kind === 'order.new')
  const u0 = (await list(alex)).body.unread
  const r1 = await markRead(alex, { ids: [target.id] })
  const after1 = await mine(alex)
  const marked = after1.find((n) => n.id === target.id)
  check('marking one of the caller\'s own: updated 1, read with a time, unread down by one', r1.status === 200 && r1.body.updated === 1
    && marked.read === true && /Z$/.test(marked.readAt) && (await list(alex)).body.unread === u0 - 1
    && after1.filter((n) => n.id !== target.id && n.read).length === 0)
  const r2 = await markRead(alex, { ids: [Number(target.id)] })
  check('marking it again is a no-op (updated 0, the read time unchanged)', r2.status === 200 && r2.body.updated === 0
    && (await mine(alex)).find((n) => n.id === target.id).readAt === marked.readAt)
  const alexUnread = (await mine(alex)).filter((n) => !n.read).map((n) => n.id)
  const r3 = await markRead(rajni, { ids: alexUnread })
  check('another user cannot mark the caller\'s notifications read (updated 0, still unread)', r3.status === 200 && r3.body.updated === 0
    && (await mine(alex)).filter((n) => !n.read).length === alexUnread.length)
  const r4 = await markRead(client, { ids: ['999999999999999999'] })
  check('an id that is not the caller\'s (or does not exist) changes nothing', r4.status === 200 && r4.body.updated === 0)
  const clientUnread = (await list(client)).body.unread
  const r5 = await markAll(client)
  check('read-all marks only the caller\'s own', r5.status === 200 && r5.body.updated === clientUnread && (await list(client)).body.unread === 0
    && (await mine(alex)).filter((n) => !n.read).length === alexUnread.length)
  const allA = (await list(alex)).body.unread
  const r6 = await markAll(alex)
  check('... and for the admin: every one of theirs, then nothing left', r6.status === 200 && r6.body.updated === allA && (await list(alex)).body.unread === 0
    && (await markAll(alex)).body.updated === 0)
  for (const [what, body] of [['not a list', { ids: '1' }], ['an empty list', { ids: [] }], ['a non-id', { ids: ['x'] }],
    ['501 ids', { ids: Array.from({ length: 501 }, (_, i) => i + 1) }], ['no body', undefined]]) {
    const r = await markRead(alex, body)
    check(`POST /read with ${what} -> 400`, r.status === 400 && typeof r.body.error === 'string', `HTTP ${r.status}`)
  }
  check('GET with a malformed limit -> 400', (await list(alex, '?limit=0')).status === 400 && (await list(alex, '?limit=abc')).status === 400)

  console.log('\n── nothing but the database writes a notification ──')
  const nid = before[0].id
  const attempts = [
    ['update read_at directly', (c) => c.query('update public.notifications set read_at = null where id = $1', [nid])],
    ['insert one', (c) => c.query(`insert into public.notifications (recipient_id, kind, title, dedupe_key) values (auth.uid(), 'order.new', 'x', 'forged')`)],
    ['delete one', (c) => c.query('delete from public.notifications where id = $1', [nid])],
    ['call notify_profiles', (c) => c.query(`select public.notify_profiles(array[auth.uid()], 'order.new', null, 'order', 'x', null, 'forged')`)],
    ['call notify_admin_ids', (c) => c.query('select public.notify_admin_ids()')],
  ]
  for (const [what, fn] of attempts) {
    const code = await codeOf(() => withUserClaims(alex, fn))
    check(`authenticated cannot ${what} (42501)`, code === '42501', code)
  }
  check('service_role has no privilege on notifications at all', await codeOf(() => svc('select count(*) from public.notifications')) === '42501')
  check('the admin\'s read state survived every refused attempt', (await list(alex)).body.unread === 0 && (await mine(alex)).length === after1.length)

  await wipe()
} catch (err) {
  console.error('\n*** integration error:', err?.stack || err?.message || err)
  failures++
} finally {
  await closePool()
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
