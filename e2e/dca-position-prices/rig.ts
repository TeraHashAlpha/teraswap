/**
 * [fix/dca-position-prices-one-read] Fixtures and one "client" (a browser context: one visitor, one rate-limit bucket) for the DCA
 * Positions rig. Not a spec. Orders, fills and prices are generated from the repo's own token catalogs, so every position can have its
 * own output token (the worst case for the price route). Fills answer one by one over about a second, as separate requests do.
 */
import type { Browser, BrowserContext, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Capture, launchApp, settle } from '../third-party-hosts/rig'
import { cowFlowOverride } from '../third-party-hosts/cow-flow'
import { urlOf, type Tree, type Ui } from './playwright.config'

const ROOT = resolve(__dirname, '../..')

/** The route's own numbers, read from its source: the replayed limit is never a guess. */
export const ROUTE = (() => {
  const src = readFileSync(resolve(ROOT, 'src/app/api/portfolio/prices/route.ts'), 'utf8')
  const limit = /PORTFOLIO_PRICES_RATE_LIMIT = \{ limit: (\d+), windowMs: ([\d_]+) \}/.exec(src)
  const cap = /const MAX_TOKENS_PER_REQUEST = (\d+)/.exec(src)
  if (!limit || !cap) throw new Error('limit or cap not found in src/app/api/portfolio/prices/route.ts')
  return { limit: Number(limit[1]), windowMs: Number(limit[2].replace(/_/g, '')), cap: Number(cap[1]) }
})()

export const BASE = 8453
export const ARBITRUM = 42161
export const ETHEREUM = 1
export const WALLETS = { A: `0x${'a1'.repeat(20)}`, B: `0x${'b2'.repeat(20)}` } as const

interface CatalogToken { address: string; symbol: string; decimals: number; category: string }
const CATALOG = new Map<number, CatalogToken[]>(
  [ETHEREUM, BASE, ARBITRUM].map((c) => {
    const file = JSON.parse(readFileSync(resolve(ROOT, `src/config/generated/token-catalog.${c}.json`), 'utf8')) as { tokens: CatalogToken[] }
    return [c, file.tokens.filter((t) => t.category !== 'Native')]
  }),
)
const usdc = (chainId: number) => {
  const t = CATALOG.get(chainId)!.find((x) => x.symbol === 'USDC')
  if (!t) throw new Error(`no USDC in the catalog of ${chainId}`)
  return t
}
/** A token deployed at the SAME address on Base and Arbitrum: priced differently per chain below, so a chain mix-up is visible. */
export const TWIN = (() => {
  const arb = new Set(CATALOG.get(ARBITRUM)!.map((t) => t.address.toLowerCase()))
  const t = CATALOG.get(BASE)!.find((x) => arb.has(x.address.toLowerCase()) && x.symbol !== 'USDC')
  if (!t) throw new Error('no token shares its address on Base and Arbitrum')
  return t
})()

export interface Position { id: string; chainId: number; tokenIn: CatalogToken; tokenOut: CatalogToken; priced: boolean; wallet: string }

/** `n` positions over `chains`, each with its own output token (USDC in), or its own pair when `ownInput` (2n distinct tokens). */
export function positions(n: number, chains: number[], wallet: string, { ownInput = false } = {}): Position[] {
  const pools = new Map(chains.map((c) => {
    const rest = CATALOG.get(c)!.filter((t) => t.symbol !== 'USDC' && t.address.toLowerCase() !== TWIN.address.toLowerCase())
    return [c, c === BASE || c === ARBITRUM ? [TWIN, ...rest] : rest] as const
  }))
  const next = new Map(chains.map((c) => [c, 0]))
  const take = (c: number) => {
    const k = next.get(c)!
    next.set(c, k + 1)
    return pools.get(c)![k]
  }
  return Array.from({ length: n }, (_, i) => {
    const chainId = chains[i % chains.length]
    const tokenIn = ownInput ? take(chainId) : usdc(chainId)
    // every 9th output token has no price: the card's empty state stays in every comparison
    return { id: `p${wallet.slice(2, 4)}-${i}`, chainId, tokenIn, tokenOut: take(chainId), priced: i % 9 !== 8, wallet }
  })
}

/** A price per chain AND address: stable across runs, different on every chain. */
function priceOf(chainId: number, address: string): number {
  let h = chainId % 9973
  for (const ch of address.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) % 1_000_003
  return 0.25 + h / 137
}

const DAY = 86_400_000
const START = Date.now() - 3 * DAY
const amountIn = (p: Position) => 100n * 10n ** BigInt(p.tokenIn.decimals)

