// The email drain (src/notifyJob.js): what it refuses to run with, and one run
// against a fake outbox and provider -- no database, no mail.
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { loadNotifyConfig, runDrain, pgOutbox } from '../src/notifyJob.js'
import { runNotifications } from '../../notify/index.js'

const DB = { DB_USER: 'resolute_app', DB_PASSWORD: 'p', DB_NAME: 'resolute', DB_INSTANCE_CONNECTION_NAME: 'p-1:us-central1:i' }
const PROD = { ...DB, NODE_ENV: 'production', PORTAL_URL: 'https://portal.example.test' }
const SES = { NOTIFY_PROVIDER: 'ses', NOTIFY_FROM: 'Resolute <n@example.test>', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's', SES_REGION: 'us-east-1' }
const refused = (env, re) => assert.throws(() => loadNotifyConfig(env), (e) => re.test(e.message))

test('production names its provider: ses with its sender and keys, or console as a dry run; never preview', () => {
  assert.equal(loadNotifyConfig({ ...PROD, ...SES }).provider, 'ses')
  assert.equal(loadNotifyConfig({ ...PROD, NOTIFY_PROVIDER: 'console' }).provider, 'console')
  refused(PROD, /NOTIFY_PROVIDER must be ses or console/)
  refused({ ...PROD, NOTIFY_PROVIDER: 'preview' }, /writes files nobody reads/)
  refused({ ...PROD, NOTIFY_PROVIDER: 'ses' }, /NOTIFY_FROM is not set.*AWS_ACCESS_KEY_ID.*AWS_SECRET_ACCESS_KEY.*SES_REGION/)
  refused({ ...PROD, ...SES, PORTAL_URL: 'http://portal.example.test' }, /PORTAL_URL must be/)
  refused({ ...PROD, ...SES, DB_INSTANCE_CONNECTION_NAME: '' }, /DB_INSTANCE_CONNECTION_NAME \(or DB_HOST\)/)
  refused({ ...PROD, ...SES, NOTIFY_BATCH: '0' }, /NOTIFY_BATCH/)
  // outside production the safe default stays: files, nobody mailed
  assert.equal(loadNotifyConfig({ ...DB }).provider, 'preview')
})

test('a run claims, sends, marks -- and logs counts only, never an address or a subject', async () => {
  const rows = [
    { id: 1, type_key: 'order.new', order_id: 'RTS-1', recipient_email: 'admin@example.test', recipient_name: 'A', recipient_role: 'admin', mode: 'immediate', payload: { orderId: 'RTS-1', clientName: 'Acme' } },
    { id: 2, type_key: 'order.assigned', order_id: 'RTS-2', recipient_email: 'user@example.test', recipient_name: 'U', recipient_role: 'user', mode: 'immediate', payload: { orderId: 'RTS-2' } },
  ]
  const calls = []
  const pool = { async query(sql, params) {
    calls.push([sql.replace(/\s+/g, ' ').trim(), params])
    if (/pg_roles/.test(sql)) return { rows: [{ rolsuper: false, rolbypassrls: false, rolcreaterole: false }] }
    if (/claim_notifications/.test(sql)) return { rows }
    return { rows: [] }
  } }
  const sent = []
  const provider = { name: 'fake', async send(m) { if (m.to === 'user@example.test') throw new Error('mailbox full'); sent.push(m) } }
  const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(' '))
  let r
  try { r = await runDrain('immediate', { env: { ...PROD, NOTIFY_PROVIDER: 'console' }, pool, runNotifications, provider }) } finally { console.log = orig }
  assert.deepEqual([r.claimed, r.sent, r.failed, r.messages], [2, 1, 1, 1])
  assert.deepEqual(sent.map((m) => m.to), ['admin@example.test'])
  assert.deepEqual(calls.map(([s, p]) => [s.replace(/^select (\* from )?/, '').split('(')[0], p]), [
    ['rolsuper, rolbypassrls, rolcreaterole from pg_catalog.pg_roles where rolname = current_user', undefined],
    ['public.claim_notifications', ['immediate', 100]],
    ['public.mark_notification_sent', [1]],
    ['public.mark_notification_failed', [2, 'mailbox full']],
  ])
  assert.equal(logs.length, 1)
  assert.match(logs[0], /^\[notify\] immediate: claimed 2, sent 1, failed 1, messages 1 via fake$/)
})

test('a privileged login is refused before anything is claimed', async () => {
  const pool = { async query(sql) { return /pg_roles/.test(sql) ? { rows: [{ rolsuper: false, rolbypassrls: false, rolcreaterole: true }] } : assert.fail('claimed') } }
  await assert.rejects(runDrain('immediate', { env: { ...PROD, NOTIFY_PROVIDER: 'console' }, pool, runNotifications }), /privileged/)
  assert.equal(typeof pgOutbox(pool).claim, 'function')
})
