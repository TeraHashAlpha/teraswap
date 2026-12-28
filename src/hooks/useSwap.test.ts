// @vitest-environment jsdom
/**
 * [P115/M-01] useSwap — the security validators that protect users
 * from a misbehaving aggregator. We don't drive the wagmi-heavy happy
 * path here (that's PR-level coverage); we exercise the failure
 * branches that block a swap.
 *
 * The validator pipeline inside useSwap.execute() runs in this order:
 *   1. tx.data shape (length 10–200000)
 *   2. validateRouterAddress (whitelist)
 *   3. KNOWN_SWAP_SELECTORS (function-selector allowlist)
 *   4. validateCallDataRecipient (R1 — recipient must be msg.sender)
 *   5. validateFeeIntegrity (M-01 — output not implausibly high)
 *   6. PriceGuardError surfaced from /api/swap → priceGuardBlocked=true
 *
 * Tests pin each gate by feeding a tailored /api/swap response and
 * asserting the resulting `errorMessage` / `priceGuardBlocked` state.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ─── Mocks (hoisted) ───
const mockSendTransaction = vi.fn()
const mockSignTypedData = vi.fn()

vi.mock('wagmi', () => ({
  useAccount: vi.fn(() => ({
    address: '0x1111111111111111111111111111111111111111',
  })),
  useChainId: vi.fn(() => 1),
  useSendTransaction: vi.fn(() => ({
    sendTransaction: mockSendTransaction,
    data: undefined,
    error: null,
    reset: vi.fn(),
  })),
  useWaitForTransactionReceipt: vi.fn(() => ({
    data: undefined,
    isSuccess: false,
    isError: false,
  })),
  useSignTypedData: vi.fn(() => ({
    signTypedDataAsync: mockSignTypedData,
  })),
}))

// RPC client used by simulateSwapTx. Stub call() to a no-op so the
// simulation step doesn't crash before the validators run.
vi.mock('@/lib/rpc', () => ({
  getPrivateClient: vi.fn(() => ({
    call: vi.fn(async () => '0x'),
  })),
}))

// Default validators pass — individual tests override per case.
// Mocks return `{ valid, reason? }` shapes; we widen via type assertion
// so per-test mockReturnValueOnce() with a `reason` field doesn't fail
// TS narrowing on the default returns.
type ValidatorResult = { valid: boolean; reason?: string }
type RecipientResult = {
  valid: boolean
  extracted: string | null
  implicitRecipient: boolean
  reason?: string
}

const mockValidateRouterAddress = vi.fn<(...a: unknown[]) => ValidatorResult>(() => ({ valid: true }))
const mockValidateFeeIntegrity = vi.fn<(...a: unknown[]) => ValidatorResult>(() => ({ valid: true }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    validateRouterAddress: (...args: unknown[]) => mockValidateRouterAddress(...args),
    validateFeeIntegrity: (...args: unknown[]) => mockValidateFeeIntegrity(...args),
    usesFeeCollector: vi.fn(() => false), // skip FeeCollector wrapping for direct path
    submitCowOrder: vi.fn(),
    pollCowOrderStatus: vi.fn(),
  }
})

const mockValidateCallDataRecipient = vi.fn<(...a: unknown[]) => RecipientResult>(() => ({
  valid: true,
  extracted: '0x1111111111111111111111111111111111111111',
  implicitRecipient: false,
}))
// [ADR-023] The execution paths call the registry-aware async entry point; the
// sync export stays mocked too so nothing in this file can reach a real RPC.
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: (...args: unknown[]) => mockValidateCallDataRecipient(...args),
  validateCallDataRecipientAsync: async (...args: unknown[]) =>
    mockValidateCallDataRecipient(...args),
}))

// Allow the real KNOWN_SWAP_SELECTORS set so we can construct a known
// selector for happy-path-ish cases.
vi.mock('@/lib/swap-selectors', async () => {
  const actual = await vi.importActual<typeof import('@/lib/swap-selectors')>('@/lib/swap-selectors')
  return actual
})

// [P210] Control the pre-swap simulation result (P207/P209). buildSimulationTx
// stays real (pure calldata construction); only the eth_call (simulateSwapTx)
// is stubbed so we can exercise the fail-open `simulated:false` branch.
const mockSimulateSwapTx = vi.fn<(...a: unknown[]) => Promise<{ success: boolean; error?: string; simulated?: boolean }>>(
  async () => ({ success: true, simulated: true }),
)
vi.mock('@/lib/swap-simulation', async () => {
  const actual = await vi.importActual<typeof import('@/lib/swap-simulation')>('@/lib/swap-simulation')
  return {
    ...actual,
    simulateSwapTx: (...args: unknown[]) => mockSimulateSwapTx(...args),
  }
})

vi.mock('@/lib/analytics', () => ({
  logSwapToSupabase: vi.fn(),
  updateSwapStatus: vi.fn(),
}))

vi.mock('@/lib/wallet-activity-tracker', () => ({
  trackWalletActivity: vi.fn(),
}))

// [P156] The M-01 fee-integrity validator only runs when the source is in
// FEE_NATIVE_SOURCES (partner-fee mode). The live constant is currently
// empty, so without this mock the validator gate would skip the call and
// the "blocks the swap when validateFeeIntegrity fails" test below would
// never fire. We patch '1inch' into the list here so we can still verify
// the validator wiring; the empty-array invariant itself is pinned by
// src/hooks/__tests__/swap-validations.test.ts (A4b).
vi.mock('@/lib/constants', async () => {
  const actual = await vi.importActual<typeof import('@/lib/constants')>('@/lib/constants')
  return {
    ...actual,
    FEE_NATIVE_SOURCES: ['1inch'],
  }
})

import { renderHook, act, waitFor } from '@testing-library/react'
import { useAccount } from 'wagmi'
import { submitCowOrder, pollCowOrderStatus, usesFeeCollector } from '@/lib/api'
import { resetFailedSources } from '@/lib/failed-sources'
import { useSwap, type QuoteToAmountBySource } from './useSwap'
import { KNOWN_SWAP_SELECTORS } from '@/lib/swap-selectors'
import { AGGREGATOR_META, type AggregatorName } from '@/lib/constants'
import { parseUnits, formatUnits } from 'viem'

// ─── Fixtures ───
import type { Token } from '@/lib/tokens'

const TOKEN_IN: Token = {
  address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  symbol: 'WETH',
  name: 'Wrapped Ether',
  decimals: 18,
  logoURI: '',
  category: 'Native',
}

const TOKEN_OUT: Token = {
  address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  symbol: 'USDC',
  name: 'USD Coin',
  decimals: 6,
  logoURI: '',
  category: 'Stablecoin',
}

// Pick a real selector from the allowlist so the selector-gate passes.
// We need a "known" 4-byte hex so the calldata-length + selector gates
// both let the validator under test fire.
const KNOWN_SELECTOR = Array.from(KNOWN_SWAP_SELECTORS)[0]
const ROUTER = '0x111111125421ca6dc452d289314280a0f8842a65'

// [Auditor H-01] The accepted /price quote every standard-path render must
// now supply: a swap with no accepted quote to compare against is REFUSED
// (assertSwapConsistentWithQuote, fail-closed), so a 4-arg useSwap() here
// would model a flow SwapBox cannot produce — it only reaches execute()
// with a resolved quote (SwapBox.tsx:637, :664, both gated on meta?.best).
// Matches swapResponse()'s default toAmount exactly → no drift, no block.
const ACCEPTED_QUOTE = '2950000000'

/** The accepted-quote map SwapBox builds from `meta.all` (R3-2), for one
 *  source. Real SwapBox passes every quoted source; a test only executes one. */
