// Additional fees with every production trigger in place, end to end against a
// DISPOSABLE PostgreSQL built like resolute_live: gcp/01_bootstrap.sql +
// supabase/migrations + gcp/02_post_migrate.sql, then resolute_live's own
// trigger / function / policy definitions (a read-only export: it adds
// order_events_email and orders_guard_payout_writes, which no SQL in the repo
// creates), then gcp/migrations/20261124000000 + 20261201000000. Production's own order routes and the fee routes, through
// withUserClaims as the API's restricted login (SET LOCAL ROLE authenticated,
// RLS, guard_order_handoff, guard_order_amounts, guard_payment_*, the stage-
// document guard, the activity triggers, guard_charge_resolution).
//
// Skipped unless pointed at a disposable database (name resolute_gcp_test*):
//   DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME=resolute_gcp_test_x DB_USER=<app login> DB_PASSWORD=... \
//   GCP_IT_OWNER_USER=<schema owner> GCP_IT_OWNER_PASSWORD=... npx vitest run services/api/__tests__/fees.replica.test.js
//
// Pins: a staff stage save works on an order carrying fees (Admin confirm,
// price and assign; the production user's progress save and stage completion);
// staff raise fees; the owning client approves and declines; a forged fee in a
// save is refused by the API (and shown to be possible at the database alone,
// which is why the API rule exists); a status flip at the database is refused
// by guard_charge_resolution. Guards that refuse a fee function are reported.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { applyAssign, applyReturnToAdmin } from '@domain'

const ON = /^resolute_gcp_test/.test(process.env.DB_NAME || '') && !!process.env.GCP_IT_OWNER_USER

