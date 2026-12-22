// Order request rules (src/orderRules.js): what a create may carry, what an
// update may touch, and what a production user may never change. Pure -- no
// database; the database's own guards are tested against PostgreSQL.
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  OrderInputError, validateCreate, validatePatch, assertProductionChanges, assignedIds, canonical, assertInvoiceLines,
} from '../src/orderRules.js'

const err = (fn, status, re) => assert.throws(fn, (e) => e instanceof OrderInputError && e.status === status && (!re || re.test(e.message)))
const V = '2026-10-28T10:11:12.123456Z'
const U1 = '16161616-0000-4000-8000-000000000016'

test('create: a portal order keeps only known fields; initial state is never taken from the request', () => {
  const f = validateCreate({ state: 'TX', county: ' Harris ', type: 'Full Search', priority: 'rush', clientFileNo: ' F-1 ',
    clientCode: 'ZT01', intake: { propertyAddress: '1 Main St', parties: [{ role: 'Buyer', name: 'Ann' }], placedBy: null } }, { admin: false })
  assert.deepEqual(f, { clientCode: 'ZT01', state: 'TX', county: 'Harris', type: 'Full Search', priority: 'rush', payment: 'Check',
    clientFileNo: 'F-1', intake: { source: 'web', propertyAddress: '1 Main St', parties: [{ role: 'Buyer', name: 'Ann' }], placedBy: null } })
  for (const forged of ['id', 'status', 'assignedTo', 'assignedUserId', 'progress', 'completedDates', 'workflow', 'superAdmin', 'role', 'eta', 'client']) {
    err(() => validateCreate({ state: 'TX', type: 'X', [forged]: 'x' }, { admin: true }), 400, /unknown field/)
  }
})

test('create: intake cannot forge intake-service metadata, sources or an admin placement', () => {
  for (const k of ['clientMatch', 'clientCreated', 'reviewNotes', 'messageId', 'confirmed', 'invoiceAmount']) {
    err(() => validateCreate({ state: 'TX', intake: { [k]: 1 } }, { admin: true }), 400, /unknown intake field/)
  }
  for (const source of ['email', 'website', 'admin']) err(() => validateCreate({ state: 'TX', intake: { source } }, { admin: true }), 400)
  assert.equal(validateCreate({ state: 'TX', intake: { source: 'web-bulk' } }, { admin: false }).intake.source, 'web-bulk')
  err(() => validateCreate({ state: 'TX', intake: { placedByAdmin: 'Me' } }, { admin: false }), 403)
  assert.equal(validateCreate({ state: 'TX', intake: { placedByAdmin: 'Ada' } }, { admin: true }).intake.placedByAdmin, 'Ada')
  err(() => validateCreate({ state: 'TX', intake: { lineItems: [{ n: 1, price: 5 }] } }, { admin: false }), 400, /line item field/)
  err(() => validateCreate({ state: 'TX', intake: { parties: [{ role: 'x', name: 'y', id: 1 }] } }, { admin: false }), 400)
})

test('create: values are checked', () => {
  for (const body of [{}, { state: 'Texas' }, { state: 'tx' }, { state: 'TX', priority: 'urgent' }, { state: 'TX', payment: 'PayPal' },
    { state: 'TX', type: 7 }, { state: 'TX', intake: [] }, { state: 'TX', county: 'x'.repeat(121) }, null, []]) {
    err(() => validateCreate(body, { admin: false }), 400)
  }
  assert.equal(validateCreate({ state: 'TX' }, { admin: false }).type, 'Full Search')
})