const quotes = (source: AggregatorName, toAmount: string): QuoteToAmountBySource => ({ [source]: toAmount })

/** Build a /api/swap response. Defaults pass all earlier gates so the
 *  caller can inject failure at the layer they want. */
function swapResponse(
  overrides: Partial<{ to: string; data: string; toAmount: string; value: string; gas: number; priceGuard: boolean; error: string; deviation: number }> = {},
) {
  return {
    source: '1inch',
    toAmount: overrides.toAmount ?? '2950000000',
    estimatedGas: 150_000,
    gasUsd: 5,
    routes: [],
    tx: {
      to: overrides.to ?? ROUTER,
      data: overrides.data ?? `${KNOWN_SELECTOR}${'0'.repeat(128)}`,
      value: overrides.value ?? '0',
      gas: overrides.gas ?? 200_000,
    },
    ...(overrides.priceGuard ? { priceGuard: true, deviation: overrides.deviation ?? -0.15, error: overrides.error ?? 'price-guard block' } : {}),
  }
}

function mockSwapFetch(body: unknown, status = 200) {
  return vi.spyOn(global, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  )
}

beforeEach(() => {
  resetFailedSources() // each test is a new tab
  vi.clearAllMocks()
  mockValidateRouterAddress.mockReturnValue({ valid: true })
  mockValidateFeeIntegrity.mockReturnValue({ valid: true })
  mockValidateCallDataRecipient.mockReturnValue({
    valid: true,
    extracted: '0x1111111111111111111111111111111111111111',
    implicitRecipient: false,
  })
  mockSimulateSwapTx.mockResolvedValue({ success: true, simulated: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ─────────────────────────────────────────────────────────────
describe('useSwap: initialisation', () => {
  it('starts in idle state with no error', () => {
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    expect(result.current.status).toBe('idle')
    expect(result.current.errorMessage).toBeNull()
    expect(result.current.priceGuardBlocked).toBe(false)
  })
})

describe('useSwap: security validators block bad /api/swap responses', () => {
  it('rejects truncated calldata (<10 chars) with a clear error', async () => {
    mockSwapFetch(swapResponse({ data: '0x' }))
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/empty|too short/i)
  })

  it('rejects oversized calldata (>100 KB hex) as a possible overflow attack', async () => {
    // 200_001 chars of payload — just over the limit.
    const huge = `${KNOWN_SELECTOR}${'0'.repeat(200_001)}`
    mockSwapFetch(swapResponse({ data: huge }))
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/abnormally large|rejected/i)
  })

  it('rejects an unknown swap function selector', async () => {
    // 0xdeadbeef is not in KNOWN_SWAP_SELECTORS.
    mockSwapFetch(swapResponse({ data: `0xdeadbeef${'0'.repeat(128)}` }))
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/unrecognized|selector/i)
  })

  it('blocks the swap when validateRouterAddress rejects the target', async () => {
    mockSwapFetch(swapResponse())
    mockValidateRouterAddress.mockReturnValueOnce({
      valid: false,
      reason: 'Router not whitelisted',
    })
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/not whitelisted/i)
    expect(mockValidateRouterAddress).toHaveBeenCalled()
  })

  it('blocks the swap when validateCallDataRecipient detects a recipient mismatch', async () => {
    mockSwapFetch(swapResponse())
    mockValidateCallDataRecipient.mockReturnValueOnce({
      valid: false,
      extracted: '0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead',
      implicitRecipient: false,
      reason: 'recipient mismatch',
    })
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/recipient mismatch/i)
  })

  it('blocks the swap when validateFeeIntegrity fails (output implausibly high)', async () => {
    mockSwapFetch(swapResponse())
    mockValidateFeeIntegrity.mockReturnValueOnce({
      valid: false,
      reason: 'output exceeds quote by 2%',
    })
    // useSwap only calls validateFeeIntegrity when quoteToAmount is set.
    const { result } = renderHook(() =>
      useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', '2900000000')),
    )
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/fee verification failed/i)
    expect(mockValidateFeeIntegrity).toHaveBeenCalled()
  })

  it('surfaces a PriceGuardError when /api/swap returns priceGuard:true on a non-200', async () => {
    mockSwapFetch(
      { error: 'Swap output deviates from oracle.', priceGuard: true, deviation: -0.18 },
      422,
    )
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => {
      await result.current.execute('1inch')
    })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.priceGuardBlocked).toBe(true)
    expect(result.current.priceGuardDeviation).toBeCloseTo(-0.18, 2)
  })

  it('blocks the swap when swapData.toAmount is far below the accepted quote (StaleOrTamperedSwapError)', async () => {
    const QUOTE = '3000000000'
    mockSwapFetch(swapResponse({ toAmount: String(BigInt(QUOTE) / 2n) })) // -50%, well past the floor
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', QUOTE)))
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/below the quote you accepted/i)
    expect(result.current.pendingSwap).toBeNull()
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('a StaleOrTamperedSwapError does NOT trigger the 9O fallback walk: same as PriceGuardError', async () => {
    const QUOTE = '3000000000'
    const fetchSpy = mockSwapFetch(swapResponse({ toAmount: String(BigInt(QUOTE) / 2n) }))
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', QUOTE)))
    await act(async () => {
      await result.current.execute('1inch', ['0x', 'velora'])
    })
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/below the quote you accepted/i)
    expect(result.current.fallbackNotice).toBeNull() // never announced a fallback switch
    expect(fetchSpy).toHaveBeenCalledTimes(1) // no retry fetch for '0x' or 'velora'
  })

  it('passes when swapData.toAmount is quote×0.996 (inside 0.5% slippage + 0.5% tolerance)', async () => {
    const QUOTE = 3_000_000_000n
    const swapToAmount = (QUOTE * 996n) / 1000n // -0.4% — inside the 1% combined floor band
    mockSwapFetch(swapResponse({ toAmount: swapToAmount.toString() }))
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', QUOTE.toString())))
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('confirming')
    expect(result.current.pendingSwap).not.toBeNull()
  })

  it('reset() returns the hook to idle and clears errors', async () => {
    mockSwapFetch(swapResponse({ data: '0x' }))
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))

    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('error')

    await act(async () => {
      result.current.reset()
    })
    expect(result.current.status).toBe('idle')
    expect(result.current.errorMessage).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
