// @vitest-environment jsdom
/**
 * [fix/remove-post-execution-claim round 2, A112 S-2] The three grids round 1 re-columned when a cell left them must keep
 * fitting their cells: at every breakpoint the column count is at most the cell count and divides it, so no column stays
 * empty and no row is left half full. Grids read from the RENDERED class names, cells from the rendered children, so a
 * cell added or removed later (a new stat, a new check card) without its grid turns this red.
 *   v1 LandingBelowFold security stats   `grid grid-cols-1 sm:grid-cols-2`   (was sm:grid-cols-3)
 *   v2 Sections security checks list    `grid` (one column)                (was sm:grid-cols-2)
 *   v2 Sections security stats          `grid grid-cols-1 sm:grid-cols-3`   (was grid-cols-2 lg:grid-cols-4)
 */
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// v1 reads matchMedia / IntersectionObserver at module load; both must exist before it is imported.
vi.hoisted(() => {
  window.matchMedia = ((query: string) => ({
    matches: /prefers-reduced-motion: reduce/.test(query),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  class IO {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = IO
})

vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: false, chain: undefined }),
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
  useBlockNumber: () => ({ data: 23_541_870n }),
}))
vi.mock('next/navigation', () => ({ usePathname: () => '/', useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/ui/v2/font-loader', () => ({ v2FontClassNames: 'font-vars', v2BodyFontFamily: 'body-font' }))
vi.mock('@/hooks/useChainId', () => ({ useQuoteChainId: () => 1 }))
vi.mock('@/lib/sounds', async () => ({ ...(await vi.importActual<typeof import('@/lib/sounds')>('@/lib/sounds')), playTouchMP3: vi.fn() }))

import LandingBelowFold from '@/components/LandingBelowFold'
import { SecuritySection } from '@/ui/v2/landing/Sections'

const BREAKPOINT = /^(?:(sm|md|lg|xl|2xl):)?grid-cols-(\d+|\[[^\]]+\])$/

/** Columns per breakpoint ('' = base). A `grid` with no base grid-cols has one column; an arbitrary template counts its tracks. */
function columnsByBreakpoint(className: string): Map<string, number> {
  const tokens = className.split(/\s+/).filter(Boolean)
  if (!tokens.includes('grid')) throw new Error(`not a grid: ${className}`)
  const cols = new Map<string, number>([['', 1]])
  for (const t of tokens) {
    const m = t.match(BREAKPOINT)
    if (!m) continue
    const value = m[2]
    cols.set(m[1] ?? '', value.startsWith('[') ? value.slice(1, -1).split('_').length : Number(value))
  }
  return cols
}

/** Breakpoints whose columns do not fit `cells`: more columns than cells, or a last row left part empty. */
function misfits(className: string, cells: number): string[] {
  return [...columnsByBreakpoint(className)]
    .filter(([, n]) => n > cells || cells % n !== 0)
    .map(([bp, n]) => `${bp || 'base'}: ${n} columns for ${cells} cells`)
}

/** The innermost grid element inside `root` with a direct child that contains `text` (an outer layout grid also does). */
function gridHolding(root: Element, text: string): HTMLElement {
  const holding = [...root.querySelectorAll<HTMLElement>('.grid')].filter((g) =>
    [...g.children].some((c) => (c.textContent ?? '').includes(text)),
  )
  const innermost = holding.filter((g) => !holding.some((other) => other !== g && g.contains(other)))
  expect(innermost, `one innermost grid holds "${text}"`).toHaveLength(1)
  return innermost[0]
}

afterEach(cleanup)

describe('the grids round 1 re-columned fit their cells, v1 and v2', () => {
  it('v1 security stats', () => {
    const { container } = render(<LandingBelowFold onLaunchApp={() => {}} />)
    const security = container.querySelector('section#security')
    expect(security).not.toBeNull()
    const grid = gridHolding(security!, 'Independent verification checks')
    expect(grid.children.length).toBeGreaterThan(0)
    expect(misfits(grid.className, grid.children.length)).toEqual([])
  })

  it.each([
    ['security checks list', 'Chainlink Oracle Check'],
    ['security stats', 'Independent verification checks'],
  ])('v2 %s', (_name, text) => {
    const { container } = render(<SecuritySection />)
    const grid = gridHolding(container, text)
    expect(grid.children.length).toBeGreaterThan(0)
    expect(misfits(grid.className, grid.children.length)).toEqual([])
  })
})

describe('the fit rule itself', () => {
  it('reads base, breakpoint and arbitrary columns', () => {
    expect([...columnsByBreakpoint('grid gap-4')]).toEqual([['', 1]])
    expect([...columnsByBreakpoint('mt-12 grid grid-cols-1 gap-6 sm:grid-cols-2')]).toEqual([['', 1], ['sm', 2]])
    expect([...columnsByBreakpoint('grid grid-cols-2 lg:grid-cols-[1fr_1fr_2fr]')]).toEqual([['', 2], ['lg', 3]])
    expect(() => columnsByBreakpoint('flex gap-4')).toThrow(/not a grid/)
  })

  it('round 1 before-states are misfits once the cell left; the after-states fit', () => {
    expect(misfits('mt-12 grid grid-cols-1 gap-6 sm:grid-cols-3', 2)).toEqual(['sm: 3 columns for 2 cells'])
    expect(misfits('grid list-none gap-4 sm:grid-cols-2', 1)).toEqual(['sm: 2 columns for 1 cells'])
    expect(misfits('grid grid-cols-2 gap-x-4 gap-y-6 lg:grid-cols-4', 3)).toEqual(['base: 2 columns for 3 cells', 'lg: 4 columns for 3 cells'])
    expect(misfits('mt-12 grid grid-cols-1 gap-6 sm:grid-cols-2', 2)).toEqual([])
    expect(misfits('grid list-none gap-4', 1)).toEqual([])
    expect(misfits('grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-3', 3)).toEqual([])
  })
})
