// Refuses a GCP-mode production build whose configuration the app itself
// would reject at run time -- so a misconfigured staging image fails while it
// is being built, not when someone first tries to sign in. Same rules as the
// app (resolveGcpConfig in src/lib/backends/gcp.js), evaluated as a production
// build. Run by gcp/web/Dockerfile before `vite build`; prints only variable
// names and reasons (the Firebase web config is public, but nothing is echoed).
import { resolveGcpConfig } from '../src/lib/backends/gcp.js'

const env = process.env
const problems = []
if (env.VITE_BACKEND !== 'gcp') problems.push('VITE_BACKEND must be gcp')
problems.push(...resolveGcpConfig({ ...env, PROD: true }).problems)
if (env.VITE_SHOW_DEMO_CREDS === 'true') problems.push('VITE_SHOW_DEMO_CREDS must not be set for a deployed build')
for (const name of ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY']) {
  if (env[name]) problems.push(`${name} must not be set for a GCP build`)
}

if (problems.length) {
  console.error(`GCP build configuration refused:\n  - ${problems.join('\n  - ')}`)
  process.exit(1)
}
console.log('GCP build configuration: ok')
