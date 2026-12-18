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
  // Which sheet control lies under a floating button depends on the fonts (macOS: Details under the sound button; the Linux CI's sheet sits
  // about 15 px higher and Details is not), so it is SEARCHED for at run time, never assumed. For a button: the sheet's interactive controls,
  // Details first while it is closed; the first one whose visible box (clipped by its scrollers and the window) meets the button's circle gives
  // the tap point, a point of that overlap where, with the button taken out of hit-testing, the control itself is what lies there.
  const underFab = (fab: 'music' | 'help') =>
    details.evaluate(
      (detailsEl, { fabSel, name }) => {
        document.querySelectorAll('[data-pw-under-fab]').forEach((e) => e.removeAttribute('data-pw-under-fab'))
        const root = document.querySelector<HTMLElement>('[data-sheet="review"]')
        const fabEl = document.querySelector<HTMLElement>(fabSel)
        if (!root || !fabEl) return null
        const f = fabEl.getBoundingClientRect()
        const [cx, cy, r] = [f.x + f.width / 2, f.y + f.height / 2, f.width / 2]
        const visible = (el: HTMLElement) => {
          let box = { l: 0, t: 0, r: window.innerWidth, b: window.innerHeight }
          for (let p = el.parentElement; p; p = p.parentElement) {
            const o = getComputedStyle(p)
            if (o.overflowX !== 'visible' || o.overflowY !== 'visible') {
              const q = p.getBoundingClientRect()
              box = { l: Math.max(box.l, q.left), t: Math.max(box.t, q.top), r: Math.min(box.r, q.right), b: Math.min(box.b, q.bottom) }
            }
            if (p === root) break
          }
          const q = el.getBoundingClientRect()
          return { l: Math.max(box.l, q.left), t: Math.max(box.t, q.top), r: Math.min(box.r, q.right), b: Math.min(box.b, q.bottom) }
        }
        const controls = [...root.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])')]
          .filter((el) => el !== detailsEl && el.getAttribute('data-testid') !== 'review-confirm' && !(el as HTMLButtonElement).disabled && getComputedStyle(el).visibility === 'visible')
        const candidates = detailsEl.getAttribute('aria-expanded') === 'false' ? [detailsEl as HTMLElement, ...controls] : controls
        const saved = fabEl.style.pointerEvents
        fabEl.style.pointerEvents = 'none'
        try {
          for (const el of candidates) {
            const v = visible(el)
            let best: { x: number; y: number; d: number } | null = null
            for (let x = Math.ceil(v.l); x < v.r; x += 2) {
              for (let y = Math.ceil(v.t); y < v.b; y += 2) {
                const d = Math.hypot(x - cx, y - cy)
                if (d > r - 1 || (best && d >= best.d)) continue
                const top = document.elementFromPoint(x, y)
                if (top && el.contains(top)) best = { x, y, d }
              }
            }
            if (!best) continue
            el.setAttribute('data-pw-under-fab', fabSel)
            ;(window as unknown as { __pwUnderFabClicks: number }).__pwUnderFabClicks = 0
            el.addEventListener('click', () => { (window as unknown as { __pwUnderFabClicks: number }).__pwUnderFabClicks++ }, { capture: true, once: true })
            return { x: best.x, y: best.y, isDetails: el === detailsEl, toggle: el.getAttribute('aria-expanded'), label: (el.getAttribute('aria-label') ?? el.textContent ?? el.tagName).trim().slice(0, 40) || name }
          }
        } finally {
          fabEl.style.pointerEvents = saved
        }
        return null
      },
      { fabSel: fab === 'music' ? '[data-v2-music-toggle]' : '[data-ts-fab][aria-label="Open help"]', name: fab },
    )
  const tapped: string[] = []
  for (const fab of ['music', 'help'] as const) {
    const hit = await underFab(fab)
    if (!hit) continue
    await page.mouse.click(hit.x, hit.y)
    const under = page.locator('[data-pw-under-fab]')
    if (hit.isDetails) await expect(details).toHaveAttribute('aria-expanded', 'true')
    else if (hit.toggle !== null) await expect(under).toHaveAttribute('aria-expanded', hit.toggle === 'true' ? 'false' : 'true')
    else expect(await page.evaluate(() => (window as unknown as { __pwUnderFabClicks: number }).__pwUnderFabClicks)).toBe(1)
    await expect(music(page)).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('[data-sheet="help"]')).toHaveCount(0)
    tapped.push(`${fab}: "${hit.label}" at ${hit.x},${hit.y}`)
  }
  if (tapped.length > 0) {
    console.log(`sheets-above-fabs: branch=overlap (the sheet control under the button was tapped and acted) ${tapped.join('; ')}`)
  } else {
    // No control of the sheet meets either button on this platform: the test must not pass by saying nothing. Details' left edge still opens
    // Details, and at the centre of each button the thing on top belongs to the sheet and neither button acts.
    console.log('sheets-above-fabs: branch=no-overlap (no control of the review sheet meets either floating button)')
    const b = (await details.boundingBox())!
    await page.mouse.click(b.x + 4, b.y + b.height / 2)
    await expect(details).toHaveAttribute('aria-expanded', 'true')
    const at = { music: await centre(page, 'music'), help: await centre(page, 'help') }
    // Both centres are hit-tested while the sheet is open, before any tap: a tap on the sheet's veil closes the sheet.
    for (const fab of ['music', 'help'] as const) {
      expect(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.ts-sheet-root'), at[fab])).toBe(true)
    }
    for (const fab of ['music', 'help'] as const) {
      if ((await page.locator('[data-sheet="review"]').count()) === 0) {
        console.log(`sheets-above-fabs: the previous tap landed on the sheet's veil and closed the sheet; the ${fab} centre was hit-tested above, not tapped`)
        continue
      }
      await page.mouse.click(at[fab].x, at[fab].y)
      await expect(music(page)).toHaveAttribute('aria-pressed', 'true')
      await expect(page.locator('[data-sheet="help"]')).toHaveCount(0)
    }
  }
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
