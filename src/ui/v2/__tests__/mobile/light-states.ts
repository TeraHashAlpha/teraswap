/**
 * [light mode, phase 1] Every screen state the light theme is checked in, as steps a browser can run against `next start` with the network
 * and the wallet mocked (rig.ts). One list, three uses: the contrast gate (light-contrast.pw.ts), the screenshots it writes, and the
 * dark before/after comparison of goal 190 (docs/feedback/feat-ui-v2-light-mode-phase-1.md). Nothing here knows about a theme, so the
 * same steps run on a build that has none.
 */
import { expect, type Page, type Route } from '@playwright/test'
import { encodeFunctionData, parseAbi } from 'viem'
import {
  VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA,
  VELORA_V62_MAINNET_TO,
  VELORA_V62_MAINNET_USER,
} from '../../../../lib/__fixtures__/velora-augustus-v62-exact-in-mainnet'
import { getSourceRouters } from '../../../../lib/chains/source-routers'
import { splitSubAmounts } from '../../../../lib/split-routing-types'
import { installNetwork, installWallet, WALLET, type Scenario } from './rig'

export interface LightState {
  id: string
  /** The pack's mockup this state is compared with (`mockups/NN-*`). */
  mockup: string
  /** 1: the screens this phase restyles. 2: pages that only get the palette, the photo and the shell. */
  phase: 1 | 2
  run: (page: Page, origin: string) => Promise<void>
}

const CONNECTED: Scenario = { chainId: 1, connected: true }
const DISCONNECTED: Scenario = { chainId: 1, connected: false }
const RICH: Scenario = { chainId: 1, connected: true, balanceWei: 10_000_000_000_000_000_000n, allowance: 2n ** 200n }

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

/** The same start for every state: intro already seen, the notification banner asking, the mocks, the page loaded. */
export async function openState(page: Page, origin: string, path: string, s: Scenario) {
  await page.context().addInitScript(() => {
    try {
      sessionStorage.setItem('ts_v2_intro_seen', '1')
    } catch {}
    if ('Notification' in window) Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'default' })
  })
  await installWallet(page.context(), s)
  await installNetwork(page, origin, s)
  // The history fixture dates its rows from the clock of this process; dated from the page's own clock, two runs read the same.
  const now = await page.evaluate(() => Date.now())
  await page.route(/\/api\/history/, (route) => json(route, historyAt(now)))
  await page.goto(new URL(path, origin).href, { waitUntil: 'load' })
  await page.waitForLoadState('networkidle').catch(() => {})
}

const historyAt = (now: number) => ({
  swaps: Array.from({ length: 6 }, (_, i) => ({ kind: i === 2 ? 'dca_fill' : 'swap', id: `h${i}`, tx_hash: `0x${(i + 1).toString(16).repeat(64).slice(0, 64)}`, source: i === 2 ? 'teraswap_order_engine' : 'velora', token_in_symbol: 'ETH', token_out_symbol: 'USDC', amount_in: '700000000000000', amount_out: '1718300', amount_in_usd: 1.72, status: 'confirmed', created_at: new Date(now - (i + 1) * 3_600_000).toISOString(), chain_id: [1, 8453, 42161][i % 3] })),
  total: 62,
})

const amount = (page: Page) => page.locator('input[inputmode="decimal"]').first()

/** A quote whose best source and figures are chosen here, answered for whatever pair and amount the page asks. */
async function stubQuote(page: Page, sources: Array<[string, number]>) {
  await page.route(/\/api\/quote\?/, (route) => {
    const u = new URL(route.request().url()).searchParams
    const all = sources.map(([source, toAmount]) => ({ source, toAmount: String(Math.round(toAmount)), estimatedGas: 210_000, gasUsd: 0.03, routes: [] }))
    return json(route, { best: all[0], all, fetchedAt: Date.now(), tokenIn: u.get('src'), tokenOut: u.get('dst'), chainId: Number(u.get('chainId') ?? 1), decimalsIn: Number(u.get('srcDecimals')), decimalsOut: Number(u.get('dstDecimals')), amountIn: u.get('amount') })
  })
}

