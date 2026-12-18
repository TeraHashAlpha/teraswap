/**
 * [goal 175, owner 2026-12-16] Two desktop fits that only a real browser can see, against `next start` with the network and the wallet
 * mocked (rig.ts):
 *
 *   DCA page      header, tabs, card, summary column and footer in one window: no vertical scroll (Advanced settings closed)
 *   review sheet  CONFIRM & SIGN inside the sheet's visible area while Details is closed, in the state a person signs from: the
 *                 frozen calldata is on the sheet (recipient row) and the "1. Approve → 2. Swap" line is up
 *
 * [goal 181] The redesigned sheet: the same for a plain swap, one with the approve step line and one with a Deadline row (the
 * test above them is the swap through the FeeCollector); the unpriced-consent sheet may scroll (owner, 2026-12-16); on a phone
 * an ordinary swap ready to sign shows the button and the sheet scrolls inside itself.
 *
 * The DCA page is also measured with the notification banner showing: the shell's prompt must not cost the page its fit.
 *
 * [fix/ui-v2-sheets-above-floating-buttons] The four ordinary cases (priced pair with the FeeCollector calldata, plain, approve step, Deadline row)
 * also keep CONFIRM & SIGN at least 8 px inside the visible sheet on the desktop sizes. The phone case below only reports its margin.
 */
import { expect, test, type Page } from '@playwright/test'
import { encodeFunctionData, parseAbi } from 'viem'
import {
  VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA,
  VELORA_V62_MAINNET_TO,
  VELORA_V62_MAINNET_USER,
} from '../../../../lib/__fixtures__/velora-augustus-v62-exact-in-mainnet'
import { getSourceRouters } from '../../../../lib/chains/source-routers'
import { getCanonicalUsdc } from '../../../../lib/chains/tokens'
import { WETH_ADDRESS } from '../../../../lib/constants'
import { installNetwork, installWallet, WALLET, type Scenario } from './rig'

const ORIGIN = process.env.V2_BASE_URL ?? 'http://127.0.0.1:3917'
const SIZES = [
  { width: 1440, height: 800 },
  { width: 1864, height: 855 },
]

async function open(page: Page, path: string, s: Scenario) {
  await page.context().addInitScript(() => {
    try {
      sessionStorage.setItem('ts_v2_intro_seen', '1')
    } catch {}
  })
  await installWallet(page.context(), s)
  await installNetwork(page, ORIGIN, s)
  await page.goto(path, { waitUntil: 'load' })
  await page.waitForLoadState('networkidle').catch(() => {})
}

/** Where the sheet is scrolled to, and the button against the sheet's visible area. */
const sheetFit = (page: Page) =>
  page.evaluate(() => {
    const sheet = document.querySelector<HTMLElement>('[data-sheet="review"]')!
    const button = sheet.querySelector<HTMLElement>('[data-testid="review-confirm"]')!.getBoundingClientRect()
    const top = sheet.getBoundingClientRect().top + sheet.clientTop
    return { scrolled: sheet.scrollTop, buttonBottom: button.bottom, visibleBottom: Math.min(top + sheet.clientHeight, window.innerHeight) }
  })

/** Pixels between the button's bottom edge and the bottom of the sheet's visible area. */
const MARGIN = 8
const marginOf = (m: { buttonBottom: number; visibleBottom: number }) => m.visibleBottom - m.buttonBottom

/** The repo's captured Velora calldata (FeeCollector-routed), its stand-in recipient swapped for the rig's wallet. */
async function stubVeloraSwap(page: Page) {
  const data = VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA.split(VELORA_V62_MAINNET_USER.slice(2).toLowerCase()).join(WALLET.slice(2).toLowerCase())
  await page.route('**/api/swap', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ source: 'velora', toAmount: '2487684', estimatedGas: 210_000, gasUsd: 0.03, routes: ['Dexalot'], tx: { to: VELORA_V62_MAINNET_TO, data, value: '1000000000000000' } }),
    }),
  )
}

const stubQuote = (page: Page, best: Record<string, unknown>, second: Record<string, unknown>) =>
  page.route(/\/api\/quote/, (route) => {
    const u = new URL(route.request().url()).searchParams
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ best, all: [best, second], fetchedAt: Date.now(), tokenIn: u.get('src'), tokenOut: u.get('dst'), chainId: Number(u.get('chainId') ?? 1), decimalsIn: Number(u.get('srcDecimals')), decimalsOut: Number(u.get('dstDecimals')), amountIn: u.get('amount') }),
    })
  })

