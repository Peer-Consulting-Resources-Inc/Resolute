// Company profile and client contact request rules (src/companyRules.js) and
// their mappers. No database: whose rows and which values are the database's
// (gcp/test_security.sql K1).
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { CompanyInputError, clientCode, contactId, validateContact, validateProfile } from '../src/companyRules.js'
import { toAppContact, toAppProfile } from '../src/mappers.js'

const refused = (fn, re) => assert.throws(fn, (e) => e instanceof CompanyInputError && e.status === 400 && (!re || re.test(e.message)))
const V = '2026-10-28T10:00:00.123456Z'

test('a contact carries only what a person edits; an edit needs the version read', () => {
  assert.deepEqual(validateContact({ name: '  Ann ', email: ' ann@example.test ', marketingOptIn: true }),
    { name: 'Ann', email: 'ann@example.test', phone: null, title: null, marketingOptIn: true, updatedAt: null })
  assert.equal(validateContact({ name: 'Ann', updatedAt: V }, { existing: true }).updatedAt, V)
  refused(() => validateContact({ name: 'Ann' }, { existing: true }), /updatedAt/)
  for (const k of ['id', 'clientCode', 'createdBy', 'createdAt', 'archivedAt']) refused(() => validateContact({ name: 'Ann', [k]: 'x' }), /decided by the server/)
  refused(() => validateContact({ name: 'Ann', notes: 'x' }), /unknown field: notes/)
  for (const name of [undefined, '', '   ', 7]) refused(() => validateContact({ name }))
  refused(() => validateContact({ name: 'x'.repeat(201) }), /too long/)
  refused(() => validateContact({ name: 'Ann', marketingOptIn: 'yes' }), /true or false/)
  refused(() => validateContact({ name: 'Ann', updatedAt: 'yesterday' }), /version/)
  refused(() => validateContact(null)); refused(() => validateContact([]))
})

test('a company profile: its own details only; the version is null for the first save', () => {
  assert.deepEqual(validateProfile({ address: ' 1 Way ', state: 'TX', website: 'https://x.test', updatedAt: null }),
    { address: '1 Way', city: null, state: 'TX', zip: null, phone: null, website: 'https://x.test', logoUrl: null, updatedAt: null })
  for (const k of ['clientCode', 'updatedBy']) refused(() => validateProfile({ [k]: 'x' }), /decided by the server/)
  refused(() => validateProfile({ name: 'Acme' }), /unknown field: name/)
  refused(() => validateProfile({ state: 'Texas' }), /too long/)
  refused(() => validateProfile({ website: 7 }), /must be text/)
})

test('codes and ids from the path are checked before any query', () => {
  assert.equal(clientCode('ZT01'), 'ZT01')
  for (const c of ['zt01', '', '../x', 'ZT 01', 'x'.repeat(41), 5]) refused(() => clientCode(c), /client code/)
  assert.equal(contactId('8F14E45F-CEEA-467F-A0E6-1A6B3C1E2D3F'), '8f14e45f-ceea-467f-a0e6-1a6b3c1e2d3f')
  for (const id of ['CT-1', '', 'orders/x', 1]) refused(() => contactId(id), /contact id/)
})

test('mappers: the shapes the hooks use, nothing internal', () => {
  assert.deepEqual(toAppContact({ id: 'c1', client_code: 'ZT01', name: 'Ann', email: null, phone: '1', title: null, marketing_opt_in: true,
    created_by: 'client', created_at: 't0', updated_at: 't1', archived: false }),
  { id: 'c1', clientCode: 'ZT01', name: 'Ann', email: '', phone: '1', title: '', marketingOptIn: true, createdBy: 'client', createdAt: 't0', updatedAt: 't1' })
  assert.deepEqual(toAppProfile({ client_code: 'ZT01', address: '1 Way', city: null, state: 'TX', zip: null, phone: null, website: null,
    logo_url: 'https://x.test/l.png', updated_by: 'Ann', updated_at: 't' }),
  { clientCode: 'ZT01', address: '1 Way', city: '', state: 'TX', zip: '', phone: '', website: '', logoUrl: 'https://x.test/l.png', updatedBy: 'Ann', updatedAt: 't' })
})
