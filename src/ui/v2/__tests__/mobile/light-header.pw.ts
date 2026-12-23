/**
 * [light mode] The toggle is the only addition to both headers: they still fit (with the notice banner and a connected wallet), its
 * place in the keyboard order, nothing sits differently between the two themes, and choosing light asks no other host for anything
 * and downloads no dark photo (nor dark a light one).
 *
 * Needs a build with the toggle on, as light-contrast.pw.ts does; skipped on any other.
 */
import { expect, test, type Page } from '@playwright/test'
import { openState } from './light-states'

type Theme = 'dark' | 'light'

let toggleBuilt = false
test.beforeAll(async ({ browser }, info) => {
  const page = await browser.newPage({ baseURL: info.project.use.baseURL })
  await page.goto('/swap')
  toggleBuilt = await page.locator('[data-theme-toggle]').first().waitFor({ timeout: 15_000 }).then(() => true, () => false)
  await page.close()
})

async function open(page: Page, origin: string, path: string, theme: Theme) {
  await page.context().addInitScript((t) => localStorage.setItem('teraswap-theme', t), theme)
  const asked: string[] = []
  page.on('request', (r) => asked.push(r.url()))
  await openState(page, origin, path, { chainId: 1, connected: true })
  await page.locator('[data-theme-toggle]').first().waitFor()
  // The app's banner only hangs on app routes; the wallet address only once it is connected.
  if (path === '/swap') await page.locator('.ts-v2-notice').waitFor()
  if (path === '/swap') await page.locator('header [data-connect]:not([data-disconnected])').waitFor()
  await page.waitForTimeout(800)
  return asked
}

/** The header's controls, left to right. */
const header = (page: Page) =>
  page.evaluate(() => {
    const h = document.querySelector('.ts-v2 header')!
    const items = [...h.querySelectorAll<HTMLElement>(':scope > a, :scope button, :scope div > a, :scope > span')]
      .filter((e) => e.offsetParent && !e.closest('nav, [role="menu"]'))
      .map((e) => {
        const b = e.getBoundingClientRect()
        return { name: (e.getAttribute('aria-label') ?? e.textContent ?? '').trim(), x: b.x, w: b.width, h: b.height, spills: e.scrollWidth > e.clientWidth + 1 }
      })
      .sort((a, b) => a.x - b.x)
    return { items, width: window.innerWidth, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
  })

for (const [path, next] of [['/swap', /^Network:/], ['/', /^Launch app/]] as const) {
  for (const width of [1440, 390, 375, 360]) {
    test(`header fits and is the same in both themes: ${path} at ${width}`, async ({ browser }, info) => {
      test.skip(!toggleBuilt, 'built without NEXT_PUBLIC_THEME_TOGGLE=true')
      const seen: Partial<Record<Theme, Awaited<ReturnType<typeof header>>>> = {}
      for (const theme of ['dark', 'light'] as const) {
        const context = await browser.newContext({ baseURL: info.project.use.baseURL, viewport: { width, height: 844 }, bypassCSP: true })
        const page = await context.newPage()
        await open(page, info.project.use.baseURL!, path, theme)
        const h = await header(page)
        seen[theme] = h
        expect(h.pageOverflow).toBeLessThanOrEqual(0)
        h.items.forEach((item, i) => {
          expect(item.x + item.w, item.name).toBeLessThanOrEqual(h.width)
          if (i > 0) expect(item.x, `${item.name} over ${h.items[i - 1].name}`).toBeGreaterThanOrEqual(h.items[i - 1].x + h.items[i - 1].w - 0.5)
          expect(item.spills, `${item.name} spills out of its box`).toBe(false)
        })
        const toggle = page.locator('[data-theme-toggle]')
        await expect(toggle).toHaveAttribute('aria-label', theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme')
        const box = (await toggle.boundingBox())!
        expect([box.width, box.height]).toEqual([44, 44])

        // Keyboard: the toggle comes immediately before the chain selector (app) or "Launch app" (landing).
        const order: string[] = []
        for (let i = 0; i < 14; i++) {
          await page.keyboard.press('Tab')
          order.push(await page.evaluate(() => (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '').trim()))
        }
        const at = order.findIndex((n) => /^Switch to (dark|light) theme$/.test(n))
        console.log(`KEYBOARD ${path} ${width} ${theme}: ${order.slice(0, at + 3).join(' > ')}`)
        expect(at).toBeGreaterThanOrEqual(0)
        expect(order[at + 1]).toMatch(next)
        await context.close()
      }
      // Same controls, same places; only the toggle's name differs.
      const places = (h: Awaited<ReturnType<typeof header>>) => h.items.map((i) => [Math.round(i.x), Math.round(i.w), Math.round(i.h)])
      expect(places(seen.light!)).toEqual(places(seen.dark!))
    })
  }
}

for (const path of ['/', '/swap', '/portfolio', '/dca', '/docs']) {
  test(`light asks for no other host and no dark photo: ${path}`, async ({ browser }, info) => {
    test.skip(!toggleBuilt, 'built without NEXT_PUBLIC_THEME_TOGGLE=true')
    const origin = info.project.use.baseURL!
    const run = async (theme: Theme) => {
      const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 800 }, bypassCSP: true })
      const page = await context.newPage()
      const asked = await open(page, origin, path, theme)
      for (let y = 800; y < (await page.evaluate(() => document.documentElement.scrollHeight)); y += 800) {
        await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y)
        await page.waitForTimeout(150)
      }
      await page.waitForTimeout(500)
      await context.close()
      const hosts = [...new Set(asked.filter((u) => /^(https?|wss?):/.test(u)).map((u) => new URL(u).host))].filter((h) => h !== new URL(origin).host).sort()
      const photos = [...new Set(asked.map((u) => u.match(/\/_next\/static\/media\/([^?]+\.(?:avif|webp))/)?.[1]).filter((n): n is string => !!n))]
      return { hosts, photos }
    }
    const [dark, light] = [await run('dark'), await run('light')]
    console.log(`REQUESTS ${path} dark=${JSON.stringify(dark)} light=${JSON.stringify(light)}`)
    expect(light.hosts.filter((h) => !dark.hosts.includes(h))).toEqual([])
    expect(light.photos.length).toBeGreaterThan(0)
    expect(light.photos.filter((n) => !n.startsWith('light-'))).toEqual([])
    expect(dark.photos.filter((n) => n.startsWith('light-'))).toEqual([])
  })
}
