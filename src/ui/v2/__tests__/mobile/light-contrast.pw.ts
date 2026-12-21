/**
 * [light mode] Every visible text of every light screen state against the pixels actually behind it (the method of the pack's
 * `src/contrast.py`, ported so it needs nothing beyond Playwright): measure the text rects, paint all text transparent, screenshot,
 * and hold the text colour against EVERY background pixel of its rects (the worst one counts). 4.5 : 1, or 3 : 1 for large text
 * (24 px, or 18.66 px bold). Also: no text under 12 px, except the footer's 11 px line. Skipped, as the pack's script does: disabled
 * controls and what a modal's backdrop covers.
 *
 * Needs a build with the toggle on (`NEXT_PUBLIC_THEME_TOGGLE=true npm run build`, see playwright.config.ts for the rest); on any
 * other build every test is skipped. `V2_SHOTS_DIR` also writes each state's screenshot, named beside its mockup.
 */
import { expect, test, type Page } from '@playwright/test'
import { LIGHT_STATES, type LightState } from './light-states'

const VIEWPORTS = [
  [1440, 800],
  [390, 844],
] as const

interface Item {
  text: string
  fg: [number, number, number, number]
  size: number
  bold: boolean
  footer: boolean
  fab: boolean
  rects: Array<[number, number, number, number]>
}

/** Every text on screen right now, at this scroll position. */
function collect(): Item[] {
  const parse = (c: string): [number, number, number, number] => {
    const n = (c.match(/[\d.]+/g) ?? []).map(Number)
    if (c.startsWith('color(')) return [n[0] * 255, n[1] * 255, n[2] * 255, n[3] ?? 1]
    return [n[0], n[1], n[2], n[3] ?? 1]
  }
  const modal = document.querySelector('[data-sheet-root], [role="dialog"][aria-modal="true"]')
  const opacity = (el: Element) => {
    let o = 1
    for (let e: Element | null = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity)
    return o
  }
  const visible = (el: Element, rect: DOMRect): [number, number, number, number] | null => {
    let [x0, y0, x1, y1] = [rect.left, rect.top, rect.right, rect.bottom]
    for (let e: Element | null = el; e && e !== document.documentElement; e = e.parentElement) {
      const s = getComputedStyle(e)
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue
      // CHANGED IN PHASE 2 (goal 192): THE CLIP EDGE OF A SCROLLING ELEMENT IS NOW ITS PADDING BOX (it was its border box). A border (a sheet's
      // top hairline) is not part of what scrolls under it, and the border box counted the hairline's text-coloured pixels as covered text.
      const b = e.getBoundingClientRect()
      const [left, top] = [b.left + e.clientLeft, b.top + e.clientTop]
      if (s.overflowX !== 'visible') [x0, x1] = [Math.max(x0, left), Math.min(x1, left + e.clientWidth)]
      if (s.overflowY !== 'visible' && e !== document.body) [y0, y1] = [Math.max(y0, top), Math.min(y1, top + e.clientHeight)]
    }
    ;[x0, y0, x1, y1] = [Math.max(x0, 0), Math.max(y0, 0), Math.min(x1, window.innerWidth), Math.min(y1, window.innerHeight)]
    if (x1 - x0 < 3 || y1 - y0 < 6) return null
    // Covered by something else (a floating button, the pinned action on a phone, a toast): not on screen, so not judged here.
    const hit = document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2)
    if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) return null
    return [x0, y0, x1 - x0, y1 - y0]
  }
  const out: Item[] = []
  const add = (el: Element, text: string, color: string, rects: DOMRect[]) => {
    const s = getComputedStyle(el)
    if (s.visibility === 'hidden' || s.display === 'none') return
    // Not judged: disabled controls, and the generated initials that stand in for a token's logo (a logo, the same in both themes).
    if (el.closest(':disabled, [aria-disabled="true"], script, style, noscript, div[aria-hidden="true"][title].rounded-full')) return
    if (modal && !modal.contains(el)) return
    const alpha = opacity(el)
    if (alpha < 0.05) return
    const seen = rects.map((r) => visible(el, r)).filter((r): r is [number, number, number, number] => r !== null)
    if (seen.length === 0) return
    const fg = parse(color)
    fg[3] *= alpha
    out.push({ text: text.trim().slice(0, 48), fg, size: parseFloat(s.fontSize), bold: Number(s.fontWeight) >= 700, footer: !!el.closest('[data-ts-footer]'), fab: !!el.closest('[data-ts-fab]'), rects: seen })
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement
    if (!el || !node.textContent?.trim()) continue
    const range = document.createRange()
    range.selectNodeContents(node)
    add(el, node.textContent, getComputedStyle(el).color, [...range.getClientRects()])
  }
  for (const el of document.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"]):not([type="radio"]), textarea')) {
    const text = el.value || el.placeholder
    if (!text) continue
    const [s, b] = [getComputedStyle(el), el.getBoundingClientRect()]
    const inset = (side: 'Top' | 'Right' | 'Bottom' | 'Left') => parseFloat(s[`border${side}Width`]) + parseFloat(s[`padding${side}`])
    const content = new DOMRect(b.x + inset('Left'), b.y + inset('Top'), b.width - inset('Left') - inset('Right'), b.height - inset('Top') - inset('Bottom'))
    add(el, text, el.value ? s.color : getComputedStyle(el, '::placeholder').color, [content])
  }
  return out
}

