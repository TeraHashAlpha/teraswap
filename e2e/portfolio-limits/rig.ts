/**
 * [fix/portfolio-limits-and-message, goal 171] One "visitor" for the Portfolio rig: a browser context (its tabs share one rate-limit
 * bucket), a wallet stub, and the stand-ins for /api/portfolio/tokens and /api/portfolio/prices. Not a spec.
 *
 * The two routes' limits are read from their source and replayed here the way the limiter applies them (sliding window per visitor,
 * a refused attempt is not counted), so "the limit refuses this scenario" is a measurement, not a guess. A 429 carries
 * `X-RateLimit-Reset` like the route's (milliseconds since the epoch, from the oldest request still in the window).
 */
import type { Browser, BrowserContext, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Capture, launchApp, settle } from '../third-party-hosts/rig'
import { cowFlowOverride } from '../third-party-hosts/cow-flow'
import { urlOf, type Ui } from './playwright.config'

const ROOT = resolve(__dirname, '../..')
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

export interface Limit { limit: number; windowMs: number }

/** The limits the routes enforce, from the source of the tree under test (APP_DIR, else this one). */
const APP = process.env.APP_DIR ? resolve(process.env.APP_DIR) : ROOT
const readApp = (file: string) => readFileSync(resolve(APP, file), 'utf8')
export const LIMITS: { tokens: Limit; prices: Limit; priceCap: number } = (() => {
  const grab = (src: string, names: string[], file: string): Limit => {
    for (const name of names) {
      const m = new RegExp(`${name} = \\{ limit: (\\d+), windowMs: ([\\d_]+) \\}`).exec(src)
      if (m) return { limit: Number(m[1]), windowMs: Number(m[2].replace(/_/g, '')) }
    }
    throw new Error(`${names.join(' or ')} not found in ${file}`)
  }
  const pricesSrc = readApp('src/app/api/portfolio/prices/route.ts')
  const cap = /const MAX_TOKENS_PER_REQUEST = (\d+)/.exec(pricesSrc)
  if (!cap) throw new Error('MAX_TOKENS_PER_REQUEST not found')
  // origin/main declared them in the routes; since goal 171 they are in src/lib/portfolio-limits.ts.
  let shared = ''
  try {
    shared = readApp('src/lib/portfolio-limits.ts')
  } catch {}
  return {
    tokens: grab(shared + readApp('src/app/api/portfolio/tokens/route.ts'), ['PORTFOLIO_TOKENS_LIMIT', 'TOKENS_RATE_LIMIT'], 'portfolio-limits.ts or tokens/route.ts'),
    prices: grab(shared + pricesSrc, ['PORTFOLIO_PRICES_LIMIT', 'PORTFOLIO_PRICES_RATE_LIMIT'], 'portfolio-limits.ts or prices/route.ts'),
    priceCap: Number(cap[1]),
  }
})()

export const ETHEREUM = 1
export const BASE = 8453
export const ARBITRUM = 42161
export const WALLET = `0x${'a1'.repeat(20)}`
const HEX: Record<number, string> = { [ETHEREUM]: '0x1', [BASE]: '0x2105', [ARBITRUM]: '0xa4b1' }

interface CatalogToken { address: string; symbol: string; name?: string; decimals: number; category: string }
const CATALOG = new Map<number, CatalogToken[]>(
  [ETHEREUM, BASE, ARBITRUM].map((c) => {
    const file = JSON.parse(read(`src/config/generated/token-catalog.${c}.json`)) as { tokens: CatalogToken[] }
    return [c, file.tokens.filter((t) => t.category !== 'Native' && t.decimals > 0 && t.decimals <= 18)]
  }),
)

/** `n` distinct tokens of a chain's catalog, each held with 1,000 units: the wallet the route would describe. */
export function wallet(chainId: number, n: number) {
  return CATALOG.get(chainId)!.slice(0, n).map((t) => ({
    address: t.address.toLowerCase(),
    symbol: t.symbol,
    name: t.name ?? t.symbol,
    decimals: t.decimals,
    logoURI: null,
    balance: (1000n * 10n ** BigInt(t.decimals)).toString(),
    isDefault: true,
  }))
}

/** A price per chain AND address: stable across runs, different on every chain. */
function priceOf(chainId: number, address: string): number {
  let h = chainId % 9973
  for (const ch of address.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) % 1_000_003
  return 0.25 + h / 137
}

export interface Call { t: number; route: 'tokens' | 'prices'; tab: number; chainId: number; tokens: number; status: number }
export interface Snapshot { at: number; label: string; failed: boolean; message: string; n_a: number; total: string }

