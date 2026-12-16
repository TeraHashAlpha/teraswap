// @vitest-environment jsdom
/**
 * [goal 171b / A124 S-1] The Portfolio page, v1 and v2, on the REAL `usePortfolio()` (fake wallet, RPC and API): everything the page shows
 * belongs to ONE wallet on ONE chain. When the wallet changes (same chain) nothing of the previous wallet stays on the page: not its rows,
 * not its total, not "Last updated", not its error, and its failures do not count toward the next wallet's.
 *
 * Each case runs for v1's tab and v2's tab, the same words in both.
 */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { expectedTotalText, portfolioFetch, WALLET } from './portfolio-harness'

const OTHER = '0x2222222222222222222222222222222222222222' as const
const MULTICALL_MARK = '7 777 777.0000' // what the multicall fallback's fixture holds: nothing a discovery read ever says

const h = vi.hoisted(() => ({
  address: '0xd44d00000000000000000000000000000000962d' as string,
  native: true,
  chainId: 1,
  push: vi.fn(),
}))

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: h.address, isConnected: true, chain: { id: h.chainId } }),
  useBalance: () => ({ data: h.native ? { value: 5n * 10n ** 17n, decimals: 18, symbol: 'ETH', formatted: '0.5' } : undefined }),
  useWriteContract: () => ({ writeContract: vi.fn(), data: undefined, error: null, reset: vi.fn() }),
  useWaitForTransactionReceipt: () => ({ isSuccess: false, isLoading: false }),
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
}))
vi.mock('@/hooks/useChainId', () => ({ useActiveChainId: () => h.chainId }))
// The multicall fallback: when it is the page's source it holds one mainnet USDC balance no discovery read ever reports.
vi.mock('@/hooks/useTokenBalances', () => ({
  useTokenBalances: (enabled: boolean = true) => ({
    balances: enabled
      ? new Map([['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', { raw: 7_777_777n * 10n ** 6n, formatted: '7 777 777.0000' }]])
      : new Map(),
    isLoading: false,
    isError: false,
  }),
}))
vi.mock('@/hooks/useTokenImport', () => ({ useTokenImport: () => ({ importToken: vi.fn() }) }))
vi.mock('@/hooks/useActiveApprovals', () => ({ useActiveApprovals: () => ({ approvals: [], markRevoked: vi.fn() }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: h.push }) }))

import V1PortfolioTab from '@/components/PortfolioTab'
import { PortfolioTab as V2PortfolioTab } from './PortfolioTab'
import { _resetPortfolioReads } from '@/lib/portfolio-reads'
import { _resetPortfolioPricesClient } from '@/lib/portfolio-prices-client'
import { PORTFOLIO_TRUNCATED_NOTE } from '@/lib/portfolio-view'

const NOW = Date.parse('2026-12-15T10:00:00Z')
const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0) }) }
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => Promise.resolve(new Response(JSON.stringify(body), { status, headers }))
const never = () => new Promise<Response>(() => {})

/**
 * Wallet `WALLET` is answered by the shared fixture, or by `answerWallet(n, fixtureAnswer)` when a case gives one; the other wallet by
 * `answerOther(n)`, n = how many reads it has had.
 */
function installFetch(
  answerOther: (n: number) => Promise<Response>,
  answerWallet?: (n: number, fixtureAnswer: () => Promise<Response>) => Promise<Response>,
) {
  const fixture = portfolioFetch()
  const reads = { [WALLET.toLowerCase()]: 0, [OTHER]: 0 }
  const prices = { calls: 0 }
  const f = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/portfolio/tokens') {
      const wallet = (url.searchParams.get('address') ?? '').toLowerCase()
      reads[wallet] = (reads[wallet] ?? 0) + 1
      if (wallet === OTHER) return answerOther(reads[wallet])
      if (answerWallet) return answerWallet(reads[wallet], () => fixture(input))
    } else {
      prices.calls += 1
    }
    return fixture(input)
  })
  vi.stubGlobal('fetch', f)
  return { reads, prices }
}

