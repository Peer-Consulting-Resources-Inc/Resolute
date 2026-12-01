import { HttpError } from '../errors.js'

// Client registry reads. Mirrors fetchClients in the Supabase provider: codes
// (and terms) from client_directory, which every staff member and a client for
// its own code may read, merged with names and contact details from clients,
// which RLS limits to super admins (and a client's own row). A caller who may
// not see a name simply does not get one. Runs inside withUserClaims.
export async function listClients(client) {
  const dir = await client.query(
    `select code, payment_terms, activity, to_char(registered, 'YYYY-MM-DD') as registered
       from public.client_directory order by code`,
  )
  const pii = await client.query(
    `select code, name, contact, email, phone, to_char(registered, 'YYYY-MM-DD') as registered,
            activity, payment, payment_terms
       from public.clients order by code`,
  )
  const byCode = new Map()
  for (const r of dir.rows) byCode.set(r.code, { ...r })
  for (const r of pii.rows) byCode.set(r.code, { ...(byCode.get(r.code) || {}), ...r })
  return [...byCode.values()].sort((a, b) => String(a.code).localeCompare(String(b.code)))
}

// Client creation (B2): Admin match-or-create a client company by NAME -- never
// a code, never fuzzy. admin_create_client (gcp/migrations/20261124000000)
// re-checks is_admin() on the CALLER and delegates to intake_resolve_client, the
// per-name locked resolver the email/website intake uses. Returns its result
// unchanged:
//   { status: 'created',   code, name }
//   { status: 'matched',   code, name }   (idempotent -- an existing client)
//   { status: 'ambiguous', codes }        (several match -- the UI asks Admin to pick)
export async function createAdminClient(client, { company, contact, email }) {
  try {
    const { rows } = await client.query(
      'select public.admin_create_client($1, $2, $3) as result',
      [company, contact, email],
    )
    return rows[0].result
  } catch (err) {
    // The wrapper raises with explicit SQLSTATEs. 42501: the caller is not an
    // admin (the DB guard behind the route's role pre-check). 22023: the company
    // normalised to nothing. Everything else is unexpected -> 500 via the route.
    if (err?.code === '42501') throw new HttpError(403, 'only an admin can create a client')
    if (err?.code === '22023') throw new HttpError(422, 'company name is required')
    throw err
  }
}
