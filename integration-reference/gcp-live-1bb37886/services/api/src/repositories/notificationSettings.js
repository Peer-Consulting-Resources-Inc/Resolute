// Notification types and each person's own preferences (gcp/02_post_migrate.sql
// section 15), inside the caller's claims transaction. RLS reads only staff
// types and the caller's own rows; the guard fixes the person to the caller and
// accepts only types that reach their role.
const TS = (col) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

// The types that can reach the caller's role (none for a client).
export async function listTypes(client) {
  const { rows } = await client.query(
    `select t.key, t.label, t.description, t.default_roles::text[] as default_roles, t.default_mode, t.sort_order
       from public.notification_types t
      where public.my_role() = any (t.default_roles)
      order by t.sort_order, t.key`)
  return rows
}

export async function listOwnPreferences(client) {
  const { rows } = await client.query(
    `select type_key, mode, ${TS('updated_at')} as updated_at from public.notification_preferences
      where profile_id = auth.uid() order by type_key`)
  return rows
}

export async function setPreference(client, typeKey, mode) {
  const { rows } = await client.query(
    `insert into public.notification_preferences (type_key, mode) values ($1, $2)
     on conflict (profile_id, type_key) do update set mode = excluded.mode
     returning type_key, mode, ${TS('updated_at')} as updated_at`, [typeKey, mode])
  return rows[0]
}

// Back to the type's default. A type that does not reach the caller is refused
// (as setting one is), not answered as if something had been cleared.
export async function clearPreference(client, typeKey) {
  const { rows } = await client.query(
    `select exists (select 1 from public.notification_types t where t.key = $1 and public.my_role() = any (t.default_roles)) as reaches`,
    [typeKey])
  if (!rows[0].reaches) return null
  const { rowCount } = await client.query(
    'delete from public.notification_preferences where profile_id = auth.uid() and type_key = $1', [typeKey])
  return rowCount
}
