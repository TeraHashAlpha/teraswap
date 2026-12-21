/**
 * [light mode, phase 2] The charts take their colours from the theme, and follow it the moment it changes: no reload.
 *
 * Every chart in UI v2 is drawn with DOM or SVG elements (the Analytics bars and tracks, the landing's route race), whose colours are CSS
 * variables, so switching the class on <html> restyles them in place. There is no canvas chart; the rule for one (read the variables with
 * getComputedStyle, redraw on a theme change) is in the pack, README-ARCHITECT 5, and would be tested here the same way.
 *
 * The test reads the colour each chart element is painted in, with the theme light, then clicks the header's theme toggle (dark), then the
 * toggle again (light), and compares with what `--lm-chart-*` resolve to. A marker on `window` proves the page was not reloaded.
 * Needs a build with the toggle on (see light-contrast.pw.ts); on any other build it is skipped.
 */
import { expect, test, type Page } from '@playwright/test'
import { openState } from './light-states'

const probe = (page: Page, variable: string) =>
  page.evaluate((v) => {
    const el = document.createElement('i')
    el.style.cssText = `position:fixed;width:1px;height:1px;background-color:var(${v}, transparent)`
    document.body.appendChild(el)
    const c = getComputedStyle(el).backgroundColor
    el.remove()
    return c
  }, variable)

const paintOf = (page: Page, selector: string) => page.locator(selector).first().evaluate((el) => getComputedStyle(el).backgroundColor)
const themeOf = (page: Page) => page.evaluate(() => document.documentElement.getAttribute('data-theme'))

let toggleBuilt = false
test.beforeAll(async ({ browser }, info) => {
  const page = await browser.newPage({ baseURL: info.project.use.baseURL })
  await page.goto('/swap')
  toggleBuilt = await page.locator('[data-theme-toggle]').first().waitFor({ timeout: 15_000 }).then(() => true, () => false)
  await page.close()
})

test.beforeEach(async ({ page }) => {
  test.skip(!toggleBuilt, 'built without NEXT_PUBLIC_THEME_TOGGLE=true')
  await page.context().addInitScript(() => localStorage.setItem('teraswap-theme', 'light'))
})

const CHARTS: Array<{ id: string; path: string; selector: string; token: string }> = [
  { id: 'analytics volume bars', path: '/analytics', selector: '.ts-an-bar', token: '--lm-chart-1' },
  { id: 'analytics best route, leader', path: '/analytics', selector: '.ts-an-fill[data-lead]', token: '--lm-chart-2' },
  { id: 'analytics best route, third', path: '/analytics', selector: "[data-testid='best-routes'] .ts-an-rank:nth-of-type(3) .ts-an-fill", token: '--lm-chart-3' },
  { id: 'analytics track', path: '/analytics', selector: '.ts-an-track', token: '--lm-chart-track' },
  { id: 'landing route race, leader', path: '/', selector: ".ts-v2-race__row[data-win] .ts-v2-race__bar", token: '--lm-chart-2' },
  { id: 'landing route race, others', path: '/', selector: '.ts-v2-race__row:not([data-win]) .ts-v2-race__bar', token: '--lm-chart-1' },
  { id: 'landing route race, track', path: '/', selector: '.ts-v2-race__track', token: '--lm-chart-track' },
]

for (const chart of CHARTS) {
  test(`chart colours follow the theme, no reload: ${chart.id}`, async ({ page }, info) => {
    await openState(page, info.project.use.baseURL!, chart.path, { chainId: 1, connected: false })
    await page.locator(chart.selector).first().waitFor({ state: 'attached' })
    await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true))
    const toggle = page.locator('[data-theme-toggle]:visible').first()

    expect(await themeOf(page)).toBe('light')
    const lightInk = await probe(page, chart.token)
    expect(lightInk, `${chart.token} resolves in light`).not.toBe('rgba(0, 0, 0, 0)')
    expect(await paintOf(page, chart.selector)).toBe(lightInk)

    await toggle.click()
    await expect.poll(() => themeOf(page)).not.toBe('light')
    // In dark the --lm-* tokens do not exist, and the same element is painted in its dark colour.
    expect(await probe(page, chart.token)).toBe('rgba(0, 0, 0, 0)')
    const darkInk = await paintOf(page, chart.selector)
    expect(darkInk).not.toBe(lightInk)

    await toggle.click()
    await expect.poll(() => themeOf(page)).toBe('light')
    expect(await paintOf(page, chart.selector)).toBe(lightInk)
    expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload), 'the page was not reloaded').toBe(true)
  })
}