describe('useSwap: [FULL-M-04] swap-state reset on account change', () => {
  const WALLET_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const WALLET_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const DEFAULT_ADDR = '0x1111111111111111111111111111111111111111'

  // Restore the shared useAccount mock so a switched/disconnected address
  // doesn't leak into later suites (a leaked undefined address would make
  // executeStandardSwap early-return and break other tests).
  afterEach(() => {
    vi.mocked(useAccount).mockReturnValue({ address: DEFAULT_ADDR } as unknown as ReturnType<typeof useAccount>)
  })

  /** Drive the hook to a 'confirming' state with a non-null pendingSwap. */
  async function driveToConfirming(result: { current: ReturnType<typeof useSwap> }) {
    mockSwapFetch(swapResponse())
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.status).toBe('confirming')
    expect(result.current.pendingSwap).not.toBeNull()
  }

  it('clears pendingSwap and returns to idle when the account switches', async () => {
    vi.mocked(useAccount).mockReturnValue({ address: WALLET_A } as unknown as ReturnType<typeof useAccount>)
    const { result, rerender } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await driveToConfirming(result)

    // Switch to a different wallet — stale pendingSwap must NOT survive.
    vi.mocked(useAccount).mockReturnValue({ address: WALLET_B } as unknown as ReturnType<typeof useAccount>)
    await act(async () => { rerender() })

    expect(result.current.status).toBe('idle')
    expect(result.current.pendingSwap).toBeNull()
  })

  it('clears swap state on disconnect', async () => {
    vi.mocked(useAccount).mockReturnValue({ address: WALLET_A } as unknown as ReturnType<typeof useAccount>)
    const { result, rerender } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await driveToConfirming(result)

    vi.mocked(useAccount).mockReturnValue({ address: undefined } as unknown as ReturnType<typeof useAccount>)
    await act(async () => { rerender() })

    expect(result.current.status).toBe('idle')
    expect(result.current.pendingSwap).toBeNull()
  })

  it('does NOT reset on initial connect (undefined → address)', async () => {
    // prevAddressRef starts undefined; connecting must not wipe a fresh state.
    vi.mocked(useAccount).mockReturnValue({ address: undefined } as unknown as ReturnType<typeof useAccount>)
    const { result, rerender } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))

    vi.mocked(useAccount).mockReturnValue({ address: WALLET_A } as unknown as ReturnType<typeof useAccount>)
    await act(async () => { rerender() })

    // No pendingSwap was set, and connecting should leave us idle (not error).
    expect(result.current.status).toBe('idle')
    expect(result.current.pendingSwap).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// [BUG-SWAP-APPROVE-STALE-SUCCESS] Class regression: the P219 chain-switch
// reset effect (useSwap.ts prevChainIdRef) already existed but had no direct
// test coverage. Pinning it here closes the "success resets on chain change"
// requirement from the bug's class sweep.
// ─────────────────────────────────────────────────────────────
describe('useSwap: [P219] swap-state reset on chain switch', () => {
  const ADDR = '0x1111111111111111111111111111111111111111'

  afterEach(() => {
    vi.mocked(useAccount).mockReturnValue({ address: ADDR } as unknown as ReturnType<typeof useAccount>)
  })

  it('clears pendingSwap/status when the active chain changes mid-flow', async () => {
    vi.mocked(useAccount).mockReturnValue({ address: ADDR, chain: { id: 1 } } as unknown as ReturnType<typeof useAccount>)
    mockSwapFetch(swapResponse())
    const { result, rerender } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('1inch') })
    expect(result.current.status).toBe('confirming')
    expect(result.current.pendingSwap).not.toBeNull()

    // Wallet switches to Base — a pendingSwap built for mainnet must not
    // survive onto a different chain's router/FeeCollector.
    vi.mocked(useAccount).mockReturnValue({ address: ADDR, chain: { id: 8453 } } as unknown as ReturnType<typeof useAccount>)
    await act(async () => { rerender() })

    expect(result.current.status).toBe('idle')
    expect(result.current.pendingSwap).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// [BUG-SWAP-APPROVE-STALE-SUCCESS] Back-to-back swaps (same token, growing
// amounts) must each require their own confirmed swap tx before showing
// success — a completed swap's 'success' status must never leak into the
// NEXT swap cycle on the same hook instance.
// ─────────────────────────────────────────────────────────────
describe('useSwap: back-to-back swaps each require their own tx before success [BUG-SWAP-APPROVE-STALE-SUCCESS]', () => {
  it('starting a new swap after a completed one always leaves the prior success behind', async () => {
    // Drive to 'success' via the CoW flow (the simplest path to a genuine
    // success status in this mocked file).
    mockSwapFetch({
      source: 'cowswap', toAmount: '2950000000', estimatedGas: 0, gasUsd: 0, routes: [],
      cowOrderParams: {
        sellToken: TOKEN_IN.address, buyToken: TOKEN_OUT.address, receiver: '0x1111111111111111111111111111111111111111',
        sellAmount: '1000000000000000000', buyAmount: '2950000000',
        validTo: Math.floor(Date.now() / 1000) + 600,
        appData: '{"version":"1.1.0","appCode":"TeraSwap"}', appDataHash: '0x' + 'a'.repeat(64),
        feeAmount: '500000000000000', kind: 'sell', partiallyFillable: false,
        sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
        from: '0x1111111111111111111111111111111111111111', quoteId: 1, signingScheme: 'eip712',
      },
    })
    mockSignTypedData.mockResolvedValue('0xsignature')
    vi.mocked(submitCowOrder).mockResolvedValue('order-uid-1')
    vi.mocked(pollCowOrderStatus).mockResolvedValue({ status: 'fulfilled', txHash: ('0x' + 'b'.repeat(64)) as `0x${string}` })

    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('cowswap') })
    await waitFor(() => expect(result.current.status).toBe('cow_awaiting_review'))
    await act(async () => { await result.current.confirmCowOrder() })
    await waitFor(() => expect(result.current.status).toBe('success'))
    const firstTxHash = result.current.txHash

    // A NEW swap (e.g. a larger amount of the same token) starts on the SAME
    // hook instance. It must move off 'success' immediately and require its
    // own confirmation — never render the prior swap's success.
    mockSwapFetch(swapResponse())
    await act(async () => { await result.current.execute('1inch') })

    expect(result.current.status).toBe('confirming')
    expect(result.current.status).not.toBe('success')
    // The new pendingSwap is for the new (standard) swap.
    expect(result.current.pendingSwap).not.toBeNull()
    // The previous swap's tx hash must not be mistaken for the new swap's.
    expect(result.current.txHash).toBe(firstTxHash)
  })
})

// ─────────────────────────────────────────────────────────────
// [goal 174] CHANGED SETUP: THESE TWO TESTS RAN ON THIS FILE'S DEFAULT DIRECT ROUTE (usesFeeCollector → false). A DIRECT ROUTE
// WHOSE SIMULATION STAYS INCONCLUSIVE NOW STOPS BEFORE THE WALLET (swap-simulation-gate.ts; pinned by
// useSwap.router-and-simulation.test.ts), SO THE FAIL-OPEN WARNING THEY PIN IS NOW THE FEE-ROUTED CASE: THEY RUN FEE-ROUTED. Their
// expectations are unchanged.
describe('useSwap: [P209] simulation fail-open warning (fee-routed)', () => {
  beforeEach(() => { vi.mocked(usesFeeCollector).mockImplementation(() => true) })
  afterEach(() => { vi.mocked(usesFeeCollector).mockImplementation(() => false) })

  it('sets simulationSkipped when the simulation is inconclusive', async () => {
    mockSwapFetch(swapResponse())
    // Inconclusive sim: proceeds (success) but unsimulated.
    mockSimulateSwapTx.mockResolvedValueOnce({ success: true, simulated: false })
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => {
      await result.current.execute('1inch')
    })
    // Swap still proceeds to the confirmation step (not fail-closed)…
    expect(result.current.status).toBe('confirming')
    // …but the fail-open is surfaced.
    expect(result.current.simulationSkipped).toBe(true)
  })

  it('clears simulationSkipped on a new swap', async () => {
    mockSwapFetch(swapResponse())
    // First swap: inconclusive → flag set.
    mockSimulateSwapTx.mockResolvedValueOnce({ success: true, simulated: false })
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.simulationSkipped).toBe(true)

    // Second swap: conclusive → flag cleared at swap start, stays false.
    mockSimulateSwapTx.mockResolvedValue({ success: true, simulated: true })
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(result.current.simulationSkipped).toBe(false)
  })
})