function orderRow(p: Position, i: number) {
  const expiry = Math.floor((START + 30 * DAY) / 1000)
  const zero = `0x${'0'.repeat(40)}`
  return {
    id: p.id, wallet: p.wallet, order_hash: `0x${(i + 1).toString(16).padStart(64, p.wallet[2])}`, order_type: 'dca', status: 'active', chain_id: p.chainId,
    token_in: p.tokenIn.address, token_out: p.tokenOut.address, token_in_symbol: p.tokenIn.symbol, token_out_symbol: p.tokenOut.symbol,
    token_in_decimals: p.tokenIn.decimals, token_out_decimals: p.tokenOut.decimals, floor_tier: null, amount_in: (10n * amountIn(p)).toString(), min_amount_out: '1',
    target_price: '0', price_feed: zero, expiry: String(expiry), nonce: i, router: zero, dca_interval: 86_400, dca_total: 10, dca_executed: 2, signature: null,
    order_data: {
      owner: p.wallet, tokenIn: p.tokenIn.address, tokenOut: p.tokenOut.address, amountIn: (10n * amountIn(p)).toString(), minAmountOut: '1', orderType: 2, condition: 0,
      targetPrice: '0', priceFeed: zero, expiry: String(expiry), nonce: String(i), router: zero, routerDataHash: `0x${'0'.repeat(64)}`, dcaInterval: '86400', dcaTotal: '10',
    },
    tx_hash: null, amount_out: null, error: null, created_at: new Date(START).toISOString(), executed_at: null,
  }
}

function fillRows(p: Position, i: number) {
  return [1, 2].map((n) => ({
    id: `${p.id}-f${n}`, execution_number: n, tx_hash: `0x${(i * 8 + n).toString(16).padStart(64, '0')}`, status: 'confirmed',
    amount_in: amountIn(p).toString(),
    amount_out: ((BigInt(7 + i + n) * 10n ** BigInt(p.tokenOut.decimals)) / 13n).toString(),
    created_at: new Date(START + n * DAY).toISOString(),
  }))
}

export interface PriceCall { t: number; status: number; chainId: string; tokens: number; list: string[] }
export interface ClientOptions { tree: Tree; ui: Ui; byWallet: Record<string, Position[]>; limited?: boolean }

/** One visitor: a context (its tabs share one rate-limit bucket), a wallet stub, and the recorder of every price request. */
export class Client {
  readonly calls: PriceCall[] = []
  readonly pages: Page[] = []
  readonly pageErrors: string[] = []
  t0 = 0
  /** What the price route does: 'ok' (the replayed limit may still refuse) or a fixed error status. */
  route: 'ok' | 429 | 500 = 'ok'

  private constructor(readonly o: ClientOptions, readonly context: BrowserContext, private readonly capture: Capture) {}

