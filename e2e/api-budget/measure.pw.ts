/**
 * [goal 144 §4] Requests a minute per /api route, as the official client sends them. See playwright.config.ts.
 *
 * Every scenario runs for MINUTE_MS in TWO tabs of one browser context (one client: one rate-limit bucket), the second tab
 * started a few seconds after the first. Each same-origin /api request is recorded with its tab and its route
 * (`GET /api/orders/:id/executions`); the report gives tab 1 alone and both tabs together. Scenarios, v1 and v2 alike:
 * landing, swap with 10,000 USD typed (3.3334 ETH at the stub's $3,000), portfolio, DCA, orders (read signature given),
 * history, analytics, the public status page, the DCA positions (signed, on Base, Positions tab), and a tour (both tabs click
 * through every tab in the minute). API_BUDGET_LIVE_ORDERS (default 1) seeds that many live DCA orders, 36 per chain; 108 is
 * the wallet at its ceiling.
 *
 * Nothing is asserted about the numbers here (they are measurements): the run fails only if the app could not be driven or
 * a route answered 429 during it. Routes answered by `override` below never reach the server, so that check covers only the
 * others. API_BUDGET_OUT receives one JSON per UI, scenario and live-order count. The numbers are pinned in
 * src/app/api/route-limits.budget.test.ts.
 */
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { cowFlowOverride } from '../third-party-hosts/cow-flow'
import { launchApp, type ApiOverride } from '../third-party-hosts/rig'
import { closeProbe, dca, openProbe, settle, signToView, startUpstream, W, type Probe } from '../live-order-fills/wallet-rig'
import { startPostgrestStub, type StubDb } from '../live-order-fills/postgrest-stub'
import { makeExecutionRow, makeSwapRow, prng } from '../../src/test-utils/orders-db-fixture'
import { DASHBOARD, PERSONAL, STATS } from '../../src/ui/v2/analytics/analytics-fixtures'
import { DB_PORT, UPSTREAM_PORT, V1_URL, V2_URL } from './playwright.config'

const MINUTE_MS = 60_000
const SECOND_TAB_DELAY_MS = 4_000

type Ui = 'v1' | 'v2'
type Where = 'landing' | 'swap' | 'portfolio' | 'dca' | 'orders' | 'history' | 'analytics' | 'status'
const V2_PATH: Record<Where, string> = {
  landing: '/', swap: '/swap', portfolio: '/portfolio', dca: '/dca', orders: '/orders', history: '/history', analytics: '/analytics', status: '/status',
}
const V1_LABEL: Partial<Record<Where, RegExp>> = {
  swap: /^Swap$/, portfolio: /^Portfolio$/, dca: /^DCA$/, orders: /^Orders$/, history: /^History$/, analytics: /^Analytics$/,
}
const TOUR: Where[] = ['swap', 'portfolio', 'dca', 'orders', 'history', 'analytics']

/** `/api/orders/0xabc/executions` → `/api/orders/:id/executions`; the method is part of the route. */
export function routeKey(method: string, pathname: string): string {
  const path = pathname
    .replace(/^\/api\/orders\/(?!stats$)[^/]+\/executions$/, '/api/orders/:id/executions')
    .replace(/^\/api\/orders\/(?!stats$)[^/]+$/, '/api/orders/:id')
  return `${method} ${path}`
}

/** What the browser is answered for the routes this run does not send to the server (bodies of the real shapes). */
const override: ApiOverride = (url, request) => {
  if (url.pathname === '/api/rpc') return null
  if (url.pathname === '/api/analytics') return { status: 200, json: { enabled: true, dashboard: DASHBOARD } }
  if (url.pathname === '/api/analytics/personal') return { status: 200, json: PERSONAL }
  if (url.pathname === '/api/stats') return { status: 200, json: STATS }
  if (url.pathname === '/api/spender') return { status: 200, json: { spender: '0x6a000f20005980200259b80c5102003040001068' } }
  if (url.pathname === '/api/monitor/status') return { status: 200, json: { healthy: true, tickFresh: true, ageSeconds: 30, lastTick: new Date().toISOString(), sources: [] } }
  return cowFlowOverride(url, request)
}