async function stubTier(page: Page, tier: 'unpriced' | 'single-source') {
  const leg = { tier, sources: tier === 'single-source' ? ['defillama'] : [] }
  await page.route(/swap-price-tier/, (route) => json(route, { tier, legs: { in: leg, out: leg } }))
  await page.reload({ waitUntil: 'load' })
  await page.waitForLoadState('networkidle').catch(() => {})
}

/** The repo's captured Velora calldata (FeeCollector-routed), its stand-in recipient swapped for the rig's wallet. */
const veloraCalldata = () => VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA.split(VELORA_V62_MAINNET_USER.slice(2).toLowerCase()).join(WALLET.slice(2).toLowerCase()) as `0x${string}`

const SWAP_ROUTER = parseAbi(['struct P { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }', 'function exactInputSingle(P params)'])
const uniswapCalldata = (amountIn: bigint) =>
  encodeFunctionData({ abi: SWAP_ROUTER, functionName: 'exactInputSingle', args: [{ tokenIn: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', tokenOut: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', fee: 500, recipient: WALLET, amountIn, amountOutMinimum: 1n, sqrtPriceLimitX96: 0n }] })

async function stubVeloraSwap(page: Page) {
  const data = veloraCalldata()
  await page.route('**/api/swap', (route) => json(route, { source: 'velora', toAmount: '2487684', estimatedGas: 210_000, gasUsd: 0.03, routes: ['Dexalot'], tx: { to: VELORA_V62_MAINNET_TO, data, value: '1000000000000000' } }))
}

async function quoted(page: Page, origin: string, s: Scenario = CONNECTED, value = '0.001') {
  await openState(page, origin, '/swap', s)
  await amount(page).fill(value)
  await expect(page.locator('[data-receive]')).toContainText(/\d/)
  await expect(page.getByRole('button', { name: /Compare/ })).toBeVisible()
}

async function compare(page: Page, origin: string, open: boolean) {
  await quoted(page, origin)
  const toggle = page.getByRole('button', { name: /Compare/ })
  if ((await toggle.getAttribute('aria-expanded')) !== String(open)) await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', String(open))
}

async function reachReview(page: Page, origin: string) {
  await openState(page, origin, '/swap', CONNECTED)
  await stubVeloraSwap(page)
  await amount(page).fill('0.001')
  await page.locator('[data-cta="review"]').first().click()
  await expect(page.getByTestId('review-confirm')).toBeVisible()
}

/** [goal 199] The best route (Velora) cannot build. `next` is what the other route's build answers, in USDC base units; null: it fails too. */
async function routeFails(page: Page, origin: string, next: string | null) {
  await openState(page, origin, '/swap', CONNECTED)
  await stubQuote(page, [['velora', 2_489_110], ['uniswapv3', 2_488_000]])
  await page.route('**/api/swap', (route) => {
    const body = route.request().postDataJSON() as { source: string; amount: string }
    if (body.source === 'velora' || next === null) return json(route, { error: `${body.source} tx 400` }, 502)
    return json(route, { source: 'uniswapv3', toAmount: next, estimatedGas: 210_000, gasUsd: 0.03, routes: [], tx: { to: getSourceRouters('uniswapv3', 1)[0], data: uniswapCalldata(BigInt(body.amount)), value: body.amount } })
  })
  await amount(page).fill('0.001')
  await page.locator('[data-cta="review"]').first().click()
  await page.getByTestId('review-confirm').click()
}

async function reachReadyToSign(page: Page, origin: string) {
  await reachReview(page, origin)
  await page.getByTestId('review-confirm').click()
  await expect(page.getByTestId('review-recipient')).toContainText('Your wallet')
}

