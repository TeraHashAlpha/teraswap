// @vitest-environment jsdom
/**
 * [feat/token-selector-arrows-stocks] v2 token sheet: arrow buttons on the category row and the popular row, and the Stocks
 * tab. v1's hooks are mocked only at the wallet boundary, as in token-sheet.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ chainId: 1 }))

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: '0x1111111111111111111111111111111111111111', isConnected: true, chain: { id: h.chainId, name: 'chain' } }),
  useBalance: () => ({ data: undefined }),
  useReadContracts: () => ({ data: [] }),
}))
vi.mock('@/hooks/useChainId', () => ({ useQuoteChainId: () => h.chainId, useActiveChainId: () => h.chainId }))
vi.mock('@/hooks/useTokenBalances', () => ({ useTokenBalances: () => ({ balances: new Map() }) }))
vi.mock('@/hooks/useTokenImport', () => ({
  useTokenImport: () => ({ importToken: vi.fn(), importing: false, error: null }),
  probeImportedToken: vi.fn(async () => 'ok'),
}))

import { act, cleanup, fireEvent, isInaccessible, render, screen, within } from '@testing-library/react'
import { installRowGeometry, placeChip, stubReducedMotion } from '@/test-utils/row-geometry'
import { CATEGORY_DISPLAY_ORDER } from '@/lib/tokens'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'
import { TokenSheet } from './TokenSheet'

let geometry: ReturnType<typeof installRowGeometry>

beforeEach(() => {
  h.chainId = 1
  geometry = installRowGeometry({ visible: 350, content: 300 })
  stubReducedMotion(false)
  localStorage.clear()
})
afterEach(() => {
  cleanup()
  geometry.restore()
  vi.unstubAllGlobals()
})

const open = (onSelect = vi.fn()) => render(<TokenSheet onSelect={onSelect} onClose={vi.fn()} />)
const categoryRow = () => screen.getByRole('group', { name: 'Filter tokens by category' })
const popularRow = () => document.querySelector('[data-popular]') as HTMLElement
/**
 * The arrow with this aria-label anywhere in the document, or `null` when there is none or it is hidden. Not `queryByRole`:
 * that works out the name and visibility of every button in the sheet, 100 ms or more after each re-render, and a test
 * asks up to nine times.
 */
const arrow = (name: string) => {
  const found = screen.queryByLabelText(name, { selector: 'button' })
  return found && !isInaccessible(found) ? found : null
}
const chips = () => within(categoryRow()).getAllByRole('button').map((b) => b.textContent)
const listed = () => Array.from(document.querySelectorAll('[data-token-list] li[data-token]')).map((li) => li.getAttribute('data-token')!)

describe.each([
  ['categories', categoryRow],
  ['popular tokens', popularRow],
])('the %s row arrows', (what, scroller) => {
  const left = () => arrow(`Scroll ${what} left`)
  const right = () => arrow(`Scroll ${what} right`)

  it('none while the row fits; only the side with more content once it overflows', () => {
    open()
    expect(left()).toBeNull()
    expect(right()).toBeNull()
    geometry.resize({ content: 900 })
    expect(right()).not.toBeNull()
    expect(left()).toBeNull()
    act(() => {
      scroller().scrollLeft = 200
    })
    expect(left()).not.toBeNull()
    expect(right()).not.toBeNull()
    act(() => {
      scroller().scrollLeft = 900
    })
    expect(left()).not.toBeNull()
    expect(right()).toBeNull()
  })

  it('a click moves this row, not the other, by 80% of the visible width, animated', () => {
    geometry.resize({ content: 900 })
    open()
    const rows = [categoryRow(), popularRow()]
    const still = rows.find((r) => r !== scroller())!
    fireEvent.click(right()!)
    expect(geometry.scrollBy).toHaveBeenLastCalledWith({ left: 280, behavior: 'smooth' })
    expect(scroller().scrollLeft).toBe(280)
    expect(still.scrollLeft).toBe(0)
    fireEvent.click(left()!)
    expect(scroller().scrollLeft).toBe(0)
  })

  it('with "reduce motion" a click moves the row without animation', () => {
    stubReducedMotion(true)
    geometry.resize({ content: 900 })
    open()
    fireEvent.click(right()!)
    expect(geometry.scrollBy).toHaveBeenLastCalledWith({ left: 280, behavior: 'instant' })
  })

  it('keyboard focus scrolls a cut-off chip fully into the row; a mouse press does not move the row', () => {
    geometry.resize({ content: 900 })
    open()
    const [first, second] = within(scroller()).getAllByRole('button')
    placeChip(scroller(), first, { left: 400, right: 511 }, { keyboard: false })
    act(() => first.focus())
    expect(scroller().scrollLeft).toBe(0)
    act(() => first.blur())
    placeChip(scroller(), first, { left: 400, right: 511 }, { keyboard: true })
    act(() => first.focus())
    expect(scroller().scrollLeft).toBe(61)
    act(() => {
      scroller().scrollLeft = 200
    })
    placeChip(scroller(), second, { left: 60, right: 171 }, { keyboard: true })
    act(() => second.focus())
    expect(scroller().scrollLeft).toBe(160)
  })

  it('arrows are real buttons beside the scroller, and keyboard focus is handed over when one runs out', () => {
    geometry.resize({ content: 600 })
    open()
    const button = right()!
    expect(button.tagName).toBe('BUTTON')
    expect(button.getAttribute('type')).toBe('button')
    expect(scroller().contains(button)).toBe(false)
    act(() => button.focus())
    fireEvent.click(button)
    expect(right()).toBeNull()
    expect(document.activeElement).toBe(left())
  })
})

