// Cross-origin access for the browser app: an allow-list of exact origins
// (config.corsOrigins, e.g. the Vite dev server). Bearer tokens only, so no
// cookies / credentials are ever allowed; a preflight from any other origin is
// refused, and with an empty list there is no cross-origin access at all.
// Dependency-free (no express import), so it unit-tests in the root suite.
export function corsFor(origins) {
  const allowed = new Set(origins)
  return (req, res, next) => {
    const origin = req.headers.origin
    const ok = !!origin && allowed.has(origin)
    if (ok) {
      res.set('Access-Control-Allow-Origin', origin)
      res.set('Access-Control-Allow-Headers', 'authorization, content-type')
      res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
      res.set('Access-Control-Max-Age', '600')
    }
    if (origin) res.vary('Origin')
    if (req.method === 'OPTIONS') return res.status(ok ? 204 : 403).end()
    return next()
  }
}
