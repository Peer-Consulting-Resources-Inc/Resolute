// Company profiles and client contacts. Thin adapters: validate the request
// (companyRules), run the repository inside the caller's claims transaction.
// RLS decides whose rows a caller reads and writes -- a client its own
// company's, Admin every company's, production nothing -- and the section 14
// guards decide the values. A company the caller may not see is "not found".
//   GET    /api/clients/:code/profile    -> { profile } (null: none yet)
//   PUT    /api/clients/:code/profile    { updatedAt|null, address, city, state, zip, phone, website, logoUrl }
//                                        -> 200 { profile } | 409 changed since read
//   GET    /api/clients/:code/contacts   -> { contacts } (live ones, by name)
//   POST   /api/clients/:code/contacts   { name, email?, phone?, title?, marketingOptIn? } -> 201 contact
//   PATCH  /api/contacts/:id             { updatedAt, name, ... } -> 200 contact | 409 changed since read
//   DELETE /api/contacts/:id             -> 200 { id, archived: true } (archived, never deleted)
import { Router } from 'express'
import { withUserClaims } from '../db.js'
import * as repo from '../repositories/companies.js'
import { toAppContact, toAppProfile } from '../mappers.js'
import { CompanyInputError, clientCode, contactId, validateContact, validateProfile } from '../companyRules.js'

export const companiesRouter = Router()
const STALE = 'this was changed elsewhere since you opened it — reload and try again'

function refusal(err) {
  if (err instanceof CompanyInputError) return [err.status, err.message]
  const msg = String((err && err.message) || '')
  switch (err && err.code) {
    case '22023': return [400, msg.replace(/^(contacts|company): /, '')]
    case '42501': return [403, 'not allowed']
    case '55000': return [409, msg.replace(/^contacts: /, '')]
    case '22P02': case '23514': return [400, 'invalid request']
    default: return null
  }
}

const handle = (fn) => async (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  try {
    const [status, body] = await fn(req)
    return res.status(status).json(body)
  } catch (err) {
    const r = refusal(err)
    if (r) return res.status(r[0]).json({ error: r[1] })
    return next(err)
  }
}
const NOT_FOUND = [404, { error: 'not found' }]

companiesRouter.get('/clients/:code/profile', handle(async (req) => {
  const code = clientCode(req.params.code)
  return withUserClaims(req.user, async (c) => {
    if (!await repo.clientVisible(c, code)) return NOT_FOUND
    const row = await repo.getProfile(c, code)
    return [200, { profile: row ? toAppProfile(row) : null }]
  })
}))

companiesRouter.put('/clients/:code/profile', handle(async (req) => {
  const code = clientCode(req.params.code)
  const p = validateProfile(req.body)
  return withUserClaims(req.user, async (c) => {
    if (!await repo.clientVisible(c, code)) return NOT_FOUND
    const row = await repo.saveProfile(c, code, p.updatedAt, p)
    if (row) return [200, { profile: toAppProfile(row) }]
    const cur = await repo.getProfile(c, code)
    return [409, { error: STALE, stale: true, profile: cur ? toAppProfile(cur) : null }]
  })
}))

companiesRouter.get('/clients/:code/contacts', handle(async (req) => {
  const code = clientCode(req.params.code)
  return withUserClaims(req.user, async (c) => {
    if (!await repo.clientVisible(c, code)) return NOT_FOUND
    return [200, { contacts: (await repo.listContacts(c, code)).map(toAppContact) }]
  })
}))

companiesRouter.post('/clients/:code/contacts', handle(async (req) => {
  const code = clientCode(req.params.code)
  const v = validateContact(req.body)
  return withUserClaims(req.user, async (c) => {
    if (!await repo.clientVisible(c, code)) return NOT_FOUND
    return [201, toAppContact(await repo.insertContact(c, code, v))]
  })
}))

companiesRouter.patch('/contacts/:id', handle(async (req) => {
  const id = contactId(req.params.id)
  const v = validateContact(req.body, { existing: true })
  return withUserClaims(req.user, async (c) => {
    const cur = await repo.getContact(c, id)
    if (!cur) return NOT_FOUND
    if (cur.archived) return [409, { error: 'this contact was removed' }]
    const row = await repo.updateContact(c, id, v.updatedAt, v)
    if (row) return [200, toAppContact(row)]
    return [409, { error: STALE, stale: true, contact: toAppContact(await repo.getContact(c, id)) }]
  })
}))

companiesRouter.delete('/contacts/:id', handle(async (req) => {
  const id = contactId(req.params.id)
  return withUserClaims(req.user, async (c) => {
    const cur = await repo.getContact(c, id)
    if (!cur) return NOT_FOUND
    if (!cur.archived && !(await repo.archiveContact(c, id))) return [403, { error: 'not allowed' }]
    return [200, { id, archived: true }]
  })
}))
