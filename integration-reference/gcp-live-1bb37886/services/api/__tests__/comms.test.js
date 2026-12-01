// Portal message, activity and notification request rules (src/commsRules.js),
// the delivery-method rule (src/orderRules.js) and their mappers. No database:
// who may write what is the database's (gcp/test_security.sql C1-C4).
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { CommsInputError, MAX_MESSAGE_CHARS, validateMessage, messageText, threadQuery, validateReadIds, parseLimit } from '../src/commsRules.js'
import { OrderInputError, assertDeliveryMethod, DELIVERY_METHODS } from '../src/orderRules.js'
import { toAppMessage, toAppEvent, toAppNotification } from '../src/mappers.js'

const refused = (fn, status, re) => assert.throws(fn, (e) => e instanceof CommsInputError && e.status === status && (!re || re.test(e.message)))

test('a message carries only what its sender chooses; text is trimmed and kept verbatim otherwise', () => {
  const id = '8F14E45F-CEEA-467F-A0E6-1A6B3C1E2D3F'
  assert.deepEqual(validateMessage({ orderId: 'RTS-10049', text: '  <b>Hi</b>\n', visibility: 'internal', requestId: id }),
    { orderId: 'RTS-10049', clientCode: null, text: '<b>Hi</b>', visibility: 'internal', requestId: id.toLowerCase(), attachmentDocumentId: null })
  assert.deepEqual(validateMessage({ text: 'general question' }), { orderId: null, clientCode: null, text: 'general question', visibility: 'client', requestId: null, attachmentDocumentId: null })
  // An attachment is named by the stored document's id; a message may then be just the attachment.
  assert.deepEqual(validateMessage({ orderId: 'RTS-1', text: '', attachmentDocumentId: id }),
    { orderId: 'RTS-1', clientCode: null, text: '', visibility: 'client', requestId: null, attachmentDocumentId: id.toLowerCase() })
  assert.equal(validateMessage({ orderId: 'RTS-1', attachmentDocumentId: id }).text, '')
  assert.equal(validateMessage({ clientCode: 'CL01', text: 'x'.repeat(MAX_MESSAGE_CHARS) }).text.length, MAX_MESSAGE_CHARS)
})

test('a message cannot name its sender, author or time, carry an attachment, or be malformed', () => {
  for (const k of ['author', 'authorId', 'sender', 'from', 'createdAt', 'id']) refused(() => validateMessage({ text: 'x', [k]: 'forged' }), 400, /decided by the server/)
  refused(() => validateMessage({ text: 'x', attachment: { name: 'a.pdf' } }), 400, /named by attachmentDocumentId/)
  refused(() => validateMessage({ text: 'x', attachmentDocumentId: '8f14e45f-ceea-467f-a0e6-1a6b3c1e2d3f' }), 400, /orderId is required/)
  refused(() => validateMessage({ orderId: 'RTS-1', text: 'x', attachmentDocumentId: 'orders/RTS-1/x' }), 400, /attachmentDocumentId is invalid/)
  refused(() => validateMessage({ text: 'x', extra: 1 }), 400, /unknown field: extra/)
  for (const text of ['', '   ', 'x'.repeat(MAX_MESSAGE_CHARS + 1)]) refused(() => validateMessage({ text }), 400, /1 to 4000/)
  for (const text of ['nul\u0000', 'bell\u0007', 'esc\u001b[0m', 'del\u007f']) refused(() => validateMessage({ text }), 400, /control characters/)
  refused(() => validateMessage({ text: 7 }), 400, /text is required/)
  refused(() => validateMessage(null), 400); refused(() => validateMessage([]), 400)
  for (const orderId of ['../x', 'a b', '', 'x'.repeat(65), 5]) refused(() => validateMessage({ orderId, text: 'x' }), 400, /orderId/)
  refused(() => validateMessage({ orderId: 'RTS-1', clientCode: 'CL01', text: 'x' }), 400, /not both/)
  refused(() => validateMessage({ text: 'x', visibility: 'everyone' }), 400, /visibility/)
  refused(() => validateMessage({ text: 'x', requestId: 'not-a-uuid' }), 400, /requestId/)
  // tabs and newlines are text, not control characters
  assert.equal(validateMessage({ text: 'line one\n\tline two' }).text, 'line one\n\tline two')
})

