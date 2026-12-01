// GET /api/me -- the signed-in user's own portal profile, in the frontend's
// user shape. Thin adapter: the gate (server.js) has already verified the
// Firebase token and resolved an active profiles.id; this reads that one row
// under the user's own claims and maps it.
import { Router } from 'express'
import { withUserClaims } from '../db.js'
import { getOwnProfile } from '../repositories/profiles.js'
import { toAppUser } from '../mappers.js'

export const meRouter = Router()

meRouter.get('/', async (req, res, next) => {
  try {
    const profile = await withUserClaims(req.user, (client) => getOwnProfile(client, req.user.id))
    const me = toAppUser(profile, req.user)
    // Gone, deactivated or changed since the gate resolved it: refuse, never fabricate.
    if (!me) return res.status(403).json({ error: 'no profile for this account' })
    res.set('Cache-Control', 'no-store')
    return res.json(me)
  } catch (err) {
    return next(err)
  }
})