let db: StubDb
let upstream: Server

test.beforeAll(async () => {
  const rand = prng(20261209)
  const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
  // API_BUDGET_LIVE_ORDERS=108: the wallet at its ceiling, 36 live DCA orders on each chain (MAX_LIVE_ORDERS_PER_WALLET,
  // src/lib/order-engine/order-ceilings.ts): the client polls each one, so this is the heaviest legitimate orders load.
  const liveCount = Number(process.env.API_BUDGET_LIVE_ORDERS ?? '1')
  const chains = [1, 8453, 42161]
  const live = Array.from({ length: liveCount }, (_, i) =>
    dca(rand, W.A, { status: 'active', chain_id: chains[Math.floor(i / 36) % 3], dca_total: 5, dca_executed: 2, created_at: ago(30 + i) }),
  )
  const finished = dca(rand, W.A, { status: 'executed', dca_total: 3, dca_executed: 3, created_at: ago(200) })
  const fills = [...live.flatMap((o) => [1, 2].map((n) => makeExecutionRow(rand, o, n))), ...[1, 2, 3].map((n) => makeExecutionRow(rand, finished, n))]
  const swaps = [2, 8, 20].map((h) => ({ ...makeSwapRow(rand, W.A), status: 'confirmed', created_at: ago(h) }))
  db = await startPostgrestStub(DB_PORT, { orders: [...live, finished], order_executions: fills, swaps })
  upstream = await startUpstream(UPSTREAM_PORT)
})

test.afterAll(async () => {
  await db?.close()
  await new Promise<void>((done) => (upstream ? upstream.close(() => done()) : done()))
})

async function open(page: Page, ui: Ui, base: string, where: Where) {
  if (ui === 'v2' || where === 'status') {
    await page.goto(`${base}${V2_PATH[where]}`, { waitUntil: 'load' })
  } else {
    await page.goto(`${base}/`, { waitUntil: 'load' })
    if (where !== 'landing') {
      await settle(page, 1_500)
      await launchApp(page)
    }
  }
  if (where === 'landing' || where === 'status') return
  await settle(page, 1_500)
  await act(page, ui, where, ui === 'v1')
}

/** On an app page: (v1, or a tour step) select the tab, then do what that tab is for. */
async function act(page: Page, ui: Ui, where: Where, click: boolean) {
  if (click) {
    const target = ui === 'v2' ? page.locator(`[data-tab-id="${where}"]`).first() : page.getByRole('button', { name: V1_LABEL[where] }).first()
    await target.click({ timeout: 10_000 })
    await settle(page, 800)
  }
  if (where === 'swap') {
    const amount = ui === 'v2' ? page.getByRole('textbox', { name: 'Sell amount' }).first() : page.getByPlaceholder('0.0').first()
    await amount.fill('3.3334', { timeout: 10_000 })
  }
  // The wallet's own orders, fills and history are shown after a read signature: the DCA positions too (each live one polls its fills).
  if (where === 'orders' || where === 'history' || where === 'dca') await signToView(page).click({ timeout: 4_000 }).catch(() => {})
}

interface Rec { t: number; tab: number; key: string; status: number }

