// Client payments end-to-end against a REAL Postgres: supertest -> the actual
// paymentsRouter (reference 84eda073; request rules paymentRules.js, bdc36090)
// -> withUserClaims -> payment_report / payment_verify (SECURITY DEFINER),
// guard_payment_writes, guard_payment_confirmation and the billing trail
// (order_events audience 'billing', in-app notifications).
//
// The two-step check workflow: the client's report ('marked') is never
// payment; only the billing owner confirms or bounces it, on the version of
// the order they reviewed. Every refusal is checked to leave the payment and
// the order's version exactly as they were.
//
// Needs the production SQL (gcp/test/payments_api_functions.sql: 02 §10, §11,
// §12), which gcp/test/run.sh applies to a disposable copy before running this
// as resolute_app. Audit rows are read as the billing owner and notifications
// as their recipients, through RLS -- never as service_role.
//
//   DB_HOST=127.0.0.1 DB_PORT=54322 DB_USER=postgres DB_PASSWORD=postgres DB_NAME=postgres \
//     node __tests__/payments.integration.mjs

process.env.DB_HOST ??= '127.0.0.1'
process.env.DB_PORT ??= '54322'
process.env.DB_USER ??= 'postgres'
process.env.DB_PASSWORD ??= 'postgres'
process.env.DB_NAME ??= 'postgres'

const express = (await import('express')).default
const request = (await import('supertest')).default
const { paymentsRouter } = await import('../src/routes/payments.js')
const docs = await import('../src/repositories/documents.js')
const { withServiceRole, withUserClaims, closePool } = await import('../src/db.js')