test('patch: needs the version last seen, and only the writable columns', () => {
  err(() => validatePatch({ status: 'screening' }), 400, /updatedAt/)
  err(() => validatePatch({ updatedAt: 'yesterday', status: 'screening' }), 400, /updatedAt/)
  for (const k of ['id', 'clientCode', 'client', 'state', 'county', 'type', 'created', 'updated_at', 'superAdmin']) {
    err(() => validatePatch({ updatedAt: V, [k]: 'x' }), 400, /cannot be changed/)
  }
  const { baseline, changes } = validatePatch({ updatedAt: V, status: 'screening', assignedTo: 'user', assignedUserId: U1.toUpperCase(),
    progress: 25, eta: '', completedDates: { screener: '2026-10-28' }, completedBy: { screener: 'P' }, workflow: { a: 1 } })
  assert.equal(baseline, V)
  assert.deepEqual(changes, { status: 'screening', assignedTo: 'user', assignedUserId: U1, progress: 25, eta: null,
    completedDates: { screener: '2026-10-28' }, completedBy: { screener: 'P' }, workflow: { a: 1 } })
  for (const bad of [{ status: 'done' }, { priority: 'x' }, { assignedTo: 'boss' }, { assignedUserId: 'zt-fb-user' }, { progress: 101 },
    { progress: 2.5 }, { eta: '28/10/2026' }, { completedDates: { notastage: '2026-10-28' } }, { completedDates: { typer: 'soon' } },
    { workflow: [] }, { clarification: 'maybe' }]) {
    err(() => validatePatch({ updatedAt: V, ...bad }), 400)
  }
})

test('a production user may move the pipeline, never re-price, re-date or re-plan', () => {
  const current = { priority: 'normal', payment: 'Check', eta: '2026-11-01', clarification: null, clientFileNo: 'F', status: 'screening',
    workflow: { stagePlan: { screener: U1 }, singleSeating: true, invoiceAmount: 125, intake: { source: 'web' }, screenerDoc: null } }
  // The routed step: status, desk, stamps and the stage's own work.
  assertProductionChanges({ status: 'examining', assignedTo: 'admin', progress: 45, completedDates: { screener: '2026-10-28' },
    priority: 'normal', payment: 'Check', eta: '2026-11-01', clientFileNo: 'F', clarification: null,
    workflow: { singleSeating: true, intake: { source: 'web' }, stagePlan: { screener: U1 }, invoiceAmount: 125, searchAssignment: 'abs' } }, current)
  for (const [k, v] of [['priority', 'rush'], ['payment', 'ACH'], ['eta', '2026-12-01'], ['clientFileNo', 'G'], ['clarification', 'pending']]) {
    err(() => assertProductionChanges({ [k]: v }, current), 403, new RegExp(k))
  }
  for (const [k, v] of [['invoiceAmount', 1], ['confirmed', true], ['payment', { status: 'confirmed' }], ['stagePlan', {}], ['onHold', true],
    ['intake', { source: 'email' }], ['abstractorFee', { amount: 1 }]]) {
    err(() => assertProductionChanges({ workflow: { ...current.workflow, [k]: v } }, current), 403, new RegExp(`workflow.${k}`))
  }
  // The typer finalises the invoice total, and delivery its client visibility,
  // only in the write that completes that stage.
  const typing = { ...current, completedDates: { screener: '2026-10-27', examiner: '2026-10-27' } }
  assertProductionChanges({ completedDates: { ...typing.completedDates, typer: '2026-10-28' },
    workflow: { ...current.workflow, invoiceAmount: 180, invoicedAt: '2026-10-28', commitmentDoc: { name: 'c.pdf' } } }, typing)
  err(() => assertProductionChanges({ completedDates: typing.completedDates, workflow: { ...current.workflow, invoiceAmount: 180 } }, typing), 403, /invoiceAmount/)
  err(() => assertProductionChanges({ completedDates: { ...typing.completedDates, typer: '2026-10-28' }, workflow: { ...current.workflow, invoiceVisibleToClient: true } }, typing), 403, /invoiceVisibleToClient/)
  const delivering = { ...current, completedDates: { ...typing.completedDates, typer: '2026-10-28' } }
  assertProductionChanges({ completedDates: { ...delivering.completedDates, delivery: '2026-10-28' },
    workflow: { ...current.workflow, deliveryMethod: 'portal', invoiceVisibleToClient: true } }, delivering)
  err(() => assertProductionChanges({ completedDates: { ...delivering.completedDates, delivery: '2026-10-28' },
    workflow: { ...current.workflow, invoiceAmount: 1 } }, delivering), 403, /invoiceAmount/)
  // Dropping an admin key is a change too.
  const { invoiceAmount, ...noPrice } = current.workflow
  err(() => assertProductionChanges({ workflow: noPrice }, current), 403, /invoiceAmount/)
  assert.equal(invoiceAmount, 125)
})

