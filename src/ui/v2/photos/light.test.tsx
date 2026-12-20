// @vitest-environment jsdom
/**
 * [light mode] The photo per route (pack README §4), what `<PhotoBackground>` puts in the DOM in each theme, and the token rules of
 * the light stylesheets: one definition per token, and no colour typed outside the token file.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@/contexts/ThemeContext'
import { PhotoBackground } from './PhotoBackground'
import { LIGHT_DOCS_LEGAL_PHOTO, LIGHT_LANDING_PHOTO, LIGHT_PHOTO_URL, LIGHT_TAB_PHOTO } from './light'
import { NARRATIVE_PHOTOS } from './narrative'
import { TAB_PHOTO } from './tab-photos'

const read = (path: string) => readFileSync(join(__dirname, path), 'utf8')
const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '')

describe('the light photo of each route (README §4)', () => {
  it('is the pack map', () => {
    const map = { '/': LIGHT_LANDING_PHOTO, ...LIGHT_TAB_PHOTO, ...LIGHT_DOCS_LEGAL_PHOTO }
    expect(map).toEqual({
      '/': 'overpass',
      swap: 'zakim',
      portfolio: 'tunnel',
      dca: 'underpass',
      limit: 'highway',
      sltp: 'archlight',
      orders: 'archnight',
      history: 'footbridge',
      analytics: 'overpass',
      docs: 'zakim',
      terms: 'zakim',
      privacy: 'zakim',
    })
    expect(LIGHT_TAB_PHOTO).toEqual(TAB_PHOTO) // same subject per tab in both themes, so the footer credit holds
  })

  it('every id has its own light-<id>.webp beside the dark set', () => {
    expect(Object.keys(LIGHT_PHOTO_URL).sort()).toEqual(Object.keys(NARRATIVE_PHOTOS).sort())
    expect(new Set(Object.values(LIGHT_PHOTO_URL)).size).toBe(8)
    for (const [id, url] of Object.entries(LIGHT_PHOTO_URL)) {
      expect(url).toContain(`light-${id}`)
      expect(read(`narrative/light-${id}.webp`).length).toBeGreaterThan(0)
    }
  })

  it('the landing stylesheet names the landing photo of the map, and only under the light selector', () => {
    const css = withoutComments(read('photo-light.css'))
    const lines = css.split('\n').filter((l) => l.includes('url('))
    expect(lines).toHaveLength(2)
    for (const l of lines) {
      expect(l).toMatch(/^html\.light\[data-theme='light'\] /)
      expect(l).toContain(`url('./narrative/light-${LIGHT_LANDING_PHOTO}.webp')`)
    }
  })
})

describe('<PhotoBackground> by theme', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('teraswap-theme', 'light')
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })
  const mount = () => render(<ThemeProvider><PhotoBackground tab="dca" appScrim /></ThemeProvider>).container

  it('gate on, light: one light image, no dark source, no dark layer', () => {
    vi.stubEnv('NEXT_PUBLIC_THEME_TOGGLE', 'true')
    const c = mount()
    expect(c.querySelectorAll('source')).toHaveLength(0)
    expect([...c.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual([LIGHT_PHOTO_URL.underpass])
    expect(c.innerHTML).not.toContain('bg-underpass')
    expect(c.querySelector('[data-photo-scrim], .ts-v2-photo__baked-veil, .ts-v2-photo__fade, .ts-v2-photo__band')).toBeNull()
    expect(c.querySelector('.ts-v2-photo__paper--app')).not.toBeNull()
  })

  it('gate off, the same stored light: the dark photo, exactly as before, and no light file', () => {
    vi.stubEnv('NEXT_PUBLIC_THEME_TOGGLE', '')
    const c = mount()
    expect(c.querySelectorAll('source')).toHaveLength(3)
    expect(c.innerHTML).not.toContain('light-')
    expect(c.querySelector('.ts-v2-photo__baked-veil')).not.toBeNull()
    expect(c.querySelector('.ts-v2-photo__paper')).toBeNull()
  })
})

describe('light tokens', () => {
  it('no v2 stylesheet declares the variable that marks the v1 stylesheet (scripts/check-v1-css.mjs)', async () => {
    const { ANCHOR } = await import('../../../../scripts/check-v1-css.mjs')
    const root = join(__dirname, '..')
    const sheets = readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith('.css'))
    expect(sheets).toContain('tokens.light.css')
    for (const file of sheets) expect(readFileSync(join(root, file), 'utf8'), file).not.toContain(ANCHOR)
  })

  const tokens = withoutComments(read('../tokens.light.css'))

  it('one block, asking for the light class AND the attribute, and no token declared twice', () => {
    expect(tokens.match(/\{/g)).toHaveLength(1)
    expect(tokens.slice(0, tokens.indexOf('{')).trim().split(/,\s*/)).toEqual(["html.light[data-theme='light']", "html.light[data-theme='light'] .ts-v2"])
    const names = [...tokens.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1])
    expect(names.length).toBeGreaterThan(80)
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([])
  })

  it('the light component rules declare no token and type no colour, and every one of them asks for the light theme', () => {
    for (const file of ['../light.css', 'photo-light.css']) {
      const css = withoutComments(read(file))
      expect(css, file).not.toMatch(/(^|[{;]\s*)--[a-z0-9-]+\s*:/m)
      expect(css, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(css, file).not.toMatch(/rgba?\(\s*\d/)
    }
    const selectors = withoutComments(read('../light.css')).replace(/@media[^{]*\{/g, '').split('}').map((r) => r.split('{')[0].trim()).filter(Boolean)
    expect(selectors.length).toBeGreaterThan(20)
    for (const s of selectors) expect(s.startsWith("html.light[data-theme='light']"), s).toBe(true)
  })
})