/** A Uniswap V3 multicall(deadline, [exactInputSingle]) from ETH to USDC: the decoded sheet carries a Deadline row. */
async function stubUniV3Deadline(page: Page) {
  const single = parseAbi(['function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256)'])
  const multi = parseAbi(['function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])'])
  const inner = encodeFunctionData({ abi: single, functionName: 'exactInputSingle', args: [{ tokenIn: WETH_ADDRESS, tokenOut: getCanonicalUsdc(1)!.address, fee: 500, recipient: WALLET as `0x${string}`, amountIn: 999_000_000_000_000n, amountOutMinimum: 2_480_000n, sqrtPriceLimitX96: 0n }] })
  const data = encodeFunctionData({ abi: multi, functionName: 'multicall', args: [BigInt(Math.floor(Date.now() / 1000) + 1200), [inner]] })
  const q = { source: 'uniswapv3', toAmount: '2487684', estimatedGas: 210_000, gasUsd: 0.03, routes: ['Uniswap V3'] }
  await stubQuote(page, q, { ...q, source: 'velora', toAmount: '2486008' })
  await page.route('**/api/swap', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...q, tx: { to: getSourceRouters('uniswapv3', 1)[0], data, value: '1000000000000000' } }) }),
  )
}

type Case = 'plain' | 'approve step' | 'Deadline row' | 'FeeCollector'
/** Opens the sheet in one of the fit states and waits for the thing that names it. */
async function reachSheet(page: Page, state: Case) {
  await open(page, '/swap', { chainId: 1, connected: true })
  if (state === 'Deadline row') await stubUniV3Deadline(page)
  if (state === 'FeeCollector') await stubVeloraSwap(page)
  if (state === 'approve step') {
    // 5 USDC to ETH at the rig's feed price: a token sell, so an approval comes first.
    const q = { source: 'velora', toAmount: '2008750000000000', estimatedGas: 210_000, gasUsd: 0.03, routes: ['Dexalot'] }
    await stubQuote(page, q, { ...q, source: 'kyberswap', toAmount: '2008000000000000' })
    await page.getByRole('button', { name: 'Swap sell and receive tokens' }).click()
  }
  await page.locator('input[inputmode="decimal"]').first().fill(state === 'approve step' ? '5' : '0.001')
  await page.locator('[data-cta="review"]').first().click()
  await expect(page.getByTestId('review-confirm')).toBeVisible()
  if (state === 'FeeCollector' || state === 'Deadline row') {
    await page.getByTestId('review-confirm').click()
    await expect(page.getByTestId('review-recipient')).toContainText('Your wallet')
  }
  if (state === 'approve step') await expect(page.getByTestId('approval-step')).toContainText('Exact approval only')
  if (state === 'FeeCollector') await expect(page.getByTestId('stepper')).toBeVisible()
  if (state === 'Deadline row') await expect(page.getByTestId('review-decoded')).toContainText('Deadline')
  await expect(page.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'false')
}

/** The whole document against the window: what "no vertical scroll" means. */
const pageFit = (page: Page) => page.evaluate(() => ({ document: document.documentElement.scrollHeight, window: window.innerHeight }))

/** The banner asks for notifications only while the browser's answer is still `default`; headless Chromium has to be told it is. */
const notificationsUnanswered = (page: Page) =>
  page.context().addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'default' })
  })

/** Which of the header's controls the banner covers: none, wherever the frame seats it. */
const coveredByBanner = (page: Page) =>
  page.evaluate(() => {
    const banner = document.querySelector('[role="region"][aria-label="Notice"]')!.getBoundingClientRect()
    return Array.from(document.querySelectorAll('header a, header button'))
      .filter((el) => {
        const b = el.getBoundingClientRect()
        return b.left < banner.right && b.right > banner.left && b.top < banner.bottom && b.bottom > banner.top
      })
      .map((el) => el.textContent)
  })

