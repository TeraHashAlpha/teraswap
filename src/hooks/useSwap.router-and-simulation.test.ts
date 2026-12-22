// @vitest-environment jsdom
/**
 * [goal 174] The single swap in the browser:
 *  - commit 4: the swap target is checked against the SOURCE's own routers (validateRouterAddress is REAL here): another
 *    source's router, on the chain's list, is refused before anything is built;
 *  - commit 5: a DIRECT route (no FeeCollector in the path) whose simulation is inconclusive is simulated once more; still
 *    inconclusive, the swap stops before the wallet prompt with "Simulation unavailable. Swap stopped for safety. Try again.",
 *    and is not walked to another source. A FEE-ROUTED route keeps today's behaviour: one simulation, the fail-open warning.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockSendTransaction = vi.fn()
vi.mock('wagmi', () => ({
  useAccount: vi.fn(() => ({ address: '0x1111111111111111111111111111111111111111' })),
  useChainId: vi.fn(() => 1),
  useSendTransaction: vi.fn(() => ({ sendTransaction: mockSendTransaction, data: undefined, error: null, reset: vi.fn() })),
  useWaitForTransactionReceipt: vi.fn(() => ({ data: undefined, isSuccess: false, isError: false })),
  useSignTypedData: vi.fn(() => ({ signTypedDataAsync: vi.fn() })),
}))
vi.mock('@/lib/rpc', () => ({ getPrivateClient: vi.fn(() => ({ call: vi.fn(async () => '0x') })) }))

const mockUsesFeeCollector = vi.fn<(...a: unknown[]) => boolean>(() => false)
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  // validateRouterAddress stays REAL: it is what commit 4 changed.
  return { ...actual, usesFeeCollector: (...a: unknown[]) => mockUsesFeeCollector(...a), submitCowOrder: vi.fn(), pollCowOrderStatus: vi.fn() }
})
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: () => ({ valid: true, extracted: '0x1111111111111111111111111111111111111111', implicitRecipient: false }),
  validateCallDataRecipientAsync: async () => ({ valid: true, extracted: '0x1111111111111111111111111111111111111111', implicitRecipient: false }),
}))
const mockSimulateSwapTx = vi.fn<(...a: unknown[]) => Promise<{ success: boolean; error?: string; simulated?: boolean }>>(
  async () => ({ success: true, simulated: true }),
)
vi.mock('@/lib/swap-simulation', async () => {
  const actual = await vi.importActual<typeof import('@/lib/swap-simulation')>('@/lib/swap-simulation')
  return { ...actual, simulateSwapTx: (...a: unknown[]) => mockSimulateSwapTx(...a) }
})
vi.mock('@/lib/analytics', () => ({ logSwapToSupabase: vi.fn(), updateSwapStatus: vi.fn() }))
vi.mock('@/lib/wallet-activity-tracker', () => ({ trackWalletActivity: vi.fn() }))

import { renderHook, act } from '@testing-library/react'
import { resetFailedSources } from '@/lib/failed-sources'
import { useSwap, type QuoteToAmountBySource } from './useSwap'
import { KNOWN_SWAP_SELECTORS } from '@/lib/swap-selectors'
import { ROUTER_WHITELIST_BY_CHAIN, getRouterWhitelist } from '@/lib/chains/routers'
import type { AggregatorName } from '@/lib/constants'
import type { Token } from '@/lib/tokens'

const TOKEN_IN: Token = { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, logoURI: '', category: 'Native' }
const TOKEN_OUT: Token = { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', name: 'USD Coin', decimals: 6, logoURI: '', category: 'Stablecoin' }
const KNOWN_SELECTOR = Array.from(KNOWN_SWAP_SELECTORS)[0]
const QUOTE = '2950000000'
const STOPPED = 'Simulation unavailable. Swap stopped for safety. Try again.'
const quotes = (source: AggregatorName): QuoteToAmountBySource => ({ [source]: QUOTE })
const router = (source: string) => ROUTER_WHITELIST_BY_CHAIN[1][source]

function mockSwapFetch(source: string, to: string) {
  return vi.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
    source, toAmount: QUOTE, estimatedGas: 150_000, gasUsd: 5, routes: [],
    tx: { to, data: `${KNOWN_SELECTOR}${'0'.repeat(128)}`, value: '0', gas: 200_000 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
}
const INCONCLUSIVE = { success: true, simulated: false }
const PASSED = { success: true, simulated: true }

async function run(source: AggregatorName, fallbacks: AggregatorName[] = []) {
  const hook = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes(source)))
  await act(async () => { await hook.result.current.execute(source, fallbacks) })
  return hook.result
}

beforeEach(() => {
  resetFailedSources() // each test is a new tab
  vi.clearAllMocks()
  mockUsesFeeCollector.mockImplementation(() => false)
  mockSimulateSwapTx.mockReset() // drops any answer a test queued and did not use (clearAllMocks keeps them)
  mockSimulateSwapTx.mockResolvedValue(PASSED)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('[goal 174] useSwap: the swap target must be the source\'s own router (commit 4)', () => {
  it('control: 1inch with its own router reaches the confirmation step', async () => {
    mockSwapFetch('1inch', router('1inch'))
    const result = await run('1inch')
    expect(result.current.status).toBe('confirming')
    expect(result.current.pendingSwap).not.toBeNull()
  })

  it('(b) 1inch answering with velora\'s router (on the chain list) is refused before anything is built', async () => {
    const other = router('velora')
    expect(getRouterWhitelist(1)).toContain(other.toLowerCase())
    mockSwapFetch('1inch', other)
    const result = await run('1inch')
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toContain('NOT in the router whitelist')
    expect(result.current.pendingSwap).toBeNull()
    expect(mockSimulateSwapTx).not.toHaveBeenCalled()
    act(() => { result.current.confirmSwap() })
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })
})

describe('[goal 174] useSwap: a direct route whose simulation stays inconclusive stops before the wallet (commit 5)', () => {
  it('direct, inconclusive twice: simulated twice, stopped with the message, no pending swap, the wallet never asked', async () => {
    mockSwapFetch('0x', router('0x'))
    mockSimulateSwapTx.mockResolvedValue(INCONCLUSIVE)
    const result = await run('0x')
    expect(mockSimulateSwapTx).toHaveBeenCalledTimes(2)
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toBe(STOPPED)
    expect(result.current.pendingSwap).toBeNull()
    expect(result.current.simulationSkipped).toBe(false)
    expect(result.current.simulationPassed).toBeNull() // neither "passed" nor "caught a revert": it did not run
    act(() => { result.current.confirmSwap() })
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('a stop after a swap whose simulation caught a revert does not keep showing that revert (simulationPassed back to null)', async () => {
    mockSwapFetch('0x', router('0x'))
    const hook = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('0x')))
    mockSimulateSwapTx.mockResolvedValueOnce({ success: false, error: 'execution reverted: K' })
    await act(async () => { await hook.result.current.execute('0x') })
    expect(hook.result.current.simulationPassed).toBe(false) // the first swap caught a revert
    mockSimulateSwapTx.mockResolvedValue(INCONCLUSIVE)
    resetFailedSources() // [goal 199 R2] as after its 5 minutes: right after the revert, 0x would not be asked at all
    await act(async () => { await hook.result.current.execute('0x') })
    expect(hook.result.current.errorMessage).toBe(STOPPED)
    expect(hook.result.current.simulationPassed).toBeNull()
  })

  it('direct, inconclusive twice, with fallbacks: not walked to another source (one /api/swap request, no notice)', async () => {
    const fetchSpy = mockSwapFetch('0x', router('0x'))
    mockSimulateSwapTx.mockResolvedValue(INCONCLUSIVE)
    const result = await run('0x', ['1inch', 'velora'])
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toBe(STOPPED)
    expect(result.current.fallbackNotice).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(mockSimulateSwapTx).toHaveBeenCalledTimes(2)
  })

  it('direct, inconclusive then conclusive: the retry decides, the swap proceeds with no warning', async () => {
    mockSwapFetch('0x', router('0x'))
    mockSimulateSwapTx.mockResolvedValueOnce(INCONCLUSIVE).mockResolvedValueOnce(PASSED)
    const result = await run('0x')
    expect(mockSimulateSwapTx).toHaveBeenCalledTimes(2)
    expect(result.current.status).toBe('confirming')
    expect(result.current.simulationPassed).toBe(true)
    expect(result.current.simulationSkipped).toBe(false)
  })

  it('direct, conclusive at once: simulated once, no retry', async () => {
    mockSwapFetch('0x', router('0x'))
    const result = await run('0x')
    expect(mockSimulateSwapTx).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('confirming')
  })

  it('direct, inconclusive then a revert: today\'s revert answer (the revert reason), not the stop message', async () => {
    mockSwapFetch('0x', router('0x'))
    mockSimulateSwapTx.mockResolvedValueOnce(INCONCLUSIVE).mockResolvedValueOnce({ success: false, error: 'execution reverted: K' })
    const result = await run('0x')
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toContain('execution reverted: K')
    expect(result.current.simulationPassed).toBe(false)
  })

  it('fee-routed, inconclusive: unchanged: simulated once, the fail-open warning, the confirmation step', async () => {
    mockUsesFeeCollector.mockImplementation(() => true)
    mockSwapFetch('1inch', router('1inch'))
    mockSimulateSwapTx.mockResolvedValue(INCONCLUSIVE)
    const result = await run('1inch')
    expect(mockSimulateSwapTx).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('confirming')
    expect(result.current.simulationSkipped).toBe(true)
    expect(result.current.errorMessage).toBeNull()
  })
})