describe('the popular row arrows follow the row', () => {
  it('a category filter hides the popular row and its arrows; clearing it brings both back', () => {
    geometry.resize({ content: 900 })
    open()
    expect(arrow('Scroll popular tokens right')).not.toBeNull()
    const chip = within(categoryRow()).getAllByRole('button')[0]
    fireEvent.click(chip)
    expect(arrow('Scroll popular tokens right')).toBeNull()
    expect(arrow('Scroll categories right')).not.toBeNull()
    fireEvent.click(chip)
    expect(arrow('Scroll popular tokens right')).not.toBeNull()
    expect(arrow('Scroll popular tokens left')).toBeNull()
  })
})

describe('Stocks tab', () => {
  const stocksOf = (chainId: 8453 | 42161) =>
    GENERATED_TOKEN_CATALOG[chainId].filter((t) => t.category === 'Stocks').map((t) => t.address.toLowerCase())

  it('shows on Base and Arbitrum in the CATEGORY_DISPLAY_ORDER position, and not on Ethereum', () => {
    for (const chainId of [8453, 42161, 1]) {
      h.chainId = chainId
      open()
      const shown = chips()
      if (chainId === 1) expect(shown).not.toContain('Stocks')
      else expect(shown).toContain('Stocks')
      expect(shown).toEqual(CATEGORY_DISPLAY_ORDER.filter((c) => shown.includes(c)))
      cleanup()
    }
  })

  it.each([8453, 42161] as const)('chain %i: the tab lists every stock token of the chain; the default view lists none', (chainId) => {
    h.chainId = chainId
    const expected = stocksOf(chainId)
    open()
    const defaultView = listed()
    expect(defaultView.length).toBeGreaterThan(5)
    expect(defaultView.filter((a) => expected.includes(a))).toEqual([])
    fireEvent.click(within(categoryRow()).getByText('Stocks'))
    expect(expected.length).toBeGreaterThan(0)
    expect([...listed()].sort()).toEqual([...expected].sort())
    fireEvent.click(within(categoryRow()).getByText('Stocks'))
    expect(listed()).toEqual(defaultView)
  })

  it('search stays inside the tab; choosing a row hands back the catalog token', () => {
    h.chainId = 8453
    const apple = GENERATED_TOKEN_CATALOG[8453].find((t) => t.symbol === 'AAPLC')!
    const onSelect = vi.fn()
    open(onSelect)
    fireEvent.click(within(categoryRow()).getByText('Stocks'))
    const input = screen.getByLabelText(/Search name, symbol or paste address/)
    fireEvent.change(input, { target: { value: 'aerodrome' } })
    expect(listed()).toEqual([])
    fireEvent.change(input, { target: { value: 'aaplc' } })
    expect(listed()).toEqual([apple.address.toLowerCase()])
    fireEvent.click(document.querySelector('[data-token-list] button[data-token-row]') as HTMLElement)
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ address: apple.address, symbol: 'AAPLC', category: 'Stocks' }))
  })
})