beforeEach(() => {
  cleanup()
  _resetPortfolioReads()
  _resetPortfolioPricesClient()
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  h.address = WALLET
  h.native = true
  h.chainId = 1
  h.push.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe.each([
  ['v1', V1PortfolioTab],
  ['v2', V2PortfolioTab],
] as const)('%s Portfolio: one wallet on one chain [goal 171b, A124 S-1]', (_ui, Tab) => {
  /** Whatever of wallet A can show on a page: its rows, its total, and (while B has no read of its own) a time. */
  const A_ROWS = ['USDC', 'WBTC', 'ETHFI', expectedTotalText(1)]
  const expectNothingOfA = (root: HTMLElement, label: string, { time = true }: { time?: boolean } = {}) => {
    const text = root.textContent ?? ''
    for (const mark of time ? [...A_ROWS, 'Last updated'] : A_ROWS) expect({ label, mark, found: text.includes(mark) }).toEqual({ label, mark, found: false })
  }

  it('A loaded, B\'s discovery answers 500, then 429, then never answers: at no moment is a row, the total or a time of A on screen under B', async () => {
    const { reads } = installFetch((n) => (n === 1 ? reply(500, {}) : n === 2 ? reply(429, {}, { 'X-RateLimit-Reset': String(Date.now() + 70_000) }) : never()))
    const { container, rerender } = render(<Tab />)
    await settle()
    expect(container.textContent).toContain('USDC') // A is on screen
    expect(container.textContent).toContain(expectedTotalText(1))
    expect(container.textContent).toContain('Last updated')

    h.address = OTHER
    h.native = false // B's native balance is not known: any row or value on the page can only be A's
    rerender(<Tab />)
    expectNothingOfA(container, 'render after the switch')
    await settle()
    expect(within(container).getByText('Failed to load portfolio.')).toBeTruthy() // B's 500
    expectNothingOfA(container, 'B 500')
    await advance(60_000) // the page's own timer: B's 429
    expect(within(container).getByText(/^Too many requests\. Try again in \d+ seconds?\.$/)).toBeTruthy()
    expectNothingOfA(container, 'B 429')
    await advance(60_000) // B's third read never answers
    expectNothingOfA(container, 'B never answers (+120 s)')
    await advance(60_000)
    expectNothingOfA(container, 'B never answers (+180 s)')
    expect(reads[WALLET.toLowerCase()]).toBe(1)
  })

  it('A -> B -> A inside 60 s: A comes back at once from its kept answer, with no third request, and B never shows A\'s rows', async () => {
    const { reads, prices } = installFetch(() => reply(200, { tokens: [{ address: '0x00000000000000000000000000000000000b0b0b', symbol: 'BBB', name: 'B token', decimals: 6, logoURI: null, balance: '5000000000', isDefault: false }] }))
    const { container, rerender } = render(<Tab />)
    await settle()
    expect(container.textContent).toContain('USDC')

    h.address = OTHER
    h.native = false
    rerender(<Tab />)
    expectNothingOfA(container, 'render after the switch to B')
    await settle()
    expectNothingOfA(container, 'B loaded', { time: false }) // B has its own read now, so it has its own time

    const before = { a: reads[WALLET.toLowerCase()], b: reads[OTHER], prices: prices.calls }
    await advance(20_000)
    h.address = WALLET
    h.native = true
    rerender(<Tab />)
    expect(container.textContent).toContain('USDC') // A's kept answer, at once
    expect(container.textContent).toContain(expectedTotalText(1))
    expect(container.textContent).not.toContain('BBB')
    await settle()
    expect(reads[WALLET.toLowerCase()]).toBe(before.a)
    expect(reads[OTHER]).toBe(before.b)
    expect(prices.calls).toBe(before.prices)
  })

  it('B\'s first failure after a switch behaves as a first load: the error alone; the second one falls back to the multicall, B\'s own', async () => {
    installFetch(() => reply(502, {}))
    const { container, rerender } = render(<Tab />)
    await settle()
    expect(container.textContent).toContain('USDC')

    h.address = OTHER
    h.native = false
    rerender(<Tab />)
    await settle()
    expect(within(container).getByText('Failed to load portfolio.')).toBeTruthy()
    expectNothingOfA(container, 'B first failure')
    expect(container.textContent).not.toContain(MULTICALL_MARK)

    fireEvent.click(within(container).getByText('Try again'))
    await settle()
    await settle()
    expect(container.textContent).toContain(MULTICALL_MARK) // B's second failure: the fallback, as a first load
    expect(container.textContent).not.toContain('Failed to load portfolio.')
  })

  it('A\'s DISCOVERY fails with its rows on screen; B\'s first read is slow, then one never answers: A\'s "Failed to load portfolio." is never on screen under B [A124b R2-1, N8]', async () => {
    const bRead1 = () => new Promise<Response>((resolve) => {
      setTimeout(() => resolve(new Response(JSON.stringify({ tokens: [{ address: '0x00000000000000000000000000000000000b0b0b', symbol: 'BBB', name: 'B token', decimals: 6, logoURI: null, balance: '5000000000', isDefault: false }] }), { status: 200 })), 5_000)
    })
    const { reads } = installFetch((n) => (n === 1 ? bRead1() : never()), (n, fixtureAnswer) => (n === 1 ? fixtureAnswer() : reply(502, {})))
    const { container, rerender } = render(<Tab />)
    await settle()
    expect(container.textContent).toContain('USDC')
    await advance(60_000) // the page's timer: A's DISCOVERY read answers 502 (its prices read answers)
    expect(reads[WALLET.toLowerCase()]).toBe(2)
    expect(within(container).getByText('Failed to load portfolio.')).toBeTruthy() // A's error...
    expect(container.textContent).toContain('USDC') // ...with A's rows

    h.address = OTHER
    h.native = false
    rerender(<Tab />)
    expect(container.textContent).not.toContain('Failed to load portfolio.') // the render after the switch
    await settle()
    expect(reads[OTHER]).toBe(1) // B's first read is open: it answers at +5 s
    expect(container.textContent).not.toContain('Failed to load portfolio.')
    await advance(4_000)
    expect(container.textContent).not.toContain('Failed to load portfolio.')
    await advance(1_000) // B's first read lands: B's one token, unpriced, so the page says so (and hides it)
    expect(container.textContent).toContain('No token in this wallet is worth $1.00 or more.')
    expectNothingOfA(container, 'B loaded', { time: false })
    expect(container.textContent).not.toContain('Failed to load portfolio.')
    await advance(60_000) // the page's timer: B's second read never answers
    expect(reads[OTHER]).toBe(2)
    expect(container.textContent).not.toContain('Failed to load portfolio.')
  })

  it('A\'s answer says its list may be incomplete; B\'s read answers 500, then one never answers: A\'s note is never on screen under B [A124b R2-1, N14]', async () => {
    const { reads } = installFetch(
      (n) => (n === 1 ? reply(500, {}) : never()),
      async (_n, fixtureAnswer) => reply(200, { ...(await (await fixtureAnswer()).json()), truncated: true }),
    )
    const { container, rerender } = render(<Tab />)
    await settle()
    expect(within(container).getByText(PORTFOLIO_TRUNCATED_NOTE)).toBeTruthy() // A's note, with A's rows
    expect(container.textContent).toContain('USDC')
    const noteOfA = (label: string) => {
      expect({ label, text: (container.textContent ?? '').includes(PORTFOLIO_TRUNCATED_NOTE) }).toEqual({ label, text: false })
      expect({ label, box: container.querySelector('[data-testid="portfolio-truncated"]') }).toEqual({ label, box: null })
    }

    h.address = OTHER
    h.native = false
    rerender(<Tab />)
    noteOfA('render after the switch')
    await settle()
    expect(reads[OTHER]).toBe(1)
    expect(within(container).getByText('Failed to load portfolio.')).toBeTruthy() // B's own 500
    noteOfA('B 500')
    await advance(60_000) // the page's timer: B's second read never answers
    expect(reads[OTHER]).toBe(2)
    noteOfA('B never answers (+60 s)')
    await advance(60_000)
    noteOfA('B never answers (+120 s)')
  })
})
