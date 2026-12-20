// @vitest-environment jsdom
/**
 * [light mode] The toggle and its gate. What must hold with the gate OFF is the old behaviour, for every stored choice: no toggle, no
 * `data-theme`, the old light `theme-color`. With it on: labels, pressed state, persistence, system mode, and the pre-paint script
 * agreeing with the provider.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@/contexts/ThemeContext'
import { THEME_PREPAINT_SCRIPT } from '@/lib/theme-toggle'
import { ThemeToggle } from './ThemeToggle'

let osDark = true
let osListeners: Array<(e: { matches: boolean }) => void> = []

const themeColor = () => document.querySelector('meta[name="theme-color"]')!.getAttribute('content')
const html = () => ({ dark: document.documentElement.classList.contains('dark'), light: document.documentElement.classList.contains('light'), data: document.documentElement.getAttribute('data-theme') })
const mount = () => render(<ThemeProvider><ThemeToggle /></ThemeProvider>)

beforeEach(() => {
  osDark = true
  osListeners = []
  localStorage.clear()
  document.documentElement.className = 'dark'
  document.documentElement.removeAttribute('data-theme')
  document.head.innerHTML = '<meta name="theme-color" content="#080B10">'
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query.includes('prefers-color-scheme: dark') ? osDark : false
    },
    addEventListener: (_: string, l: (e: { matches: boolean }) => void) => osListeners.push(l),
    removeEventListener: (_: string, l: (e: { matches: boolean }) => void) => {
      osListeners = osListeners.filter((x) => x !== l)
    },
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('gate off (NEXT_PUBLIC_THEME_TOGGLE not exactly "true")', () => {
  it.each(['', 'false', '1', 'TRUE', ' true'])('renders no toggle and sets no data-theme for %j', (value) => {
    vi.stubEnv('NEXT_PUBLIC_THEME_TOGGLE', value)
    localStorage.setItem('teraswap-theme', 'light')
    mount()
    expect(screen.queryByRole('button')).toBeNull()
    expect(html()).toEqual({ dark: false, light: true, data: null })
    expect(themeColor()).toBe('#F5F0E8')
  })

  it.each(['dark', 'light', 'system'])('a stored %s behaves as before: the class follows it, data-theme never appears', (stored) => {
    vi.stubEnv('NEXT_PUBLIC_THEME_TOGGLE', '')
    osDark = false
    localStorage.setItem('teraswap-theme', stored)
    mount()
    expect(html()).toEqual({ dark: stored === 'dark', light: stored !== 'dark', data: null })
  })
})

describe('gate on', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_THEME_TOGGLE', 'true')
  })

  it('dark by default: the sun, "Switch to light theme", not pressed', () => {
    mount()
    const b = screen.getByRole('button', { name: 'Switch to light theme' })
    expect([b.getAttribute('aria-pressed'), b.getAttribute('title'), b.getAttribute('type')]).toEqual(['false', 'Switch to light theme', 'button'])
    expect(b.querySelector('circle')).not.toBeNull()
    expect(html()).toEqual({ dark: true, light: false, data: 'dark' })
    expect(themeColor()).toBe('#080B10')
    expect(localStorage.getItem('teraswap-theme')).toBeNull()
  })

  it('a press goes light and is stored; the next goes back to dark', () => {
    mount()
    fireEvent.click(screen.getByRole('button'))
    const b = screen.getByRole('button', { name: 'Switch to dark theme' })
    expect(b.getAttribute('aria-pressed')).toBe('true')
    expect(b.querySelector('circle')).toBeNull()
    expect(localStorage.getItem('teraswap-theme')).toBe('light')
    expect(html()).toEqual({ dark: false, light: true, data: 'light' })
    expect(themeColor()).toBe('#F4F1EA')
    fireEvent.click(b)
    expect(localStorage.getItem('teraswap-theme')).toBe('dark')
    expect(html()).toEqual({ dark: true, light: false, data: 'dark' })
    expect(themeColor()).toBe('#080B10')
  })

  it('a stored light is on screen from the first render (no dark frame)', () => {
    localStorage.setItem('teraswap-theme', 'light')
    document.documentElement.className = 'light'
    const seen: string[] = []
    const watch = new MutationObserver(() => seen.push(document.documentElement.className))
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    mount()
    const records = watch.takeRecords()
    watch.disconnect()
    expect(records.length + seen.length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Switch to dark theme' })).not.toBeNull()
    expect([...seen, document.documentElement.className]).not.toContain('dark')
    expect(html().data).toBe('light')
  })

  it('system is followed until the first press, which then stores an explicit choice', () => {
    osDark = false
    localStorage.setItem('teraswap-theme', 'system')
    mount()
    expect(html().data).toBe('light')
    act(() => osListeners.forEach((l) => l({ matches: true })))
    expect(html().data).toBe('dark')
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }))
    expect(localStorage.getItem('teraswap-theme')).toBe('light')
    expect(osListeners).toHaveLength(0)
  })
})

describe('the pre-paint script', () => {
  const run = () => new Function(THEME_PREPAINT_SCRIPT)()

  it.each([
    [null, true, 'dark'],
    [null, false, 'dark'],
    ['dark', false, 'dark'],
    ['light', true, 'light'],
    ['system', false, 'light'],
    ['system', true, 'dark'],
    ['nonsense', false, 'dark'],
  ])('stored %j with a dark OS %j gives %s', (stored, dark, expected) => {
    osDark = dark
    if (stored) localStorage.setItem('teraswap-theme', stored)
    run()
    expect(html()).toEqual({ dark: expected === 'dark', light: expected === 'light', data: expected })
    expect(themeColor()).toBe(expected === 'light' ? '#F4F1EA' : '#080B10')
  })

  it('a blocked storage leaves the page as it was', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked') } })
    expect(run).not.toThrow()
    expect(html()).toEqual({ dark: true, light: false, data: null })
  })
})