// [SPRINT-9G G6] One chain-id source of truth: useSwap must derive the swap
// chain from useActiveChainId() (same as the quote pipeline), not a divergent
// wagmi useChainId(). Otherwise simulate/broadcast could target a different
// chain than the quote.
describe('useSwap: chain-id source of truth [SPRINT-9G G6]', () => {
  it('runs the swap on the ACTIVE (wallet) chain, not a divergent wagmi useChainId', async () => {
    // Wallet on Base (8453) while wagmi useChainId() still reports mainnet (1).
    vi.mocked(useAccount).mockReturnValue({
      address: '0x1111111111111111111111111111111111111111',
      chain: { id: 8453 },
    } as unknown as ReturnType<typeof useAccount>)
    mockSwapFetch(swapResponse())

    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => {
      await result.current.execute('1inch')
    })

    // The router-whitelist check receives the chainId the swap is built for.
    // It must be the active chain (8453), proving useActiveChainId — not the
    // divergent wagmi useChainId (1) — is the single source of truth.
    expect(mockValidateRouterAddress).toHaveBeenCalled()
    expect(mockValidateRouterAddress.mock.calls[0][2]).toBe(8453)
  })
})

describe('useSwap: [SPRINT-9R R2] frozen pendingSwap snapshot (Review-modal integrity)', () => {
  it('freezes source, token pair and amounts into pendingSwap at confirm time', async () => {
    mockSwapFetch(swapResponse()) // toAmount = 2950000000
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('1inch') })
    expect(result.current.status).toBe('confirming')
    const ps = result.current.pendingSwap
    expect(ps).not.toBeNull()
    expect(ps!.source).toBe('1inch')
    // [R2] token pair is snapshotted so the modal renders the exact quoted pair.
    expect(ps!.tokenIn).toEqual(TOKEN_IN)
    expect(ps!.tokenOut).toEqual(TOKEN_OUT)
    // [R2] the modal's Send/Receive derive from these frozen values.
    expect(ps!.rawAmountBn).toBe(parseUnits('1', TOKEN_IN.decimals))
    expect(ps!.swapToAmount).toBe('2950000000')
    expect(formatUnits(ps!.rawAmountBn, ps!.tokenIn.decimals)).toBe('1')
    expect(formatUnits(BigInt(ps!.swapToAmount), ps!.tokenOut.decimals)).toBe('2950')
  })

  it('the snapshot is immune to a live amountIn change while confirming (no drift under the open modal)', async () => {
    mockSwapFetch(swapResponse())
    const { result, rerender } = renderHook(
      ({ amt }) => useSwap(TOKEN_IN, TOKEN_OUT, amt, 0.5, quotes('1inch', ACCEPTED_QUOTE)),
      { initialProps: { amt: '1' } },
    )
    await act(async () => { await result.current.execute('1inch') })
    expect(result.current.status).toBe('confirming')
    const frozenCalldata = result.current.pendingSwap!.routerCalldata
    const frozenRaw = result.current.pendingSwap!.rawAmountBn
    const frozenOut = result.current.pendingSwap!.swapToAmount
    // User edits the amount field behind the open modal — the snapshot must NOT change.
    rerender({ amt: '999' })
    expect(result.current.pendingSwap!.routerCalldata).toBe(frozenCalldata)
    expect(result.current.pendingSwap!.rawAmountBn).toBe(frozenRaw)
    expect(result.current.pendingSwap!.swapToAmount).toBe(frozenOut)
  })
})

