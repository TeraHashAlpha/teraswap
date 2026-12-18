/**
 * [fix/ui-v2-sheets-above-floating-buttons] While a v2 sheet is open, the sound and help buttons are UNDER its veil: a tap where one of them
 * sits reaches whatever the sheet (or its veil) has there, never the button. Real Chromium at 390x844, the review sheet ready to sign and
 * the slippage sheet; and with no sheet open both buttons still do what they did. Same rig as fit.pw.ts (network and wallet mocked).
 *
 * On origin/main every one of the first four fails: the sheet sits in the shell's `z-10` layer, the buttons are `z-50` outside it.
 */
import { expect, test, type Page } from '@playwright/test'
import {
  VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA,
  VELORA_V62_MAINNET_TO,
  VELORA_V62_MAINNET_USER,
} from '../../../../lib/__fixtures__/velora-augustus-v62-exact-in-mainnet'
import { installNetwork, installWallet, WALLET, type Scenario } from './rig'

const ORIGIN = process.env.V2_BASE_URL ?? 'http://127.0.0.1:3917'
const PHONE = { width: 390, height: 844 }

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

const music = (page: Page) => page.locator('[data-v2-music-toggle]')
const help = (page: Page) => page.getByRole('button', { name: 'Open help', includeHidden: true })

/** The centre of an element, for a tap that goes to whatever is on top there (not to the element itself, as locator.click would insist). */
async function centre(page: Page, which: 'music' | 'help') {
  const b = (await (which === 'music' ? music(page) : help(page)).boundingBox())!
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}

/** The review sheet in the state a person signs from: the repo's captured Velora calldata, its stand-in recipient swapped for the rig's wallet. */
async function reachReadyToSign(page: Page) {
  await page.setViewportSize(PHONE)
  await open(page, '/swap', { chainId: 1, connected: true })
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
  await page.getByTestId('review-confirm').click()
  await expect(page.getByTestId('review-recipient')).toContainText('Your wallet')
}

async function reachSlippage(page: Page) {
  await page.setViewportSize(PHONE)
  await open(page, '/swap', { chainId: 1, connected: true })
  await page.locator('input[inputmode="decimal"]').first().fill('0.001')
  await page.locator('[data-edit-slippage]').first().click()
  await expect(page.locator('[data-sheet="slippage"]')).toBeVisible()
}

test('review sheet 390x844: a tap where a floating button sits neither mutes the sound nor opens help', async ({ page }) => {
  await reachReadyToSign(page)
  // Positive control: the buttons are where the goal says, on screen and on a phone's left and right edges.
  const m = await centre(page, 'music')
  const h = await centre(page, 'help')
  expect(m.x).toBeLessThan(PHONE.width / 2)
  expect(h.x).toBeGreaterThan(PHONE.width / 2)
  await expect(music(page)).toHaveAttribute('aria-pressed', 'true')
  for (const at of [m, h]) {
    await page.mouse.click(at.x, at.y)
    await expect(music(page)).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('[data-sheet="help"]')).toHaveCount(0)
    await expect(page.locator('[data-sheet="review"]')).toBeVisible()
  }
})

test('review sheet 390x844: a tap on the left edge of "Details" opens Details', async ({ page }) => {
  await reachReadyToSign(page)
  const details = page.getByRole('button', { name: 'Details' })
  await expect(details).toHaveAttribute('aria-expanded', 'false')
  const b = (await details.boundingBox())!
  // The sound button's left half sat over this point on origin/main: the controls' own geometry, so it is asserted, not assumed.
  const m = (await music(page).boundingBox())!
  expect(b.x + 4).toBeGreaterThanOrEqual(m.x)
  expect(b.x + 4).toBeLessThanOrEqual(m.x + m.width)
  expect(b.y + b.height / 2).toBeGreaterThanOrEqual(m.y)
  expect(b.y + b.height / 2).toBeLessThanOrEqual(m.y + m.height)
  await page.mouse.click(b.x + 4, b.y + b.height / 2)
  await expect(details).toHaveAttribute('aria-expanded', 'true')
  await expect(music(page)).toHaveAttribute('aria-pressed', 'true')
})

test('review sheet 390x844: Tab never lands on a floating button', async ({ page }) => {
  await reachReadyToSign(page)
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => !!document.activeElement?.closest('[data-ts-fab]'))).toBe(false)
    expect(await page.evaluate(() => !!document.activeElement?.closest('[data-sheet="review"]'))).toBe(true)
  }
})

test('slippage sheet 390x844: a tap where a floating button sits reaches the sheet, not the button', async ({ page }) => {
  await reachSlippage(page)
  await page.getByLabel('Custom slippage').fill('1') // OK is disabled until the field holds a valid value
  const m = await centre(page, 'music')
  const h = await centre(page, 'help')
  // The sheet's own control that the help button covered on origin/main: OK, at the help button's centre.
  const ok = (await page.locator('[data-sheet="slippage"]').getByRole('button', { name: 'OK' }).boundingBox())!
  expect(h.x).toBeGreaterThanOrEqual(ok.x)
  expect(h.x).toBeLessThanOrEqual(ok.x + ok.width)
  expect(h.y).toBeGreaterThanOrEqual(ok.y)
  expect(h.y).toBeLessThanOrEqual(ok.y + ok.height)
  await page.mouse.click(m.x, m.y) // lands on the custom field
  await expect(music(page)).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.click(h.x, h.y) // lands on OK: the sheet closes, help stays shut
  await expect(page.locator('[data-sheet="slippage"]')).toHaveCount(0)
  await expect(page.locator('[data-sheet="help"]')).toHaveCount(0)
  await expect(music(page)).toHaveAttribute('aria-pressed', 'true')
})

test('no sheet open, 390x844: the sound button mutes and the help button opens the Help Center', async ({ page }) => {
  await page.setViewportSize(PHONE)
  await open(page, '/swap', { chainId: 1, connected: true })
  await expect(page.locator('[data-sheet]')).toHaveCount(0)
  const m = await centre(page, 'music')
  const h = await centre(page, 'help')
  await expect(music(page)).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.click(m.x, m.y)
  await expect(music(page)).toHaveAttribute('aria-pressed', 'false')
  await page.mouse.click(h.x, h.y)
  await expect(page.locator('[data-sheet="help"]')).toBeVisible()
})
