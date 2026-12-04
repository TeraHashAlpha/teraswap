// @vitest-environment jsdom
/**
 * [P115/M-01] useApproval — approval planning + execution gate.
 *
 * The hook decides whether the user needs to approve the swap router
 * before executing, and surfaces a plan to the UI. Tests pin the
 * security-relevant decision tree:
 *
 *   - Native ETH                              → no approval needed
 *   - ERC-20 with sufficient existing allowance → no approval needed
 *   - ERC-20 without allowance                → on-chain approve required
 *   - Token absent or amount = 0              → no plan
 *
 * The hook plans one thing only, an exact on-chain approve to the swap's spender
 * (or nothing). TeraSwap does not use Permit2 (owner 2026-11-29).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock wagmi BEFORE the hook import. The hook's one useReadContract caller is
// the allowance read for the swap's spender.
let directAllowance: bigint | undefined = undefined
// [BUG-SWAP-APPROVE-STALE-SUCCESS] Controllable receipt confirmation so tests
// can drive the exact-approve tx to "confirmed" and assert what status it
// lands on.
let approveTxConfirmed = false
/** Every writeContract of every useWriteContract the hook holds. */
const { writeContractSpy } = vi.hoisted(() => ({ writeContractSpy: vi.fn() }))

vi.mock('wagmi', () => ({
  useAccount: vi.fn(() => ({ address: '0x1111111111111111111111111111111111111111' })),
  useReadContract: vi.fn((opts: { functionName: string; query?: { enabled?: boolean } }) => {
    if (opts.query?.enabled === false) return { data: undefined, isError: false, refetch: vi.fn() }
    if (opts.functionName === 'allowance') return { data: directAllowance, isError: false, refetch: vi.fn() }
    return { data: undefined, isError: false, refetch: vi.fn() }
  }),
  useWriteContract: vi.fn(() => ({
    writeContract: writeContractSpy,
    data: '0xapprovetxhash',
    error: null,
    reset: vi.fn(),
  })),
  useWaitForTransactionReceipt: vi.fn(() => ({
    isSuccess: approveTxConfirmed,
    isError: false,
  })),
  useSignTypedData: vi.fn(() => ({
    signTypedDataAsync: vi.fn(),
  })),
}))

vi.mock('@/lib/wallet-activity-tracker', () => ({
  trackWalletActivity: vi.fn(),
}))

import { act, renderHook } from '@testing-library/react'
import { useApproval } from './useApproval'
import { isNativeETH, type Token } from '@/lib/tokens'
import { useReadContract, useAccount } from 'wagmi'
import type { Mock } from 'vitest'
import { erc20Abi } from 'viem'

const ETH: Token = {
  address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as `0x${string}`,
  symbol: 'ETH',
  name: 'Ethereum',
  decimals: 18,
} as unknown as Token

const USDC: Token = {
  address: '0xa0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as `0x${string}`,
  symbol: 'USDC',
  name: 'USD Coin',
  decimals: 6,
} as unknown as Token

const SPENDER = '0x111111125421ca6dc452d289314280a0f8842a65' as `0x${string}`

beforeEach(() => {
  vi.clearAllMocks()
  directAllowance = undefined
  approveTxConfirmed = false
})

describe('useApproval', () => {
  it('returns a no-op plan for native ETH (no on-chain approval needed)', () => {
    // Sanity check the helper our hook relies on.
    expect(isNativeETH(ETH)).toBe(true)

    const { result } = renderHook(() => useApproval(ETH, '1', SPENDER))
    expect(result.current.plan).not.toBeNull()
    expect(result.current.plan?.needsOnChainApprove).toBe(false)
    expect(result.current.plan?.label).toMatch(/no approval/i)
    expect(result.current.isReady).toBe(true)
  })

  it('returns plan=null when no token is selected', () => {
    const { result } = renderHook(() => useApproval(null, '1', SPENDER))
    expect(result.current.plan).toBeNull()
  })

  it('returns plan=null for zero-amount input', () => {
    const { result } = renderHook(() => useApproval(USDC, '0', SPENDER))
    expect(result.current.plan).toBeNull()
  })

  it('returns plan=null for empty-string amount', () => {
    const { result } = renderHook(() => useApproval(USDC, '', SPENDER))
    expect(result.current.plan).toBeNull()
  })

  it('treats invalid amount (NaN, bad decimals) as zero: no plan', () => {
    const { result } = renderHook(() => useApproval(USDC, '1.2.3', SPENDER))
    expect(result.current.plan).toBeNull()
  })

  it('skips approval when the user already has sufficient direct allowance', () => {
    // 1000 USDC = 10^9 (USDC has 6 decimals). User has 10^10 allowed.
    directAllowance = 10n ** 10n
    const { result } = renderHook(() => useApproval(USDC, '1000', SPENDER))
    expect(result.current.plan?.needsOnChainApprove).toBe(false)
    expect(result.current.plan?.label).toMatch(/existing approval/i)
    expect(result.current.isReady).toBe(true)
  })

  it('requires an exact on-chain approval when allowance is insufficient', () => {
    directAllowance = 0n
    const { result } = renderHook(() => useApproval(USDC, '1000', SPENDER))
    expect(result.current.plan?.needsOnChainApprove).toBe(true)
    expect(result.current.plan?.method).toBe('exact')
    expect(result.current.plan?.label).toMatch(/exact approval/i)
    expect(result.current.isReady).toBe(false)
  })

  it('still requires approval when allowance exists but is below the requested amount', () => {
    // Half what we're trying to swap.
    directAllowance = 500n * 10n ** 6n
    const { result } = renderHook(() => useApproval(USDC, '1000', SPENDER))
    expect(result.current.plan?.needsOnChainApprove).toBe(true)
  })

  it('does not throw when spenderAddress is undefined (allowance check disabled)', () => {
    expect(() =>
      renderHook(() => useApproval(USDC, '1000', undefined)),
    ).not.toThrow()
  })

  it('starts in `idle` status when on-chain approval is required', () => {
    directAllowance = 0n
    const { result } = renderHook(() => useApproval(USDC, '1000', SPENDER))
    expect(result.current.status).toBe('idle')
  })
})

