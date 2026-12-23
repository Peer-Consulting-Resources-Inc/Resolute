// The real typing screen in a real browser (the Chromium that comes with
// Playwright), over a stand-in for the API -- for what only a browser shows:
// focus, the caret, keys, pasting, closing a drawer.
import { createRequire } from 'node:module'
import fs from 'node:fs'
import http from 'node:http'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const executablePath = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', chromium.executablePath()].find((p) => p && fs.existsSync(p))
export const browserHere = !!executablePath

// Runs inside the page, before the app: one signed-in production user, one order.
const standIn = ({ order, draft }) => {
  const feed = []
  Object.assign(window, { saves: [], refuse: null, stored: draft, order })
  const later = (v) => new Promise((r) => { setTimeout(() => r(structuredClone(v)), 20) })
  window.backend = {
    isSupabaseConfigured: false, backendName: 'gcp', isAuthConfigured: true, messagingAvailable: true, orderMessagesAtomic: true,
    documentsAvailable: true, documentsStored: true, serverDocumentRefs: true, fulfillmentStored: true, serverActivity: true, serverNotifications: true,
    billingTermsAvailable: true, vendorPayoutsAvailable: true, serverPayments: true, feesAvailable: false, clientCreationAvailable: false,
    getCurrentUser: () => later({ id: 'u1', role: 'user', name: 'Test Typer', email: 't@x.test' }), onAuthChange: () => () => {}, onPasswordRecovery: () => () => {},
    fetchOrders: () => later([window.order]), fetchActivity: () => later([]), fetchSupportMessages: () => later([]), listOrderDocuments: () => later([]),
    subscribeOrders: (cb) => { feed.push(cb); return () => {} }, subscribeSupport: () => () => {}, subscribeNotifications: () => () => {},
    fetchFulfillment: () => later(window.stored ?? null),
    saveFulfillment: async (id, data) => { await later(); if (window.refuseSave) return { ok: false, error: window.refuseSave }; window.stored = structuredClone(data); window.saves.push(window.stored); return { ok: true } },
    uploadDocument: async (id, file) => { await later(); if (window.refuse) throw new Error(window.refuse); return { documentId: `d-${file.name}`, name: file.name, size: file.size, url: null, path: null } },
    saveOrder: async (o) => { window.order = { ...structuredClone(o), updatedAt: `v${Date.now()}` }; await later(); return { ok: true, row: structuredClone(window.order) } },
  }
  window.orderChanged = () => feed.forEach((cb) => cb({ eventType: 'CHANGED' }))
}

async function bundle() {
  const { build } = createRequire(import.meta.url)('esbuild')            // Vite's own
  const real = fs.readFileSync(`${SRC}lib/backend.js`, 'utf8')
  const names = [...new Set([...real.slice(real.indexOf('export const {'), real.indexOf('} = provider')).replace(/\/\/.*$/gm, '').matchAll(/\b(\w+)\b(?=\s*[,\n}])/g)].map((m) => m[1]))]
  const app = `import React from 'react'; import { createRoot } from 'react-dom/client'; import { MemoryRouter, Routes, Route } from 'react-router-dom'
    import { AuthProvider } from './context/AuthContext'; import { OrderProvider } from './context/OrderContext'; import { FulfillmentProvider } from './context/FulfillmentContext'; import { SupportProvider } from './context/SupportContext'
    import FulfillmentScreen from './pages/typer/fulfillment/FulfillmentScreen'
    createRoot(document.getElementById('root')).render(<AuthProvider><OrderProvider><FulfillmentProvider><SupportProvider><MemoryRouter initialEntries={['/user', '/user/order/RTS-1']}>
      <Routes><Route path="/user" element={<p>The desk</p>} /><Route path="/user/order/:id" element={<FulfillmentScreen />} /></Routes></MemoryRouter></SupportProvider></FulfillmentProvider></OrderProvider></AuthProvider>)`
  const out = await build({ stdin: { contents: app, resolveDir: SRC, loader: 'jsx' }, bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.js': 'jsx' }, logLevel: 'error',
    define: { 'import.meta.env': '{}', __BUILD_COMMIT__: '"test"', __BUILD_TIME__: '"test"', 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'stand-in', setup(b) {
      b.onResolve({ filter: /^@domain$/ }, () => ({ path: fileURLToPath(new URL('../../packages/domain/src/index.ts', import.meta.url)) }))
      b.onLoad({ filter: /src\/lib\/backend\.js$/ }, () => ({ contents: names.map((n) => `export const ${n} = window.backend.${n} ?? (async () => null)`).join('\n') }))
    } }] })
  return out.outputFiles[0].text
}

const HTML = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><style>.hidden{display:none}.absolute{position:absolute}.fixed{position:fixed}.relative{position:relative}.inset-0{inset:0}.top-0{top:0}.right-0{right:0}.h-full{height:100%}.flex{display:flex}.flex-col{flex-direction:column}.flex-1{flex:1;min-height:0}.overflow-y-auto{overflow-y:auto}</style><div id="root"></div>'
const serve = () => new Promise((resolve) => {
  const s = http.createServer((_q, r) => r.setHeader('content-type', 'text/html').end(HTML))
  s.listen(0, '127.0.0.1', () => resolve(s))
})

let code, browser, server
const ORDER = { id: 'RTS-1', state: 'SC', county: 'Greenville', type: 'Full Search', clientCode: 'CL01', status: 'typing', assignedTo: 'user', assignedUserId: 'u1', progress: 75, priority: 'normal',
  created: '2026-12-01', eta: '2026-12-28', completedDates: { screener: '2026-12-02', examiner: '2026-12-03' }, completedBy: {}, updatedAt: 'v1',
  workflow: { stagePlan: { screener: 'u1', examiner: 'u1', typer: 'u1', delivery: 'u1' } } }

/** Opens the typing screen with this saved draft (none: a new one) -> the Playwright page, with page errors collected in `page.problems`. */
export async function openTypingScreen({ draft, order, timezoneId = 'Asia/Kolkata', locale = 'en-IN' } = {}) {
  code ??= bundle()
  browser ??= chromium.launch({ executablePath, args: ['--no-proxy-server'] })
  server ??= serve()
  const url = `http://127.0.0.1:${(await server).address().port}/`
  const context = await (await browser).newContext({ timezoneId, locale, permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 1300, height: 900 } })
  const page = await context.newPage()
  page.setDefaultTimeout(4000)
  page.problems = []
  page.on('pageerror', (e) => page.problems.push(e.message))
  page.start = async () => {
    await page.goto(url)
    await page.evaluate(standIn, { order: { ...ORDER, ...order }, draft: page.keep ?? draft })
    await page.addScriptTag({ content: await code })
    await page.getByText('Search Information').first().waitFor()
  }
  await page.start()
  return page
}
export const closeBrowser = async () => { await (await browser)?.close(); (await server)?.close() }

/** The field under this label (the form's labels are plain text above the field). */
export const field = (root, label) => root.locator(`xpath=.//div[span[normalize-space(.)="${label}"]]/following-sibling::*[1]`).first().locator('xpath=descendant-or-self::*[self::input or self::textarea]').first()
/** What has the focus: its label. */
export const focused = (page) => page.evaluate(() => {
  const el = document.activeElement
  let at = el
  while (at && at !== document.body) { const before = at.previousElementSibling?.querySelector('span') || null; if (before) return before.textContent; at = at.parentElement }
  return el?.tagName
})
