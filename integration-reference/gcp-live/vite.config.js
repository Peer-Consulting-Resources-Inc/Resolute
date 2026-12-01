import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Build stamp — so "which build is this?" is answerable from the browser.
// Vercel exposes the commit SHA; a container build passes BUILD_COMMIT_SHA (it
// has no .git); locally we ask git. Never fails the build.
const commit = (() => {
  if (process.env.VERCEL_GIT_COMMIT_SHA) return process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 7)
  if (process.env.BUILD_COMMIT_SHA) return process.env.BUILD_COMMIT_SHA.slice(0, 7)
  try { return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() }
  catch { return 'dev' }
})()

export default defineConfig({
  define: {
    __BUILD_COMMIT__: JSON.stringify(commit),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  plugins: [react()],
  resolve: {
    alias: {
      // The portable order domain core (packages/domain). Framework-free TS,
      // transpiled by Vite. Also declared in tsconfig.json paths for the IDE.
      '@domain': fileURLToPath(new URL('./packages/domain/src/index.ts', import.meta.url)),
    },
  },
  server: {
    port: parseInt(process.env.PORT) || 5173,
  },
})
