/**
 * [goal 175, owner 2026-12-16] Two desktop fits that only a real browser can see, against `next start` with the network and the wallet
 * mocked (rig.ts):
 *
 *   DCA page      header, tabs, card, summary column and footer in one window: no vertical scroll (Advanced settings closed)
 *   review sheet  CONFIRM & SIGN inside the sheet's visible area while Details is closed, in the state a person signs from: the
 *                 frozen calldata is on the sheet (recipient row) and the "1. Approve → 2. Swap" line is up
 *
 * The DCA page is also measured with the notification banner showing: the shell's prompt must not cost the page its fit.
 */
import { expect, test, type Page } from '@playwright/test'
import {
  VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA,
  VELORA_V62_MAINNET_TO,
  VELORA_V62_MAINNET_USER,
} from '../../../../lib/__fixtures__/velora-augustus-v62-exact-in-mainnet'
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
    if (tier) await page.getByTestId('unpriced-consent-checkbox').check()
    await confirm.click()
    // Positive control: this is the full sheet (calldata frozen, step line up), not the short one it opens as.
    await expect(page.getByTestId('review-recipient')).toContainText('Your wallet')
    await expect(page.getByTestId('stepper')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'false')

    const fit = () =>
      page.evaluate(() => {
        const sheet = document.querySelector<HTMLElement>('[data-sheet="review"]')!
        const button = sheet.querySelector<HTMLElement>('[data-testid="review-confirm"]')!.getBoundingClientRect()
        const top = sheet.getBoundingClientRect().top + sheet.clientTop
        return { scrolled: sheet.scrollTop, buttonBottom: button.bottom, visibleBottom: Math.min(top + sheet.clientHeight, window.innerHeight) }
      })
    await page.locator('[data-sheet="review"]').evaluate((el) => (el.scrollTop = 0))
    const closed = await fit()
    expect(closed.scrolled).toBe(0)
    expect(closed.buttonBottom).toBeLessThanOrEqual(closed.visibleBottom)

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