// ─────────────────────────────────────────────────────────────
// [SPRINT-9U U1] CoW order EIP-712 review gate — no signature without a frozen review.
// ─────────────────────────────────────────────────────────────
describe('useSwap: [SPRINT-9U U1] CoW order review gate', () => {
  const DEFAULT_ADDR = '0x1111111111111111111111111111111111111111'
  const OTHER_ADDR = '0x2222222222222222222222222222222222222222'

  function makeCowParams(over: Record<string, unknown> = {}) {
    return {
      sellToken: TOKEN_IN.address,
      buyToken: TOKEN_OUT.address,
      receiver: DEFAULT_ADDR,
      sellAmount: '1000000000000000000',
      buyAmount: '2950000000',
      validTo: Math.floor(Date.now() / 1000) + 600, // within the 30-min cap → not mutated
      appData: '{"version":"1.1.0","appCode":"TeraSwap"}',
      appDataHash: '0x' + 'a'.repeat(64),
      feeAmount: '500000000000000',
      kind: 'sell',
      partiallyFillable: false,
      sellTokenBalance: 'erc20',
      buyTokenBalance: 'erc20',
      from: DEFAULT_ADDR,
      quoteId: 1,
      signingScheme: 'eip712',
      ...over,
    }
  }
  const cowResponse = (params = makeCowParams()) => ({
    source: 'cowswap', toAmount: params.buyAmount, estimatedGas: 0, gasUsd: 0, routes: [], cowOrderParams: params,
  })

  afterEach(() => {
    // Restore the shared useAccount default so other suites aren't polluted.
    vi.mocked(useAccount).mockReturnValue({ address: DEFAULT_ADDR } as unknown as ReturnType<typeof useAccount>)
  })

  it('execute(cowswap) FREEZES the order for review and signs NOTHING', async () => {
    mockSwapFetch(cowResponse())
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => { await result.current.execute('cowswap') })
    await waitFor(() => expect(result.current.status).toBe('cow_awaiting_review'))

    expect(mockSignTypedData).not.toHaveBeenCalled() // NO EIP-712 signature before review
    const p = result.current.pendingCowOrder!
    expect(p).toBeTruthy()
    // The frozen message == what will be signed (field-by-field on the deterministic fields).
    expect(p.message.sellToken.toLowerCase()).toBe(TOKEN_IN.address.toLowerCase())
    expect(p.message.buyToken.toLowerCase()).toBe(TOKEN_OUT.address.toLowerCase())
    expect(p.message.sellAmount).toBe(1000000000000000000n)
    expect(p.message.buyAmount).toBe(2950000000n)
    expect(p.message.receiver.toLowerCase()).toBe(DEFAULT_ADDR.toLowerCase())
    expect(p.message.appData).toBe('0x' + 'a'.repeat(64)) // EIP-712 appData field = appDataHash
    expect(typeof p.message.validTo).toBe('number')
    expect(p.tokenIn.symbol).toBe('WETH')
    expect(p.tokenOut.symbol).toBe('USDC')
  })

  it('confirmCowOrder signs EXACTLY the frozen payload (modal == signed) and submits', async () => {
    mockSwapFetch(cowResponse())
    mockSignTypedData.mockResolvedValue('0xsignature')
    vi.mocked(submitCowOrder).mockResolvedValue('order-uid-1')
    vi.mocked(pollCowOrderStatus).mockResolvedValue({ status: 'fulfilled', txHash: ('0x' + 'b'.repeat(64)) as `0x${string}` })

    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => { await result.current.execute('cowswap') })
    await waitFor(() => expect(result.current.status).toBe('cow_awaiting_review'))
    const frozenMessage = result.current.pendingCowOrder!.message

    await act(async () => { await result.current.confirmCowOrder() })

    expect(mockSignTypedData).toHaveBeenCalledTimes(1)
    const signedArg = mockSignTypedData.mock.calls[0][0]
    expect(signedArg.primaryType).toBe('Order')
    expect(signedArg.message).toEqual(frozenMessage) // signs precisely what the modal rendered
    expect(vi.mocked(submitCowOrder)).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.status).toBe('success'))
  })

  it('confirmCowOrder is a no-op unless status is cow_awaiting_review (no stray signature)', async () => {
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => { await result.current.confirmCowOrder() })
    expect(mockSignTypedData).not.toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
  })

  it('an account switch with the review open INVALIDATES the frozen order (no sign under wallet B)', async () => {
    mockSwapFetch(cowResponse())
    vi.mocked(useAccount).mockReturnValue({ address: DEFAULT_ADDR } as unknown as ReturnType<typeof useAccount>)
    const { result, rerender } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => { await result.current.execute('cowswap') })
    await waitFor(() => expect(result.current.status).toBe('cow_awaiting_review'))

    vi.mocked(useAccount).mockReturnValue({ address: OTHER_ADDR } as unknown as ReturnType<typeof useAccount>)
    await act(async () => { rerender() })

    expect(result.current.pendingCowOrder).toBeNull()
    expect(result.current.status).toBe('idle')
    await act(async () => { await result.current.confirmCowOrder() })
    expect(mockSignTypedData).not.toHaveBeenCalled()
  })

  it('re-running execute(cowswap) re-freezes (rebuild → re-review) with the NEW order', async () => {
    mockSwapFetch(cowResponse(makeCowParams({ buyAmount: '2950000000' })))
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => { await result.current.execute('cowswap') })
    await waitFor(() => expect(result.current.status).toBe('cow_awaiting_review'))
    expect(result.current.pendingCowOrder!.message.buyAmount).toBe(2950000000n)

    // A re-quote with a different output → re-freeze with the new value.
    mockSwapFetch(cowResponse(makeCowParams({ buyAmount: '2900000000' })))
    await act(async () => { await result.current.execute('cowswap') })
    await waitFor(() => expect(result.current.pendingCowOrder!.message.buyAmount).toBe(2900000000n))
    expect(result.current.status).toBe('cow_awaiting_review')
  })

  it('[9U audit] confirmCowOrder refuses to sign an order whose validTo already passed (fail-safe)', async () => {
    const past = Math.floor(Date.now() / 1000) - 100
    mockSwapFetch(cowResponse(makeCowParams({ validTo: past })))
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => { await result.current.execute('cowswap') })
    await waitFor(() => expect(result.current.status).toBe('cow_awaiting_review'))
    await act(async () => { await result.current.confirmCowOrder() })
    expect(mockSignTypedData).not.toHaveBeenCalled()
    expect(result.current.status).toBe('error')
    expect(result.current.pendingCowOrder).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// [fix/swap-toamount-lower-bound-vs-quote] End-to-end positive control: a
// realistic (untampered) swap must never be blocked by
// assertSwapConsistentWithQuote, for EVERY registered source. Runs on chain
// 137 (not in QUOTE_ONLY_SOURCES_BY_CHAIN) so isExecutableSource never
// interferes — this loop is about the NEW floor check, not the unrelated
// per-chain executable-source scoping.
//
// 'cowswap' is excluded: execute('cowswap') dispatches to the separate
// executeCowSwap flow (useSwap.ts ~1050), which never threads quoteToAmount
// and never calls assertSwapConsistentWithQuote at all — architecturally
// out of scope for this check, not merely skip-listed. Its bypass is
// exercised directly (skip-list) in minimum-output.test.ts instead.
// ─────────────────────────────────────────────────────────────
describe('useSwap: [fix/swap-toamount-lower-bound-vs-quote] positive control, every AGGREGATOR_META source', () => {
  const ADDR = '0x1111111111111111111111111111111111111111'
  const EXECUTABLE_CHAIN = 42161 // Arbitrum — supported chain, no QUOTE_ONLY_SOURCES_BY_CHAIN entry → every source is executable here

  beforeEach(() => {
    vi.mocked(useAccount).mockReturnValue({ address: ADDR, chain: { id: EXECUTABLE_CHAIN } } as unknown as ReturnType<typeof useAccount>)
  })
  afterEach(() => {
    vi.mocked(useAccount).mockReturnValue({ address: ADDR } as unknown as ReturnType<typeof useAccount>)
  })

  const sources = (Object.keys(AGGREGATOR_META) as AggregatorName[]).filter((s) => s !== 'cowswap')

  it.each(sources)('%s: an untampered quote never blocks the swap', async (source) => {
    const QUOTE = '3000000000'
    mockSwapFetch(swapResponse({ toAmount: QUOTE })) // identical to the quote — no drift at all
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes(source, QUOTE)))
    await act(async () => {
      await result.current.execute(source)
    })
    expect(result.current.status).toBe('confirming')
    expect(result.current.errorMessage).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// [Auditor H-01] The check must RUN on the path a real user takes. The first
// cut could not: executeStandardSwap is memoized and `quoteToAmount` was not
// in its dep array, so the closure kept the value from before the /price
// quote resolved — `undefined` — and a missing quote only warned. These two
// tests are the wiring, not the formula (that is minimum-output.test.ts):
// disable the call in useSwap.ts and the first one goes green-to-red.
// ─────────────────────────────────────────────────────────────
describe('useSwap: [Auditor H-01] the accepted quote reaches the check in the NORMAL flow', () => {
  const QUOTE = '3000000000'

  it('a quote that resolves AFTER the first render still bounds the swap (no stale closure)', async () => {
    mockSwapFetch(swapResponse({ toAmount: '1500000000' })) // half the accepted quote
    let quote: QuoteToAmountBySource | undefined // /price still in flight on the first render
    const { result, rerender } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quote))
    expect(result.current.status).toBe('idle')

    // The real SwapBox sequence: the quote resolves and re-renders the hook.
    // Nothing else changes — and before the dep-array fix that meant
    // executeStandardSwap was NOT rebuilt, so the accepted quote never
    // reached the check and this swap sailed through.
    quote = quotes('1inch', QUOTE)
    rerender()

    await act(async () => {
      await result.current.execute('1inch')
    })

    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/below the quote you accepted/i)
    expect(result.current.errorMessage).toMatch(/50%/)
    expect(mockSimulateSwapTx).not.toHaveBeenCalled() // blocked BEFORE simulation
    expect(mockSendTransaction).not.toHaveBeenCalled()
    expect(result.current.pendingSwap).toBeNull() // no review modal, nothing to confirm
  })

  it('no accepted quote at all is a refusal, not a warning (fail-closed)', async () => {
    mockSwapFetch(swapResponse())
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))

    await act(async () => {
      await result.current.execute('1inch')
    })

    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/no accepted quote to compare/i)
    expect(mockSimulateSwapTx).not.toHaveBeenCalled()
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('the accepted quote also reaches validateFeeIntegrity (the ceiling) on the same fix', async () => {
    // Same stale closure starved the M-01 ceiling: with FEE_NATIVE_SOURCES
    // mocked to ['1inch'], the validator is only called when the quote
    // arrives. A late-resolving quote must still call it.
    mockSwapFetch(swapResponse({ toAmount: QUOTE }))
    let quote: QuoteToAmountBySource | undefined
    const { result, rerender } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quote))
    quote = quotes('1inch', QUOTE)
    rerender()
    await act(async () => {
      await result.current.execute('1inch')
    })
    expect(mockValidateFeeIntegrity).toHaveBeenCalledWith(QUOTE, QUOTE, '1inch')
  })
})

