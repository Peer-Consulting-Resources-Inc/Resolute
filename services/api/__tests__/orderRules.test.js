// The GCP order request rules (services/api/src/orderRules.js) and the message
// text rule (commsRules.messageText), reference 348f5583. Pure functions: what
// a new order may carry, what an edit may change, and what a production user,
// a payment or a delivery method may never be changed to.
import { describe, it, expect } from 'vitest'
import {
  OrderInputError, validateCreate, validatePatch, assertProductionChanges, assertPaymentUnchanged,
  assertDeliveryMethod, assignedIds, canonical, UPDATE_COLUMNS,
} from '../src/orderRules.js'
import { CommsInputError, messageText, MAX_MESSAGE_CHARS } from '../src/commsRules.js'

const V = '2026-11-25T10:11:12.123456Z'
const U1 = '0A1B2C3D-0000-4000-8000-0000000000B1'
const refused = (fn, status, msg) => {
  let err
  try { fn() } catch (e) { err = e }
  expect(err).toBeInstanceOf(OrderInputError)
  expect(err.status).toBe(status)
  if (msg) expect(err.message).toMatch(msg)
}

describe('validateCreate', () => {
  it('fills the defaults and sanitizes the intake; identity and state are never taken from the request', () => {
    expect(validateCreate({ state: 'FL', intake: { propertyAddress: ' 1 Main St ' } }, { admin: false })).toEqual({
      clientCode: null, state: 'FL', county: '', type: 'Full Search', priority: 'normal', payment: 'Check', clientFileNo: null,
      intake: { source: 'web', propertyAddress: '1 Main St' },
    })
    for (const k of ['id', 'status', 'assignedTo', 'workflow', 'created']) refused(() => validateCreate({ state: 'FL', [k]: 'x' }, { admin: true }), 400, `unknown field: ${k}`)
  })
  it('refuses malformed values', () => {
    refused(() => validateCreate({ state: 'Florida' }, { admin: true }), 400)
    refused(() => validateCreate({ state: 'fl' }, { admin: true }), 400, 'two-letter')
    refused(() => validateCreate({ state: 'FL', priority: 'urgent' }, { admin: true }), 400)
    refused(() => validateCreate({ state: 'FL', payment: 'Card' }, { admin: true }), 400)
    refused(() => validateCreate({ state: 'FL', intake: { secret: 1 } }, { admin: true }), 400, 'unknown intake field')
    refused(() => validateCreate({ state: 'FL', intake: { source: 'email' } }, { admin: true }), 400)
    refused(() => validateCreate({ state: 'FL', intake: { lineItems: [{ n: 0 }] } }, { admin: true }), 400)
    refused(() => validateCreate({ state: 'FL', intake: { propertyAddress: 'x'.repeat(4001) } }, { admin: true }), 400, 'too long')
  })
  it('only an administrator places an order on a client\'s behalf', () => {
    refused(() => validateCreate({ state: 'FL', intake: { placedByAdmin: 'Ann' } }, { admin: false }), 403)
    expect(validateCreate({ state: 'FL', intake: { placedByAdmin: 'Ann' } }, { admin: true }).intake.placedByAdmin).toBe('Ann')
  })
})

describe('validatePatch', () => {
  it('requires the version the caller saw and maps only writable columns', () => {
    refused(() => validatePatch({ priority: 'rush' }), 400, 'updatedAt')
    refused(() => validatePatch({ updatedAt: '2026-11-25', priority: 'rush' }), 400, 'updatedAt')
    for (const k of ['id', 'clientCode', 'state', 'county', 'type', 'created']) refused(() => validatePatch({ updatedAt: V, [k]: 'x' }), 400, `field cannot be changed: ${k}`)
    expect(validatePatch({ updatedAt: V, priority: 'rush', assignedUserId: U1, progress: 60 })).toEqual({
      baseline: V, changes: { priority: 'rush', assignedUserId: U1.toLowerCase(), progress: 60 },
    })
    expect(Object.values(UPDATE_COLUMNS).every((c) => /^[a-z_]+$/.test(c))).toBe(true)
  })
  it('type-checks every field', () => {
    for (const bad of [{ status: 'done' }, { progress: 101 }, { progress: 1.5 }, { assignedUserId: 'bob' }, { eta: '12/01/2026' },
      { completedDates: { reviewer: '2026-11-01' } }, { workflow: [] }, { clarification: 'maybe' }]) {
      refused(() => validatePatch({ updatedAt: V, ...bad }), 400)
    }
  })
})

