// Payment terms, statements, vendor payouts and subscriptions. Thin adapters:
// validate the request (billingRules), run the section 15 function inside the
// caller's claims transaction, answer with what is stored. The database decides
// who may do what (gcp/02_post_migrate.sql section 15): terms by Admin (as on Supabase);
// a statement reported by its client and decided by the billing owner; money
// out read with payouts.view, a fee entered with payouts.manage, anything paid
// only by the billing owner. Every write is on the version the caller read.
//   GET   /api/billing/terms                  -> { terms: [{ code, paymentTerms, updatedAt }] } (Admin all, a client its own)
//   PUT   /api/clients/:code/terms            { term, updatedAt|null } -> 200 terms | 409 { stale, terms }
//   POST  /api/billing/statements/report      { statementId, method, reference, checkDocumentId? } -> 200 { statementId, orders }
//   POST  /api/billing/statements/verify      { statementId, decision, items: [{ orderId, updatedAt }], reason? }
//                                             -> 200 { statementId, orders } | 409 { stale, orders }
//   GET   /api/payouts                        -> { vendors, payouts, subscriptions } (payouts.view; 403 otherwise)
//   PUT   /api/orders/:id/payout              { vendor, amount, updatedAt|null } -> 200 { payout, order } | 409 { stale, payout }
//   POST  /api/orders/:id/payout/paid         { reference?, updatedAt } -> 200 { payout, order } | 409 { stale, payout }
//   PATCH /api/vendors/:code                  { cycle, updatedAt } -> 200 vendor | 409 { stale }
//   POST  /api/subscriptions/:id/paid         { updatedAt } -> 200 subscription | 409 { stale }
import { Router } from 'express'
import { withUserClaims } from '../db.js'
import { getOrder } from '../repositories/orders.js'
import * as repo from '../repositories/billing.js'
import { toAppTerms, toAppVendor, toAppSubscription } from '../mappers.js'
import {
  BillingInputError, clientCode, orderId, vendorCode, subscriptionId, validateTerms, validateStatementReport,
  validateStatementVerify, validatePayout, validatePayoutPaid, validateCycle, validateSubscriptionPaid,
} from '../billingRules.js'

export const billingRouter = Router()

const PREFIX = /^(billing|payments|payouts|subscriptions): /
const strip = (msg) => msg.replace(PREFIX, '')

// The database's refusals in the caller's terms; hidden and absent are one 404.
function refusal(err) {
  if (err instanceof BillingInputError) return [err.status, err.message]
  const msg = String((err && err.message) || '')
  switch (err && err.code) {
    case '22023': return [400, strip(msg)]
    case 'P0002': return [404, 'not found']
    case '42501': return [403, PREFIX.test(msg) || msg.startsWith('only the billing owner') ? strip(msg) : 'not allowed']
    case '55000': return [409, strip(msg)]
    case '22P02': case '22007': case '22003': case '22008': return [400, 'invalid request']
    default: return null
  }
}
const stale = (err) => err && err.code === '40001'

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

// Run a write; a decision made on a version that has moved on changed nothing:
// answer 409 with what is stored now (read in a fresh transaction).
async function versioned(user, write, current) {
  try {
    return await withUserClaims(user, write)
  } catch (err) {
    if (!stale(err)) throw err
    const now = await withUserClaims(user, current)
    return [409, { error: strip(String(err.message || '')), stale: true, ...now }]
  }
}

// ── Payment terms ────────────────────────────────────────────────────────────
billingRouter.get('/billing/terms', handle(async (req) =>
  withUserClaims(req.user, async (c) => [200, { terms: (await repo.listTerms(c)).map(toAppTerms) }])))

billingRouter.put('/clients/:code/terms', handle(async (req) => {
  const code = clientCode(req.params.code)
  const t = validateTerms(req.body)
  return versioned(req.user,
    async (c) => [200, toAppTerms(await repo.setTerms(c, code, t))],
    async (c) => { const cur = await repo.getTerms(c, code); return { terms: cur ? toAppTerms(cur) : null } })
}))

// ── Statements ───────────────────────────────────────────────────────────────
// In sequence: one pg client runs one query at a time.
async function ordersOf(c, ids) {
  const orders = []
  for (const id of ids) { const o = await getOrder(c, id); if (o) orders.push(o) }
  return orders
}

billingRouter.post('/billing/statements/report', handle(async (req) => {
  const s = validateStatementReport(req.body)
  return versioned(req.user,
    async (c) => {
      const r = await repo.reportStatement(c, s)
      return [200, { statementId: r.statementId, orders: await ordersOf(c, r.orders) }]
    },
    async () => ({}))
}))

billingRouter.post('/billing/statements/verify', handle(async (req) => {
  const v = validateStatementVerify(req.body)
  return versioned(req.user,
    async (c) => {
      const r = await repo.verifyStatement(c, v)
      return [200, { statementId: r.statementId, orders: await ordersOf(c, r.orders) }]
    },
    async (c) => ({ orders: await ordersOf(c, await repo.statementOrderIds(c, v.statementId)) }))
}))

// ── Vendor payouts and subscriptions ─────────────────────────────────────────
billingRouter.get('/payouts', handle(async (req) => withUserClaims(req.user, async (c) => {
  if (!await repo.canViewPayouts(c)) return [403, { error: 'only a super admin sees vendor payouts and subscriptions' }]
  const r = await repo.listPayouts(c)
  return [200, { vendors: r.vendors.map(toAppVendor), payouts: r.payouts, subscriptions: r.subscriptions.map(toAppSubscription) }]
})))

billingRouter.put('/orders/:id/payout', handle(async (req) => {
  const id = orderId(req.params.id)
  const p = validatePayout(req.body)
  return versioned(req.user,
    async (c) => { const payout = await repo.setPayout(c, id, p); return [200, { payout, order: await getOrder(c, id) }] },
    async (c) => ({ payout: await repo.getPayout(c, id) }))
}))

billingRouter.post('/orders/:id/payout/paid', handle(async (req) => {
  const id = orderId(req.params.id)
  const p = validatePayoutPaid(req.body)
  return versioned(req.user,
    async (c) => { const payout = await repo.payPayout(c, id, p); return [200, { payout, order: await getOrder(c, id) }] },
    async (c) => ({ payout: await repo.getPayout(c, id) }))
}))

billingRouter.patch('/vendors/:code', handle(async (req) => {
  const code = vendorCode(req.params.code)
  const v = validateCycle(req.body)
  return versioned(req.user, async (c) => [200, toAppVendor(await repo.setVendorCycle(c, code, v))], async () => ({}))
}))

billingRouter.post('/subscriptions/:id/paid', handle(async (req) => {
  const id = subscriptionId(req.params.id)
  const v = validateSubscriptionPaid(req.body)
  return versioned(req.user, async (c) => [200, toAppSubscription(await repo.paySubscription(c, id, v))], async () => ({}))
}))