describe.skipIf(!ON)('fees on the production trigger set (disposable replica)', () => {
  const O1 = 'RTS-REPL-TYPING', O2 = 'RTS-REPL-INTAKE', O3 = 'RTS-REPL-DONE'
  // An abstractor-routed order carries a vendor fee (workflow.abstractorFee),
  // which only the payout endpoints may change (orders_guard_payout_writes).
  const ABSTRACTOR_FEE = { vendor: 'V01', amount: 60, status: 'accrued', setBy: 'Super Admin', setAt: '2026-11-30' }
  const IDS = [O1, O2, O3]
  let owner, server, base, closePool, withUserClaims, P = {}, feeA, feeB
  const own = async (text, params) => (await owner.query(text, params)).rows
  const stored = async (id) => (await own('select workflow, updated_at from public.orders where id = $1', [id]))[0]
  const call = async (who, method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-test-user': JSON.stringify(who) }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  const getOrder = async (who, id) => (await call(who, 'GET', `/api/orders/${id}`)).body
  const save = (who, order) => {
    const { id, updatedAt, status, assignedTo, assignedUserId, progress, completedDates, completedBy, workflow, typer } = order
    return call(who, 'PATCH', `/api/orders/${id}`, { updatedAt, status, assignedTo, assignedUserId, progress, completedDates, completedBy, workflow, ...(typer ? { typer } : {}) })
  }
  // Runs a statement as `who` (SET LOCAL ROLE authenticated + claims, as the API
  // does) and ALWAYS rolls it back: 'ok' if the database accepted it (it touched
  // `rows` rows), else the SQLSTATE that refused it.
  const ROLLBACK = Symbol('rollback')
  const sqlProbe = async (who, sql, params) => {
    let rows = null
    try {
      await withUserClaims(who, async (c) => { rows = (await c.query(sql, params)).rowCount; throw ROLLBACK })
    } catch (e) {
      if (e === ROLLBACK) return { result: 'ok', rows }
      return { result: e.code || e.message, rows }
    }
    return { result: 'committed?!', rows }
  }
  const wipe = async () => {
    await owner.query('delete from public.notification_outbox where order_id = any($1)', [IDS])
    await owner.query('delete from public.notifications where order_id = any($1)', [IDS]).catch(() => {})
    await owner.query('delete from public.order_events where order_id = any($1)', [IDS])
    await owner.query('delete from public.order_documents where order_id = any($1)', [IDS])
    await owner.query('delete from public.orders where id = any($1)', [IDS])
  }

  beforeAll(async () => {
    const pg = (await import('pg')).default
    owner = new pg.Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
      user: process.env.GCP_IT_OWNER_USER, password: process.env.GCP_IT_OWNER_PASSWORD })
    await owner.connect()
    const prof = async (email) => (await own('select id, role, email, client_code, name from public.profiles where email = $1', [email]))[0]
    P = { admin: await prof('admin@resolute.com'), typer: await prof('typer@resolute.com'), client: await prof('client@resolute.com') }
    for (const [k, v] of Object.entries(P)) if (!v) throw new Error(`missing demo profile ${k} (seed gcp/test/identities.sql + fixtures.sql)`)
    await wipe()
    await owner.query(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, assigned_user_id, typer, progress, created, completed_dates, workflow)
      values ($1,$2,'FL','Fee','Full Search','typing','user',$3,$4,60,current_date,'{"screener":"2026-11-01","examiner":"2026-11-02"}',$5)`,
      [O1, P.client.client_code, P.typer.id, P.typer.name, JSON.stringify({ confirmed: true, invoiceAmount: 150, searchAssignment: 'abs',
        abstractorFee: ABSTRACTOR_FEE, payment: { status: 'unpaid', method: 'ach' } })])
    // The typer's Title Search Document, as the upload route stores it: the
    // stage-document guard requires it before typing can complete.
    await owner.query(`with d as (select gen_random_uuid() as id)
      insert into public.order_documents (id, order_id, kind, object_name, filename, content_type, size_bytes, sha256, status, uploaded_by, stored_at)
      select d.id, $1, 'title_search', 'orders/' || $1 || '/' || d.id, 'title-search.pdf', 'application/pdf', 1024, repeat('a', 64), 'stored', $2, now() from d`,
      [O1, P.typer.id])
    await owner.query(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created, workflow)
      values ($1,$2,'FL','Fee','Full Search','received','admin',5,current_date,'{"payment":{"status":"unpaid","method":"ach"}}')`, [O2, P.client.client_code])
    await owner.query(`insert into public.orders (id, client_code, state, county, type, status, assigned_to, progress, created, completed, workflow)
      values ($1,$2,'FL','Fee','Full Search','delivered',null,100,current_date,current_date,'{"confirmed":true,"invoiceAmount":150,"invoiceVisibleToClient":true}')`, [O3, P.client.client_code])

    const express = (await import('express')).default
    const { ordersRouter } = await import('../src/routes/orders.js')
    const { chargesRouter } = await import('../src/routes/charges.js')
    const { activityRouter } = await import('../src/routes/activity.js')
    const { notificationsRouter } = await import('../src/routes/notifications.js')
    ;({ withUserClaims, closePool } = await import('../src/db.js'))
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { req.user = JSON.parse(req.header('x-test-user')); next() })
    app.use('/api/orders/:orderId/charges', chargesRouter)
    app.use('/api/orders', ordersRouter)
    app.use('/api', activityRouter)
    app.use('/api/notifications', notificationsRouter)
    app.use((err, _req, res, _next) => { console.error('[replica]', err?.code, err?.message); res.status(500).json({ error: 'internal', code: err?.code }) })
    server = app.listen(0)
    await new Promise((r) => server.once('listening', r))
    base = `http://127.0.0.1:${server.address().port}`
  })
  afterAll(async () => {
    await new Promise((r) => server?.close(r))
    await wipe().catch(() => {})
    await owner?.end()
    await closePool?.()
  })
  const U = (p) => ({ id: p.id, role: p.role, email: p.email })

  it('the order triggers are resolute_live\'s twelve, plus the two the fee migration adds', async () => {
    const rows = await own(`select tgrelid::regclass::text || ' ' || tgname as t from pg_trigger
      where not tgisinternal and tgrelid in ('public.orders'::regclass, 'public.order_events'::regclass) order by 1`)
    const names = rows.map((r) => r.t)
    for (const t of ['orders orders_activity_insert', 'orders orders_activity_update', 'orders orders_guard_amounts', 'orders orders_guard_handoff',
      'orders orders_guard_payment_confirmation', 'orders orders_guard_payment_writes', 'orders orders_guard_stage_documents',
      'orders orders_payment_activity', 'orders orders_touch', 'order_events order_events_structured',
      'orders orders_guard_payout_writes', 'order_events order_events_email',
      'orders orders_charge_activity', 'orders guard_charge_resolution']) expect(names, t).toContain(t)
    expect(names).toHaveLength(14)
    console.log(`[replica] triggers on orders/order_events: ${names.join(', ')}`)
  })

  it('Admin raises a fee on a new order, then a stage save (confirm, price, assign) carrying it works', async () => {
    const admin = U(P.admin)
    const r = await call(admin, 'POST', `/api/orders/${O2}/charges`, { label: 'Extra county', amount: 75 })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(r.body.workflow.pendingCharges).toHaveLength(1)
    const order = await getOrder(admin, O2)
    const priced = { ...order, workflow: { ...order.workflow, confirmed: true, confirmedAt: '2026-12-01', confirmedBy: 'Admin', invoiceAmount: 150 } }
    const assigned = applyAssign(priced, { queue: 'user', personName: P.typer.name, userId: P.typer.id })
    const s = await save(admin, assigned)
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body.workflow.pendingCharges).toEqual(order.workflow.pendingCharges)
    expect(s.body.assignedUserId).toBe(P.typer.id)
  })

  it('the production user at the typer stage raises a fee, saves progress, and completes the stage carrying both fees', async () => {
    const typer = U(P.typer)
    const a = await call(typer, 'POST', `/api/orders/${O1}/charges`, { label: 'Extra county', amount: 75 })
    expect(a.status, JSON.stringify(a.body)).toBe(201)
    const b = await call(U(P.admin), 'POST', `/api/orders/${O1}/charges`, { label: 'Courier', amount: 40 })
    expect(b.status, JSON.stringify(b.body)).toBe(201)
    ;[feeA, feeB] = b.body.workflow.pendingCharges.map((c) => c.id)
    let order = await getOrder(typer, O1)
    const p = await save(typer, { ...order, progress: 70 })
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    order = p.body
    const { next } = applyReturnToAdmin(order, 'typer', P.typer.name, { invoiceAmount: 150, invoicedAt: '2026-12-01' })
    const done = await save(typer, next)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.assignedTo).toBe('admin')
    expect(done.body.workflow.pendingCharges.map((c) => c.status)).toEqual(['pending', 'pending'])
  })

  it('a forged fee in a save is refused by the API, for Admin and the production user; nothing is written', async () => {
    const before = await stored(O1)
    const admin = U(P.admin)
    const order = await getOrder(admin, O1)
    const forged = order.workflow.pendingCharges.map((c) => ({ ...c, status: 'approved', resolvedAt: '2026-12-01' }))
    const r = await save(admin, { ...order, workflow: { ...order.workflow, pendingCharges: forged } })
    expect(r.status).toBe(403); expect(r.body.error).toMatch(/fee endpoints/)
    const added = await save(admin, { ...order, workflow: { ...order.workflow, pendingCharges: [...order.workflow.pendingCharges, { id: 'chg_forged', label: 'x', amount: 999, status: 'approved' }] } })
    expect(added.status).toBe(403)
    // The vendor fee is guarded the same way, by the database itself
    // (orders_guard_payout_writes): a save changing it is refused (42501 -> 403).
    const vendor = await save(admin, { ...order, workflow: { ...order.workflow, abstractorFee: { ...ABSTRACTOR_FEE, amount: 6000 } } })
    expect(vendor.status, JSON.stringify(vendor.body)).toBe(403)
    expect((await stored(O1)).workflow).toEqual(before.workflow)
  })

  it('at the database alone: a staff status flip is refused (guard_charge_resolution); adding an approved fee is not -- hence the API rule', async () => {
    const before = await stored(O1)
    const flip = await sqlProbe(U(P.admin), `update public.orders set workflow = jsonb_set(workflow, '{pendingCharges,0,status}', '"approved"') where id = $1`, [O1])
    console.log(`[replica] DB (rolled back): Admin flips a pending fee to approved -> ${flip.result}`)
    expect(flip.result).not.toBe('ok')
    const add = await sqlProbe(U(P.admin), `update public.orders set workflow = jsonb_set(workflow, '{pendingCharges}', (workflow->'pendingCharges') || '[{"id":"chg_db","label":"x","amount":1,"status":"approved"}]'::jsonb) where id = $1`, [O1])
    console.log(`[replica] DB (rolled back): Admin adds an already-approved fee -> ${add.result}, rows ${add.rows}`)
    expect(add).toEqual({ result: 'ok', rows: 1 })
    expect((await stored(O1)).workflow).toEqual(before.workflow)
  })

  it('the owning client approves one fee and declines the other; Admin is told; the trail records both', async () => {
    const client = U(P.client)
    const ok = await call(client, 'POST', `/api/orders/${O1}/charges/${feeA}/resolve`, { decision: 'approved' })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const no = await call(client, 'POST', `/api/orders/${O1}/charges/${feeB}/resolve`, { decision: 'declined' })
    expect(no.status, JSON.stringify(no.body)).toBe(200)
    expect((await stored(O1)).workflow.pendingCharges.map((c) => c.status)).toEqual(['approved', 'declined'])
    const again = await call(client, 'POST', `/api/orders/${O1}/charges/${feeA}/resolve`, { decision: 'declined' })
    expect(again.status).toBe(409)
    const trail = (await call(U(P.admin), 'GET', `/api/orders/${O1}/activity`)).body.events || []
    const kinds = trail.map((e) => e.kind || e.type || '')
    console.log(`[replica] trail kinds on ${O1}: ${[...new Set(kinds)].join(', ')}`)
    expect(trail.length).toBeGreaterThanOrEqual(4)
    const bell = ((await call(U(P.admin), 'GET', '/api/notifications?limit=100')).body.notifications || []).filter((n) => n.orderId === O1).map((n) => n.kind)
    expect(bell).toEqual(expect.arrayContaining(['charge.approved', 'charge.declined']))
    const outbox = await own(`select type_key, count(*)::int n from public.notification_outbox where order_id = $1 group by 1 order by 1`, [O1]).catch((e) => [{ error: e.message }])
    console.log(`[replica] outbox on ${O1}: ${JSON.stringify(outbox)}`)
    // resolute_live's order_events_email fires on stage.completed only: the one
    // completion above queues order.progress once per eligible recipient (the
    // same selection as live's email_enqueue, minus the actor); the fee events
    // queue none of it.
    const eligible = (await own(`select count(*)::int n from public.profiles p
      join public.notification_types t on t.key = 'order.progress'
      left join public.notification_preferences np on np.profile_id = p.id and np.type_key = t.key
      where p.role = any (t.default_roles) and p.role <> 'client' and p.status = 'active'
        and coalesce(btrim(p.email), '') <> '' and p.id <> $1 and coalesce(np.mode, t.default_mode) <> 'off'`, [P.typer.id]))[0].n
    const byType = Object.fromEntries(outbox.map((r) => [r.type_key, r.n]))
    expect(eligible).toBeGreaterThan(0)
    expect(byType['order.progress']).toBe(eligible)
  })

  it('after the decisions, an Admin save carrying the decided fees unchanged works', async () => {
    const admin = U(P.admin)
    const order = await getOrder(admin, O1)
    const r = await save(admin, { ...order, workflow: { ...order.workflow, invoiceVisibleToClient: true } })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.workflow.pendingCharges.map((c) => c.status)).toEqual(['approved', 'declined'])
    // Every fee raise, decision and staff save above left the vendor fee as stored.
    expect((await stored(O1)).workflow.abstractorFee).toEqual(ABSTRACTOR_FEE)
  })

  it('reports what the guards do to a fee on a delivered order and at the amount limit', async () => {
    const admin = U(P.admin)
    const delivered = await call(admin, 'POST', `/api/orders/${O3}/charges`, { label: 'Late courier', amount: 25 })
    console.log(`[replica] raise on a delivered order -> ${delivered.status} ${delivered.body?.error || ''}`)
    const limit = await call(admin, 'POST', `/api/orders/${O2}/charges`, { label: 'At the limit', amount: 1000000 })
    console.log(`[replica] raise of 1,000,000 -> ${limit.status} ${limit.body?.error || ''}`)
    const over = await call(admin, 'POST', `/api/orders/${O2}/charges`, { label: 'Over', amount: 1000000.01 })
    expect(over.status).toBe(422)
    for (const r of [delivered, limit]) expect([201, 403, 409, 422]).toContain(r.status)
  })
})