/** Sell 3 ETH where two sources each move the price with size: two halves beat one order, so the split route is offered and picked. */
async function reachSplit(page: Page, origin: string) {
  await openState(page, origin, '/swap', RICH)
  const PER_ETH = 2489.11e6
  const out = (wei: bigint, total: bigint, factor: number) => (Number(wei) / 1e18) * PER_ETH * (1 - 0.006 * (Number(wei) / Number(total))) * factor
  await page.route(/\/api\/quote\?/, (route) => {
    const u = new URL(route.request().url()).searchParams
    const total = BigInt(u.get('amount')!)
    const list = (wei: bigint) => ([['velora', 1], ['uniswapv3', 0.9999]] as const).map(([source, f]) => ({ source, toAmount: String(Math.round(out(wei, total, f))), estimatedGas: 210_000, gasUsd: 0.03, routes: [] }))
    if (u.get('split') === '1') return json(route, { split: { status: 'ok', quotes: Object.fromEntries(splitSubAmounts(total).map((a) => [a, list(BigInt(a))])) } })
    const all = list(total)
    return json(route, { best: all[0], all, fetchedAt: Date.now(), tokenIn: u.get('src'), tokenOut: u.get('dst'), chainId: 1, decimalsIn: 18, decimalsOut: 6, amountIn: u.get('amount') })
  })
  await page.route('**/api/swap', (route) => {
    const body = route.request().postDataJSON() as { source: 'velora' | 'uniswapv3'; amount: string }
    const data = body.source === 'velora' ? veloraCalldata() : uniswapCalldata(BigInt(body.amount))
    const to = body.source === 'velora' ? VELORA_V62_MAINNET_TO : getSourceRouters('uniswapv3', 1)[0]
    return json(route, { source: body.source, toAmount: String(Math.round((Number(body.amount) / 1e18) * PER_ETH)), estimatedGas: 210_000, gasUsd: 0.03, routes: [], tx: { to, data, value: body.amount } })
  })
  await amount(page).fill('3')
  await expect(page.getByTestId('split-route')).toContainText('%', { timeout: 20_000 })
}