/** The worst ratio of each item against the text-free screenshot, and the pixel that gave it. */
async function worst({ png, items }: { png: string; items: Item[] }): Promise<Array<{ ratio: number; at: string }>> {
  const img = new Image()
  img.src = `data:image/png;base64,${png}`
  await img.decode()
  const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height })
  const g = canvas.getContext('2d', { willReadFrequently: true })!
  g.drawImage(img, 0, 0)
  const scale = img.width / window.innerWidth
  const lin = (v: number) => (v <= 10.31475 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)
  const lum = (r: number, gg: number, b: number) => 0.2126 * lin(r) + 0.7152 * lin(gg) + 0.0722 * lin(b)
  return items.map(({ fg, rects }) => {
    let min = 21
    let at = ''
    for (const [x, y, w, h] of rects) {
      const [px, py, pw, ph] = [Math.ceil(x * scale), Math.ceil(y * scale), Math.floor(w * scale) - 1, Math.floor(h * scale) - 1]
      if (pw < 1 || ph < 1) continue
      const d = g.getImageData(px, py, pw, ph).data
      for (let row = 0; row < ph; row++) {
        const from = row * pw * 4
        // An underline is not the text's background: a bottom row that is mostly the text's own colour, or mostly a rule that the
        // rows just above it do not have.
        if (ph - row <= 4 && row >= 5) {
          let near = 0
          let rule = 0
          const above = from - 5 * pw * 4
          for (let i = 0; i < pw * 4; i += 4) {
            if (Math.abs(d[from + i] - fg[0]) + Math.abs(d[from + i + 1] - fg[1]) + Math.abs(d[from + i + 2] - fg[2]) < 40) near++
            if (Math.abs(d[from + i] - d[above + i]) + Math.abs(d[from + i + 1] - d[above + i + 1]) + Math.abs(d[from + i + 2] - d[above + i + 2]) > 60) rule++
          }
          if (near >= pw * 0.6 || rule >= pw * 0.6) continue
        }
        for (let i = from; i < from + pw * 4; i += 4) {
          const mix = (c: number) => fg[c] * fg[3] + d[i + c] * (1 - fg[3])
          const [a, b] = [lum(mix(0), mix(1), mix(2)), lum(d[i], d[i + 1], d[i + 2])]
          const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
          if (ratio < min) {
            min = ratio
            at = `at ${px + (i - from) / 4},${py + row} on ${d[i]},${d[i + 1]},${d[i + 2]} scrollY ${window.scrollY}`
          }
        }
      }
    }
    return { ratio: min, at }
  })
}

const HIDE_TEXT = `*, *::before, *::after { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; text-decoration-color: transparent !important; caret-color: transparent !important; transition: none !important; }
input::placeholder, textarea::placeholder { color: transparent !important; -webkit-text-fill-color: transparent !important; }`

/** The floating buttons have no fill and sit over whatever scrolls under them (in both themes). So they are lifted out of the way for
 *  everything else, and judged on their own over the bare background. */
const HIDE_FABS = '[data-ts-fab] { visibility: hidden !important; }'
const FABS_ALONE = 'main, header, nav, [data-ts-footer], [data-ts-footer] *, main *, header * { visibility: hidden !important; }'

async function measureHere(page: Page) {
  const read = async (fabs: boolean) => {
    const lift = await page.addStyleTag({ content: fabs ? FABS_ALONE : HIDE_FABS })
    const items = (await page.evaluate(collect)).filter((i) => i.fab === fabs)
    const style = await page.addStyleTag({ content: HIDE_TEXT })
    const png = (await page.screenshot({ animations: 'disabled' })).toString('base64')
    const worstOf = await page.evaluate(worst, { png, items })
    for (const tag of [style, lift]) await tag?.evaluate((n) => (n as HTMLStyleElement).remove())
    return items.map((item, i) => ({ ...item, ...worstOf[i] }))
  }
  return [...(await read(false)), ...(await read(true))]
}

