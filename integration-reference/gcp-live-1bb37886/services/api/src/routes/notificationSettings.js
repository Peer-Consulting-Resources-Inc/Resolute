// Notification types and the caller's own email preferences (gcp/02_post_migrate.sql
// section 15). Staff only: a client is never emailed, so it has no types.
//   GET    /api/notification-types                 -> { types, emailDelivery }
//   GET    /api/notification-preferences           -> { preferences } (the caller's own)
//   PUT    /api/notification-preferences/:typeKey  { mode } -> 200 preference
//   DELETE /api/notification-preferences/:typeKey  -> 200 { typeKey, cleared } (back to the type's default;
//                                                   cleared says whether one was stored) | 400 not your role's
// `emailDelivery` is what this deployment declares (NOTIFY_PROVIDER, the same
// value its notify job runs with): 'ses' when mail is sent, otherwise 'off' --
// the screen then says nobody is emailed rather than implying mail goes out.
import { Router } from 'express'
import { withUserClaims } from '../db.js'
import * as repo from '../repositories/notificationSettings.js'
import { BillingInputError, typeKey, validatePreference } from '../billingRules.js'

export const notificationSettingsRouter = Router()
const emailDelivery = () => ((process.env.NOTIFY_PROVIDER || '').toLowerCase() === 'ses' ? 'ses' : 'off')

const handle = (fn) => async (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  try {
    const [status, body] = await fn(req)
    return res.status(status).json(body)
  } catch (err) {
    if (err instanceof BillingInputError) return res.status(err.status).json({ error: err.message })
    if (err && err.code === '22023') return res.status(400).json({ error: String(err.message).replace(/^notifications: /, '') })
    if (err && err.code === '42501') return res.status(403).json({ error: 'not allowed' })
    return next(err)
  }
}

notificationSettingsRouter.get('/notification-types', handle(async (req) =>
  withUserClaims(req.user, async (c) => [200, { types: await repo.listTypes(c), emailDelivery: emailDelivery() }])))

notificationSettingsRouter.get('/notification-preferences', handle(async (req) =>
  withUserClaims(req.user, async (c) => [200, { preferences: await repo.listOwnPreferences(c) }])))

notificationSettingsRouter.put('/notification-preferences/:typeKey', handle(async (req) => {
  const key = typeKey(req.params.typeKey)
  const { mode } = validatePreference(req.body)
  return withUserClaims(req.user, async (c) => [200, await repo.setPreference(c, key, mode)])
}))

notificationSettingsRouter.delete('/notification-preferences/:typeKey', handle(async (req) => {
  const key = typeKey(req.params.typeKey)
  return withUserClaims(req.user, async (c) => {
    const removed = await repo.clearPreference(c, key)
    if (removed === null) throw new BillingInputError(400, 'this notification does not reach your role')
    // cleared: whether a preference was stored (either way the type's default now applies)
    return [200, { typeKey: key, cleared: removed > 0 }]
  })
}))
