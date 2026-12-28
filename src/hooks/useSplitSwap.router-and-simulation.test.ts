// @vitest-environment jsdom
/**
 * [goal 174] Split legs in the browser:
 *  - commit 4: every leg's swap target is checked against THAT leg's source's own routers (validateRouterAddress is REAL
 *    here): a leg answering with another source's router is skipped, never signed; the other legs still run;
 *  - commit 5: a DIRECT leg whose simulation is inconclusive is simulated once more; still inconclusive, the leg is skipped
 *    with "Simulation unavailable. Swap stopped for safety. Try again." A FEE-ROUTED leg keeps today's behaviour: one
 *    simulation, reviewed and signed, flagged simulated: false.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockSendTransactionAsync = vi.fn()
vi.mock('wagmi', () => ({
  useAccount: vi.fn(() => ({ address: '0x1111111111111111111111111111111111111111' })),
  useChainId: vi.fn(() => 1),
  useSendTransaction: vi.fn(() => ({ sendTransactionAsync: mockSendTransactionAsync, data: undefined, error: null, reset: vi.fn() })),
  useSignTypedData: vi.fn(() => ({ signTypedDataAsync: vi.fn() })),
}))
vi.mock('@/lib/chains/clients', () => ({
  getPublicClientForChain: vi.fn(() => ({ getTransactionReceipt: async () => ({ status: 'success' }) })),
}))
const mockUsesFeeCollector = vi.fn<(...a: unknown[]) => boolean>()
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  // validateRouterAddress stays REAL: it is what commit 4 changed.
  return { ...actual, usesFeeCollector: (...a: unknown[]) => mockUsesFeeCollector(...a), submitCowOrder: vi.fn(), pollCowOrderStatus: vi.fn() }
})
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: () => ({ valid: true, extracted: '0x1111111111111111111111111111111111111111', implicitRecipient: false }),
  validateCallDataRecipientAsync: async () => ({ valid: true, extracted: '0x1111111111111111111111111111111111111111', implicitRecipient: false }),
}))
vi.mock('@/lib/analytics', () => ({ logSwapToSupabase: vi.fn(), updateSwapStatus: vi.fn() }))
const mockSimulateSwapTx = vi.fn<(...a: unknown[]) => Promise<{ success: boolean; error?: string; simulated?: boolean }>>()
vi.mock('@/lib/swap-simulation', async () => {
  const actual = await vi.importActual<typeof import('@/lib/swap-simulation')>('@/lib/swap-simulation')
  return { ...actual, simulateSwapTx: (...a: unknown[]) => mockSimulateSwapTx(...a) }
})

import { renderHook, act } from '@testing-library/react'
import { useSplitSwap } from './useSplitSwap'
import { failedSources, resetFailedSources } from '@/lib/failed-sources'
import { SIMULATION_TEXT } from '@/lib/simulation'
import { KNOWN_SWAP_SELECTORS } from '@/lib/swap-selectors'
import { ROUTER_WHITELIST_BY_CHAIN, getRouterWhitelist } from '@/lib/chains/routers'
import { NATIVE_ETH } from '@/lib/constants'
import type { Token } from '@/lib/tokens'
import type { SplitRoute, SplitLeg } from '@/lib/split-routing-types'

const ETH: Token = { address: NATIVE_ETH, symbol: 'ETH', name: 'Ether', decimals: 18, logoURI: '', category: 'Native' }
const USDC: Token = { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', name: 'USD Coin', decimals: 6, logoURI: '', category: 'Stablecoin' }
const KNOWN_SELECTOR = Array.from(KNOWN_SWAP_SELECTORS)[0]
const STOPPED = 'Simulation unavailable. Swap stopped for safety. Try again.'
const OUT = '500000000'
const router = (source: string) => ROUTER_WHITELIST_BY_CHAIN[1][source]
const INCONCLUSIVE = { success: true, simulated: false }
const PASSED = { success: true, simulated: true }

const quote = (source: string, to: string) => ({
  source, toAmount: OUT, estimatedGas: 150_000, gasUsd: 5, routes: [],
  tx: { to, data: `${KNOWN_SELECTOR}${'0'.repeat(128)}`, value: '0', gas: 200_000 },
})
const leg = (source: string, percent: number): SplitLeg => ({
  source: source as SplitLeg['source'], percent, inputAmount: '500000000000000000', outputAmount: OUT, gasUsd: 3,
  quote: quote(source, router(source)) as unknown as SplitLeg['quote'],
})
const route = (...legs: SplitLeg[]): SplitRoute => ({ legs, totalOutput: '0', totalGasUsd: 6, isSplit: true, improvementBps: 25 })

/** /api/swap answers each leg with `to(source)`. */
function mockSwapFetch(to: (source: string) => string) {
  return vi.spyOn(global, 'fetch').mockImplementation(async (_u, init?: RequestInit) => {
    const { source } = JSON.parse((init?.body as string) ?? '{}') as { source: string }
    return new Response(JSON.stringify(quote(source, to(source))), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
}
/** The simulation's answers in call order, each named by the leg it is meant for; `calls` records the order they were used in. */
function simulateInOrder(answers: Array<[string, { success: boolean; simulated?: boolean; error?: string }]>) {
  const calls: string[] = []
  mockSimulateSwapTx.mockImplementation(async () => {
    const next = answers[calls.length]
    if (!next) throw new Error(`simulation called ${calls.length + 1} times; ${answers.length} answers seeded`)
    calls.push(next[0])
    return next[1]
  })
  return calls
}

async function runSplit(r: SplitRoute) {
  const hook = renderHook(() => useSplitSwap(ETH, USDC, '1', 0.5))
  await act(async () => { await hook.result.current.execute(r) })
  const reviewed = hook.result.current.status === 'awaiting-review'
  if (reviewed) await act(async () => { await hook.result.current.confirmPlan() })
  return { result: hook.result, reviewed }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetFailedSources()
  // 0x is direct (fee-incompatible); every other source here is fee-routed.
  mockUsesFeeCollector.mockImplementation((s: unknown) => s !== '0x')
  mockSimulateSwapTx.mockReset() // drops any answer a test queued and did not use (clearAllMocks keeps them)
  mockSimulateSwapTx.mockResolvedValue(PASSED)
  mockSendTransactionAsync.mockResolvedValue(`0xabc${'0'.repeat(61)}`)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('[goal 174] useSplitSwap: each leg\'s target must be its own source\'s router (commit 4)', () => {
  it('control: two legs with their own routers are both reviewed and signed', async () => {
    mockSwapFetch(router)
    const { result, reviewed } = await runSplit(route(leg('1inch', 60), leg('velora', 40)))
    expect(reviewed).toBe(true)
    expect(result.current.plannedLegs.map((p) => p.status)).toEqual(['reviewed', 'reviewed'])
    expect(mockSendTransactionAsync).toHaveBeenCalledTimes(2)
  })

  it('(b) a 1inch leg answering with velora\'s router (on the chain list) is skipped, never signed; the velora leg still runs', async () => {
    const other = router('velora')
    expect(getRouterWhitelist(1)).toContain(other.toLowerCase())
    mockSwapFetch((s) => (s === '1inch' ? other : router(s)))
    const { result, reviewed } = await runSplit(route(leg('1inch', 60), leg('velora', 40)))
    expect(reviewed).toBe(true)
    const [first, second] = result.current.plannedLegs
    expect(first.status).toBe('skipped')
    expect(first.error).toContain('NOT in the router whitelist')
    expect(second.status).toBe('reviewed')
    expect(mockSendTransactionAsync).toHaveBeenCalledTimes(1)
    expect(String((mockSendTransactionAsync.mock.calls[0][0] as { to: string }).to).toLowerCase()).not.toBe(other.toLowerCase())
  })
})

describe('[goal 174] useSplitSwap: a direct leg whose simulation stays inconclusive is skipped (commit 5)', () => {
  it('direct leg inconclusive twice: simulated twice, skipped with the message; the fee-routed leg is reviewed and signed', async () => {
    mockSwapFetch(router)
    const calls = simulateInOrder([['0x', INCONCLUSIVE], ['0x', INCONCLUSIVE], ['1inch', PASSED]])
    const { result, reviewed } = await runSplit(route(leg('0x', 60), leg('1inch', 40)))
    expect(calls).toEqual(['0x', '0x', '1inch'])
    expect(reviewed).toBe(true)
    const [direct, fee] = result.current.plannedLegs
    expect(direct).toMatchObject({ source: '0x', status: 'skipped', error: STOPPED, simulated: false, routeViaFeeCollector: false })
    expect(result.current.legs[0]).toMatchObject({ status: 'error', error: STOPPED })
    expect(fee).toMatchObject({ source: '1inch', status: 'reviewed', routeViaFeeCollector: true })
    expect(mockSendTransactionAsync).toHaveBeenCalledTimes(1)
  })

  it('direct leg inconclusive then conclusive: reviewed and signed as simulated', async () => {
    mockSwapFetch(router)
    const calls = simulateInOrder([['0x', INCONCLUSIVE], ['0x', PASSED], ['1inch', PASSED]])
    const { result } = await runSplit(route(leg('0x', 60), leg('1inch', 40)))
    expect(calls).toEqual(['0x', '0x', '1inch'])
    expect(result.current.plannedLegs.map((p) => [p.status, p.simulated])).toEqual([['reviewed', true], ['reviewed', true]])
    expect(mockSendTransactionAsync).toHaveBeenCalledTimes(2)
  })

  it('every leg direct and stopped: no leg can execute (today\'s message for a plan with nothing to sign), the wallet never asked', async () => {
    mockSwapFetch(router)
    mockSimulateSwapTx.mockResolvedValue(INCONCLUSIVE)
    const { result, reviewed } = await runSplit(route(leg('0x', 60), leg('0x', 40)))
    expect(reviewed).toBe(false)
    expect(mockSimulateSwapTx).toHaveBeenCalledTimes(4)
    expect(result.current.status).toBe('error')
    expect(result.current.plannedLegs.every((p) => p.status === 'skipped' && p.error === STOPPED)).toBe(true)
    expect(mockSendTransactionAsync).not.toHaveBeenCalled()
  })

  it('fee-routed leg inconclusive: unchanged: simulated once, reviewed, signed, flagged simulated: false', async () => {
    mockSwapFetch(router)
    const calls = simulateInOrder([['1inch', INCONCLUSIVE], ['velora', PASSED]])
    const { result } = await runSplit(route(leg('1inch', 60), leg('velora', 40)))
    expect(calls).toEqual(['1inch', 'velora'])
    expect(result.current.plannedLegs.map((p) => [p.status, p.simulated])).toEqual([['reviewed', false], ['reviewed', true]])
    expect(mockSendTransactionAsync).toHaveBeenCalledTimes(2)
  })
})

describe('[goal 199 R2] useSplitSwap: a leg that fails marks its source for the pair', () => {
  const marked = () => [...failedSources({ chainId: 1, tokenIn: ETH.address, tokenOut: USDC.address, amount: '1000000000000000000', slippage: 0.5 })]
  it('a leg that reverts in simulation is remembered; the leg that works is not', async () => {
    mockSwapFetch(router)
    simulateInOrder([['1inch', { success: false, simulated: true, error: 'execution reverted' }], ['velora', PASSED]])
    await runSplit(route(leg('1inch', 60), leg('velora', 40)))
    expect(marked()).toEqual(['1inch'])
  })
  it('[R2-2] a leg stopped by the slippage is not: more slippage cures it', async () => {
    mockSwapFetch(router)
    simulateInOrder([['1inch', { success: false, simulated: true, error: SIMULATION_TEXT.belowMinimum }], ['velora', PASSED]])
    await runSplit(route(leg('1inch', 60), leg('velora', 40)))
    expect(marked()).toEqual([])
  })
  it('[goal 203 R3] a direct leg that is short of the token, selling ETH: never the person\'s balance, so the source is remembered', async () => {
    mockSwapFetch(router)
    simulateInOrder([['0x', { success: false, simulated: true, error: SIMULATION_TEXT.tokenTransfer }], ['1inch', PASSED]])
    const { result } = await runSplit(route(leg('0x', 60), leg('1inch', 40)))
    expect(marked()).toEqual(['0x'])
    expect(result.current.plannedLegs[0].error).toBe(SIMULATION_TEXT.reverted)
  })
  it('a leg the server could not build is remembered', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ error: 'Velora tx 400' }), { status: 502 }))
    await runSplit(route(leg('velora', 60), leg('1inch', 40)))
    expect(marked().sort()).toEqual(['1inch', 'velora'])
  })
  it('a leg stopped because no simulation could run is not', async () => {
    mockSwapFetch(router)
    mockSimulateSwapTx.mockResolvedValue(INCONCLUSIVE)
    await runSplit(route(leg('0x', 100)))
    expect(marked()).toEqual([])
  })
})