/** The whole page a screen at a time, then whatever a sheet keeps below its own fold. */
async function measure(page: Page) {
  const found: Awaited<ReturnType<typeof measureHere>> = []
  const height = page.viewportSize()!.height
  for (let y = 0; ; y += height - 120) {
    await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y)
    await page.waitForTimeout(350)
    found.push(...(await measureHere(page)))
    if (y + height >= (await page.evaluate(() => document.documentElement.scrollHeight))) break
  }
  const sheet = page.locator('.ts-sheet').first()
  if ((await sheet.count()) > 0) {
    const [full, client] = await sheet.evaluate((e) => [e.scrollHeight, e.clientHeight])
    for (let y = client - 60; y < full; y += client - 60) {
      await sheet.evaluate((e, top) => e.scrollTo({ top, behavior: 'instant' }), y)
      await page.waitForTimeout(200)
      found.push(...(await measureHere(page)))
    }
    await sheet.evaluate((e) => e.scrollTo({ top: 0, behavior: 'instant' }))
  }
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
  return found
}

const goLight = (page: Page) => page.context().addInitScript(() => localStorage.setItem('teraswap-theme', 'light'))

const ROUTES: LightState[] = ['/', '/swap', '/dca', '/portfolio', '/orders', '/history', '/analytics', '/docs'].map((path) => ({
  id: `route-${path === '/' ? 'landing' : path.slice(1)}-disconnected`,
  mockup: path === '/' ? '01-landing-full' : path === '/docs' ? '11-docs' : '09-mobile',
  phase: 2,
  run: async (page, origin) => {
    await page.goto(new URL(path, origin).href, { waitUntil: 'load' })
    await page.waitForLoadState('networkidle').catch(() => {})
  },
}))

let toggleBuilt = false
test.beforeAll(async ({ browser }, info) => {
  const page = await browser.newPage({ baseURL: info.project.use.baseURL })
  await page.goto('/swap')
  toggleBuilt = await page.locator('[data-theme-toggle]').first().waitFor({ timeout: 15_000 }).then(() => true, () => false)
  await page.close()
})

for (const [width, height] of VIEWPORTS) {
  // A shot-only state (a landing section, a docs heading) is not measured again: the plain state's pass already reads the whole page.
  for (const state of [...LIGHT_STATES, ...ROUTES].filter((x) => !x.shotOnly || process.env.V2_SHOTS_DIR)) {
    test(`light contrast: ${state.id} ${width}x${height}`, async ({ page }, info) => {
      test.skip(!toggleBuilt, 'built without NEXT_PUBLIC_THEME_TOGGLE=true')
      await page.setViewportSize({ width, height })
      await goLight(page)
      await state.run(page, info.project.use.baseURL!)
      await page.mouse.move(0, 0)
      await page.waitForFunction(() => [...document.images].every((i) => i.complete))
      await page.evaluate(() => document.fonts.ready)
      await page.waitForTimeout(700)
      expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('light')
      // A measuring aid: V2_EXTRA_CSS is added to the page before it is read (e.g. to take a wash off and see what the text would be without it).
      if (process.env.V2_EXTRA_CSS) await page.addStyleTag({ content: process.env.V2_EXTRA_CSS })

      const dir = process.env.V2_SHOTS_DIR
      if (state.shotOnly) {
        await page.screenshot({ path: `${dir}/${state.id}--${state.mockup}-${width}x${height}.png`, animations: 'disabled' })
        return
      }
      // The shot is taken first, with the page as the state left it (measuring scrolls it, and a scroll spy moves with it). A long page's shot
      // is the window (the photo is fixed); the others are the whole page.
      if (dir) await page.screenshot({ path: `${dir}/${state.id}--${state.mockup}-${width}x${height}.png`, fullPage: !state.viewport, animations: 'disabled' })
      const found = await measure(page)
      const need = (i: { size: number; bold: boolean }) => (i.size >= 24 || (i.size >= 18.66 && i.bold) ? 3 : 4.5)
      const low = found.filter((i) => i.ratio < need(i)).map((i) => `${i.ratio.toFixed(2)}:1 (needs ${need(i)}) ${i.size}px "${i.text}" ${i.at}`)
      const small = found.filter((i) => i.size < 12 && !(i.footer && i.size >= 11)).map((i) => `${i.size}px "${i.text}"`)
      const min = found.reduce((a, b) => (b.ratio / need(b) < a.ratio / need(a) ? b : a), found[0])
      console.log(`CONTRAST ${state.id} ${width}x${height} elements=${found.length} fails=${low.length} small=${small.length} min=${min.ratio.toFixed(2)} need=${need(min)} "${min.text}"`)

      for (const line of new Set(low)) console.log(`LOW ${state.id} ${width} ${line}`)
      for (const line of new Set(small)) console.log(`SMALL ${state.id} ${width} ${line}`)
      expect([...new Set(low)]).toEqual([])
      expect([...new Set(small)]).toEqual([])
    })
  }
}
