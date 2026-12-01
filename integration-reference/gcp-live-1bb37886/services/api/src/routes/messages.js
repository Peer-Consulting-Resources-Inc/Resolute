// Portal messages. Thin adapters: validate the request (commsRules), run the
// repository inside the caller's claims transaction, return app-shaped JSON.
// The database decides everything else -- sender, author and client code from
// the caller's own profile and the order, and who may write what through the
// existing RLS policies (only Admin answers a client; any staff member may add
// an internal note, which a client never reads).
//   GET  /api/messages[?orderId=]   -> { messages } the caller may read, oldest first
//   POST /api/messages              { orderId | clientCode, text, visibility, requestId }
//                                   -> 201 message | 200 message (a retried requestId)
import { Router } from 'express'
import { withUserClaims } from '../db.js'
import { callerAuthority } from '../repositories/profiles.js'
import { getOrder } from '../repositories/orders.js'
import { listMessages, insertMessage, threadVisible } from '../repositories/messages.js'
import { toAppMessage } from '../mappers.js'
import { CommsInputError, validateMessage, threadQuery } from '../commsRules.js'

export const messagesRouter = Router()
const LIST_LIMIT = 500

// The database's refusals in the caller's terms; hidden and absent are one 404.
function refusal(err) {
  if (err instanceof CommsInputError) return [err.status, err.message]
  const msg = String((err && err.message) || '')
  switch (err && err.code) {
    case '22023': return [400, msg.startsWith('messages: ') ? msg.slice(10) : 'invalid message']
    case 'P0002': return [404, 'not found']
    case '42501': return [403, 'you may not send this message']
    // An attachment already sent (or removed): the message is not sent twice.
    case '55000': return [409, msg.startsWith('messages: ') ? msg.slice(10) : 'this message cannot be sent']
    case '22P02': case '22021': case '23514': return [400, 'invalid message']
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

messagesRouter.get('/', handle(async (req) => {
  const { orderId } = threadQuery(req.query)
  return withUserClaims(req.user, async (c) => {
    // A thread the caller may not read is "not found", like a hidden order.
    if (orderId && (!(await getOrder(c, orderId)) || !(await threadVisible(c, orderId)))) return [404, { error: 'not found' }]
    const rows = await listMessages(c, { orderId, limit: LIST_LIMIT })
    return [200, { messages: rows.map(toAppMessage) }]
  })
}))

messagesRouter.post('/', handle(async (req) => {
  const m = validateMessage(req.body)
  return withUserClaims(req.user, async (c) => {
    const who = await callerAuthority(c)
    // Clearer refusals for what RLS would refuse anyway.
    if (!who.admin && !who.production && !who.client_code) throw new CommsInputError(403, 'this account cannot send messages')
    if (who.client_code && !who.admin && !who.production) {
      if (m.visibility !== 'client') throw new CommsInputError(403, 'clients cannot write internal notes')
      if (m.clientCode) throw new CommsInputError(400, 'a client writes to its own conversation: leave clientCode out')
    } else if (!who.admin && m.visibility === 'client') {
      throw new CommsInputError(403, 'only Admin replies to a client — add an internal note instead')
    } else if (!who.admin) {
      // Production: notes on their own work only (the note policy decides; this is its wording).
      if (!m.orderId) throw new CommsInputError(403, 'production users write only on the conversations of their own orders')
      if (!(await threadVisible(c, m.orderId))) return [404, { error: 'not found' }]
    }
    if (!m.orderId && !m.clientCode && !who.client_code) throw new CommsInputError(400, 'orderId or clientCode is required')
    const { row, duplicate } = await insertMessage(c, m)
    if (!row) return [409, { error: 'this request id was already used for a message you cannot read' }]
    return [duplicate ? 200 : 201, toAppMessage(row)]
  })
}))