// ─────────────────────────────────────────────────────────────
// [Auditor H-01] Outcome table — every registered source × quote state.
// Runs on chain 42161 (no QUOTE_ONLY_SOURCES_BY_CHAIN entry) so
// isExecutableSource never interferes; this is about the floor, not the
// per-chain executable-source scoping.
// ─────────────────────────────────────────────────────────────
describe('useSwap: [Auditor H-01] every AGGREGATOR_META source × quote state', () => {
  const ADDR = '0x1111111111111111111111111111111111111111'
  const EXECUTABLE_CHAIN = 42161
  const QUOTE = '3000000000'
  const HALVED = '1500000000'
  // The only skip-listed source: its /swap build RE-DETECTS the fee tier
  // (adapters/uniswapv3.ts:247-271), so quote and swap can measure two
  // different pools. 'curve' and 'cowswap' are no longer exempt (M-01/M-02).
  const SKIPPED: AggregatorName[] = ['uniswapv3']

  beforeEach(() => {
    vi.mocked(useAccount).mockReturnValue({ address: ADDR, chain: { id: EXECUTABLE_CHAIN } } as unknown as ReturnType<typeof useAccount>)
  })
  afterEach(() => {
    vi.mocked(useAccount).mockReturnValue({ address: ADDR } as unknown as ReturnType<typeof useAccount>)
  })

  const table = (Object.keys(AGGREGATOR_META) as AggregatorName[])
    .filter((source) => source !== 'cowswap') // separate flow — asserted below
    .map((source) => ({
      source,
      halved: SKIPPED.includes(source) ? 'proceeds' : 'blocked',
      missing: SKIPPED.includes(source) ? 'proceeds' : 'blocked',
    }))

  it.each(table)('$source: swap at half the quote → $halved; no accepted quote → $missing', async ({ source, halved, missing }) => {
    mockSwapFetch(swapResponse({ toAmount: HALVED }))
    const tampered = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes(source as AggregatorName, QUOTE)))
    await act(async () => {
      await tampered.result.current.execute(source as AggregatorName)
    })
    if (halved === 'blocked') {
      expect(tampered.result.current.status).toBe('error')
      expect(tampered.result.current.errorMessage).toMatch(/below the quote you accepted/i)
    } else {
      expect(tampered.result.current.status).toBe('confirming')
      expect(tampered.result.current.errorMessage).toBeNull()
    }

    mockSwapFetch(swapResponse({ toAmount: QUOTE }))
    const quoteless = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    await act(async () => {
      await quoteless.result.current.execute(source as AggregatorName)
    })
    if (missing === 'blocked') {
      expect(quoteless.result.current.status).toBe('error')
      expect(quoteless.result.current.errorMessage).toMatch(/no accepted quote to compare/i)
    } else {
      expect(quoteless.result.current.status).toBe('confirming')
    }
  })

  it('cowswap reaches no floor at all: execute() dispatches it before executeStandardSwap', async () => {
    // Why it is NOT skip-listed (Auditor M-01): a halved fill AND a missing
    // quote both proceed to the CoW review gate, because useSwap.ts:1058-1059
    // routes cowswap to executeCowSwap before any floor check exists. A
    // skip-list entry for it could only ever be unreachable.
    const params = {
      sellToken: TOKEN_IN.address, buyToken: TOKEN_OUT.address, receiver: ADDR,
      sellAmount: '1000000000000000000', buyAmount: '1500000000', // half — not blocked
      validTo: Math.floor(Date.now() / 1000) + 600,
      appData: '{"version":"1.1.0","appCode":"TeraSwap"}', appDataHash: '0x' + 'a'.repeat(64),
      feeAmount: '500000000000000', kind: 'sell', partiallyFillable: false,
      sellTokenBalance: 'erc20', buyTokenBalance: 'erc20', from: ADDR, quoteId: 1,
      signingScheme: 'eip712',
    }
    mockSwapFetch({ source: 'cowswap', toAmount: params.buyAmount, estimatedGas: 0, gasUsd: 0, routes: [], cowOrderParams: params })
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5)) // no quote either
    await act(async () => {
      await result.current.execute('cowswap')
    })
    await waitFor(() => expect(result.current.status).toBe('cow_awaiting_review'))
    expect(result.current.errorMessage).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// [Architect ruling R3-2] A 9O fallback is floored against ITS OWN quote.
