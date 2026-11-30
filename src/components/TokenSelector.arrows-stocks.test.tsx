// @vitest-environment jsdom
/**
 * [feat/token-selector-arrows-stocks] v1 TokenSelector: arrow buttons on the category row, and the Stocks tab.
 * v1's popular chips wrap (every chip is visible), so they have no arrows (owner decision).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ chainId: 1 }))

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: '0x1111111111111111111111111111111111111111', isConnected: true, chain: { id: h.chainId, name: 'chain' } }),
  useBalance: () => ({ data: undefined, isLoading: false, isError: false }),
  useReadContracts: () => ({ data: [], isLoading: false, isError: false }),
}))
vi.mock('./TokenAddressBadge', () => ({
  default: ({ address }: { address: string }) => <div data-testid="address-badge">{address}</div>,
}))
vi.mock('@/hooks/useTokenImport', () => ({
  useTokenImport: () => ({ importToken: vi.fn(), importing: false, error: null }),
  probeImportedToken: vi.fn(async () => 'ok'),
}))

import { renderWithProviders, fireEvent, screen, within, cleanup, act } from '@/test-utils/render'
import { installRowGeometry, placeChip, stubReducedMotion } from '@/test-utils/row-geometry'
import TokenSelector from './TokenSelector'
import { CATEGORY_DISPLAY_ORDER } from '@/lib/tokens'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'

let geometry: ReturnType<typeof installRowGeometry>

beforeEach(() => {
  h.chainId = 1
  geometry = installRowGeometry({ visible: 350, content: 300 })
  stubReducedMotion(false)
})
afterEach(() => {
  cleanup()
  geometry.restore()
  vi.unstubAllGlobals()
})

const open = (props: { onSelect?: () => void; disabledAddress?: string } = {}) => {
  const view = renderWithProviders(<TokenSelector selected={null} onSelect={props.onSelect ?? vi.fn()} disabledAddress={props.disabledAddress} />)
  fireEvent.click(screen.getByText('Select'))
  return view
}
const row = () => screen.getByRole('group', { name: 'Filter tokens by category' })
const arrow = (name: string) => screen.queryByRole('button', { name })
const left = () => arrow('Scroll categories left')
const right = () => arrow('Scroll categories right')
const chips = () => within(row()).getAllByRole('button').map((b) => b.textContent)
const listed = () => screen.queryAllByTestId('address-badge').map((e) => e.textContent!.toLowerCase())

describe('category row arrows', () => {
  it('none while the row fits; only the side with more content once it overflows; none on the wrapping popular row', () => {
    open()
    expect(left()).toBeNull()
    expect(right()).toBeNull()

    geometry.resize({ content: 900 })
    expect(right()).not.toBeNull()
    expect(left()).toBeNull()

    act(() => {
      row().scrollLeft = 200
    })
    expect(left()).not.toBeNull()
    expect(right()).not.toBeNull()

    act(() => {
      row().scrollLeft = 900
    })
    expect(left()).not.toBeNull()
    expect(right()).toBeNull()

    // v1's popular chips wrap, so there is nothing to scroll there.
    expect(screen.queryByRole('button', { name: /scroll popular/i })).toBeNull()

    geometry.resize({ content: 300 })
    expect(left()).toBeNull()
    expect(right()).toBeNull()
  })

  it('a click moves the row by 80% of the visible width, animated', () => {
    geometry.resize({ content: 900 })
    open()
    fireEvent.click(right()!)
    expect(geometry.scrollBy).toHaveBeenLastCalledWith({ left: 280, behavior: 'smooth' })
    expect(row().scrollLeft).toBe(280)
    fireEvent.click(left()!)
    expect(geometry.scrollBy).toHaveBeenLastCalledWith({ left: -280, behavior: 'smooth' })
    expect(row().scrollLeft).toBe(0)
  })

  it('with "reduce motion" a click moves the row without animation', () => {
    stubReducedMotion(true)
    geometry.resize({ content: 900 })
    open()
    fireEvent.click(right()!)
    expect(geometry.scrollBy).toHaveBeenLastCalledWith({ left: 280, behavior: 'instant' })
  })

  it('arrows are real buttons beside the scroller, never inside or over it', () => {
    geometry.resize({ content: 900 })
    open()
    const button = right()!
    expect(button.tagName).toBe('BUTTON')
    expect(button.getAttribute('type')).toBe('button')
    expect(button.getAttribute('tabindex')).toBeNull() // natively focusable
    expect(row().contains(button)).toBe(false)
    expect(button.className).not.toMatch(/\babsolute\b/) // takes its own space in the row
  })

  it('an arrow that runs out of content hands keyboard focus to the other arrow', () => {
    geometry.resize({ content: 600 }) // one click reaches the end
    open()
    act(() => right()!.focus())
    fireEvent.click(document.activeElement!)
    expect(right()).toBeNull()
    expect(document.activeElement).toBe(left())
    fireEvent.click(document.activeElement!)
    expect(left()).toBeNull()
    expect(document.activeElement).toBe(right())
  })

  it('keyboard focus scrolls a cut-off chip fully into the row; a mouse press does not move the row', () => {
    geometry.resize({ content: 900 })
    open()
    const [first, second] = within(row()).getAllByRole('button')

    placeChip(row(), first, { left: 400, right: 511 }, { keyboard: false })
    act(() => first.focus())
    expect(row().scrollLeft).toBe(0) // moving the row on mouse-down would slide the chip from under the click
    act(() => first.blur())

    placeChip(row(), first, { left: 400, right: 511 }, { keyboard: true })
    act(() => first.focus())
    expect(row().scrollLeft).toBe(61) // cut off on the right

    act(() => {
      row().scrollLeft = 200
    })
    placeChip(row(), second, { left: 60, right: 171 }, { keyboard: true })
    act(() => second.focus())
    expect(row().scrollLeft).toBe(160) // cut off on the left
  })

  it('the vertical mouse wheel still scrolls the category row', () => {
    geometry.resize({ content: 900 })
    open()
    fireEvent.wheel(row(), { deltaY: 100 })
    expect(row().scrollLeft).toBe(100)
    expect(left()).not.toBeNull() // and the arrows follow the wheel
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

    fireEvent.click(within(row()).getByText('Stocks'))
    expect(expected.length).toBeGreaterThan(0)
    expect([...listed()].sort()).toEqual([...expected].sort())

    // pressing it again is the default view again, unchanged
    fireEvent.click(within(row()).getByText('Stocks'))
    expect(listed()).toEqual(defaultView)
  })

  it('search inside the tab stays inside it; choosing a row hands back the catalog token; the other side is never listed', () => {
    h.chainId = 8453
    const apple = GENERATED_TOKEN_CATALOG[8453].find((t) => t.symbol === 'AAPLC')!
    const tesla = GENERATED_TOKEN_CATALOG[8453].find((t) => t.symbol === 'TSLAC')!
    const onSelect = vi.fn()
    open({ onSelect, disabledAddress: tesla.address })
    fireEvent.click(within(row()).getByText('Stocks'))
    expect(listed()).toContain(apple.address.toLowerCase())
    expect(listed()).not.toContain(tesla.address.toLowerCase())

    const input = screen.getByPlaceholderText(/search name, symbol/i)
    fireEvent.change(input, { target: { value: 'aerodrome' } })
    expect(listed()).toEqual([])
    fireEvent.change(input, { target: { value: 'aaplc' } })
    expect(listed()).toEqual([apple.address.toLowerCase()])
    fireEvent.click(screen.getByText('AAPLC'))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ address: apple.address, symbol: 'AAPLC', category: 'Stocks' }))
  })
})