test('invoice lines: written by the typer with the total, when typing is completed; their shape is checked for everyone', () => {
  const lines = [{ kind: 'service', label: 'Full Search', units: 1, costPerUnit: 125, amount: 125 },
    { kind: 'cost', label: 'Courier – Doña Ana', units: 3, costPerUnit: 12.5, amount: 37.5 }, { kind: 'discount', label: 'Discount', units: 1, costPerUnit: -10, amount: -10 }]
  const typing = { completedDates: { screener: 'x' }, workflow: { invoiceAmount: 125 } }
  const done = { completedDates: { ...typing.completedDates, typer: '2026-12-22' } }
  assertProductionChanges({ ...done, workflow: { invoiceAmount: 152.5, invoiceLines: lines } }, typing)
  err(() => assertProductionChanges({ completedDates: typing.completedDates, workflow: { invoiceAmount: 125, invoiceLines: lines } }, typing), 403, /workflow.invoiceLines/)
  const billed = { completedDates: done.completedDates, workflow: { invoiceAmount: 152.5, invoiceLines: lines } }
  err(() => assertProductionChanges({ workflow: { invoiceAmount: 152.5 } }, billed), 403, /workflow.invoiceLines/)
  // Shape: only a changed value is looked at.
  assertInvoiceLines({ workflow: { invoiceLines: lines } }, typing)
  for (const ok of [{ status: 'typing' }, { workflow: {} }, { workflow: { invoiceLines: null } }, { workflow: { invoiceLines: [] } }]) assertInvoiceLines(ok, typing)
  assertInvoiceLines({ workflow: { invoiceLines: 'as stored' } }, { workflow: { invoiceLines: 'as stored' } })
  const line = lines[1]
  for (const wrong of ['x', {}, [null], [{ ...line, extra: 1 }], [{ ...line, kind: 'fee' }], [{ ...line, label: ' ' }], [{ ...line, label: 'a\nb' }],
    [{ ...line, label: 'x'.repeat(121) }], [{ ...line, amount: '37.50' }], [{ ...line, units: NaN }], [{ ...line, costPerUnit: 1000001 }], Array(51).fill(line)]) {
    err(() => assertInvoiceLines({ workflow: { invoiceLines: wrong } }, typing), 400)
  }
  assertInvoiceLines({ workflow: { invoiceLines: [{ ...line, label: '\u{1F4C4}'.repeat(120) }] } }, typing)
})

test('admin assignments name the owner and every new stage-plan slot', () => {
  const current = { assignedUserId: null, workflow: {} }
  assert.deepEqual(assignedIds({ workflow: { stagePlan: { screener: U1, examiner: U1, qc: null, searchqc: '' } }, assignedUserId: U1 }, current), [U1])
  assert.deepEqual(assignedIds({ workflow: { stagePlan: { screener: U1 } } }, { workflow: { stagePlan: { screener: U1 } } }), [])
  err(() => assignedIds({ workflow: { stagePlan: { boss: U1 } } }, current), 400)
  err(() => assignedIds({ workflow: { stagePlan: { screener: 'zt-fb-user' } } }, current), 400)
})

test('canonical comparison ignores key order (jsonb reorders keys)', () => {
  assert.equal(canonical({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }), canonical({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }))
  assert.notEqual(canonical({ a: 1 }), canonical({ a: '1' }))
})