// Round 2 floored every source against the BEST source's quote, so an honest
// next-best route that was legitimately worse got refused and, because that
// refusal never walks (:712), the whole fallback chain dead-ended. SwapBox now
// passes the per-source map built from meta.all.
// ─────────────────────────────────────────────────────────────
describe('useSwap: [Architect ruling R3-2] a fallback is floored against its own quote', () => {
  /** Distinct /swap output per source, so a fallback is visibly worse. */
  function mockPerSourceSwapFetch(bySource: Record<string, string>) {
    return vi.spyOn(global, 'fetch').mockImplementation(async (_url, init?: RequestInit) => {
      const body = JSON.parse((init?.body as string) ?? '{}')
      return new Response(JSON.stringify(swapResponse({ toAmount: bySource[body.source] ?? '0' })), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
  }

  it('an honest fallback 20% below the best quote EXECUTES (it clears its own floor)', async () => {
    mockPerSourceSwapFetch({ '1inch': '3000000000', '0x': '2400000000' })
    // The best route reverts its pre-swap sim → the 9O walk moves to 0x.
    mockSimulateSwapTx.mockResolvedValueOnce({ success: false, error: 'execution reverted' })
    const { result } = renderHook(() =>
      useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, { '1inch': '3000000000', '0x': '2400000000' }),
    )

    await act(async () => {
      await result.current.execute('1inch', ['0x'])
    })

    // Floored against 0x's own 2_400_000_000, not 1inch's 3_000_000_000 —
    // against the best quote this is −20% and would have been refused.
    expect(result.current.status).toBe('confirming')
    expect(result.current.errorMessage).toBeNull()
    expect(result.current.pendingSwap?.source).toBe('0x')
    expect(result.current.fallbackNotice).toMatchObject({ from: '1inch', to: '0x' })
  })

  it('a fallback whose OWN output is below its OWN quote is still refused', async () => {
    // Same walk, but 0x comes back at half of what 0x itself quoted.
    mockPerSourceSwapFetch({ '1inch': '3000000000', '0x': '1200000000' })
    mockSimulateSwapTx.mockResolvedValueOnce({ success: false, error: 'execution reverted' })
    const { result } = renderHook(() =>
      useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, { '1inch': '3000000000', '0x': '2400000000' }),
    )

    await act(async () => {
      await result.current.execute('1inch', ['0x'])
    })

    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/below the quote you accepted/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('a fallback source with no quote in the map is refused (fail-closed)', async () => {
    // Unreachable in production — orderExecutableFallbacks builds the list FROM
    // meta.all (swap-fallback.ts:35) — so this pins the defensive default.
    mockPerSourceSwapFetch({ '1inch': '3000000000', '0x': '2400000000' })
    mockSimulateSwapTx.mockResolvedValueOnce({ success: false, error: 'execution reverted' })
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, { '1inch': '3000000000' }))

    await act(async () => {
      await result.current.execute('1inch', ['0x'])
    })

    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/no accepted quote to compare/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('the ceiling also sees the fallback source own quote, not the best one', async () => {
    mockPerSourceSwapFetch({ '1inch': '3000000000', '0x': '2400000000' })
    mockSimulateSwapTx.mockResolvedValueOnce({ success: false, error: 'execution reverted' })
    const { result } = renderHook(() =>
      useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, { '1inch': '3000000000', '0x': '2400000000' }),
    )
    await act(async () => {
      await result.current.execute('1inch', ['0x'])
    })
    // FEE_NATIVE_SOURCES is mocked to ['1inch'], so only the primary attempt
    // reaches validateFeeIntegrity — and it must be called with 1inch's own quote.
    expect(mockValidateFeeIntegrity).toHaveBeenCalledWith('3000000000', '3000000000', '1inch')
  })
})

// ─────────────────────────────────────────────────────────────
// [feat/swap-price-tiers D3] A pair with no reference price on either leg: /api/swap answers 409
// `unpriced_ack_required` until the body carries `unpricedAck: true` (informed consent in SwapBox).
// A 409 is NOT a failed swap — the hook parks in idle and raises `unpricedAckRequired` so the
// dialog opens; confirm re-executes with the ack.
// ─────────────────────────────────────────────────────────────
describe('useSwap: [feat/swap-price-tiers] 409 unpriced_ack_required → consent → unpricedAck', () => {
  const ACK_409 = { error: 'No reference price for this pair', code: 'unpriced_ack_required', requiredTier: 'unpriced', unpriceable: true }

  it('a 409 unpriced_ack_required is not an error: idle, no message, unpricedAckRequired=true, no 9O fallback walk', async () => {
    const f = mockSwapFetch(ACK_409, 409)
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('1inch', ['0x']) })
    expect(result.current.unpricedAckRequired).toBe(true)
    expect(result.current.status).toBe('idle')
    expect(result.current.errorMessage).toBeNull()
    expect(result.current.priceGuardBlocked).toBe(false)
    expect(f).toHaveBeenCalledTimes(1) // never silently walks to '0x' — the user must consent first
  })

  it('execute(…, { unpricedAck: true }) sends unpricedAck:true in the body and clears the flag; a plain execute sends no such key', async () => {
    const f = mockSwapFetch(swapResponse())
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('1inch', [], { unpricedAck: true }) })
    const body1 = JSON.parse(String((f.mock.calls[0][1] as RequestInit).body))
    expect(body1.unpricedAck).toBe(true)
    expect(result.current.unpricedAckRequired).toBe(false)
    await act(async () => { result.current.reset() })
    await act(async () => { await result.current.execute('1inch', []) })
    const body2 = JSON.parse(String((f.mock.calls[1][1] as RequestInit).body))
    expect(body2).not.toHaveProperty('unpricedAck')
  })

  it('reset() clears unpricedAckRequired (Cancel on the dialog)', async () => {
    mockSwapFetch(ACK_409, 409)
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('1inch', []) })
    expect(result.current.unpricedAckRequired).toBe(true)
    await act(async () => { result.current.reset() })
    expect(result.current.unpricedAckRequired).toBe(false)
  })

  it('a 409 with another code (e.g. CHAIN_COMING_SOON) is still an ordinary error', async () => {
    mockSwapFetch({ error: 'Chain 42161 is not yet available for swaps', code: 'CHAIN_COMING_SOON' }, 409)
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('1inch', []) })
    expect(result.current.unpricedAckRequired).toBe(false)
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/not yet available/)
  })
})