export interface VisitorOptions {
  ui: Ui
  /** How many tokens the stubbed wallet holds on every chain. */
  held: number
  /** Every prices answer is a 500 until `visitor.failPrices` is set back to false (the failure behind "Try again"). */
  failPrices?: boolean
  /** Apply the routes' limits (default). Off: every request is answered, to measure what the page asks for. */
  limited?: boolean
}

export class Visitor {
  readonly calls: Call[] = []
  readonly snapshots: Snapshot[] = []
  readonly pages: Page[] = []
  readonly pageErrors: string[] = []
  t0 = 0
  /** While true the prices route answers 500 (a request the limit refuses still gets its 429). */
  failPrices: boolean
  private readonly allowed: Record<'tokens' | 'prices', number[]> = { tokens: [], prices: [] }
  /** Both routes refuse (429, X-RateLimit-Reset = this) until this time: a visitor that already used up its minute. */
  private refusedUntil = 0

  private constructor(readonly o: VisitorOptions, readonly context: BrowserContext, private readonly capture: Capture) {
    this.failPrices = o.failPrices === true
  }

  static async open(browser: Browser, o: VisitorOptions): Promise<Visitor> {
    const origin = urlOf(o.ui)
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, serviceWorkers: 'block' })
    const capture = new Capture(origin)
    capture.apiOverride = cowFlowOverride
    await capture.install(context)
    const visitor = new Visitor(o, context, capture)
    await visitor.install(origin)
    return visitor
  }

  private tabOf(request: { frame: () => { page: () => Page } }): number {
    try {
      return this.pages.indexOf(request.frame().page()) + 1
    } catch {
      return 0
    }
  }

  /** Replay one route's limit; returns the status and, for a refusal, when the oldest request in the window leaves it. */
  private admit(route: 'tokens' | 'prices', now: number): { ok: true } | { ok: false; resetAt: number } {
    const cfg = LIMITS[route]
    const inWindow = this.allowed[route].filter((t) => now - t < cfg.windowMs)
    this.allowed[route] = inWindow
    if (now < this.refusedUntil) return { ok: false, resetAt: this.refusedUntil }
    if (this.o.limited !== false && inWindow.length >= cfg.limit) return { ok: false, resetAt: inWindow[0] + cfg.windowMs }
    inWindow.push(now)
    return { ok: true }
  }

  private async install(origin: string) {
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ status, contentType: 'application/json', headers, body: JSON.stringify(body) })
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
    // Registered after the capture's catch-all, so these run first. A fulfil after the context closed is let go.
    await this.context.route((u) => u.origin === origin && /^\/api\/(token-logo|proxy\/logo)/.test(u.pathname), (r) =>
      r.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' }).catch(() => {}))

    await this.context.route((u) => u.origin === origin && u.pathname === '/api/portfolio/tokens', async (r) => {
      const q = new URL(r.request().url()).searchParams
      const chainId = Number(q.get('chainId') ?? ETHEREUM)
      const now = Date.now()
      const verdict = this.admit('tokens', now)
      this.calls.push({ t: now, route: 'tokens', tab: this.tabOf(r.request()), chainId, tokens: 0, status: verdict.ok ? 200 : 429 })
      await sleep(200)
      if (!verdict.ok) {
        return r.fulfill(json(429, { error: 'Rate limit exceeded. Try again in a minute.' }, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(verdict.resetAt) })).catch(() => {})
      }
      return r.fulfill(json(200, { tokens: wallet(chainId, this.o.held), truncated: false })).catch(() => {})
    })

    await this.context.route((u) => u.origin === origin && u.pathname === '/api/portfolio/prices', async (r) => {
      const q = new URL(r.request().url()).searchParams
      const list = (q.get('tokens') ?? '').split(',').filter(Boolean)
      const chainId = Number(q.get('chainId') ?? ETHEREUM)
      const now = Date.now()
      const verdict = this.admit('prices', now)
      const injected = verdict.ok && this.failPrices
      const status = !verdict.ok ? 429 : injected ? 500 : list.length > LIMITS.priceCap ? 400 : 200
      this.calls.push({ t: now, route: 'prices', tab: this.tabOf(r.request()), chainId, tokens: list.length, status })
      await sleep(200)
      if (status === 429 && !verdict.ok) {
        return r.fulfill(json(429, { error: 'Rate limit exceeded. Try again in a minute.' }, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(verdict.resetAt) })).catch(() => {})
      }
      if (status !== 200) return r.fulfill(json(status, { error: 'refused by the rig' })).catch(() => {})
      const prices: Record<string, number> = {}
      for (const a of list) prices[a.toLowerCase()] = priceOf(chainId, a)
      return r.fulfill(json(200, { prices })).catch(() => {})
    })

    await this.context.addInitScript(({ first, chain0 }) => {
      let account = first
      let chain = chain0
      const listeners: Record<string, Array<(...x: unknown[]) => void>> = {}
      const emit = (ev: string, v: unknown) => { for (const l of listeners[ev] ?? []) l(v) }
      const provider = {
        isMetaMask: true,
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [account]
          if (method === 'eth_chainId') return chain
          if (method === 'net_version') return String(parseInt(chain, 16))
          if (method === 'wallet_switchEthereumChain') {
            chain = (params?.[0] as { chainId: string }).chainId
            emit('chainChanged', chain)
            return null
          }
          if (method === 'wallet_getPermissions' || method === 'wallet_requestPermissions') return [{ parentCapability: 'eth_accounts' }]
          return null
        },
        on: (ev: string, l: (...x: unknown[]) => void) => void (listeners[ev] ??= []).push(l),
        removeListener: (ev: string, l: (...x: unknown[]) => void) => void (listeners[ev] = (listeners[ev] ?? []).filter((y) => y !== l)),
      }
      const w = window as unknown as { __rigChain: (c: string) => void; ethereum: unknown }
      w.__rigChain = (c) => { chain = c; emit('chainChanged', c) }
      const info = { uuid: '00000000-0000-4000-8000-0000000000dc', name: 'MetaMask', icon: 'data:image/svg+xml;base64,PHN2Zy8+', rdns: 'io.metamask' }
      const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }))
      window.addEventListener('eip6963:requestProvider', announce)
      announce()
      w.ethereum = provider
      try {
        localStorage.setItem('wagmi.recentConnectorId', '"io.metamask"')
        localStorage.setItem('wagmi.io.metamask.connected', 'true')
      } catch {}
    }, { first: WALLET, chain0: HEX[ETHEREUM] })
  }

  /** From now both routes answer 429 for `seconds` (the reset time is when they stop). */
  refuseFor(seconds: number) {
    this.refusedUntil = Date.now() + seconds * 1000
  }

  /** A new tab on the Portfolio page (the visitor's clock starts with its first tab). */
  async openTab(): Promise<Page> {
    const page = await this.context.newPage()
    page.on('pageerror', (e) => void this.pageErrors.push(String(e).slice(0, 200)))
    this.pages.push(page)
    this.t0 ||= Date.now()
    if (this.o.ui === 'v2') {
      await page.goto(`${urlOf('v2')}/portfolio`, { waitUntil: 'load' })
    } else {
      await page.goto(`${urlOf('v1')}/`, { waitUntil: 'load' })
      await launchApp(page)
      await page.getByRole('button', { name: /^Portfolio$/ }).first().click({ timeout: 15_000 })
    }
    await settle(page, 3_000)
    return page
  }

  /** The wallet changes chain (what the wallet's own chain menu does). */
  async switchTo(page: Page, chainId: number, wait = 4_000) {
    await page.evaluate((hex) => (window as unknown as { __rigChain: (x: string) => void }).__rigChain(hex), HEX[chainId])
    await settle(page, wait)
  }

  /** The button that asks again: "Try again" when the page shows a failure, else the header's refresh. */
  async askAgain(page: Page) {
    const retry = page.getByRole('button', { name: /try again/i }).first()
    if (await retry.isVisible().catch(() => false)) return retry.click({ timeout: 5_000 })
    return page.getByRole('button', { name: /refresh portfolio/i }).first().click({ timeout: 5_000 })
  }

  /** What the visitor reads now: is there a failure line, what does it say, how many values read "n/a", and the total. */
  async look(page: Page, label: string): Promise<Snapshot> {
    const text = await page.locator('body').innerText()
    const failure = /(Failed to load portfolio\.|Too many requests[^\n]*)/.exec(text)
    const total = /Total value\s*\n+\s*([^\n]+)/i.exec(text)
    const snap: Snapshot = {
      at: Date.now() - this.t0,
      label,
      failed: failure !== null,
      message: failure?.[1] ?? '',
      n_a: (text.match(/\bn\/a\b/gi) ?? []).length,
      total: total?.[1].trim() ?? '',
    }
    this.snapshots.push(snap)
    return snap
  }

  /** Wait until `ms` after the first tab opened. */
  async until(ms: number) {
    const left = this.t0 + ms - Date.now()
    if (left > 0) await settle(this.pages[0], left)
  }

  count(route: 'tokens' | 'prices', from = 0, to = Infinity) {
    return this.calls.filter((c) => c.route === route && c.t - this.t0 >= from && c.t - this.t0 < to)
  }
  /** The busiest 60 s of the session, counting what the page SENT (refused or not). */
  busiest(route: 'tokens' | 'prices'): number {
    const ts = this.calls.filter((c) => c.route === route).map((c) => c.t)
    return ts.reduce((best, t) => Math.max(best, ts.filter((x) => x >= t && x < t + 60_000).length), 0)
  }
  close() {
    return this.capture.close(this.context)
  }
}