async function measure(probe: Probe, ui: Ui, base: string, name: string, run: (page: Page, tab: number) => Promise<void>) {
  const origin = new URL(base).origin
  const pages: Page[] = [probe.page]
  const recs: Rec[] = []
  const t0 = Date.now()
  probe.context.on('response', (res) => {
    const u = new URL(res.url())
    if (u.origin !== origin || !u.pathname.startsWith('/api/')) return
    let tab = 0
    try {
      tab = pages.indexOf(res.frame().page()) + 1
    } catch {}
    recs.push({ t: Date.now(), tab, key: routeKey(res.request().method(), u.pathname), status: res.status() })
  })
  const second = (async () => {
    await new Promise((r) => setTimeout(r, SECOND_TAB_DELAY_MS))
    const page = await probe.context.newPage()
    await probe.capture.installPage(page)
    pages.push(page)
    await run(page, 2)
  })()
  await run(probe.page, 1)
  await second
  const left = t0 + MINUTE_MS - Date.now()
  if (left > 0) await new Promise((r) => setTimeout(r, left))
  const inMinute = recs.filter((r) => r.t <= t0 + MINUTE_MS)
  const count = (tab?: number) => {
    const out: Record<string, number> = {}
    for (const r of inMinute) if (tab === undefined || r.tab === tab) out[r.key] = (out[r.key] ?? 0) + 1
    return Object.fromEntries(Object.entries(out).sort())
  }
  const report = { ui, scenario: name, liveOrders: Number(process.env.API_BUDGET_LIVE_ORDERS ?? '1'), minuteMs: MINUTE_MS, tab1: count(1), both: count(), refused429: inMinute.filter((r) => r.status === 429).map((r) => r.key) }
  if (process.env.API_BUDGET_OUT) {
    mkdirSync(process.env.API_BUDGET_OUT, { recursive: true })
    writeFileSync(join(process.env.API_BUDGET_OUT, `${ui}-${name}-live${process.env.API_BUDGET_LIVE_ORDERS ?? '1'}.json`), `${JSON.stringify(report, null, 1)}\n`)
  }
  console.log(`[api-budget] ${ui} ${name} ${JSON.stringify(report.both)}`)
  return report
}

for (const { ui, base } of [{ ui: 'v1', base: V1_URL }, { ui: 'v2', base: V2_URL }] as const) {
  for (const where of ['landing', 'swap', 'portfolio', 'dca', 'orders', 'history', 'analytics', 'status'] as const) {
    test(`${ui} · ${where} · two tabs, one minute`, async ({ browser }) => {
      const probe = await openProbe(browser, base, { unrecoverable: [] }, {})
      probe.capture.apiOverride = override
      const report = await measure(probe, ui, base, where, async (page) => {
        await open(page, ui, base, where)
      })
      await closeProbe(probe, `api-budget-${ui}-${where}`)
      expect(report.refused429, 'no route refused the official client during the minute').toEqual([])
    })
  }

  // The wallet's live DCA positions on screen: each one polls its fills (`/api/orders/:id/executions`, useOrderExecutions, 30 s).
  // Sign on the orders tab (its "Sign to view"), then the DCA tab on Base and its Positions list. Run with
  // API_BUDGET_LIVE_ORDERS=108 for the wallet at its ceiling (36 live orders on each chain).
  test(`${ui} · positions · two tabs, one minute`, async ({ browser }) => {
    const probe = await openProbe(browser, base, { unrecoverable: [] }, {})
    probe.capture.apiOverride = override
    const report = await measure(probe, ui, base, 'positions', async (page) => {
      await open(page, ui, base, 'orders')
      await act(page, ui, 'dca', true)
      // DCA runs on Base and Arbitrum One: from Ethereum the tab offers the switch first.
      await page.getByRole('button', { name: 'Switch to Base' }).first().click({ timeout: 10_000 })
      await settle(page, 1_500)
      const positions = ui === 'v2' ? page.getByRole('tab', { name: /^Positions/ }).first() : page.getByRole('button', { name: /^Positions/ }).first()
      await positions.click({ timeout: 10_000 })
    })
    await closeProbe(probe, `api-budget-${ui}-positions`)
    expect(report.refused429, 'no route refused the official client during the minute').toEqual([])
  })

  test(`${ui} · tour · two tabs click through every tab in one minute`, async ({ browser }) => {
    const probe = await openProbe(browser, base, { unrecoverable: [] }, {})
    probe.capture.apiOverride = override
    const report = await measure(probe, ui, base, 'tour', async (page) => {
      if (ui === 'v2') await page.goto(`${base}/swap`, { waitUntil: 'load' })
      else {
        await page.goto(`${base}/`, { waitUntil: 'load' })
        await settle(page, 1_500)
        await launchApp(page)
      }
      await settle(page, 1_500)
      for (const where of TOUR) await act(page, ui, where, true).then(() => settle(page, 5_000))
    })
    await closeProbe(probe, `api-budget-${ui}-tour`)
    expect(report.refused429, 'no route refused the official client during the minute').toEqual([])
  })
}
