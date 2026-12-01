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