for (const size of SIZES) {
  const at = `${size.width}x${size.height}`

  for (const connected of [true, false])
  for (const banner of [false, true]) {
    const state = `${connected ? 'connected' : 'not connected'}${banner ? ', notification banner showing' : ''}`
    test(`DCA ${at}, ${state}: the whole page with its footer, no vertical scroll`, async ({ page }) => {
      await page.setViewportSize(size)
      if (banner) await notificationsUnanswered(page)
      // DCA runs on Base; with no wallet the chain is the header's pick.
      await open(page, '/dca', { chainId: 8453, connected })
      if (!connected) {
        await page.getByRole('button', { name: /^Network:/ }).click()
        await page.getByRole('option', { name: /^Base/ }).click()
      }
      await expect(page.getByRole('heading', { name: 'Dollar Cost Averaging' })).toBeVisible()
      await expect(page.locator('[data-ts-footer]')).toBeVisible()
      await expect(page.getByRole('button', { name: /Advanced settings/ })).toHaveAttribute('aria-expanded', 'false')
      const notice = page.getByRole('region', { name: 'Notice' })
      if (banner) {
        // Positive control: the fit below is measured with the whole banner on screen, its words and both its actions.
        await expect(notice).toContainText('Enable notifications to know when your orders fill, even in background.')
        await expect(notice.getByRole('button', { name: 'Enable' })).toBeInViewport({ ratio: 1 })
        await expect(notice.getByRole('button', { name: 'Not now' })).toBeInViewport({ ratio: 1 })
      }
      await expect.poll(async () => (await pageFit(page)).document, { message: 'empty form' }).toBeLessThanOrEqual(size.height)

      await page.locator('input[inputmode="decimal"]').first().fill('0.6')
      await expect(page.getByTestId('dca-sum-per-buy')).toContainText('0.06')
      await expect(page.getByTestId('dca-sum-protection')).toBeVisible()
      await expect.poll(async () => (await pageFit(page)).document, { message: 'amount typed' }).toBeLessThanOrEqual(size.height)
      if (banner) {
        expect(await coveredByBanner(page)).toEqual([])
        await notice.getByRole('button', { name: 'Not now' }).click()
        await expect(notice).toHaveCount(0)
      }
    })
  }

  for (const tier of [null, 'unpriced'] as const) {
  const pair = tier ? 'unpriced pair, consent on the sheet' : 'priced pair'
  test(`review sheet ${at}, ${pair}: CONFIRM & SIGN is visible without scrolling while Details is closed`, async ({ page }) => {
    await page.setViewportSize(size)
    await open(page, '/swap', { chainId: 1, connected: true })
    if (tier) {
      // The pair's tier is asked for on load: stub it, then load again.
      const leg = { tier, sources: [] }
      await page.route(/swap-price-tier/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tier, legs: { in: leg, out: leg } }) }))
      await page.reload({ waitUntil: 'load' })
      await page.waitForLoadState('networkidle').catch(() => {})
    }
    // The repo's captured Velora calldata, its stand-in recipient swapped for the rig's wallet.
    const data = VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA.split(VELORA_V62_MAINNET_USER.slice(2).toLowerCase()).join(WALLET.slice(2).toLowerCase())
    await page.route('**/api/swap', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ source: 'velora', toAmount: '2487684', estimatedGas: 210_000, gasUsd: 0.03, routes: ['Dexalot'], tx: { to: VELORA_V62_MAINNET_TO, data, value: '1000000000000000' } }),
      }),
    )
    await page.locator('input[inputmode="decimal"]').first().fill('0.001')
    await page.locator('[data-cta="review"]').first().click()
    const confirm = page.getByTestId('review-confirm')
    // [goal 181] The button cannot be pressed before the box is ticked: why this sheet is allowed to scroll.
    if (tier) await expect(confirm).toBeDisabled()
    if (tier) await page.getByTestId('unpriced-consent-checkbox').check()
    await confirm.click()
    // Positive control: this is the full sheet (calldata frozen, step line up), not the short one it opens as.
    await expect(page.getByTestId('review-recipient')).toContainText('Your wallet')
    await expect(page.getByTestId('stepper')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'false')

    const fit = () => sheetFit(page)
    await page.locator('[data-sheet="review"]').evaluate((el) => (el.scrollTop = 0))
    const closed = await fit()
    expect(closed.scrolled).toBe(0)
    if (tier) {
      // [goal 181] CHANGED EXPECTATION, OWNER 2026-12-16: THE UNPRICED-CONSENT SHEET MAY SCROLL. WAS: THE BUTTON INSIDE THE VISIBLE
      // AREA WITHOUT SCROLLING. NOW: REACHED BY SCROLLING THE SHEET, NOT CUT OFF THERE. THE PRICED SHEET KEEPS THE OLD ASSERTION.
      await page.locator('[data-sheet="review"]').evaluate((el) => (el.scrollTop = el.scrollHeight))
      const end = await fit()
      expect(end.buttonBottom).toBeLessThanOrEqual(end.visibleBottom)
    } else {
      expect(closed.buttonBottom).toBeLessThanOrEqual(closed.visibleBottom)
      expect(marginOf(closed), 'priced pair: px between CONFIRM & SIGN and the sheet bottom').toBeGreaterThanOrEqual(MARGIN)
    }

    // Open, the sheet stays inside the window and scrolls to everything, the button included.
    await page.getByRole('button', { name: 'Details' }).click()
    await expect(page.getByTestId('review-selector')).toBeAttached()
    await page.getByRole('button', { name: /Raw calldata/ }).click()
    const sheet = page.locator('[data-sheet="review"]')
    await sheet.evaluate((el) => (el.scrollTop = el.scrollHeight))
    const unfolded = await fit()
    expect(unfolded.scrolled).toBeGreaterThan(0)
    expect(unfolded.buttonBottom).toBeLessThanOrEqual(unfolded.visibleBottom)
    expect((await sheet.boundingBox())!.y + (await sheet.boundingBox())!.height).toBeLessThanOrEqual(size.height)
  })
  }
}

