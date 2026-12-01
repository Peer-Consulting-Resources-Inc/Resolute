// The order activity trail (order_events; gcp/02_post_migrate.sql section 11).
// Read-only here: every row is written by the database's own triggers from a
// committed change. RLS decides what the caller reads -- staff every event, a
// client only the client-facing events of its own orders -- and the actor's id
// and email are not readable at all.
const COLUMNS = `e.id::text as id, e.order_id, e.kind, e.type, e.action, e.actor, e.meta,
       to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at`

// One order's events, newest first.
export async function listOrderActivity(client, orderId, limit = 500) {
  const { rows } = await client.query(
    `select ${COLUMNS} from public.order_events e
      where e.order_id = $1 and e.kind is not null
      order by e.created_at desc, e.id desc
      limit $2`,
    [orderId, limit],
  )
  return rows
}

// The newest events across every order the caller may see.
export async function listRecentActivity(client, limit = 100) {
  const { rows } = await client.query(
    `select ${COLUMNS} from public.order_events e
      where e.kind is not null
      order by e.created_at desc, e.id desc
      limit $1`,
    [limit],
  )
  return rows
}
