// The Express app: a health probe, the Firebase auth gate, and the resource
// routers. Kept as a factory so a test can build the app without listening.
import express from 'express'
import { verifyBearer, resolveAppUser } from './auth.js'
import { withUserClaims } from './db.js'
import { getOwnProfile } from './repositories/profiles.js'
import { toAppUser } from './mappers.js'
import { ordersRouter } from './routes/orders.js'
import { chargesRouter } from './routes/charges.js'
import { clientsRouter } from './routes/clients.js'
import { adminUsersRouter } from './routes/adminUsers.js'
import { documentsRouter } from './routes/documents.js'
import { documentFilesRouter } from './routes/documentFiles.js'
import { fulfillmentRouter } from './routes/fulfillment.js'
import { paymentsRouter } from './routes/payments.js'
import { messagesRouter } from './routes/messages.js'
import { activityRouter } from './routes/activity.js'
import { notificationsRouter } from './routes/notifications.js'

// `storage` is the private documents bucket (storage.js gcsStorage), which
// index.js builds from DOCUMENTS_BUCKET, or a test stand-in. Without one the
// document routes that need storage answer 503 -- never a public fallback.
export function createServer({ storage = null } = {}) {
  const app = express()
  // A typer's commitment draft can outgrow the default 100 kB JSON limit.
  app.use('/api/orders/:id/fulfillment', express.json({ limit: '1mb' }))
  app.use(express.json())

  // Liveness/readiness for Cloud Run — no auth.
  app.get('/healthz', (_req, res) => res.json({ ok: true }))

  // Auth gate for everything under /api: a verified Firebase token that resolves
  // to a provisioned profile. req.user = { id: profiles.id, role, email }.
  app.use('/api', async (req, res, next) => {
    try {
      const decoded = await verifyBearer(req.headers.authorization)
      if (!decoded) return res.status(401).json({ error: 'unauthenticated' })
      const user = await resolveAppUser(decoded)
      if (!user) return res.status(403).json({ error: 'no profile for this account' })
      req.user = user
      return next()
    } catch (err) {
      return next(err)
    }
  })

  // The signed-in portal user -- what the GCP frontend's session is built from
  // (the role never comes from the Firebase token). Behind the gate, so req.user
  // is the verified identity; the profile is read under that user's RLS claims.
  // Anything but the caller's own active profile with a role is a 403.
  app.get('/api/me', async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    try {
      const profile = await withUserClaims(req.user, (client) => getOwnProfile(client, req.user.id))
      const me = toAppUser(profile, req.user)
      if (!me) return res.status(403).json({ error: 'no active profile for this account' })
      return res.status(200).json(me)
    } catch (err) {
      return next(err)
    }
  })

  // Charges nest under an order. Mounted before the orders router so the nested
  // POSTs resolve here (mergeParams exposes :orderId); both sit under the /api
  // auth gate above, so req.user is set.
  app.use('/api/orders/:orderId/charges', chargesRouter)
  app.use('/api/orders/:orderId/documents', documentsRouter)
  // Stored documents (routes/documentFiles.js): upload on the path above (which
  // the workflow-reference router does not answer for POST), /api/documents/:docId.
  app.use('/api', documentFilesRouter(storage))
  app.use('/api/orders', ordersRouter)
  app.use('/api/orders', fulfillmentRouter)
  app.use('/api/orders', paymentsRouter)
  // Portal messages and the read-only activity trail (reference 44326462), in the
  // deployed mount order: /api/messages, then /api/activity and
  // /api/orders/:id/activity (activityRouter carries the full sub-paths).
  app.use('/api/messages', messagesRouter)
  app.use('/api', activityRouter)
  // In-app notifications (reference 84eda073): the caller's own, created only by
  // the database's activity/message/payment triggers (02 §11-§12).
  app.use('/api/notifications', notificationsRouter)
  app.use('/api/clients', clientsRouter)
  app.use('/api/admin/users', adminUsersRouter)

  // Error handler. Log the real reason server-side; never leak internals to the
  // client (the Supabase provider learned this the hard way — see refusalText).
  // A malformed or oversized request body (express.json) is the client's 4xx.
  app.use((err, _req, res, _next) => {
    if (err && err.expose && err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: 'invalid request body' })
    }
    console.error('[api]', (err && err.message) || err)
    return res.status(500).json({ error: 'internal error' })
  })

  return app
}