/** Sell USDC for ETH with CoW as the best source: confirming the review freezes the order and asks to see it. */
async function reachCowSheet(page: Page, origin: string) {
  await openState(page, origin, '/swap', RICH)
  await stubQuote(page, [['cowswap', 2_000_000_000_000_000], ['velora', 1_990_000_000_000_000]])
  await page.route('**/api/swap', (route) =>
    json(route, {
      source: 'cowswap',
      toAmount: '2000000000000000',
      estimatedGas: 0,
      gasUsd: 0,
      routes: [],
      cowOrderParams: { sellToken: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', buyToken: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', receiver: WALLET, sellAmount: '4990000', buyAmount: '1990000000000000', validTo: Math.floor(Date.now() / 1000) + 1200, appData: '{}', appDataHash: `0x${'ab'.repeat(32)}`, feeAmount: '10000', kind: 'sell', partiallyFillable: false, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20', signingScheme: 'eip712' },
    }),
  )
  await page.route('**/api/cow/orders', (route) => json(route, { orderUid: `0x${'cd'.repeat(56)}`, uid: `0x${'cd'.repeat(56)}` }))
  await page.route(/\/api\/cow\/order-status/, (route) => json(route, { status: 'open' }))
  await page.getByRole('button', { name: 'Swap sell and receive tokens' }).click()
  await amount(page).fill('5')
  await page.locator('[data-cta="review"]').first().click()
  await page.getByTestId('review-confirm').click()
  await expect(page.locator('[data-sheet="cow-review"], [data-sheet-root] [role="dialog"]').first()).toContainText(/sign/i)
  await expect(page.locator('[data-testid="review-confirm"]')).toHaveCount(0)
}

/** Buy a catalog token nothing has verified and no price feed covers: the amber mark by its address and the no-oracle notice. */
async function unverifiedToken(page: Page, origin: string, eth: string, notice: string) {
  await openState(page, origin, '/swap', RICH)
  await page.getByRole('button', { name: /^Receive token:/ }).click()
  await page.locator('[data-sheet="token"] input').first().fill('APW')
  await page.locator('[data-sheet="token"] [data-token-row]').filter({ hasText: 'APW' }).first().click()
  await amount(page).fill(eth)
  await expect(page.getByTestId(notice)).toBeVisible()
}

const page_ = (id: string, mockup: string, phase: 1 | 2, path: string, s: Scenario, heading?: RegExp): LightState => ({
  id,
  mockup,
  phase,
  run: async (page, origin) => {
    await openState(page, origin, path, s)
    if (heading) await expect(page.getByText(heading).first()).toBeVisible()
  },
})

export const LIGHT_STATES: LightState[] = [
  // ── Shell and Swap (mockups 02, 03) ──
  page_('swap-idle-disconnected', '02-swap-active', 1, '/swap', DISCONNECTED),
  page_('swap-idle-connected', '02-swap-active', 1, '/swap', CONNECTED, /Balance:/),
  {
    id: 'swap-quoting',
    mockup: '02-swap-active',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await page.route(/\/api\/quote\?/, () => new Promise(() => {}))
      await amount(page).fill('0.001')
      await expect(page.locator('[data-swap-card][data-quoting]')).toBeVisible()
    },
  },
  { id: 'swap-quoted', mockup: '02-swap-active', phase: 1, run: (page, origin) => quoted(page, origin) },
  { id: 'swap-compare-open', mockup: '02-swap-active', phase: 1, run: (page, origin) => compare(page, origin, true) },
  { id: 'swap-compare-closed', mockup: '02-swap-active', phase: 1, run: (page, origin) => compare(page, origin, false) },
  {
    id: 'swap-insufficient',
    mockup: '02-swap-active',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await amount(page).fill('1')
      await expect(page.locator('[data-cta="insufficient-balance"]')).toBeVisible()
    },
  },
  {
    id: 'swap-eur',
    mockup: '02-swap-active',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      const now = await page.evaluate(() => Date.now())
      await page.route(/\/api\/fiat\/eur-usd/, (route) => json(route, { rate: 1.0849, updatedAt: Math.floor(now / 1000), maxStaleness: 90_000 }))
      await page.reload({ waitUntil: 'load' })
      await page.waitForLoadState('networkidle').catch(() => {})
      await amount(page).fill('0.001')
      await expect(page.locator('[data-receive]')).toContainText(/\d/)
      await page.getByRole('button', { name: 'EUR' }).first().click()
    },
  },
  {
    id: 'swap-warning-unpriced',
    mockup: '02-swap-active',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await stubTier(page, 'unpriced')
      await amount(page).fill('0.001')
      await expect(page.getByTestId('price-tier-unpriced')).toBeVisible()
    },
  },
  {
    id: 'swap-warning-single-source',
    mockup: '02-swap-active',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await stubTier(page, 'single-source')
      await amount(page).fill('0.001')
      await expect(page.getByTestId('price-tier-single-source')).toBeVisible()
    },
  },
  {
    id: 'swap-error',
    mockup: '03-swap-execution-error',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await stubQuote(page, [['cowswap', 2_488_000], ['velora', 2_480_000]])
      await amount(page).fill('0.001')
      await page.locator('[data-cta="review"]').first().click()
      await page.getByTestId('review-confirm').click()
      await expect(page.getByText('Swap failed').first()).toBeVisible()
      await page.getByRole('button', { name: 'Cancel' }).click().catch(() => {})
      await expect(page.locator('[data-sheet-root]')).toHaveCount(0)
    },
  },
  // [goal 199] The chosen route fails: another one that pays less asks, one that pays the same is one line, none left says so.
  {
    id: 'swap-new-route-question',
    mockup: '04-review-modal',
    phase: 1,
    run: async (page, origin) => {
      await routeFails(page, origin, '2460000')
      await expect(page.getByTestId('new-route-body')).toContainText('less')
    },
  },
  {
    id: 'swap-new-route-line',
    mockup: '02-swap-active',
    phase: 1,
    run: async (page, origin) => {
      await routeFails(page, origin, '2487000')
      await expect(page.getByText(/Switched to/)).toBeVisible()
      await expect(page.locator('[data-sheet-root]')).toHaveCount(0)
    },
  },
  {
    id: 'swap-no-other-route',
    mockup: '04-review-modal',
    phase: 1,
    run: async (page, origin) => {
      await routeFails(page, origin, null)
      await expect(page.getByTestId('no-route-ok')).toBeVisible()
    },
  },
  { id: 'swap-warning-unvalidated-token', mockup: '02-swap-active', phase: 1, run: (page, origin) => unverifiedToken(page, origin, '1', 'gate-no-oracle-warn') },
  { id: 'swap-blocked-no-oracle', mockup: '02-swap-active', phase: 1, run: (page, origin) => unverifiedToken(page, origin, '6', 'gate-no-oracle-block') },
  {
    id: 'swap-split-offered',
    mockup: '02-swap-active',
    phase: 1,
    run: reachSplit,
  },

  // ── Review Transaction (mockups 04, 09) ──
  { id: 'review-collapsed', mockup: '04-review-modal', phase: 1, run: reachReadyToSign },
  {
    id: 'review-details',
    mockup: '04-review-modal',
    phase: 1,
    run: async (page, origin) => {
      await reachReadyToSign(page, origin)
      await page.getByRole('button', { name: 'Details' }).click()
      await page.getByRole('button', { name: /Raw calldata/ }).click()
    },
  },
  {
    id: 'review-unpriced-consent',
    mockup: '04-review-modal',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await stubTier(page, 'unpriced')
      await amount(page).fill('0.001')
      await expect(page.getByTestId('price-tier-unpriced')).toBeVisible()
      await page.locator('[data-cta="review"]').first().click()
      await expect(page.getByTestId('unpriced-consent')).toBeVisible()
    },
  },
  {
    id: 'review-warnings',
    mockup: '04-review-modal',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await stubTier(page, 'single-source')
      await stubVeloraSwap(page)
      await amount(page).fill('0.001')
      await page.locator('[data-cta="review"]').first().click()
      await page.getByTestId('review-confirm').click()
      await expect(page.getByTestId('review-recipient')).toContainText('Your wallet')
    },
  },
  {
    id: 'review-split',
    mockup: '04-review-modal',
    phase: 1,
    run: async (page, origin) => {
      await reachSplit(page, origin)
      await page.locator('.ts-swap-cta [data-cta]').click()
      await expect(page.getByTestId('split-confirm')).toBeVisible()
    },
  },
  { id: 'review-cow', mockup: '04-review-modal', phase: 1, run: reachCowSheet },

  // ── Overlays (mockup 10) ──
  {
    id: 'overlay-token-selector',
    mockup: '10-overlays',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await page.getByRole('button', { name: /^Sell token:/ }).click()
      await expect(page.locator('[data-sheet="token"] [data-token-row]').first()).toBeVisible()
    },
  },
  {
    id: 'overlay-connect-wallet',
    mockup: '10-overlays',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', DISCONNECTED)
      await page.getByRole('button', { name: /^Connect/ }).first().click()
      await expect(page.getByRole('dialog').first()).toBeVisible()
    },
  },
  {
    id: 'overlay-chain-menu',
    mockup: '10-overlays',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await page.getByRole('button', { name: /^Network:/ }).click()
      await expect(page.getByRole('listbox', { name: 'Networks' })).toBeVisible()
    },
  },
  {
    id: 'overlay-wallet-menu',
    mockup: '10-overlays',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await page.getByRole('button', { name: /0x/i }).first().click()
      await expect(page.getByRole('dialog', { name: 'Account' })).toBeVisible()
    },
  },
  {
    id: 'overlay-help',
    mockup: '10-overlays',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await page.getByRole('button', { name: 'Open help' }).click()
      await expect(page.locator('[data-sheet="help"]')).toBeVisible()
    },
  },
  {
    id: 'overlay-slippage',
    mockup: '10-overlays',
    phase: 1,
    run: async (page, origin) => {
      await openState(page, origin, '/swap', CONNECTED)
      await amount(page).fill('0.001')
      await page.locator('[data-edit-slippage]').first().click()
      await expect(page.locator('[data-sheet="slippage"]')).toBeVisible()
    },
  },

  // ── Phase 2 pages: palette, photo and shell only ──
  page_('landing', '01-landing-full', 2, '/', DISCONNECTED),
  page_('portfolio', '05-portfolio', 2, '/portfolio', CONNECTED, /USDC/),
  page_('dca', '06-dca', 2, '/dca', CONNECTED),
  // The live DCA form (Base). A build without the DCA addresses shows the gate here instead.
  page_('dca-base', '06-dca', 2, '/dca', { chainId: 8453, connected: true }),
  page_('limit', '12-limit-sltp-soon', 2, '/limit', CONNECTED),
  page_('sltp', '12-limit-sltp-soon', 2, '/sltp', CONNECTED),
  page_('orders', '07-orders-history', 2, '/orders', CONNECTED),
  page_('history', '07-orders-history', 2, '/history', CONNECTED),
  page_('analytics', '08-analytics', 2, '/analytics', CONNECTED),
  page_('docs', '11-docs', 2, '/docs', DISCONNECTED),
  page_('privacy', '11-docs', 2, '/privacy', DISCONNECTED),
  page_('terms', '11-docs', 2, '/terms', DISCONNECTED),
]
