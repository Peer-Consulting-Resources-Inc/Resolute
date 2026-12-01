// Read-only lookups the order screens need. Thin adapters over RLS-scoped reads.
//   GET /api/profiles   the staff roster for naming and assigning people -- active admins only
//   GET /api/clients    the client directory the caller may see (names only where RLS allows)
import { Router } from 'express'
import { withUserClaims } from '../db.js'
import { callerAuthority, listRoster } from '../repositories/profiles.js'
import { listClients } from '../repositories/clients.js'

export const profilesRouter = Router()
export const clientsRouter = Router()

profilesRouter.get('/', async (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  try {
    const roster = await withUserClaims(req.user, async (c) => ((await callerAuthority(c)).admin ? listRoster(c) : null))
    if (!roster) return res.status(403).json({ error: 'administrators only' })
    return res.json({ profiles: roster })
  } catch (err) {
    return next(err)
  }
})

clientsRouter.get('/', async (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  try {
    return res.json({ clients: await withUserClaims(req.user, (c) => listClients(c)) })
  } catch (err) {
    return next(err)
  }
})