// ─────────────────────────────────────────────────────────────
// [fix/unpriced-ack-paths M-1 / Auditor 64] The CoW path posts to the SAME /api/swap gate, so it must
// forward the SAME ack and treat a 409 the SAME way: consent, not an error. Before this fix
// execute('cowswap') never sent `unpricedAck` and its catch had no 409 branch — the user accepted the
// dialog and got a raw "Swap API error 409" (fail-closed, nothing signed, but a dead end).
// ─────────────────────────────────────────────────────────────
describe('useSwap: [fix/unpriced-ack-paths M-1] CoW path: 409 → consent dialog; the ack rides execute(cowswap)', () => {
  const ACK_409 = { error: 'No reference price for this pair', code: 'unpriced_ack_required', requiredTier: 'unpriced', unpriceable: true }
  const ADDR = '0x1111111111111111111111111111111111111111'
  const cowParams = () => ({
    sellToken: TOKEN_IN.address, buyToken: TOKEN_OUT.address, receiver: ADDR,
    sellAmount: '1000000000000000000', buyAmount: '2950000000',
    validTo: Math.floor(Date.now() / 1000) + 600, // within the 30-min cap → not mutated
    appData: '{"version":"1.1.0","appCode":"TeraSwap"}', appDataHash: '0x' + 'a'.repeat(64),
    feeAmount: '500000000000000', kind: 'sell', partiallyFillable: false,
    sellTokenBalance: 'erc20', buyTokenBalance: 'erc20', from: ADDR, quoteId: 1, signingScheme: 'eip712',
  })
  const cowResponse = () => ({ source: 'cowswap', toAmount: '2950000000', estimatedGas: 0, gasUsd: 0, routes: [], cowOrderParams: cowParams() })
  const bodyOf = (f: ReturnType<typeof mockSwapFetch>, i: number) => JSON.parse(String((f.mock.calls[i][1] as RequestInit).body))

  it('execute(cowswap) on a 409 unpriced_ack_required parks in idle with the flag up: no error, no frozen order, nothing signed', async () => {
    const f = mockSwapFetch(ACK_409, 409)
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('cowswap', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('cowswap') })
    expect(result.current.unpricedAckRequired).toBe(true)
    expect(result.current.status).toBe('idle')
    expect(result.current.errorMessage).toBeNull()
    expect(result.current.pendingCowOrder).toBeNull()
    expect(mockSignTypedData).not.toHaveBeenCalled()
    expect(f).toHaveBeenCalledTimes(1)
    expect(bodyOf(f, 0).source).toBe('cowswap')
    expect(bodyOf(f, 0)).not.toHaveProperty('unpricedAck')
  })

  it('execute(cowswap, [], { unpricedAck: true }) posts unpricedAck:true and FREEZES the CoW order for review (still no signature)', async () => {
    const f = mockSwapFetch(cowResponse())
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('cowswap', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('cowswap', [], { unpricedAck: true }) })
    expect(bodyOf(f, 0).source).toBe('cowswap')
    expect(bodyOf(f, 0).unpricedAck).toBe(true)
    expect(result.current.unpricedAckRequired).toBe(false)
    expect(result.current.status).toBe('cow_awaiting_review')
    expect(result.current.pendingCowOrder).not.toBeNull()
    expect(mockSignTypedData).not.toHaveBeenCalled()
  })

  it('a priced pair ignores the ack: with or without it the SAME order is frozen; a plain execute sends no key', async () => {
    const f = mockSwapFetch(cowResponse())
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('cowswap', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('cowswap', [], { unpricedAck: true }) })
    const withAck = result.current.pendingCowOrder?.message
    expect(withAck).toBeDefined()
    await act(async () => { result.current.reset() })
    await act(async () => { await result.current.execute('cowswap') })
    expect(bodyOf(f, 1)).not.toHaveProperty('unpricedAck')
    expect(result.current.status).toBe('cow_awaiting_review')
    expect(result.current.pendingCowOrder?.message).toEqual(withAck)
  })

  it('reset() after a CoW 409 clears the flag (Cancel on the dialog)', async () => {
    mockSwapFetch(ACK_409, 409)
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('cowswap', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('cowswap') })
    expect(result.current.unpricedAckRequired).toBe(true)
    await act(async () => { result.current.reset() })
    expect(result.current.unpricedAckRequired).toBe(false)
    expect(result.current.status).toBe('idle')
  })

  it('a CoW 409 with another code is still an ordinary error (the branch keys on the code, not the status)', async () => {
    mockSwapFetch({ error: 'Chain 42161 is not yet available for swaps', code: 'CHAIN_COMING_SOON' }, 409)
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('cowswap', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('cowswap') })
    expect(result.current.unpricedAckRequired).toBe(false)
    expect(result.current.status).toBe('error')
    expect(result.current.errorMessage).toMatch(/not yet available/)
  })
})

// ─────────────────────────────────────────────────────────────
// [fix/tx-links-remaining] `txChainId` is the chain a tx was actually SENT on — captured once, at
// the send/sign moment, independent of whatever `useActiveChainId()` reports afterward. Consumers
// (SwapBox's explorer links, its success toast) must render against this, never the live chain.
// ─────────────────────────────────────────────────────────────
describe('useSwap: [fix/tx-links-remaining] txChainId tracks the SEND-time chain', () => {
  afterEach(() => {
    vi.mocked(useAccount).mockReturnValue({
      address: '0x1111111111111111111111111111111111111111',
    } as unknown as ReturnType<typeof useAccount>)
  })

  it('is undefined before any swap is sent', () => {
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5))
    expect(result.current.txChainId).toBeUndefined()
  })

  it('standard path: confirmSwap captures the chain active AT SEND TIME (Base), not mainnet', async () => {
    vi.mocked(useAccount).mockReturnValue({
      address: '0x1111111111111111111111111111111111111111',
      chain: { id: 8453 },
    } as unknown as ReturnType<typeof useAccount>)
    mockSwapFetch(swapResponse())
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('1inch') })
    expect(result.current.status).toBe('confirming')

    await act(async () => { result.current.confirmSwap() })

    expect(mockSendTransaction).toHaveBeenCalled()
    expect(result.current.txChainId).toBe(8453)
  })

  it("CoW path: the fulfilled order's txChainId is the FROZEN order chain (Arbitrum), captured at submit/fulfillment", async () => {
    vi.mocked(useAccount).mockReturnValue({
      address: '0x1111111111111111111111111111111111111111',
      chain: { id: 42161 },
    } as unknown as ReturnType<typeof useAccount>)
    mockSwapFetch({
      source: 'cowswap', toAmount: '2950000000', estimatedGas: 0, gasUsd: 0, routes: [],
      cowOrderParams: {
        sellToken: TOKEN_IN.address, buyToken: TOKEN_OUT.address, receiver: '0x1111111111111111111111111111111111111111',
        sellAmount: '1000000000000000000', buyAmount: '2950000000',
        validTo: Math.floor(Date.now() / 1000) + 600,
        appData: '{"version":"1.1.0","appCode":"TeraSwap"}', appDataHash: '0x' + 'a'.repeat(64),
        feeAmount: '500000000000000', kind: 'sell', partiallyFillable: false,
        sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
        from: '0x1111111111111111111111111111111111111111', quoteId: 1, signingScheme: 'eip712',
      },
    })
    mockSignTypedData.mockResolvedValue('0xsignature')
    vi.mocked(submitCowOrder).mockResolvedValue('order-uid-1')
    vi.mocked(pollCowOrderStatus).mockResolvedValue({ status: 'fulfilled', txHash: ('0x' + 'c'.repeat(64)) as `0x${string}` })

    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('cowswap') })
    await waitFor(() => expect(result.current.status).toBe('cow_awaiting_review'))
    await act(async () => { await result.current.confirmCowOrder() })
    await waitFor(() => expect(result.current.status).toBe('success'))

    expect(result.current.txChainId).toBe(42161)
  })

  it('reset() clears txChainId back to undefined, same as txHash', async () => {
    vi.mocked(useAccount).mockReturnValue({
      address: '0x1111111111111111111111111111111111111111',
      chain: { id: 8453 },
    } as unknown as ReturnType<typeof useAccount>)
    mockSwapFetch(swapResponse())
    const { result } = renderHook(() => useSwap(TOKEN_IN, TOKEN_OUT, '1', 0.5, quotes('1inch', ACCEPTED_QUOTE)))
    await act(async () => { await result.current.execute('1inch') })
    await act(async () => { result.current.confirmSwap() })
    expect(result.current.txChainId).toBe(8453)

    await act(async () => { result.current.reset() })
    expect(result.current.txChainId).toBeUndefined()
  })
})
