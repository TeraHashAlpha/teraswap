import { defineConfig, devices } from '@playwright/test'
import { resolve } from 'node:path'

/**
 * [goal 144 §4] How many requests a minute the OFFICIAL client sends to each /api route: real Chromium, v1 and v2, wallet
 * connected (the live-order-fills wallet stub), against a PRODUCTION build. The orders and history routes are the REAL
 * handlers on the local PostgREST shim; every other /api route is answered in the browser (third-party-hosts rig), so the
 * server never dials anything. LOCAL ONLY: no CI workflow runs this config. It measures; the limits it informs are pinned
 * by src/app/api/route-limits.budget.test.ts.
 *
 *   NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=00000000000000000000000000000000 NEXT_PUBLIC_DCA_ENABLED=true npm run build
 *   PW_CHROMIUM=<cached chrome-headless-shell> API_BUDGET_OUT=<dir> npx playwright test --config e2e/api-budget/playwright.config.ts
 *
 * `CAPTURE_APP_DIR` points at another tree's build (the client is what is measured, so origin/main's build is as good).
 * Ports differ from every other rig.
 */
const REPO_ROOT = resolve(__dirname, '../..')
const APP_DIR = process.env.CAPTURE_APP_DIR ? resolve(process.env.CAPTURE_APP_DIR) : REPO_ROOT
export const V1_PORT = 3961
export const V2_PORT = 3962
export const UPSTREAM_PORT = 3963
export const DB_PORT = 3964
export const V1_URL = `http://127.0.0.1:${V1_PORT}`
export const V2_URL = `http://127.0.0.1:${V2_PORT}`

const SERVER_ENV = {
  NEXT_TELEMETRY_DISABLED: '1',
  RPC_URL_1: `http://127.0.0.1:${UPSTREAM_PORT}/1`,
  RPC_URL_8453: `http://127.0.0.1:${UPSTREAM_PORT}/8453`,
  RPC_URL_42161: `http://127.0.0.1:${UPSTREAM_PORT}/42161`,
  SUPABASE_URL: `http://127.0.0.1:${DB_PORT}`,
  SUPABASE_SERVICE_ROLE_KEY: 'e2e-service-role-dummy',
}

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.pw.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    bypassCSP: false,
    serviceWorkers: 'block',
    launchOptions: { executablePath: process.env.PW_CHROMIUM || undefined },
  },
  webServer: [
    { command: `npx next start -p ${V1_PORT}`, cwd: APP_DIR, url: V1_URL, reuseExistingServer: false, timeout: 120_000, env: { ...SERVER_ENV, UI_V2_ENABLED: '' } },
    { command: `npx next start -p ${V2_PORT}`, cwd: APP_DIR, url: V2_URL, reuseExistingServer: false, timeout: 120_000, env: { ...SERVER_ENV, UI_V2_ENABLED: 'true' } },
  ],
})