for (const size of SIZES) {
  const at = `${size.width}x${size.height}`
  for (const state of ['plain', 'approve step', 'Deadline row'] as const) {
    test(`review sheet ${at}, ${state}: CONFIRM & SIGN is visible without scrolling while Details is closed`, async ({ page }) => {
      await page.setViewportSize(size)
      await reachSheet(page, state)
      const closed = await sheetFit(page)
      expect(closed.scrolled).toBe(0)
      expect(closed.buttonBottom).toBeLessThanOrEqual(closed.visibleBottom)
      expect(marginOf(closed), `${state}: px between CONFIRM & SIGN and the sheet bottom`).toBeGreaterThanOrEqual(MARGIN)
      if (state !== 'approve step') return
      // The "1. Approve → 2. Swap" line is up only while the approval is in flight, on top of the note: the taller of the two.
      await page.getByTestId('review-confirm').click()
      await expect(page.getByTestId('stepper')).toBeVisible()
      const approving = await sheetFit(page)
      expect(approving.scrolled).toBe(0)
      expect(approving.buttonBottom).toBeLessThanOrEqual(approving.visibleBottom)
      expect(marginOf(approving), 'approve step in flight: px between CONFIRM & SIGN and the sheet bottom').toBeGreaterThanOrEqual(MARGIN)
    })
  }
}

test('review sheet 390x844, ready to sign: the button shows, the sheet scrolls inside itself and the page behind does not', async ({ page }) => {
  const size = { width: 390, height: 844 }
  await page.setViewportSize(size)
  await reachSheet(page, 'FeeCollector')
  const sheet = page.locator('[data-sheet="review"]')
  await sheet.evaluate((el) => (el.scrollTop = 0))
  const closed = await sheetFit(page)
  expect(closed.buttonBottom).toBeLessThanOrEqual(closed.visibleBottom)

  // Nothing on the sheet is set smaller than 12 px.
  const small = await sheet.evaluate((el) =>
    Array.from(el.querySelectorAll<HTMLElement>('*'))
      .filter((e) => Array.from(e.childNodes).some((n) => n.nodeType === 3 && n.textContent!.trim()) && parseFloat(getComputedStyle(e).fontSize) < 12)
      .map((e) => e.textContent!.trim()),
  )
  expect(small).toEqual([])

  await page.getByRole('button', { name: 'Details' }).click()
  await page.getByRole('button', { name: /Raw calldata/ }).click()
  const box = (await sheet.boundingBox())!
  expect(box.height).toBeLessThanOrEqual(size.height * 0.9 + 1)
  const before = await page.evaluate(() => window.scrollY)
  // Wheel past the end of the sheet: it scrolls, and the rest does not pass to the page.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 600)
  await expect.poll(async () => sheet.evaluate((el) => Math.ceil(el.scrollTop + el.clientHeight) >= el.scrollHeight)).toBe(true)
  await page.mouse.wheel(0, 600)
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))))
  expect((await sheetFit(page)).scrolled).toBeGreaterThan(0)
  expect(await page.evaluate(() => window.scrollY)).toBe(before)
})