let failures = 0
const check = (name, pass, detail = '') => {
  console.log(`  ${pass ? '✓' : '*** FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!pass) failures++
}
const svc = (text, params) => withServiceRole((c) => c.query(text, params))
const one = async (text, params) => (await svc(text, params)).rows[0] || {}

const app = express()
app.use(express.json())
app.use((req, _res, next) => { const h = req.header('x-test-user'); if (h) req.user = JSON.parse(h); next() })
app.use('/api/orders', paymentsRouter)
app.use((err, _req, res, _next) => { console.error('[it]', err?.code || err?.name || 'error'); res.status(500).json({ error: 'internal' }) })
const report = (u, id, body) => request(app).post(`/api/orders/${id}/payment`).set('x-test-user', JSON.stringify(u)).send(body)
const verify = (u, id, body) => request(app).post(`/api/orders/${id}/payment/verify`).set('x-test-user', JSON.stringify(u)).send(body)

const P1 = 'RTS-GCPIT-PAY1', P2 = 'RTS-GCPIT-PAY2', P3 = 'RTS-GCPIT-PAY3'
const IDS = [P1, P2, P3]
// order_events is not touched: the production SQL leaves service_role no
// privilege on it, and the suite runs once on a fresh disposable copy whose
// events for these ids start at zero.
const wipe = async () => {
  for (const id of IDS) {
    await svc('delete from public.notification_outbox where order_id = $1', [id])
    await svc('delete from public.orders where id = $1', [id])   // documents and notifications cascade
  }
}
const state = (id) => one(`select workflow -> 'payment' as payment,
  to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as v from public.orders where id = $1`, [id])
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
let billing
const events = (id, kind) => withUserClaims(billing, async (c) => (await c.query(
  'select count(*)::int n from public.order_events where order_id = $1 and kind = $2 and audience = $3', [id, kind, 'billing'])).rows[0].n)
const notes = (u, id, kind) => withUserClaims(u, async (c) => (await c.query(
  'select count(*)::int n from public.notifications where order_id = $1 and kind = $2', [id, kind])).rows[0].n)
const codeOf = async (fn) => { try { await fn(); return 'ok' } catch (err) { return err.code || err.message } }
// A check scan stored through the production document functions.
async function checkScan(u, orderId) {
  const up = await withUserClaims(u, (c) => docs.beginUpload(c, orderId, 'check', 'check.png', 'image/png'))
  await withUserClaims(u, (c) => docs.finishUpload(c, up.id, 2048, 'b'.repeat(64), 'image/png'))
  return up.id
}

try {
  const prof = (email) => one(`select id, role, client_code, email, can_confirm_payments, super_admin from public.profiles where email = $1`, [email])
  const P = {
    client: await prof('client@resolute.com'), clientB: await prof('client.b@gcp-test.invalid'), vivek: await prof('vivek@resolute.com'),
    alex: await prof('admin@resolute.com'), rajni: await prof('rajni@resolute.com'), owner: await prof('operator@resolute.com'),
  }
  for (const [n, p] of Object.entries(P)) if (!p.id) { console.log(`*** FAIL  missing demo profile: ${n}`); process.exit(1) }
  const user = (p) => ({ id: p.id, role: p.role, email: p.email })
  const client = user(P.client), clientB = user(P.clientB), alex = user(P.alex), rajni = user(P.rajni), owner = user(P.owner)
  billing = user(P.vivek)
  check('sanity: the billing owner is an admin with can_confirm_payments; Rajni is a super admin without it; Alex a plain admin',
    P.vivek.role === 'admin' && P.vivek.can_confirm_payments && P.rajni.super_admin && !P.rajni.can_confirm_payments
    && P.alex.role === 'admin' && !P.alex.can_confirm_payments && P.client.client_code !== P.clientB.client_code)

  await wipe()
  // P1: the client's delivered (invoiced) order. P2: the client's order still
  // in production. P3: another client's delivered order.
  const delivered = (id, code) => svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created, completed, completed_dates)
    values ($1,$2,'FL','Pay','Full Search','delivered',null,100,current_date,current_date,
      '{"screener":"2026-11-01","examiner":"2026-11-02","typer":"2026-11-03","delivery":"2026-11-04"}'::jsonb)`, [id, code])
  await delivered(P1, P.client.client_code)
  await delivered(P3, P.clientB.client_code)
  await svc(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, assigned_user_id, progress, created, completed_dates)
    values ($1,$2,'FL','Pay','Full Search','typing','user',$3,50,current_date,'{"screener":"2026-11-01","examiner":"2026-11-02"}'::jsonb)`,
    [P2, P.client.client_code, P.owner.id])
  const scan = await checkScan(client, P1)
  const foreignScan = await checkScan(clientB, P3)
  check('setup: each client stored a check scan on its own delivered order', !!scan && !!foreignScan)

  console.log('── POST /api/orders/:id/payment (the client\'s report) ──')
  const s0 = await state(P1)
  const refusals = [
    ['a server-decided field', { method: 'ACH', reference: 'T-1', status: 'confirmed' }, 400, 'status is decided by the server'],
    ['an unknown field', { method: 'ACH', reference: 'T-1', amount: 10 }, 400, 'unknown field: amount'],
    ['an unsupported method', { method: 'PayPal', reference: 'x' }, 400, 'method must be ACH or Check'],
    ['no reference', { method: 'ACH' }, 400, 'reference (the ACH trace or check number) is required'],
    ['a 65-character reference', { method: 'ACH', reference: 'x'.repeat(65) }, 400, 'reference must be 1 to 64 characters on one line'],
    ['a reference over two lines', { method: 'ACH', reference: 'T-1\nT-2' }, 400, 'reference must be 1 to 64 characters on one line'],
    ['a Check without its scan', { method: 'Check', reference: '1042' }, 400, 'a check payment needs the scan of the check — upload it first'],
    ['an ACH with a scan', { method: 'ACH', reference: 'T-1', checkDocumentId: scan }, 400, 'an ACH payment has no check scan'],
    ['a malformed scan id', { method: 'Check', reference: '1042', checkDocumentId: 'nope' }, 400, 'checkDocumentId must be a document id'],
  ]
  for (const [what, body, status, msg] of refusals) {
    const r = await report(client, P1, body)
    check(`${what} -> ${status}`, r.status === status && r.body.error === msg, `HTTP ${r.status} ${JSON.stringify(r.body)}`)
  }
  for (const [who, u] of [['the billing owner', billing], ['an admin', alex], ['a production user', owner]]) {
    const r = await report(u, P1, { method: 'ACH', reference: 'T-1' })
    check(`${who} cannot report a client's payment (403)`, r.status === 403 && r.body.error === 'only the client reports a payment for its invoice', `HTTP ${r.status}`)
  }
  check('another client\'s order is 404; an order not yet invoiced is 409', (await report(client, P3, { method: 'ACH', reference: 'T-1' })).status === 404
    && (await report(client, P2, { method: 'ACH', reference: 'T-1' })).body.error === 'this order has not been invoiced yet')
  const wrongScan = await report(client, P1, { method: 'Check', reference: '1042', checkDocumentId: foreignScan })
  check('a scan stored on another order is not evidence (400)', wrongScan.status === 400
    && wrongScan.body.error === 'the check scan is not stored on this order — upload it again', JSON.stringify(wrongScan.body))
  check('every refused report left the payment and the order\'s version unchanged', same(await state(P1), s0) && (await events(P1, 'payment.reported')) === 0)

  const rep = await report(client, P1, { method: 'Check', reference: '  1042  ', checkDocumentId: scan.toUpperCase() })
  const p1 = rep.body?.workflow?.payment || {}
  check('the client reports a Check with its scan (200): marked, never paid', rep.status === 200 && p1.status === 'marked' && p1.method === 'Check'
    && p1.reference === '1042' && p1.checkDoc?.documentId === scan && !p1.confirmedAt && /^\d{4}-\d{2}-\d{2}$/.test(p1.markedAt || ''), JSON.stringify(rep.body?.workflow?.payment))
  check('... one billing-audience event, and the billing owner -- only -- is notified', (await events(P1, 'payment.reported')) === 1
    && (await notes(billing, P1, 'payment.reported')) >= 1 && (await notes(rajni, P1, 'payment.reported')) === 0 && (await notes(alex, P1, 'payment.reported')) === 0)
  const s1 = await state(P1)
  const retry = await report(client, P1, { method: 'Check', reference: '1042', checkDocumentId: scan })
  check('an identical retry is a no-op (200, no new event, same version)', retry.status === 200 && (await state(P1)).v === s1.v && (await events(P1, 'payment.reported')) === 1)
  const second = await report(client, P1, { method: 'ACH', reference: 'T-9' })
  check('a different report while one awaits verification is 409, unchanged', second.status === 409
    && second.body.error === 'a payment is already reported for this invoice and is awaiting verification' && same(await state(P1), s1))
  check('the reported scan is now part of the record (cannot be removed)', (await codeOf(() => withUserClaims(client, (c) => docs.beginDelete(c, scan)))) === '55000')

  console.log('\n── POST /api/orders/:id/payment/verify (the billing owner\'s decision) ──')
  for (const [what, body, msg] of [
    ['an unknown decision', { decision: 'paid', updatedAt: s1.v }, 'decision must be confirmed or bounced'],
    ['no version', { decision: 'confirmed' }, 'updatedAt (the version you reviewed) is required'],
    ['a reason on a confirmation', { decision: 'confirmed', updatedAt: s1.v, reason: 'x' }, 'a reason is given only when a payment bounced'],
    ['a 301-character reason', { decision: 'bounced', updatedAt: s1.v, reason: 'x'.repeat(301) }, 'reason must be up to 300 characters on one line'],
    ['a server-decided field', { decision: 'confirmed', updatedAt: s1.v, confirmedBy: 'me' }, 'confirmedBy is decided by the server'],
  ]) {
    const r = await verify(billing, P1, body)
    check(`${what} -> 400`, r.status === 400 && r.body.error === msg, `HTTP ${r.status} ${JSON.stringify(r.body)}`)
  }
  const ownerOnly = 'only the billing owner may confirm or bounce a client payment'
  for (const [who, u] of [['the client', client], ['a plain admin', alex], ['a super admin without billing', rajni], ['a production user', owner]]) {
    const r = await verify(u, P1, { decision: 'confirmed', updatedAt: s1.v })
    check(`${who} cannot confirm (403)`, r.status === 403 && r.body.error === ownerOnly, `HTTP ${r.status} ${JSON.stringify(r.body)}`)
  }
  check('... and none of them changed anything', same(await state(P1), s1) && (await events(P1, 'payment.confirmed')) === 0)
  const stale = await verify(billing, P1, { decision: 'confirmed', updatedAt: s0.v })
  check('a decision on a version that has moved on is 409 with the current order', stale.status === 409 && stale.body.stale === true
    && stale.body.error === 'this invoice changed since you opened it — review it again' && stale.body.order?.updatedAt === s1.v, `HTTP ${stale.status}`)
  check('... and nothing was decided', same(await state(P1), s1))
  check('an unknown order is 404; an order with no report awaiting verification is 409', (await verify(billing, 'RTS-NOPE', { decision: 'confirmed', updatedAt: s1.v })).status === 404
    && (await verify(billing, P2, { decision: 'confirmed', updatedAt: (await state(P2)).v })).body.error === 'there is no reported payment awaiting verification on this invoice')

  const bounce = await verify(billing, P1, { decision: 'bounced', updatedAt: s1.v, reason: '  NSF -- returned by the bank  ' })
  const b = bounce.body?.workflow?.payment || {}
  check('the billing owner bounces it (200), with the reason and who decided', bounce.status === 200 && b.status === 'bounced' && b.bounceReason === 'NSF -- returned by the bank'
    && b.confirmedBy === 'Vivek' && /^\d{4}-\d{2}-\d{2}$/.test(b.bouncedAt || '') && !b.confirmedAt, JSON.stringify(b))
  check('... one billing event; the client -- not another client -- is told', (await events(P1, 'payment.bounced')) === 1
    && (await notes(client, P1, 'payment.bounced')) === 1 && (await notes(clientB, P1, 'payment.bounced')) === 0)
  const again = await report(client, P1, { method: 'ACH', reference: 'ACH-77881' })
  check('after a bounce the client reports again (ACH, no scan) -> marked', again.status === 200 && again.body.workflow.payment.status === 'marked'
    && again.body.workflow.payment.method === 'ACH' && again.body.workflow.payment.checkDoc === null && (await events(P1, 'payment.reported')) === 2)
  const s2 = await state(P1)
  const conf = await verify(billing, P1, { decision: 'confirmed', updatedAt: s2.v })
  check('the billing owner confirms it (200): paid', conf.status === 200 && conf.body.workflow.payment.status === 'confirmed'
    && conf.body.workflow.payment.confirmedBy === 'Vivek' && /^\d{4}-\d{2}-\d{2}$/.test(conf.body.workflow.payment.confirmedAt || ''))
  check('... one billing event, the client is told', (await events(P1, 'payment.confirmed')) === 1 && (await notes(client, P1, 'payment.confirmed')) === 1)
  const s3 = await state(P1)
  check('a paid invoice is final: no second decision, no new report (409)', (await verify(billing, P1, { decision: 'bounced', updatedAt: s3.v })).body.error === 'this payment is already confirmed'
    && (await report(client, P1, { method: 'ACH', reference: 'X' })).body.error === 'this invoice is already paid' && same(await state(P1), s3))

  console.log('\n── only the payment functions write a payment ──')
  const forged = await codeOf(() => withUserClaims(billing, (c) => c.query(
    `update public.orders set workflow = jsonb_set(workflow, '{payment,status}', '"unpaid"') where id = $1`, [P1])))
  check('even the billing owner cannot edit workflow.payment directly (guard_payment_writes, 42501)', forged === '42501' && same(await state(P1), s3))
  const keep = await codeOf(() => withUserClaims(alex, (c) => c.query(
    `update public.orders set workflow = (workflow - 'payment') || '{"note":"kept"}'::jsonb where id = $1`, [P1])))
  const after = await state(P1)
  check('a whole-workflow save that leaves the payment out keeps the stored one', keep === 'ok' && same(after.payment, s3.payment))

  await wipe()
} catch (err) {
  console.error('\n*** integration error:', err?.stack || err?.message || err)
  failures++
} finally {
  await closePool()
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
