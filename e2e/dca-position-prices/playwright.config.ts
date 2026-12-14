import { defineConfig, devices } from '@playwright/test'
import { resolve } from 'node:path'

/**
 * [fix/dca-position-prices-one-read] How often the DCA Positions tab asks /api/portfolio/prices, and what its cards show, in a real
 * browser: v1 and v2, this tree NEXT TO origin/main, same fixtures. LOCAL ONLY: no CI workflow runs this config.
 *
 *   # in this tree and in an origin/main worktree, the same build (any valid addresses: nothing here reaches a chain):
 *   NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=<32 zeros> NEXT_PUBLIC_DCA_ENABLED=true NEXT_PUBLIC_BASE_FEE_COLLECTOR=<address> \
 *   NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE=<address> npm run build       # plus the two _ARBITRUM names
 *   BASELINE_APP_DIR=/path/to/origin-main RIG_OUT=/some/dir npx playwright test --config e2e/dca-position-prices/playwright.config.ts
 *
 * Every `/api/*` answer comes from the rig (rig.ts): nothing leaves the machine. The price route's limit (10 a minute per client,
 * sliding) is replayed there with the numbers read from the route's source. Real Content-Security-Policy, production builds.
 */
const REPO_ROOT = resolve(__dirname, '../..')
/** The tree under test. `HEAD_APP_DIR` points it elsewhere: at origin/main itself, the spec must fail (the defect). */
const HEAD_DIR = process.env.HEAD_APP_DIR ? resolve(process.env.HEAD_APP_DIR) : REPO_ROOT
const BASELINE_DIR = process.env.BASELINE_APP_DIR ? resolve(process.env.BASELINE_APP_DIR) : null
if (!BASELINE_DIR) throw new Error('BASELINE_APP_DIR is required: a built origin/main worktree to compare against')

const PORTS = { head: { v1: 3961, v2: 3962 }, base: { v1: 3963, v2: 3964 } } as const
export type Tree = keyof typeof PORTS
export type Ui = 'v1' | 'v2'
export const urlOf = (tree: Tree, ui: Ui) => `http://127.0.0.1:${PORTS[tree][ui]}`

const server = (tree: Tree, ui: Ui) => ({
  command: `npx next start -p ${PORTS[tree][ui]}`,
  cwd: tree === 'head' ? HEAD_DIR : BASELINE_DIR,
  url: urlOf(tree, ui),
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
  timeout: 300_000,
  reporter: [['list']],
  outputDir: process.env.RIG_OUT ? resolve(process.env.RIG_OUT, 'playwright') : undefined,
  use: {
    ...devices['Desktop Chrome'],
    bypassCSP: false,
    serviceWorkers: 'block',
    launchOptions: { executablePath: process.env.PW_CHROMIUM || undefined },
  },
  webServer: [server('head', 'v1'), server('head', 'v2'), server('base', 'v1'), server('base', 'v2')],
})