describe('assertProductionChanges', () => {
  const current = { priority: 'normal', payment: 'Check', completedDates: {}, workflow: { stagePlan: { typer: U1 }, payment: { status: 'unpaid', method: 'check' } } }
  it('a production user moves the pipeline, never re-prices, re-prioritises or re-plans', () => {
    refused(() => assertProductionChanges({ priority: 'rush' }, current), 403, 'priority')
    refused(() => assertProductionChanges({ workflow: { ...current.workflow, stagePlan: { typer: null } } }, current), 403, 'workflow.stagePlan')
    refused(() => assertProductionChanges({ workflow: { ...current.workflow, invoiceAmount: 900 } }, current), 403, 'workflow.invoiceAmount')
    expect(() => assertProductionChanges({ priority: 'normal', status: 'delivery', workflow: { ...current.workflow, note: 'x' } }, current)).not.toThrow()
  })
  it('stage-owned keys change only with that stage\'s completion stamp; key order never matters', () => {
    expect(() => assertProductionChanges({ completedDates: { typer: '2026-11-25' }, workflow: { ...current.workflow, invoiceAmount: 900 } }, current)).not.toThrow()
    const reordered = { payment: { method: 'check', status: 'unpaid' }, stagePlan: { typer: U1 } }
    expect(() => assertProductionChanges({ workflow: reordered }, current)).not.toThrow()
    expect(canonical({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe(canonical({ a: [2, { c: 4, d: 3 }], b: 1 }))
  })
})

describe('payment, delivery method and assignments', () => {
  const current = { assignedUserId: null, workflow: { payment: { status: 'unpaid', method: 'check' }, deliveryMethod: 'email' } }
  it('an order save carries the stored payment unchanged or leaves it out -- never changes it', () => {
    expect(() => assertPaymentUnchanged({ workflow: {} }, current)).not.toThrow()
    expect(() => assertPaymentUnchanged({ workflow: { payment: { method: 'check', status: 'unpaid' } } }, current)).not.toThrow()
    refused(() => assertPaymentUnchanged({ workflow: { payment: { status: 'confirmed', method: 'check' } } }, current), 403)
  })
  it('delivery is through the portal; an older stored method is left as it is', () => {
    expect(() => assertDeliveryMethod({ workflow: { deliveryMethod: 'portal' } }, current)).not.toThrow()
    expect(() => assertDeliveryMethod({ workflow: { deliveryMethod: 'email' } }, current)).not.toThrow()
    refused(() => assertDeliveryMethod({ workflow: { deliveryMethod: 'fax' } }, current), 400)
  })
  it('collects every newly named production id, and refuses malformed stage plans', () => {
    const U2 = '0a1b2c3d-0000-4000-8000-0000000000b2'
    expect(assignedIds({ assignedUserId: U2, workflow: { stagePlan: { screener: U1, typer: '' } } }, current).sort()).toEqual([U2, U1.toLowerCase()].sort())
    refused(() => assignedIds({ workflow: { stagePlan: { reviewer: U2 } } }, current), 400)
    refused(() => assignedIds({ workflow: { stagePlan: { typer: 'bob' } } }, current), 400)
  })
})

describe('messageText', () => {
  it('trims, and refuses empty, oversized, non-text and control-character messages', () => {
    expect(messageText('  hello  ')).toBe('hello')
    for (const bad of ['   ', 'x'.repeat(MAX_MESSAGE_CHARS + 1), 'bell\u0007', 7, null]) {
      expect(() => messageText(bad)).toThrow(CommsInputError)
    }
  })
})