  static async open(browser: Browser, o: ClientOptions): Promise<Client> {
    const origin = urlOf(o.tree, o.ui)
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, serviceWorkers: 'block' })
    const capture = new Capture(origin)
    capture.apiOverride = cowFlowOverride
    await capture.install(context)
    const client = new Client(o, context, capture)
    await client.install(origin)
    return client
  }

  private async install(origin: string) {
    const all = Object.values(this.o.byWallet).flat()
    const index = new Map(all.map((p, i) => [p.id, i]))
    const unpriced = new Set(all.filter((p) => !p.priced).map((p) => `${p.chainId}:${p.tokenOut.address.toLowerCase()}`))
    const json = (status: number, body: unknown) => ({ status, contentType: 'application/json', body: JSON.stringify(body) })
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
    // Registered after the capture's catch-all, so these run first. A fulfil after the context closed is let go.
    await this.context.route((u) => u.origin === origin && /^\/api\/(token-logo|proxy\/logo)/.test(u.pathname), (r) =>
      r.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' }).catch(() => {}))
    await this.context.route((u) => u.origin === origin && u.pathname === '/api/orders', (r) => {
      const wallet = (new URL(r.request().url()).searchParams.get('wallet') ?? '').toLowerCase()
      return r.fulfill(json(200, { orders: (this.o.byWallet[wallet] ?? []).map((p) => orderRow(p, index.get(p.id)!)) })).catch(() => {})
    })
    await this.context.route((u) => u.origin === origin && /^\/api\/orders\/[^/]+\/executions$/.test(u.pathname), async (r) => {
      const i = index.get(new URL(r.request().url()).pathname.split('/')[3])!
      await sleep(60 + ((i * 53) % 900)) // each card's fills land on their own
      return r.fulfill(json(200, { executions: fillRows(all[i], i), order: null })).catch(() => {})
    })
    await this.context.route((u) => u.origin === origin && u.pathname === '/api/portfolio/prices', async (r) => {
      const q = new URL(r.request().url()).searchParams
      const list = (q.get('tokens') ?? '').split(',').filter(Boolean)
      const chainId = q.get('chainId') ?? ''
      const now = Date.now()
      const inWindow = this.calls.filter((c) => now - c.t < ROUTE.windowMs).length
      const status = this.route !== 'ok' ? this.route : this.o.limited !== false && inWindow >= ROUTE.limit ? 429 : list.length > ROUTE.cap ? 400 : 200
      this.calls.push({ t: now, status, chainId, tokens: list.length, list })
      await sleep(150)
      if (status !== 200) return r.fulfill(json(status, { error: 'refused by the rig' })).catch(() => {})
      const prices: Record<string, number> = {}
      for (const a of list) if (!unpriced.has(`${chainId}:${a.toLowerCase()}`)) prices[a.toLowerCase()] = priceOf(Number(chainId), a)
      return r.fulfill(json(200, { prices })).catch(() => {})
    })
    await this.context.addInitScript(({ first, signature }) => {
      let account = first
      let chain = '0x2105'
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
          return method === 'eth_signTypedData_v4' ? signature : null
        },
        on: (ev: string, l: (...x: unknown[]) => void) => void (listeners[ev] ??= []).push(l),
        removeListener: (ev: string, l: (...x: unknown[]) => void) => void (listeners[ev] = (listeners[ev] ?? []).filter((y) => y !== l)),
      }
      const w = window as unknown as { __rigAccount: (a: string) => void; __rigChain: (c: string) => void; ethereum: unknown }
      w.__rigAccount = (a) => { account = a; emit('accountsChanged', [a]) }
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
    }, { first: WALLETS.A, signature: `0x${'ab'.repeat(64)}1b` })
  }

  /** Open one more tab on the Positions list. The client's clock starts with its first tab. */
  async openTab(): Promise<Page> {
    const page = await this.context.newPage()
    page.on('pageerror', (e) => void this.pageErrors.push(String(e).slice(0, 200)))
    this.pages.push(page)
    this.t0 ||= Date.now()
    await page.goto(`${urlOf(this.o.tree, this.o.ui)}${this.o.ui === 'v2' ? '/dca' : '/'}`, { waitUntil: 'load' })
    if (this.o.ui === 'v1') {
      await launchApp(page)
      await page.getByRole('button', { name: /^DCA$/ }).first().click({ timeout: 15_000 })
    }
    await this.showPositions(page)
    return page
  }

  async showPositions(page: Page) {
    const name = /^Positions/
    await (this.o.ui === 'v2' ? page.getByRole('tab', { name }) : page.getByRole('button', { name })).first().click({ timeout: 30_000 })
  }
  async showCreate(page: Page) {
    await (this.o.ui === 'v2' ? page.getByRole('tab', { name: 'New DCA' }) : page.getByRole('button', { name: 'New DCA' })).first().click({ timeout: 15_000 })
  }

  /** The "Position summary" block of every card, in list order, as the visitor reads it. */
  summaries(page: Page): Promise<string[]> {
    return page.evaluate((ui) => {
      const blocks = ui === 'v2'
        ? [...document.querySelectorAll('[data-testid="position-summary"]')]
        : [...document.querySelectorAll('p')].filter((p) => p.textContent === 'Position summary').map((p) => p.parentElement!)
      return blocks.map((b) => (b as HTMLElement).innerText.replace(/\s+/g, ' ').trim())
    }, this.o.ui)
  }

  /** The summaries once all `n` cards show one and nothing changed for two seconds. */
  async settled(page: Page, n: number): Promise<string[]> {
    const until = Date.now() + 60_000
    let last = ''
    let since = Date.now()
    for (;;) {
      const now = await this.summaries(page)
      const key = JSON.stringify(now)
      if (key !== last) {
        last = key
        since = Date.now()
      }
      if (now.length === n && Date.now() - since >= 2_000) return now
      if (Date.now() > until) throw new Error(`${this.o.tree} ${this.o.ui}: ${now.length} of ${n} summaries after 60 s`)
      await settle(page, 200)
    }
  }

  /** Requests sent in [from, to) ms after the first tab opened. */
  sent(from: number, to: number): PriceCall[] {
    return this.calls.filter((c) => c.t - this.t0 >= from && c.t - this.t0 < to)
  }
  /** The busiest 60 s of the whole session. */
  busiestMinute(): number {
    const ts = this.calls.map((c) => c.t)
    return ts.reduce((best, t) => Math.max(best, ts.filter((x) => x >= t && x < t + 60_000).length), 0)
  }
  async waitUntil(ms: number) {
    const left = this.t0 + ms - Date.now()
    if (left > 0) await settle(this.pages[0], left)
  }
  close() {
    return this.capture.close(this.context)
  }
}

export const withValue = (summaries: string[]) => summaries.filter((s) => /P&L vs spot/i.test(s)).length
