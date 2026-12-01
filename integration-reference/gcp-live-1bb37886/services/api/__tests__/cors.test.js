// CORS allow-list for the browser app (src/cors.js): exact origins only, no
// credentials, preflights from anywhere else refused, nothing when unset.
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { corsFor } from '../src/cors.js'

function run(mw, { method = 'GET', origin } = {}) {
  const headers = {}
  const out = { status: null, next: false, ended: false }
  const res = {
    set(k, v) { headers[k] = v; return res },
    vary(v) { headers.Vary = v; return res },
    status(s) { out.status = s; return res },
    end() { out.ended = true; return res },
  }
  mw({ method, headers: origin ? { origin } : {} }, res, () => { out.next = true })
  return { headers, ...out }
}

test('an allowed origin gets exactly these headers -- and never credentials', () => {
  const mw = corsFor(['http://localhost:5173'])
  const pre = run(mw, { method: 'OPTIONS', origin: 'http://localhost:5173' })
  assert.deepEqual([pre.status, pre.next], [204, false])
  assert.deepEqual(pre.headers, {
    'Access-Control-Allow-Origin': 'http://localhost:5173',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  })
  const get = run(mw, { origin: 'http://localhost:5173' })
  assert.equal(get.next, true)
  assert.equal(get.headers['Access-Control-Allow-Credentials'], undefined)
})

test('other origins, near misses and an empty list get nothing; their preflights are refused', () => {
  for (const [list, origin] of [[['http://localhost:5173'], 'https://evil.example'], [['http://localhost:5173'], 'http://localhost:5173.evil.example'],
    [['http://localhost:5173'], 'http://LOCALHOST:5173'], [[], 'http://localhost:5173'], [['*'], 'https://anything.example']]) {
    const mw = corsFor(list)
    const pre = run(mw, { method: 'OPTIONS', origin })
    assert.equal(pre.status, 403, origin)
    assert.equal(pre.headers['Access-Control-Allow-Origin'], undefined)
    const get = run(mw, { origin })
    assert.equal(get.next, true)
    assert.equal(get.headers['Access-Control-Allow-Origin'], undefined)
  }
  const noOrigin = run(corsFor(['http://localhost:5173']))
  assert.deepEqual([noOrigin.next, noOrigin.headers], [true, {}])
})