describe('useApproval: [fix/remove-permit2] exact approval only', () => {
  it("reads one thing, the swap spender's allowance: no allowance to any other contract, no nonces()", () => {
    directAllowance = 0n
    renderHook(() => useApproval(USDC, '1000', SPENDER))
    const reads = (useReadContract as unknown as Mock).mock.calls.map((c) => c[0] as { functionName: string; args?: unknown[] })
    expect(reads.length).toBeGreaterThan(0)
    for (const read of reads) {
      expect(read.functionName).toBe('allowance')
      expect(read.args?.[1]).toBe(SPENDER)
    }
  })

  it('returns the plan, the status, the error, approve and isReady: no explainer step', () => {
    directAllowance = 0n
    const { result } = renderHook(() => useApproval(USDC, '1000', SPENDER))
    expect(Object.keys(result.current).sort()).toEqual(['approve', 'error', 'isReady', 'plan', 'status'])
  })

  it("approve() sends one approve(spender, the exact amount) and the status reads 'approving'", async () => {
    directAllowance = 0n
    const { result } = renderHook(() => useApproval(USDC, '1000', SPENDER))
    await act(async () => {
      await result.current.approve()
    })
    expect(writeContractSpy.mock.calls).toEqual([
      [{ address: USDC.address, abi: erc20Abi, functionName: 'approve', args: [SPENDER, 1_000_000_000n] }],
    ])
    expect(result.current.status).toBe('approving')
  })
})

describe('useApproval: [SPRINT-9Q] chain-pinned allowance reads', () => {
  const ADDR = '0x1111111111111111111111111111111111111111'

  beforeEach(() => {
    // Default: wallet on mainnet (no `chain` → useActiveChainId falls back to 1).
    ;(useAccount as unknown as Mock).mockReturnValue({ address: ADDR })
  })

  function allowanceCallChainIds(): Array<number | undefined> {
    return (useReadContract as unknown as Mock).mock.calls
      .filter((c) => (c[0] as { functionName?: string })?.functionName === 'allowance')
      .map((c) => (c[0] as { chainId?: number })?.chainId)
  }

  it('threads the active chain (mainnet default = 1) into every allowance read', () => {
    directAllowance = 0n
    renderHook(() => useApproval(USDC, '1000', SPENDER))
    const ids = allowanceCallChainIds()
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) expect(id).toBe(1)
  })

  it('reads allowance on Base (8453) when the wallet is on Base, not mainnet (the 9Q bug)', () => {
    ;(useAccount as unknown as Mock).mockReturnValue({ address: ADDR, chain: { id: 8453 } })
    directAllowance = 0n
    renderHook(() => useApproval(USDC, '1000', SPENDER))
    const ids = allowanceCallChainIds()
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) expect(id).toBe(8453)
  })
})

// ─────────────────────────────────────────────────────────────
// [BUG-SWAP-APPROVE-STALE-SUCCESS] An approve confirmation must land on
// 'ready' (button = "Swap") and NEVER on a swap-success-shaped state. This
// hook's status union has no 'success' member at all — the stale-success bug
// was never approve() reporting a false success; it was the SEPARATE useSwap
// hook's OWN status surviving stale in SwapBox across an approve cycle (see
// SwapBox.test.tsx). This pins the invariant on the approval side: a
// confirmed exact-approve tx transitions this hook to 'ready', full stop.
// ─────────────────────────────────────────────────────────────
describe('useApproval: approve confirmation never yields a "success" state [BUG-SWAP-APPROVE-STALE-SUCCESS]', () => {
  it("a confirmed exact-approve receipt lands the hook on 'ready', not any success-shaped status", () => {
    directAllowance = 0n
    const { result, rerender } = renderHook(() => useApproval(USDC, '1000', SPENDER))
    expect(result.current.status).toBe('idle')

    // Simulate the user clicking approve (drives status -> 'approving').
    result.current.approve()
    rerender()
    expect(result.current.status).toBe('approving')

    // The approve tx confirms on-chain.
    approveTxConfirmed = true
    rerender()

    expect(result.current.status).toBe('ready')
    // The ApprovalStatus union has no 'success' member — this asserts the
    // actual landed value isn't some stray string that slipped past the type.
    expect(result.current.status).not.toBe('success')
  })
})
