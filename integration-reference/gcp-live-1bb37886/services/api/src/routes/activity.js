// The order activity trail, read-only: every event is recorded by the database
// itself from the committed change (gcp/02_post_migrate.sql section 11), so
// there is nothing here to write and no way to claim an action happened.
//   GET /api/orders/:id/activity   -> { events } of that order the caller may see, newest first
//   GET /api/activity[?limit=]      -> { events } newest first, across the caller's orders
import { Router } from 'express'
import { withUserClaims } from '../db.js'
import { getOrder } from '../repositories/orders.js'
import { listOrderActivity, listRecentActivity } from '../repositories/activity.js'
import { toAppEvent } from '../mappers.js'
import { CommsInputError, parseLimit } from '../commsRules.js'

export const activityRouter = Router()

const handle = (fn) => async (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  try {
    const [status, body] = await fn(req)
    return res.status(status).json(body)
  } catch (err) {
    if (err instanceof CommsInputError) return res.status(err.status).json({ error: err.message })
    return next(err)
  }
}

activityRouter.get('/orders/:id/activity', handle(async (req) => withUserClaims(req.user, async (c) => {
  if (!(await getOrder(c, req.params.id))) return [404, { error: 'not found' }]
  return [200, { events: (await listOrderActivity(c, req.params.id)).map(toAppEvent) }]
})))

activityRouter.get('/activity', handle(async (req) => {
  const limit = parseLimit(req.query.limit, 100, 200)
  return withUserClaims(req.user, async (c) => [200, { events: (await listRecentActivity(c, limit)).map(toAppEvent) }])
}))
