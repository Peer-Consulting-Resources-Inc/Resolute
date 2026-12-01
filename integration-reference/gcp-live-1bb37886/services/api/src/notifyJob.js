// The email drain on this stack (CLAUDE.md "Email"): the same services/notify
// cycle the Supabase deployment runs -- render, send, mark -- with the outbox
// reached through the app login itself instead of a service-role key. The
// database fans events out to notification_outbox (gcp/02_post_migrate.sql
// section 15); this claims a batch, sends it and records each outcome. Run as a
// Cloud Run job on a schedule, from the API image:
//   node src/notifyJob.js immediate      (every few minutes)
//   node src/notifyJob.js digest         (once a day)
// It exits non-zero when the configuration is unusable or any message failed,
// so the job's own status says whether mail went out.
import { dbSettings, ConfigError } from './configRules.js'
import { assertRestrictedLogin } from './loginCheck.js'

const PROVIDERS = ['ses', 'console', 'preview']

// What the drain runs with. In production the provider is named, never
// defaulted: 'ses' (real mail; its sender and keys are required) or 'console'
// (an explicit dry run that logs "would send"). 'preview' writes files to the
// container's disk, which nobody reads in production, so it is refused there
// rather than marking messages sent that went nowhere.
export function loadNotifyConfig(env = process.env) {
  const production = env.NODE_ENV === 'production'
  const problems = []
  const db = dbSettings(env, problems)
  const provider = String(env.NOTIFY_PROVIDER || (production ? '' : 'preview')).trim().toLowerCase()
  if (!PROVIDERS.includes(provider)) {
    problems.push(production ? 'NOTIFY_PROVIDER must be ses or console' : 'NOTIFY_PROVIDER must be ses, console or preview')
  } else if (production && provider === 'preview') {
    problems.push('NOTIFY_PROVIDER=preview writes files nobody reads; use ses (or console for a dry run) in production')
  }
  if (provider === 'ses') {
    for (const name of ['NOTIFY_FROM', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SES_REGION']) {
      if (!String(env[name] || '').trim()) problems.push(`${name} is not set (required for NOTIFY_PROVIDER=ses)`)
    }
  }
  const portal = String(env.PORTAL_URL || '').trim()
  if (production && !/^https:\/\/[^/\s]+$/.test(portal)) problems.push('PORTAL_URL must be the portal origin, https://… (links in the mail)')
  const limit = Number(env.NOTIFY_BATCH || 100)
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) problems.push('NOTIFY_BATCH must be an integer from 1 to 1000')
  if (problems.length) throw new ConfigError(problems.join('; '))
  return { db, provider, limit }
}

// The outbox through the drain functions, which only the app login may run
// (no user's claims are involved: a session with no role and no claims).
export function pgOutbox(pool) {
  return {
    async claim(mode, limit) {
      const { rows } = await pool.query('select * from public.claim_notifications($1, $2)', [mode, limit])
      return rows
    },
    async markSent(id) {
      await pool.query('select public.mark_notification_sent($1)', [id])
    },
    async markFailed(id, message) {
      await pool.query('select public.mark_notification_failed($1, $2)', [id, String(message).slice(0, 500)])
    },
  }
}

// One run: claim, send, mark. Counts only in the log -- never an address,
// subject or body.
export async function runDrain(mode, { env = process.env, pool, runNotifications, store = null, provider = null } = {}) {
  const cfg = loadNotifyConfig(env)
  await assertRestrictedLogin(pool)
  const r = await runNotifications({ mode, limit: cfg.limit, env, store: store || pgOutbox(pool), provider })
  console.log(`[notify] ${r.mode}: claimed ${r.claimed}, sent ${r.sent}, failed ${r.failed}, messages ${r.messages} via ${r.provider}`)
  return r
}

// Entry point (node src/notifyJob.js <mode>).
const isMain = import.meta.url === new URL(process.argv[1] || '', 'file://').href
if (isMain) {
  const mode = process.argv[2]
  try {
    if (mode !== 'immediate' && mode !== 'digest') throw new Error('usage: node src/notifyJob.js immediate|digest')
    const cfg = loadNotifyConfig(process.env)
    const [{ default: pg }, { runNotifications }] = await Promise.all([import('pg'), import('../../notify/index.js')])
    const pool = new pg.Pool({ host: cfg.db.host, port: cfg.db.port, user: cfg.db.user, password: cfg.db.password,
      database: cfg.db.database, max: 1, connectionTimeoutMillis: cfg.db.connectTimeoutMs })
    pool.on('error', (e) => console.error('[notify] idle client error:', (e && e.code) || 'unknown'))
    let r
    try { r = await runDrain(mode, { pool, runNotifications }) } finally { await pool.end() }
    process.exit(r.failed > 0 ? 1 : 0)
  } catch (err) {
    console.error(`[notify] not run: ${(err && err.message) || err}`)
    process.exit(1)
  }
}
