// Regression test: an idle PostgreSQL connection error must not crash the API
// (the pool used to have no 'error' listener). Uses the real pg.Pool when the
// driver is installed (services/api's own node_modules) and an EventEmitter
// stand-in otherwise (the root suite does not install pg); the 'error' event
// mechanics are Node's EventEmitter either way. An emitted event exercises the
// handler — it is not proof of real failover recovery.
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

// config.js reads these at import; placeholders only. DB_HOST points nowhere,
// so an accidental connection attempt fails locally instead of reaching a server.
process.env.DB_USER ??= 'unit_test_app'
process.env.DB_PASSWORD ??= 'unit-test-placeholder'
process.env.DB_NAME ??= 'unit_test'
process.env.DB_HOST = '/nonexistent/resolute-unit-test'
const { buildPool, onIdleClientError, withUserClaims } = await import('../src/db.js')

const realPg = await import('pg').then((m) => m.default).catch(() => null)
class StandInPool extends EventEmitter {
  constructor(options) { super(); this.options = options; this.ended = false }
  async end() { this.ended = true }
}
const pgModule = realPg || { Pool: StandInPool }
const kind = realPg ? 'real pg.Pool' : 'EventEmitter stand-in'

const SECRET_BITS = ['terminating', '10.9.8.7', 'password', 'zt-secret', 'auth.users', 'select']
const idleError = () => Object.assign(
  new Error('terminating connection due to administrator command; host=10.9.8.7 password=zt-secret select * from auth.users'),
  { code: '57P01' },
)

function captureConsoleError(fn) {
  const original = console.error
  const lines = []
  console.error = (...args) => { lines.push(args.join(' ')) }
  try { fn() } finally { console.error = original }
  return lines
}

test(`control: without a listener an idle-client error is thrown (${kind})`, async () => {
  const bare = new pgModule.Pool({ host: process.env.DB_HOST })
  assert.throws(() => bare.emit('error', idleError(), {}), /terminating connection/)
  await bare.end()
})

test(`buildPool handles an idle-client error: no throw, code-only log, pool kept (${kind})`, async () => {
  const pool = buildPool(pgModule)
  assert.ok(pool.listenerCount('error') >= 1, 'no error listener registered')
  const lines = captureConsoleError(() => {
    assert.doesNotThrow(() => pool.emit('error', idleError(), {}))
  })
  assert.deepEqual(lines, ['[db] idle client error: 57P01'])
  assert.ok(!SECRET_BITS.some((s) => lines[0].includes(s)), 'sensitive detail logged')
  assert.equal(pool.ended, false, 'pool was shut down')
  await pool.end()
})

test('onIdleClientError logs "unknown" when there is no code, never the message', () => {
  const lines = captureConsoleError(() => {
    onIdleClientError(new Error('password=zt-secret host=10.9.8.7'))
    onIdleClientError(null)
  })
  assert.deepEqual(lines, ['[db] idle client error: unknown', '[db] idle client error: unknown'])
})

test('the listener does not change active-query failures, rollback or release', async () => {
  const log = { queries: [], released: [] }
  class FakePool extends EventEmitter {
    async connect() {
      return {
        async query(text) {
          log.queries.push(text)
          if (text === 'select 1/0') throw new Error('simulated query failure')
          return { rows: [] }
        },
        release(err) { log.released.push(err === undefined ? 'returned' : 'destroyed') },
      }
    }
  }
  const pool = buildPool({ Pool: FakePool })
  const user = { id: '0a0a0a0a-0000-4000-8000-00000000000a' }

  captureConsoleError(() => pool.emit('error', idleError(), {}))

  await assert.rejects(withUserClaims(user, (c) => c.query('select 1/0'), pool), /simulated query failure/)
  assert.deepEqual(log.queries.slice(-2), ['select 1/0', 'ROLLBACK'])
  assert.ok(!log.queries.includes('COMMIT'))

  await withUserClaims(user, (c) => c.query('select 1'), pool)
  assert.equal(log.queries.at(-1), 'COMMIT')
  assert.deepEqual(log.released, ['returned', 'returned'])
})
