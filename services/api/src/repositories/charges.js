// Additional-fee data access (B1). Each function takes a pg client ALREADY inside
// a withUserClaims transaction, so RLS scopes every row and SECURITY DEFINER
// functions behave EXACTLY as on Supabase/PostgREST — the authorization is the
// database's, re-checked here only for a fast, clear HTTP status.
//
// Invariants (B1 spec §1): approval is consent-to-bill, never a payment (we touch
// only workflow.pendingCharges, never workflow.payment); the invoice counts an
// approved charge exactly once because the total is DERIVED (money.ts
// approvedChargesTotal), not accumulated, and a charge has one immutable
// transition; declining is non-blocking.
import { getOrder } from './orders.js'
import { HttpError } from '../errors.js'

// Raise — Admin or the owning production `user` (typer stage) adds a pending fee,
// through gcp_raise_order_charge (gcp/migrations/20261124000000, 20261201000000).
// SECURITY INVOKER: it appends under the caller's own UPDATE policy -- Admin via
// orders_write_admin, a production user only on an order assigned to them
// (orders_update_assigned) -- and the server builds the charge (id, raisedBy/Role/
// At, status). The durable, client-visible activity line comes from the database
// in the same transaction: on GCP production the orders_charge_activity trigger
// records it (session roles cannot write order_events there); on the Supabase
// lineage the function writes it. Bills nothing until the client approves.
// SQLSTATEs: P0002 -> 404 (not visible), 42501 -> 403 (not staff / not the
// owner), 22023 -> 422 (label/amount; the route validated them first).
export async function raiseCharge(client, orderId, { label, amount }) {
  try {
    await client.query('select public.gcp_raise_order_charge($1, $2, $3) as charge', [orderId, label, amount])
  } catch (err) {
    if (err?.code === 'P0002') throw new HttpError(404, 'order not found')
    if (err?.code === '42501') throw new HttpError(403, 'you cannot modify this order')
    if (err?.code === '22023') throw new HttpError(422, String(err.message || '').replace(/^gcp_raise_order_charge: /, ''))
    throw err
  }
  return getOrder(client, orderId)
}

// Resolve — the OWNING client approves or declines one pending charge, through
// gcp_resolve_order_charge (gcp/migrations/20261124000000, spec B1 §6). It runs
// the tested resolve_order_charge verbatim — scoped to my_client_code(), atomic
// single-statement UPDATE whose exists(...pending) guard + row lock make a second
// concurrent/duplicate resolve fail, plus the order_events audit row — and then
// enqueues charge.approved|declined for the admin tier EXPLICITLY. Calling
// resolve_order_charge alone relied on the Supabase notify_on_order_event
// classifier, which resolute_live does not have: there the decision was recorded
// but no admin was mailed. Both paths seed the outbox dedupe key with the audit
// event's id, so where the trigger also fires each admin still gets ONE row.
export async function resolveCharge(client, orderId, chargeId, decision) {
  // Ownership + pending precheck for precise statuses. For a client, orders_read
  // scopes to their own client_code, so an order they don't own returns no row
  // → 404 (never reveals it exists); staff are blocked at the route, not here.
  const own = await client.query(
    'select workflow from public.orders where id = $1 limit 1',
    [orderId],
  )
  if (!own.rows.length) throw new HttpError(404, 'order not found')
  const charges = Array.isArray(own.rows[0].workflow?.pendingCharges)
    ? own.rows[0].workflow.pendingCharges
    : []
  const target = charges.find((c) => c && c.id === chargeId)
  if (!target || (target.status || 'pending') !== 'pending') {
    throw new HttpError(409, 'charge is not pending') // unknown id or already resolved
  }

  try {
    await client.query('select public.gcp_resolve_order_charge($1, $2, $3)', [orderId, chargeId, decision])
  } catch (err) {
    const m = (err && err.message) || ''
    // 42501: not a client with a client code (the route admits clients only, so
    // this is the DB's own guard). 22023: decision outside approved|declined.
    if (err?.code === '42501') throw new HttpError(403, 'only the owning client can resolve a fee')
    if (err?.code === '22023' || /decision must be/i.test(m)) throw new HttpError(422, 'decision must be approved or declined')
    // Past the ownership precheck, the function's "no pending charge" means a
    // concurrent resolve committed first — the duplicate/replay case.
    if (/no pending charge|not found, not owned/i.test(m)) throw new HttpError(409, 'charge is not pending')
    throw err
  }

  return getOrder(client, orderId)
}