test('a message that rides on an order change or a clarification answer follows the same text rules', () => {
  assert.equal(messageText('  Your order has resumed.\n'), 'Your order has resumed.')
  for (const v of ['', '   ', 'x'.repeat(MAX_MESSAGE_CHARS + 1), 'bell\u0007', 7, null, {}]) refused(() => messageText(v), 400)
})

test('thread queries, notification ids and limits', () => {
  assert.deepEqual(threadQuery({}), { orderId: null })
  assert.deepEqual(threadQuery({ orderId: 'RTS-1' }), { orderId: 'RTS-1' })
  refused(() => threadQuery({ orderId: ['RTS-1', 'RTS-2'] }), 400)
  assert.deepEqual(validateReadIds({ ids: [3, '17', 9007199254740991] }), ['3', '17', '9007199254740991'])
  for (const body of [null, {}, { ids: [] }, { ids: 'all' }, { ids: [0] }, { ids: [-1] }, { ids: [1.5] }, { ids: ['1;drop'] }, { ids: Array(501).fill(1) }]) {
    refused(() => validateReadIds(body), 400)
  }
  assert.equal(parseLimit(undefined, 50, 100), 50); assert.equal(parseLimit('500', 50, 100), 100); assert.equal(parseLimit('7', 50, 100), 7)
  for (const raw of ['0', '-3', 'ten', '1.5']) refused(() => parseLimit(raw, 50, 100), 400)
})

test('delivery is recorded only through the portal: an "emailed" delivery is never written', () => {
  assert.deepEqual(DELIVERY_METHODS, ['portal'])
  const current = { workflow: { deliveryMethod: 'email' } }                        // an older stored value
  assertDeliveryMethod({ workflow: { deliveryMethod: 'portal' } }, current)
  assertDeliveryMethod({ workflow: { deliveryMethod: 'email' } }, current)           // unchanged: left as it is
  assertDeliveryMethod({ status: 'delivered' }, current)
  assertDeliveryMethod({ workflow: {} }, { workflow: {} })
  assert.throws(() => assertDeliveryMethod({ workflow: { deliveryMethod: 'email' } }, { workflow: {} }),
    (e) => e instanceof OrderInputError && e.status === 400 && /email delivery is not connected/.test(e.message))
  assert.throws(() => assertDeliveryMethod({ workflow: { deliveryMethod: 'fax' } }, { workflow: { deliveryMethod: 'portal' } }), OrderInputError)
})

test('mappers: messages, events and notifications in the portal\'s shapes, nothing internal', () => {
  assert.deepEqual(toAppMessage({ id: 'm1', client_code: 'CL01', order_id: null, sender: 'client', visibility: 'client', body: 'hi', author: null,
    mine: false, created_at: '2026-10-28T10:00:00.000000Z', author_id: 'x', request_id: 'y' }),
  { id: 'm1', clientCode: 'CL01', orderId: null, from: 'client', visibility: 'client', text: 'hi', author: null, mine: false, attachment: null, createdAt: '2026-10-28T10:00:00.000000Z' })
  // the attachment as the server built it: id, name, type, size -- never an object name or URL
  assert.deepEqual(toAppMessage({ id: 'm2', client_code: 'CL01', order_id: 'RTS-1', sender: 'client', visibility: 'client', body: '', author: null, mine: true,
    created_at: 't', attachment: { id: 'd1', documentId: 'd1', name: 'deed.pdf', type: 'pdf', size: 10, status: 'done', object_name: 'orders/RTS-1/d1' } }).attachment,
  { documentId: 'd1', name: 'deed.pdf', type: 'pdf', size: 10 })
  assert.deepEqual(toAppEvent({ id: '9', order_id: 'RTS-1', kind: 'order.hold', type: 'status', action: 'A put RTS-1 on hold', actor: 'A', meta: {},
    created_at: 't', actor_email: 'a@example.test', actor_id: 'x' }),
  { id: '9', orderId: 'RTS-1', kind: 'order.hold', type: 'status', action: 'A put RTS-1 on hold', actor: 'A', meta: {}, createdAt: 't' })
  assert.deepEqual(toAppNotification({ id: '5', kind: 'message.reply', order_id: 'RTS-1', target: 'messages', title: 'New', body: null, created_at: 't', read_at: null,
    recipient_id: 'r', dedupe_key: 'k' }),
  { id: '5', kind: 'message.reply', orderId: 'RTS-1', target: 'messages', title: 'New', body: null, createdAt: 't', readAt: null, read: false })
})
