// The one check every database login of this service passes before it is used
// (the API's pool, the notify job's): no config or pool state here, so any
// entry point can run it.

// Refuse to serve through a privileged login: a superuser or BYPASSRLS role
// skips RLS outright, and a CREATEROLE login gets auth.uid()'s operator NULL
// when claims are missing — the migrations' "trusted maintenance" path.
export async function assertRestrictedLogin(db) {
  const { rows } = await db.query(
    'select rolsuper, rolbypassrls, rolcreaterole from pg_catalog.pg_roles where rolname = current_user',
  )
  const r = rows[0]
  if (!r || r.rolsuper || r.rolbypassrls || r.rolcreaterole) {
    throw new Error('refusing to serve: the database login is privileged (superuser, BYPASSRLS or CREATEROLE)')
  }
}
