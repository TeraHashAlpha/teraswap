// @vitest-environment jsdom
/**
 * [goal 176 / A124b P-1] The Portfolio page, v1 and v2, on the REAL `usePortfolio()`: a discovery request that never answers is a failed
 * read after 20 s. The page says so, and "Try again" sends a NEW request instead of joining the one that is still out.
 */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { expectedTotalText, portfolioFetch } from './portfolio-harness'

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: '0xd44d00000000000000000000000000000000962d', isConnected: true, chain: { id: 1 } }),
  useBalance: () => ({ data: undefined }),
  useWriteContract: () => ({ writeContract: vi.fn(), data: undefined, error: null, reset: vi.fn() }),
  useWaitForTransactionReceipt: () => ({ isSuccess: false, isLoading: false }),
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
}))
vi.mock('@/hooks/useChainId', () => ({ useActiveChainId: () => 1 }))
vi.mock('@/hooks/useTokenBalances', () => ({ useTokenBalances: () => ({ balances: new Map(), isLoading: false, isError: false }) }))
vi.mock('@/hooks/useTokenImport', () => ({ useTokenImport: () => ({ importToken: vi.fn() }) }))
vi.mock('@/hooks/useActiveApprovals', () => ({ useActiveApprovals: () => ({ approvals: [], markRevoked: vi.fn() }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

import V1PortfolioTab from '@/components/PortfolioTab'
import { PortfolioTab as V2PortfolioTab } from './PortfolioTab'
import { _resetPortfolioReads } from '@/lib/portfolio-reads'
import { _resetPortfolioPricesClient } from '@/lib/portfolio-prices-client'

const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

/** A request nothing answers: like the browser's `fetch`, it ends only when the caller's signal aborts it. */
const hung = (init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
  })

/** The portfolio API from the shared fixture, but `discovery(n, init, answer)` decides what the n-th discovery read does. */
function installFetch(discovery: (n: number, init: RequestInit | undefined, answer: () => Promise<Response>) => Promise<Response>) {
  const fixture = portfolioFetch()
  const reads = { count: 0 }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input), 'http://localhost').pathname !== '/api/portfolio/tokens') return fixture(input)
    reads.count += 1
    return discovery(reads.count, init, () => fixture(input))
  }))
  return reads
}

beforeEach(() => {
  cleanup()
  _resetPortfolioReads()
  _resetPortfolioPricesClient()
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse('2026-12-16T10:00:00Z'))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe.each([
  ['v1', V1PortfolioTab],
  ['v2', V2PortfolioTab],
] as const)('%s Portfolio: a discovery request that never answers [goal 176]', (_ui, Tab) => {
  it('shows "Failed to load portfolio." after 20 s, and "Try again" sends a new request', async () => {
    const reads = installFetch((n, init, answer) => (n === 1 ? hung(init) : answer()))
    const { container } = render(<Tab />)
    await advance(19_999)
    expect(within(container).queryByText('Failed to load portfolio.')).toBeNull()
    await advance(1)
    expect(within(container).getByText('Failed to load portfolio.')).toBeTruthy()
    expect(reads.count).toBe(1)

    fireEvent.click(within(container).getByText('Try again'))
    await advance(0)
    expect(reads.count).toBe(2)
    expect(container.textContent).toContain('USDC')
    expect(within(container).queryByText('Failed to load portfolio.')).toBeNull()
  })

  it('an answer at 19 s is served', async () => {
    const reads = installFetch((_n, _init, answer) => new Promise((resolve) => setTimeout(() => resolve(answer()), 19_000)))
    const { container } = render(<Tab />)
    await advance(19_000)
    await advance(0)
    expect(container.textContent).toContain('USDC')
    // The native balance is not read in this rig, so the total is the fixture's less its 0.5 ETH.
    expect(container.textContent).not.toContain(expectedTotalText(1))
    expect(within(container).queryByText('Failed to load portfolio.')).toBeNull()
    await advance(1_000) // the limit's own moment: nothing changes
    expect(within(container).queryByText('Failed to load portfolio.')).toBeNull()
    expect(reads.count).toBe(1)
  })
})
