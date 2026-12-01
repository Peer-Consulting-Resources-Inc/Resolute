// GET /api/changes -> { orders, messages, notifications }: one fingerprint per
// topic over exactly what the caller may read (RLS, inside their claims
// transaction). The portal polls this while a page is visible and reloads a
// topic only when its fingerprint moves -- fresh data without a stream, and no
// row content here: a fingerprint says "something you can see changed", nothing
// about what. Never cached.
import { Router } from 'express'
import { withUserClaims } from '../db.js'

export const changesRouter = Router()

const FINGERPRINTS = `
  select
    (select md5(coalesce(string_agg(o.id || ':' || o.updated_at::text, ',' order by o.id), '')) from public.orders o) as orders,
    (select count(*)::text || ':' || coalesce(max(m.created_at)::text, '') from public.support_messages m) as messages,
    (select count(*)::text || ':' || coalesce(max(n.created_at)::text, '') || ':' || count(n.read_at)::text
       from public.notifications n where n.recipient_id = auth.uid()) as notifications`

changesRouter.get('/', async (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  try {
    const row = await withUserClaims(req.user, async (c) => (await c.query(FINGERPRINTS)).rows[0])
    return res.json({ orders: row.orders, messages: row.messages, notifications: row.notifications })
  } catch (err) {
    return next(err)
  }
})
