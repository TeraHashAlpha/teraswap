/**
 * [fix/portfolio-limits-and-message, goal 171] The scenarios of the Portfolio rig and the runner that plays one for a minute.
 * Not a spec: measure.pw.ts and limits.pw.ts import it, so no test is registered twice. Described in measure.pw.ts.
 */
import type { Browser, Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ARBITRUM, BASE, ETHEREUM, LIMITS, Visitor } from './rig'
import type { Ui } from './playwright.config'

const MINUTE = 60_000
const SECOND_TAB_DELAY_MS = 4_000

export interface Scenario {
  name: string
  held: number
  tabs: 1 | 2
  /** The prices route fails until the scenario's steps say otherwise (v.failPrices = false). */
  failPrices?: boolean
  steps: (v: Visitor, page: Page) => Promise<void>
}

const open = async (v: Visitor, page: Page) => void (await v.look(page, 'opened'))
const tourChains = async (v: Visitor, page: Page) => {
  await v.look(page, 'opened')
  for (const chain of [ARBITRUM, BASE, ETHEREUM]) {
    await v.switchTo(page, chain)
    await v.look(page, `on ${chain}`)
  }
}
const tryAgain = async (v: Visitor, page: Page) => {
  const failed = await v.look(page, 'opened (the prices route fails)')
  if (!failed.failed) throw new Error('the page did not show a failure to press "Try again" on')
  v.failPrices = false
  for (let i = 1; i <= 3; i++) {
    await v.askAgain(page)
    await page.waitForTimeout(3_000)
    await v.look(page, `after Try again ${i}`)
  }
}

export const SCENARIOS: Scenario[] = [
  { name: 'open', held: 6, tabs: 1, steps: open },
  { name: 'switch', held: 6, tabs: 1, steps: tourChains },
  { name: 'try-again', held: 6, tabs: 1, failPrices: true, steps: tryAgain },
  { name: 'two-open', held: 6, tabs: 2, steps: open },
  { name: 'two-switch', held: 6, tabs: 2, steps: tourChains },
  { name: 'big-open', held: 150, tabs: 1, steps: open },
  { name: 'big-switch', held: 150, tabs: 1, steps: tourChains },
  { name: 'two-big-switch', held: 150, tabs: 2, steps: tourChains },
]

export async function runScenario(browser: Browser, ui: Ui, s: Scenario, extra?: { limited?: boolean }) {
  const v = await Visitor.open(browser, { ui, held: s.held, failPrices: s.failPrices, limited: extra?.limited ?? (process.env.RIG_UNLIMITED === '1' ? false : undefined) })
  const run = async () => {
    const page = await v.openTab()
    await s.steps(v, page)
  }
  const second = s.tabs === 2
    ? (async () => {
        await new Promise((r) => setTimeout(r, SECOND_TAB_DELAY_MS))
        await run()
      })()
    : Promise.resolve()
  await run()
  await second
  await v.until(MINUTE)
  await v.look(v.pages[0], 'at 60 s')
  const sent = (route: 'tokens' | 'prices') => v.count(route, 0, MINUTE)
  const refused = (route: 'tokens' | 'prices') => sent(route).filter((c) => c.status === 429).length
  const report = {
    ui,
    scenario: s.name,
    held: s.held,
    tabs: s.tabs,
    limits: { tokens: LIMITS.tokens.limit, prices: LIMITS.prices.limit },
    tokens: { sent: sent('tokens').length, refused: refused('tokens'), byChain: byChain(sent('tokens')) },
    prices: { sent: sent('prices').length, refused: refused('prices'), byChain: byChain(sent('prices')) },
    busiest60s: { tokens: v.busiest('tokens'), prices: v.busiest('prices') },
    log: v.calls.map((c) => ({ ms: c.t - v.t0, route: c.route, tab: c.tab, chain: c.chainId, tokens: c.tokens, status: c.status })),
    seen: v.snapshots,
    pageErrors: v.pageErrors,
  }
  if (process.env.RIG_OUT) {
    mkdirSync(process.env.RIG_OUT, { recursive: true })
    writeFileSync(join(process.env.RIG_OUT, `${ui}-${s.name}.json`), `${JSON.stringify(report, null, 1)}\n`)
  }
  console.log(`[portfolio-limits] ${ui} ${s.name} tokens ${report.tokens.sent} (refused ${report.tokens.refused}) prices ${report.prices.sent} (refused ${report.prices.refused})`)
  await v.close()
  return report
}

function byChain(calls: Array<{ chainId: number }>) {
  const out: Record<string, number> = {}
  for (const c of calls) out[String(c.chainId)] = (out[String(c.chainId)] ?? 0) + 1
  return out
}

