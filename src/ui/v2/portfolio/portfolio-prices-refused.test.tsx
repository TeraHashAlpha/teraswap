// @vitest-environment jsdom
/**
 * [goal 171b / A124 S-3] ONLY the prices route answers 429 (its limit is shared with the DCA position cards), the tokens route answers: the
 * Portfolio page, v1 and v2, on the REAL `usePortfolio()`, says "Too many requests. Try again in N seconds.", disables "Try again", and sends
 * nothing to either route until the wait is over. Before this, a refusal of the prices route alone was only guarded by a test that made the
 * TOKENS route refuse: a prices 429 that set no wait (it would read "Failed to load portfolio." with the button enabled) passed every test.
 */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { expectedTotalText, portfolioFetch } from './portfolio-harness'

const h = vi.hoisted(() => ({ push: vi.fn() }))

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: '0xd44d00000000000000000000000000000000962d', isConnected: true, chain: { id: 1 } }),
  useBalance: () => ({ data: { value: 5n * 10n ** 17n, decimals: 18, symbol: 'ETH', formatted: '0.5' } }),
  useWriteContract: () => ({ writeContract: vi.fn(), data: undefined, error: null, reset: vi.fn() }),
  useWaitForTransactionReceipt: () => ({ isSuccess: false, isLoading: false }),
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
}))
vi.mock('@/hooks/useChainId', () => ({ useActiveChainId: () => 1 }))
vi.mock('@/hooks/useTokenBalances', () => ({ useTokenBalances: () => ({ balances: new Map(), isLoading: false, isError: false }) }))
vi.mock('@/hooks/useTokenImport', () => ({ useTokenImport: () => ({ importToken: vi.fn() }) }))
vi.mock('@/hooks/useActiveApprovals', () => ({ useActiveApprovals: () => ({ approvals: [], markRevoked: vi.fn() }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: h.push }) }))

import V1PortfolioTab from '@/components/PortfolioTab'
import { PortfolioTab as V2PortfolioTab } from './PortfolioTab'
import { _resetPortfolioReads } from '@/lib/portfolio-reads'
import { _resetPortfolioPricesClient } from '@/lib/portfolio-prices-client'

const NOW = Date.parse('2026-12-15T10:00:00Z')
const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0) }) }
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

let pricesRefused = false
let refusalMs = 41_000 // what the prices route asks the client to wait (X-RateLimit-Reset - now)
let sent = { tokens: 0, prices: 0 }
function installFetch() {
  const fixture = portfolioFetch()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/portfolio/tokens') sent.tokens += 1
    else sent.prices += 1
    if (url.pathname === '/api/portfolio/prices' && pricesRefused) {
      return new Response(JSON.stringify({ error: 'Rate limit exceeded. Try again in a minute.' }), { status: 429, headers: { 'X-RateLimit-Reset': String(Date.now() + refusalMs) } })
    }
    return fixture(input)
  }))
}

beforeEach(() => {
  cleanup()
  _resetPortfolioReads()
  _resetPortfolioPricesClient()
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  pricesRefused = false
  refusalMs = 41_000
  sent = { tokens: 0, prices: 0 }
  installFetch()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe.each([
  ['v1', V1PortfolioTab],
  ['v2', V2PortfolioTab],
] as const)('%s Portfolio: only the prices route refuses [goal 171b, A124 S-3]', (_ui, Tab) => {
  it('says how long to wait, disables "Try again", keeps the rows, and sends nothing to either route until the wait is over', async () => {
    const { container } = render(<Tab />)
    await settle()
    expect(container.textContent).toContain(expectedTotalText(1))
    expect(container.textContent).not.toContain('Failed to load portfolio.')

    pricesRefused = true
    await advance(60_000) // the page's own timer: the prices route refuses (41 s), the tokens route answers
    expect(within(container).getByText('Too many requests. Try again in 41 seconds.')).toBeTruthy()
    expect(container.textContent).not.toContain('Failed to load portfolio.')
    const tryAgain = within(container).getByText('Try again') as HTMLButtonElement
    expect(tryAgain.disabled).toBe(true)
    expect(container.textContent).toContain('USDC') // the rows and values on screen stay
    expect(container.textContent).toContain(expectedTotalText(1))

    const afterRefusal = { ...sent }
    fireEvent.click(tryAgain)
    await advance(10_000)
    expect(within(container).getByText('Too many requests. Try again in 31 seconds.')).toBeTruthy() // it counts down
    fireEvent.click(within(container).getByLabelText('Refresh portfolio')) // the header's button is not the wait's either: it sends nothing
    await settle()
    await advance(10_000)
    fireEvent.click(within(container).getByText('Try again'))
    await settle()
    expect(sent).toEqual(afterRefusal) // not one request to the tokens route or the prices route during the wait

    pricesRefused = false
    await advance(21_000) // 41 s after the refusal
    const again = within(container).getByText('Try again') as HTMLButtonElement
    expect(container.textContent).toContain('Failed to load portfolio.') // the wait is over: the old sentence, and the button asks again
    expect(again.disabled).toBe(false)
    fireEvent.click(again)
    await settle()
    expect(sent.prices).toBeGreaterThan(afterRefusal.prices)
    expect(container.textContent).not.toContain('Failed to load portfolio.')
  })

  it('the page\'s own 60 s timer inside a longer wait sends no prices either: the line keeps counting down', async () => {
    refusalMs = 100_000
    const { container } = render(<Tab />)
    await settle()
    pricesRefused = true
    await advance(60_000) // the timer: the prices route refuses and asks for 100 s
    expect(within(container).getByText('Too many requests. Try again in 100 seconds.')).toBeTruthy()
    const afterRefusal = sent.prices
    pricesRefused = false // a route that would answer now is still not asked: this tab was told to wait
    await advance(60_000) // the timer again, 40 s before the wait is over
    expect(sent.prices).toBe(afterRefusal)
    expect(within(container).getByText('Too many requests. Try again in 40 seconds.')).toBeTruthy()
    expect((within(container).getByText('Try again') as HTMLButtonElement).disabled).toBe(true)
    expect(container.textContent).toContain('USDC')
  })
})
