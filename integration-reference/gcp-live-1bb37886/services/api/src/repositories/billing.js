// Payment terms, statements, vendor payouts and subscriptions (gcp/02_post_migrate.sql
// section 15). Each function takes a pg client ALREADY inside a withUserClaims
// transaction: reads are RLS-scoped (client_terms: Admin every company, a client
// its own; money out: payouts.view only) and every write is one of the section
// 15 functions, which decide authority, version and the trail themselves.
const TS = (col) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

export async function listTerms(client) {
  const { rows } = await client.query(
    `select code, payment_terms, ${TS('terms_updated_at')} as updated_at from public.client_terms order by code`)
  return rows
}

export async function getTerms(client, code) {
  const { rows } = await client.query(
    `select code, payment_terms, ${TS('terms_updated_at')} as updated_at from public.client_terms where code = $1`, [code])
  return rows[0] || null
}

export async function setTerms(client, code, { term, updatedAt }) {
  const { rows } = await client.query(
    `select t.code, t.payment_terms, ${TS('t.terms_updated_at')} as updated_at
       from public.billing_set_terms($1, $2, $3::timestamptz) t`, [code, term, updatedAt])
  return rows[0]
}

export async function reportStatement(client, s) {
  const { rows } = await client.query('select public.payment_report_statement($1, $2, $3, $4::uuid) as r',
    [s.statementId, s.method, s.reference, s.checkDocumentId])
  return rows[0].r
}

export async function verifyStatement(client, v) {
  const { rows } = await client.query('select public.payment_verify_statement($1, $2, $3::jsonb, $4) as r',
    [v.statementId, v.decision, JSON.stringify(v.items), v.reason])
  return rows[0].r
}

// The order ids (as the caller may see them) whose payment names a statement.
export async function statementOrderIds(client, statementId) {
  const { rows } = await client.query(
    `select o.id from public.orders o where o.workflow -> 'payment' ->> 'statementId' = $1 order by o.id`, [statementId])
  return rows.map((r) => r.id)
}

export async function canViewPayouts(client) {
  const { rows } = await client.query(`select public.holds_capability('payouts.view') as ok`)
  return rows[0].ok === true
}

export async function listPayouts(client) {
  // One client runs one query at a time: in sequence, inside the caller's transaction.
  const vendors = await client.query(`select code, name, contact, coverage, cycle, ${TS('updated_at')} as updated_at from public.vendors order by code`)
  const payouts = await client.query(`select public.payout_json(p) as p from public.vendor_payouts p order by p.order_id`)
  const subs = await client.query(`select id, name, amount::text as amount, cycle, to_char(last_paid_at, 'YYYY-MM-DD') as last_paid_at, paid_by,
                         ${TS('updated_at')} as updated_at from public.subscriptions order by id`)
  return { vendors: vendors.rows, payouts: payouts.rows.map((r) => r.p), subscriptions: subs.rows }
}

export async function getPayout(client, orderId) {
  const { rows } = await client.query('select public.payout_json(p) as p from public.vendor_payouts p where p.order_id = $1', [orderId])
  return rows[0] ? rows[0].p : null
}

export async function setPayout(client, orderId, p) {
  const { rows } = await client.query('select public.payout_set($1, $2, $3::numeric, $4::timestamptz) as p',
    [orderId, p.vendor, p.amount, p.updatedAt])
  return rows[0].p
}

export async function payPayout(client, orderId, p) {
  const { rows } = await client.query('select public.payout_mark_paid($1, $2, $3::timestamptz) as p', [orderId, p.reference, p.updatedAt])
  return rows[0].p
}

export async function setVendorCycle(client, code, v) {
  const { rows } = await client.query('select public.vendor_set_cycle($1, $2, $3::timestamptz) as v', [code, v.cycle, v.updatedAt])
  return rows[0].v
}

export async function paySubscription(client, id, v) {
  const { rows } = await client.query('select public.subscription_mark_paid($1, $2::timestamptz) as s', [id, v.updatedAt])
  return rows[0].s
}
