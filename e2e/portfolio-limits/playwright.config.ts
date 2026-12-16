import { defineConfig, devices } from '@playwright/test'
import { resolve } from 'node:path'

/**
 * [fix/portfolio-limits-and-message, goal 171] How many requests a minute the Portfolio page sends to /api/portfolio/tokens and
 * /api/portfolio/prices, v1 and v2, in a real Chromium with a connected wallet, against a PRODUCTION build. LOCAL ONLY: no CI
 * workflow runs this config. Every `/api/*` answer comes from the rig (rig.ts): nothing leaves the machine, and the two routes'
 * limits (read from their source) are replayed there, per visitor (one browser context = one bucket).
 *
 *   NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=00000000000000000000000000000000 npm run build
 *   PW_CHROMIUM=<cached chrome-headless-shell> RIG_OUT=<dir> npx playwright test --config e2e/portfolio-limits/playwright.config.ts
 *
 * `RIG_UNLIMITED=1` answers every request (no limit replayed): what the page ASKS for, the figure a limit is set from.
 * `APP_DIR` points at another tree's build (origin/main's, to see the defect: the specs of this directory must fail there).
 */
const REPO_ROOT = resolve(__dirname, '../..')
const APP_DIR = process.env.APP_DIR ? resolve(process.env.APP_DIR) : REPO_ROOT
export const PORTS = { v1: 3971, v2: 3972 } as const
export type Ui = keyof typeof PORTS
export const urlOf = (ui: Ui) => `http://127.0.0.1:${PORTS[ui]}`

const server = (ui: Ui) => ({
  command: `npx next start -p ${PORTS[ui]}`,
  cwd: APP_DIR,
  url: urlOf(ui),
  reuseExistingServer: false,
  timeout: 120_000,
  env: { NEXT_TELEMETRY_DISABLED: '1', UI_V2_ENABLED: ui === 'v2' ? 'true' : '' },
})

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.pw.ts',
  fullyParallel: true,
  workers: 2,
  retries: 0,
  timeout: 240_000,
  reporter: [['list']],
  outputDir: process.env.RIG_OUT ? resolve(process.env.RIG_OUT, 'playwright') : undefined,
  use: {
    ...devices['Desktop Chrome'],
    bypassCSP: false,
    serviceWorkers: 'block',
    launchOptions: { executablePath: process.env.PW_CHROMIUM || undefined },
  },
  webServer: [server('v1'), server('v2')],
})
