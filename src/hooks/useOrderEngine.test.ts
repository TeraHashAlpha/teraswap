// @vitest-environment jsdom
/**
 * [P81/M-01 Phase 2] useOrderEngine — autonomous-order lifecycle.
 *
 * The hook is large (~580 lines): EIP-712 signing, Supabase persistence,
 * localStorage obfuscation, nonce management, on-chain cancellation,
 * real-time subscription. We pin the public API + security invariants
 * (domain, nonce-from-contract, routerDataHash, dcaTotal default).
 * Internal computeOrderHash / obfuscate are exercised indirectly via
 * signTypedDataAsync call inspection and a localStorage round-trip.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockSignTypedDataAsync = vi.fn<(args: unknown) => Promise<string>>()
const mockWriteContractAsync = vi.fn<(args: unknown) => Promise<string>>()

// [P213] useReadContract now also destructures refetch from the nonces read,
// so the mock return must expose it (otherwise refetchNonce() throws).
const mockRefetchNonce = vi.fn<() => Promise<unknown>>()
const mockReadContractImpl = vi.fn<(opts: { functionName: string }) => { data: unknown; isLoading: boolean; refetch: () => Promise<unknown> }>()

const mockCreateOrderInSupabase = vi.fn()
const mockFetchUserOrders = vi.fn()
const mockFetchActiveOrders = vi.fn()
const mockCancelOrderInSupabase = vi.fn()
const mockSubscribeToOrders = vi.fn()

vi.mock('wagmi', () => ({
  useSwitchChain: () => ({ switchChainAsync: vi.fn().mockResolvedValue(undefined) }),
  useAccount: vi.fn(() => ({
    address: '0x1111111111111111111111111111111111111111',
  })),
  useChainId: vi.fn(() => 1),
  useSignTypedData: vi.fn(() => ({
    signTypedDataAsync: mockSignTypedDataAsync,
  })),
  useWriteContract: vi.fn(() => ({
    writeContractAsync: mockWriteContractAsync,
  })),
  useReadContract: vi.fn((opts: { functionName: string }) => mockReadContractImpl(opts)),
}))

// Mock the @/lib/order-engine module — keep enums + constants as real
// values so the hook's runtime checks remain meaningful, but stub the
// I/O surface (createOrderInSupabase, fetchUserOrders, etc.).
vi.mock('@/lib/order-engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/order-engine')>('@/lib/order-engine')
  return {
    ...actual,
    createOrderInSupabase: (...args: unknown[]) => mockCreateOrderInSupabase(...args),
    fetchUserOrders: (...args: unknown[]) => mockFetchUserOrders(...args),
    fetchActiveOrders: (...args: unknown[]) => mockFetchActiveOrders(...args),
    cancelOrderInSupabase: (...args: unknown[]) => mockCancelOrderInSupabase(...args),
    subscribeToOrders: (...args: unknown[]) => mockSubscribeToOrders(...args),
    // [fix/dca-finished-order-shown-incomplete R2] The chain read (cancelledOrders / nonce via /api/rpc) is I/O like the rest:
    // every order is live on chain here, so a cancel behaves exactly as before R2 (the review opens).
    readChainCancelled: async (orders: ReadonlyArray<{ orderHash: string }>) => new Map(orders.map((o) => [o.orderHash, 'live'])),
    ORDER_POLL_INTERVAL_MS: 100, // shrink for tests
  }
})

import { renderHook, act, waitFor } from '@testing-library/react'
import { useOrderEngine, flushOrderWrites } from './useOrderEngine'
import {
  OrderType,
  PriceCondition,
  getOrderExecutor,
  type CreateOrderConfig,
  type OrderRow,
} from '@/lib/order-engine'
import { NATIVE_ETH } from '@/lib/constants'
import { getWrappedNative } from '@/lib/chains/registry'
import { secureGet } from '@/lib/secure-storage'

const ADDRESS = '0x1111111111111111111111111111111111111111'
const FAKE_SIG = ('0x' + 'cc'.repeat(65))

function makeConfig(overrides: Partial<CreateOrderConfig> = {}): CreateOrderConfig {
  return {
    tokenIn: { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', symbol: 'WETH', decimals: 18 },
    tokenOut: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', decimals: 6 },
    amountIn: '1000000000000000000',
    minAmountOut: '2900000000',
    orderType: OrderType.LIMIT,
    condition: PriceCondition.ABOVE,
    targetPrice: '300000000000', // 3000 USD in 8 decimals
    priceFeed: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
    expirySeconds: 24 * 60 * 60,
    router: '0x111111125421ca6dc452d289314280a0f8842a65',
    routerDataHash: ('0x' + '11'.repeat(32)) as `0x${string}`,
    ...overrides,
  }
}

function makeRow(overrides: Partial<OrderRow> = {}): OrderRow {
  return {
    id: 'row-' + Math.random().toString(36).slice(2),
    wallet: ADDRESS,
    order_hash: ('0x' + 'aa'.repeat(32)) as string,
    order_type: 'limit',
    status: 'active',
    token_in: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    token_out: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    amount_in: '1000000000000000000',
    min_amount_out: '2900000000',
    target_price: '300000000000',
    price_feed: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
    price_condition: 'above',
    expiry: '0',
    nonce: 0,
    router: '0x111111125421ca6dc452d289314280a0f8842a65',
    dca_interval: null,
    dca_total: null,
    dca_executed: 0,
    signature: FAKE_SIG,
    order_data: {},
    token_in_symbol: 'WETH',
    token_out_symbol: 'USDC',
    token_in_decimals: 18,
    token_out_decimals: 6,
    created_at: new Date().toISOString(),
    executed_at: null,
    amount_out: null,
    tx_hash: null,
    error: null,
    ...overrides,
  } as OrderRow
}

// [SPRINT-9U U2] createOrder is now two-phase (Phase A freezes for review; confirmOrder signs).
// This drives BOTH — in SEPARATE act() blocks so result.current (and the confirmOrder closure over
// the freshly-set pendingOrder) updates between them — so the existing sign/submit assertions hold.
async function createAndConfirm(
  result: { current: { createOrder: (c: CreateOrderConfig) => Promise<void>; confirmOrder: () => Promise<void> } },
  config: CreateOrderConfig = makeConfig(),
) {
  await act(async () => { await result.current.createOrder(config) })
  await act(async () => { await result.current.confirmOrder() })
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  vi.useFakeTimers()
  mockSignTypedDataAsync.mockResolvedValue(FAKE_SIG)
  mockWriteContractAsync.mockResolvedValue('0x' + 'ff'.repeat(32))
  mockRefetchNonce.mockResolvedValue({ data: 5n })
  mockReadContractImpl.mockImplementation(({ functionName }) => {
    if (functionName === 'nonces') return { data: 5n, isLoading: false, refetch: mockRefetchNonce }
    if (functionName === 'invalidatedNonces') return { data: 0n, isLoading: false, refetch: mockRefetchNonce }
    return { data: undefined, isLoading: false, refetch: mockRefetchNonce }
  })
  mockFetchUserOrders.mockResolvedValue([])
  mockFetchActiveOrders.mockResolvedValue([])
  mockCreateOrderInSupabase.mockResolvedValue(makeRow())
  mockCancelOrderInSupabase.mockResolvedValue(undefined)
  mockSubscribeToOrders.mockReturnValue(vi.fn())
})

afterEach(async () => {
  vi.useRealTimers()
  // [fix/v1-maintenance C4] saveOrders writes are queued module-wide. A case that returns right after its first
  // write lands (e.g. "writes an encrypted payload") leaves later writes queued; with the SAME deterministic
  // order in every case, one landing after the next case's localStorage.clear() looks like that case's own
  // write. Settle the queue so no write outlives its case.
  await flushOrderWrites()
})

describe('useOrderEngine: initial state', () => {
  it('starts loading, then settles to empty after Supabase resolves', async () => {
    const { result } = renderHook(() => useOrderEngine())
    expect(result.current.orders).toEqual([])
    await act(async () => { await Promise.resolve() })
    expect(result.current.isLoading).toBe(false)
    // [A102 R3-1] The second argument is the read-answered report that lowers this wallet's "Sign to view".
    expect(mockFetchUserOrders).toHaveBeenCalledWith(ADDRESS, expect.any(Function))
  })

  it('hydrates from Supabase when fetchUserOrders returns rows', async () => {
    mockFetchUserOrders.mockResolvedValue([makeRow({ id: 'r1' }), makeRow({ id: 'r2' })])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(result.current.orders).toHaveLength(2)
  })

  // [fix/user-ip-privacy] The hook used to open a Supabase Realtime socket from the browser (IP + wallet address
  // straight to the database provider). It must not: order updates come from the poll through /api/orders.
  it('opens NO real-time subscription: mounted, polling, or unmounted', async () => {
    mockFetchUserOrders.mockResolvedValue([makeRow({ status: 'active' })])
    const { unmount } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    unmount()
    expect(mockSubscribeToOrders).not.toHaveBeenCalled()
  })

  it('the browser order module has no Supabase client, socket or public Supabase env read', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    const supabase = strip(readFileSync(join(__dirname, '../lib/order-engine/supabase.ts'), 'utf8'))
    expect(supabase).not.toMatch(/@supabase\/supabase-js|createClient|\.channel\(|postgres_changes|NEXT_PUBLIC_SUPABASE/)
    const hook = strip(readFileSync(join(__dirname, 'useOrderEngine.ts'), 'utf8'))
    expect(hook).not.toMatch(/subscribeToOrders|supabase-js|\.channel\(/)
    const index = strip(readFileSync(join(__dirname, '../lib/order-engine/index.ts'), 'utf8'))
    expect(index).not.toMatch(/subscribeToOrders/)
  })
})

describe('useOrderEngine: createOrder', () => {
  it('signs with the TeraSwapOrderExecutor v2 EIP-712 domain', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    const callArg = mockSignTypedDataAsync.mock.calls[0][0] as {
      domain: { name: string; version: string; chainId: number; verifyingContract: string }
      primaryType: string
    }
    expect(callArg.domain.name).toBe('TeraSwapOrderExecutor')
    expect(callArg.domain.version).toBe('2')
    expect(callArg.domain.chainId).toBe(1)
    expect(callArg.domain.verifyingContract).toBe(getOrderExecutor(1)) // mainnet executor, byte-identical
    expect(callArg.primaryType).toBe('Order')
  })

  it('uses the contract nonce (not a hardcoded one)', async () => {
    mockReadContractImpl.mockImplementation(({ functionName }) => {
      if (functionName === 'nonces') return { data: 42n, isLoading: false, refetch: mockRefetchNonce }
      if (functionName === 'invalidatedNonces') return { data: 0n, isLoading: false, refetch: mockRefetchNonce }
      return { data: undefined, isLoading: false, refetch: mockRefetchNonce }
    })
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    const message = (mockSignTypedDataAsync.mock.calls[0][0] as { message: { nonce: bigint } }).message
    expect(message.nonce).toBe(42n)
  })

  it('signs an Order struct that includes routerDataHash [C-01]', async () => {
    const hash = ('0x' + 'ab'.repeat(32)) as `0x${string}`
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result, makeConfig({ routerDataHash: hash }))
    const message = (mockSignTypedDataAsync.mock.calls[0][0] as {
      message: { routerDataHash: string }
    }).message
    expect(message.routerDataHash).toBe(hash)
  })

  it('defaults dcaTotal to 1 when caller omits it', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    const message = (mockSignTypedDataAsync.mock.calls[0][0] as {
      message: { dcaTotal: bigint }
    }).message
    expect(message.dcaTotal).toBe(1n)
  })

  it('marks the order active and writes the signature into Supabase', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    expect(mockCreateOrderInSupabase).toHaveBeenCalledTimes(1)
    const supabaseArg = mockCreateOrderInSupabase.mock.calls[0][0] as { signature: string }
    expect(supabaseArg.signature).toBe(FAKE_SIG)
    expect(result.current.orders[0].status).toBe('active')
  })

  // [CHORE-ORDER-API-CHAIN-AWARE] The POSTed chainId MUST equal the chainId the order was SIGNED
  // under (one load-bearing `signedChainId` const feeds both the signing domain and the POST).
  it('POSTs the SIGNED chainId to Supabase (sent == signed), mainnet → 1', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    const supabaseArg = mockCreateOrderInSupabase.mock.calls[0][0] as { chainId: number }
    expect(supabaseArg.chainId).toBe(1)
    const domainChainId = (mockSignTypedDataAsync.mock.calls[0][0] as { domain: { chainId: number } }).domain.chainId
    expect(supabaseArg.chainId).toBe(domainChainId) // sent == signed
  })

  it('POSTs chainId 8453 (sent == signed) when the connected chain is Base', async () => {
    const wagmi = await import('wagmi')
    ;(wagmi.useChainId as ReturnType<typeof vi.fn>).mockReturnValue(8453)
    try {
      const { result, rerender } = renderHook(() => useOrderEngine())
      await act(async () => { rerender() })
      await createAndConfirm(result)
      const supabaseArg = mockCreateOrderInSupabase.mock.calls[0][0] as { chainId: number }
      expect(supabaseArg.chainId).toBe(8453)
      const domainChainId = (mockSignTypedDataAsync.mock.calls[0][0] as { domain: { chainId: number } }).domain.chainId
      expect(supabaseArg.chainId).toBe(domainChainId) // sent == signed across chains
    } finally {
      // Restore the default chain so this mutation can't leak into later tests (vi.clearAllMocks
      // in beforeEach clears calls but NOT a mockReturnValue override).
      ;(wagmi.useChainId as ReturnType<typeof vi.fn>).mockReturnValue(1)
    }
  })

  it('falls back to error state when user rejects', async () => {
    mockSignTypedDataAsync.mockRejectedValueOnce(
      Object.assign(new Error('User rejected the request.'), {
        name: 'UserRejectedRequestError',
      }),
    )
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    expect(result.current.orders[0].status).toBe('error')
    expect(result.current.orders[0].error).toMatch(/rejected/i)
    expect(result.current.isSubmitting).toBe(false)
    expect(mockCreateOrderInSupabase).not.toHaveBeenCalled()
  })
})

describe('useOrderEngine: [P213] nonce collision prevention', () => {
  it('gives sequential creates incrementing nonces (on-chain 5n, then local 6n)', async () => {
    // currentNonce is mocked at 5n; wagmi doesn't re-fetch between the two
    // rapid creates, so without local tracking both would sign nonce 5n.
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await createAndConfirm(result)
    await createAndConfirm(result)

    const n1 = (mockSignTypedDataAsync.mock.calls[0][0] as { message: { nonce: bigint } }).message.nonce
    const n2 = (mockSignTypedDataAsync.mock.calls[1][0] as { message: { nonce: bigint } }).message.nonce
    expect(n1).toBe(5n)
    expect(n2).toBe(6n)
  })

  it('[SPRINT-9U U2] confirmOrder is mutex-guarded. A second confirm while signing does not double-submit', async () => {
    // The "in progress" mutex moved from createOrder (now freezes) to confirmOrder (signs). Hold the
    // first signature open; a second confirm must be a no-op (pendingOrder consumed + creatingRef),
    // so only ONE signature/submit happens.
    let release: (s: string) => void = () => {}
    mockSignTypedDataAsync.mockReturnValueOnce(new Promise<string>(r => { release = r }))
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await result.current.createOrder(makeConfig()) }) // Phase A: freeze

    await act(async () => {
      const c1 = result.current.confirmOrder() // Phase B: in-flight sign
      await Promise.resolve()
      await result.current.confirmOrder() // second confirm → no-op
      release(FAKE_SIG)
      await c1
    })
    expect(mockSignTypedDataAsync).toHaveBeenCalledTimes(1)
    expect(mockCreateOrderInSupabase).toHaveBeenCalledTimes(1)
  })

  it('resets local nonce tracking on account switch', async () => {
    const wagmi = await import('wagmi')
    // Account A: on-chain nonce 5 (beforeEach default) → first create signs 5n,
    // local high-water mark becomes 5.
    const { result, rerender } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await createAndConfirm(result)

    // Switch to account B whose on-chain nonce is LOWER (2). If the local mark
    // were not reset, getNextNonce would return max(local+1=6, 2)=6; after the
    // reset it returns the fresh on-chain 2.
    ;(wagmi.useAccount as ReturnType<typeof vi.fn>).mockReturnValue({
      address: '0x2222222222222222222222222222222222222222',
    })
    mockReadContractImpl.mockImplementation(({ functionName }) => {
      if (functionName === 'nonces') return { data: 2n, isLoading: false, refetch: mockRefetchNonce }
      if (functionName === 'invalidatedNonces') return { data: 0n, isLoading: false, refetch: mockRefetchNonce }
      return { data: undefined, isLoading: false, refetch: mockRefetchNonce }
    })
    await act(async () => { rerender() })
    await createAndConfirm(result)

    const lastSign = mockSignTypedDataAsync.mock.calls.at(-1)![0] as { message: { nonce: bigint } }
    expect(lastSign.message.nonce).toBe(2n)

    // Restore account A so later suites aren't affected.
    ;(wagmi.useAccount as ReturnType<typeof vi.fn>).mockReturnValue({ address: ADDRESS })
  })
})

describe('useOrderEngine: cancelOrder + cancelAllOrders', () => {
  it('cancelOrder (reviewed via confirmCancel) writes on-chain and updates Supabase', async () => {
    mockCreateOrderInSupabase.mockResolvedValue(
      makeRow({ id: 'row-1', order_hash: '0x' + 'aa'.repeat(32) }),
    )
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    const orderId = result.current.orders[0].id

    // [CANCEL-REVIEW] cancelOrder now freezes for review; confirmCancel executes.
    await act(async () => { await result.current.cancelOrder(orderId) })
    await act(async () => { await result.current.confirmCancel() })
    expect(mockWriteContractAsync).toHaveBeenCalled()
    // [FULL-H-01] cancelOrder now passes an EIP-712 signing callback as the
    // third argument so the PATCH endpoint can verify order ownership.
    expect(mockCancelOrderInSupabase).toHaveBeenCalledWith(
      ADDRESS,
      expect.any(String),
      expect.any(Function),
    )
    expect(result.current.orders[0].status).toBe('cancelled')
  })

  it('cancelAllOrders (reviewed via confirmCancel) invalidates nonces and marks all active orders cancelled', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', order_hash: '0x' + 'aa'.repeat(32) }),
      makeRow({ id: 'r2', order_hash: '0x' + 'bb'.repeat(32) }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })

    // [CANCEL-REVIEW] cancelAllOrders freezes the invalidate plan; confirmCancel executes.
    await act(async () => { await result.current.cancelAllOrders() })
    await act(async () => { await result.current.confirmCancel() })
    const writeCall = mockWriteContractAsync.mock.calls[0][0] as { functionName: string }
    expect(writeCall.functionName).toBe('invalidateNonces')
    expect(result.current.orders.every(o => o.status === 'cancelled')).toBe(true)
    // [FULL-H-01] Each per-order Supabase cancel must carry an EIP-712 signing
    // callback now that the PATCH endpoint requires a signature — otherwise the
    // rows stay 'active' in Supabase (DB/chain divergence).
    expect(mockCancelOrderInSupabase).toHaveBeenCalledWith(
      ADDRESS,
      expect.any(String),
      expect.any(Function),
    )
  })

  // [SPRINT-V3-P3] The refuse-guard MUST stay wherever v3 is unconfigured (real config.ts — v3
  // is null on every chain today). A v3-shaped order (order_data carries maxSlippageBps) must
  // still be refused, never silently mis-sent through the v2 cancelOrder path.
  it('cancelOrder REFUSES a v3 order when v3 is NOT configured on this chain (real, unmocked config)', async () => {
    mockFetchUserOrders.mockResolvedValue([makeRow({
      order_data: {
        owner: ADDRESS,
        tokenIn: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
        tokenOut: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        amountIn: '1000000000000000000',
        minAmountOut: '2900000000',
        maxSlippageBps: 300,
        orderType: 2,
        condition: 0,
        targetPrice: '0',
        priceFeed: '0x0000000000000000000000000000000000000000',
        expiry: '9999999999',
        nonce: '0',
        router: '0x111111125421ca6dc452d289314280a0f8842a65',
        routerDataHash: '0x' + '00'.repeat(32),
        dcaInterval: '3600',
        dcaTotal: '3',
      },
    })])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })

    const order = result.current.orders[0]
    expect(order).toBeDefined()
    await act(async () => { await result.current.cancelOrder(order.id) })

    expect(mockWriteContractAsync).not.toHaveBeenCalled()
    expect(result.current.pendingCancel).toBeNull()
    expect(result.current.latestEvent).toEqual(
      expect.objectContaining({ type: 'order_error', orderId: order.id }),
    )
  })
})

describe('useOrderEngine: [CANCEL-REVIEW] cancel/invalidate review gate', () => {
  afterEach(async () => {
    const wagmi = await import('wagmi')
    ;(wagmi.useAccount as ReturnType<typeof vi.fn>).mockReturnValue({ address: ADDRESS })
    ;(wagmi.useChainId as ReturnType<typeof vi.fn>).mockReturnValue(1)
  })

  async function seedOneActiveOrder(result: Parameters<typeof createAndConfirm>[0]) {
    mockCreateOrderInSupabase.mockResolvedValue(
      makeRow({ id: 'row-1', order_hash: '0x' + 'aa'.repeat(32) }),
    )
    await createAndConfirm(result)
  }

  it('cancelOrder FREEZES the cancel for review and executes NOTHING', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await seedOneActiveOrder(result)
    const order = result.current.orders[0]
    mockWriteContractAsync.mockClear()
    mockSignTypedDataAsync.mockClear()
    mockCancelOrderInSupabase.mockClear()

    await act(async () => { await result.current.cancelOrder(order.id) })

    expect(mockWriteContractAsync).not.toHaveBeenCalled()
    expect(mockSignTypedDataAsync).not.toHaveBeenCalled()
    expect(mockCancelOrderInSupabase).not.toHaveBeenCalled()
    expect(result.current.orders[0].status).toBe('active') // nothing executed
    const p = result.current.pendingCancel!
    expect(p).toBeTruthy()
    expect(p.action).toBe('cancel')
    if (p.action === 'cancel') {
      expect(p.orderId).toBe(order.id)
      // The FROZEN tx struct mirrors the order 1:1 (the exact cancelOrder() arg).
      expect(p.orderStruct.amountIn).toBe(BigInt(order.order.amountIn.toString()))
      expect(p.orderStruct.nonce).toBe(BigInt(order.order.nonce.toString()))
      expect(p.orderStruct.owner).toBe(order.order.owner)
    }
    expect(p.chainId).toBe(1)
    expect(p.account).toBe(ADDRESS)
  })

  it('confirmCancel sends the on-chain cancel with EXACTLY the frozen struct (modal == executed)', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await seedOneActiveOrder(result)
    const order = result.current.orders[0]
    mockWriteContractAsync.mockClear()

    await act(async () => { await result.current.cancelOrder(order.id) })
    const frozen = result.current.pendingCancel!
    const frozenStruct = frozen.action === 'cancel' ? frozen.orderStruct : null
    await act(async () => { await result.current.confirmCancel() })

    expect(mockWriteContractAsync).toHaveBeenCalledTimes(1)
    const call = mockWriteContractAsync.mock.calls[0][0] as { functionName: string; args: [Record<string, unknown>] }
    expect(call.functionName).toBe('cancelOrder')
    // Field-by-field: the tx arg IS the frozen struct the modal rendered.
    expect(call.args[0]).toEqual(frozenStruct)
    expect(result.current.orders[0].status).toBe('cancelled')
    expect(result.current.pendingCancel).toBeNull()
  })

  it('[CHORE-ORDER-EXEC-PREP A] order creation is FAIL-CLOSED on an UNWIRED chain: no EIP-712 signature', async () => {
    // On a chain with NO OrderExecutor wired (here 42161/Arbitrum — not in ORDER_EXECUTOR_BY_CHAIN) the
    // hook must never EIP-712-sign an order against a non-existent executor — creation fail-closes (no
    // signature, an error event, no order persisted). (Base 8453 is now WIRED —
    // CHORE-BASE-ORDER-EXECUTOR-WIRE — so it signs normally with the Base domain.)
    const wagmi = await import('wagmi')
    ;(wagmi.useChainId as ReturnType<typeof vi.fn>).mockReturnValue(42161) // Arbitrum — no executor wired
    const { result } = renderHook(() => useOrderEngine())
    mockSignTypedDataAsync.mockClear()

    await createAndConfirm(result)

    expect(mockSignTypedDataAsync).not.toHaveBeenCalled() // never signs against a non-existent executor
    expect(result.current.latestEvent?.type).toBe('order_error')
  })

  it('cancelAllOrders FREEZES an invalidate review (frozen newNonce + affected orders, no tx)', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', order_hash: '0x' + 'aa'.repeat(32) }),
      makeRow({ id: 'r2', order_hash: '0x' + 'bb'.repeat(32) }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    mockWriteContractAsync.mockClear()

    await act(async () => { await result.current.cancelAllOrders() })

    expect(mockWriteContractAsync).not.toHaveBeenCalled()
    const p = result.current.pendingCancel!
    expect(p.action).toBe('invalidate')
    if (p.action === 'invalidate') {
      expect(p.newNonce).toBe(6n) // contract nonce 5n (mock) > invalidated 0n → 5n + 1n
      expect(p.affectedOrders.map(o => o.id).sort()).toEqual(['r1', 'r2'])
    }
  })

  it('confirmCancel(invalidate) sends invalidateNonces with the FROZEN nonce', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', order_hash: '0x' + 'aa'.repeat(32) }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    mockWriteContractAsync.mockClear()

    await act(async () => { await result.current.cancelAllOrders() })
    const frozen = result.current.pendingCancel!
    const frozenNonce = frozen.action === 'invalidate' ? frozen.newNonce : null
    await act(async () => { await result.current.confirmCancel() })

    const call = mockWriteContractAsync.mock.calls[0][0] as { functionName: string; args: [bigint] }
    expect(call.functionName).toBe('invalidateNonces')
    expect(call.args[0]).toBe(frozenNonce) // the frozen value, not a recompute
    expect(result.current.orders.every(o => o.status === 'cancelled')).toBe(true)
    expect(result.current.pendingCancel).toBeNull()
  })

  it('confirmCancel is a no-op when there is no pending cancel review', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.confirmCancel() })
    expect(mockWriteContractAsync).not.toHaveBeenCalled()
    expect(mockSignTypedDataAsync).not.toHaveBeenCalled()
  })

  it('an account switch INVALIDATES the pending cancel (no execution under wallet B)', async () => {
    const wagmi = await import('wagmi')
    const { result, rerender } = renderHook(() => useOrderEngine())
    await seedOneActiveOrder(result)
    const order = result.current.orders[0]
    mockWriteContractAsync.mockClear()

    await act(async () => { await result.current.cancelOrder(order.id) })
    expect(result.current.pendingCancel).toBeTruthy()
    ;(wagmi.useAccount as ReturnType<typeof vi.fn>).mockReturnValue({ address: '0x9999999999999999999999999999999999999999' })
    await act(async () => { rerender() })
    expect(result.current.pendingCancel).toBeNull()
    await act(async () => { await result.current.confirmCancel() })
    expect(mockWriteContractAsync).not.toHaveBeenCalled()
  })

  it('a chain switch INVALIDATES the pending cancel', async () => {
    const wagmi = await import('wagmi')
    const { result, rerender } = renderHook(() => useOrderEngine())
    await seedOneActiveOrder(result)
    const order = result.current.orders[0]

    await act(async () => { await result.current.cancelOrder(order.id) })
    expect(result.current.pendingCancel).toBeTruthy()
    ;(wagmi.useChainId as ReturnType<typeof vi.fn>).mockReturnValue(8453)
    await act(async () => { rerender() })
    expect(result.current.pendingCancel).toBeNull()
  })

  it('clearPendingCancel discards the review without executing', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await seedOneActiveOrder(result)
    const order = result.current.orders[0]
    mockWriteContractAsync.mockClear()

    await act(async () => { await result.current.cancelOrder(order.id) })
    act(() => { result.current.clearPendingCancel() })
    expect(result.current.pendingCancel).toBeNull()
    await act(async () => { await result.current.confirmCancel() })
    expect(mockWriteContractAsync).not.toHaveBeenCalled()
    expect(result.current.orders[0].status).toBe('active')
  })
})

describe('useOrderEngine: removeOrder', () => {
  // [P197] removeOrder now no-ops on ACTIVE orders (they must be cancelled
  // on-chain first). This test removes a terminal (cancelled) order — the
  // same behaviour it always verified, on a now-dismissible status.
  it('removes a terminal order from local state without calling Supabase', async () => {
    mockCreateOrderInSupabase.mockResolvedValue(
      makeRow({ id: 'row-1', order_hash: '0x' + 'aa'.repeat(32) }),
    )
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    const id = result.current.orders[0].id
    // [CANCEL-REVIEW] two-phase: freeze then confirm.
    await act(async () => { await result.current.cancelOrder(id) })
    await act(async () => { await result.current.confirmCancel() })
    expect(result.current.orders[0].status).toBe('cancelled')
    mockCancelOrderInSupabase.mockClear()
    act(() => {
      result.current.removeOrder(id)
    })
    expect(result.current.orders).toHaveLength(0)
    expect(mockCancelOrderInSupabase).not.toHaveBeenCalled()
  })

  it('does not remove an active order. It must be cancelled on-chain first [P197]', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    const id = result.current.orders[0].id
    expect(result.current.orders[0].status).toBe('active')
    act(() => {
      result.current.removeOrder(id)
    })
    expect(result.current.orders).toHaveLength(1)
  })

  it('persists the dismissed order ID to localStorage [P197]', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'cancelled-1', status: 'cancelled' }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(result.current.orders).toHaveLength(1)
    act(() => {
      result.current.removeOrder('cancelled-1')
    })
    const dismissed = JSON.parse(localStorage.getItem('teraswap_dismissed_orders') || '[]')
    expect(dismissed).toContain('cancelled-1')
  })

  it('filters dismissed orders out of the Supabase-loaded set [P197]', async () => {
    localStorage.setItem('teraswap_dismissed_orders', JSON.stringify(['gone-1']))
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'gone-1', status: 'cancelled' }),
      makeRow({ id: 'keep-1', status: 'cancelled' }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const ids = result.current.orders.map(o => o.id)
    expect(ids).not.toContain('gone-1')
    expect(ids).toContain('keep-1')
  })
})

describe('useOrderEngine: token symbols from Supabase row [P196]', () => {
  it('populates tokenInSymbol/tokenOutSymbol from the row data', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', token_in_symbol: 'USDC', token_out_symbol: 'ETH' }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(result.current.orders[0].tokenInSymbol).toBe('USDC')
    expect(result.current.orders[0].tokenOutSymbol).toBe('ETH')
  })

  it('falls back to empty string when row symbols are null (legacy orders)', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', token_in_symbol: null, token_out_symbol: null }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(result.current.orders[0].tokenInSymbol).toBe('')
    expect(result.current.orders[0].tokenOutSymbol).toBe('')
  })
})

describe('useOrderEngine: [CHORE-DCA-POSITIONS-DASHBOARD] chain + decimals threading', () => {
  it('maps chain_id and the REAL token decimals from the Supabase row', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', chain_id: 8453, token_in_decimals: 6, token_out_decimals: 18 }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const o = result.current.orders[0]
    expect(o.chainId).toBe(8453)
    expect(o.tokenInDecimals).toBe(6) // regression guard: rowToOrder used to hardcode 18
    expect(o.tokenOutDecimals).toBe(18)
  })

  it('defaults chain to mainnet (1) and decimals to 18 when the row omits them (legacy)', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r2', chain_id: undefined, token_in_decimals: undefined, token_out_decimals: undefined }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const o = result.current.orders[0]
    expect(o.chainId).toBe(1)
    expect(o.tokenInDecimals).toBe(18)
    expect(o.tokenOutDecimals).toBe(18)
  })
})

describe('useOrderEngine: derived filters', () => {
  it('separates active vs history orders by status', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', status: 'active' }),
      // DB stores 'executed'; the hook maps it to 'filled'. The OrderRow
      // type only models the UI enum, so we cast through unknown.
      makeRow({ id: 'r2', status: 'executed' as unknown as 'filled' }),
      makeRow({ id: 'r3', status: 'cancelled' }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(result.current.activeOrders).toHaveLength(1)
    expect(result.current.historyOrders).toHaveLength(2)
  })

  it('splits orders by type (limit / stop-loss / dca)', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', order_type: 'limit' }),
      makeRow({ id: 'r2', order_type: 'stop_loss' }),
      makeRow({ id: 'r3', order_type: 'dca' }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(result.current.limitOrders).toHaveLength(1)
    expect(result.current.stopLossOrders).toHaveLength(1)
    expect(result.current.dcaOrders).toHaveLength(1)
  })

  it('maps DB status "executed" → "filled" and "failed" → "error"', async () => {
    mockFetchUserOrders.mockResolvedValue([
      makeRow({ id: 'r1', status: 'executed' as unknown as 'filled' }),
      makeRow({ id: 'r2', status: 'failed' as unknown as 'error' }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const statuses = result.current.orders.map(o => o.status).sort()
    expect(statuses).toEqual(['error', 'filled'])
  })
})

describe('useOrderEngine: persistence (encrypted localStorage [P200])', () => {
  it('writes an encrypted (non-plain-JSON) payload to teraswap_orders_v4', async () => {
    // Encryption is real-async (AES-GCM); fake timers can't flush the crypto
    // promise chain, so this test runs on real timers + waitFor.
    vi.useRealTimers()
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result)
    // The save effect encrypts + persists asynchronously.
    await waitFor(() => {
      expect(localStorage.getItem('teraswap_orders_v4')).not.toBeNull()
    })
    const parsed = JSON.parse(localStorage.getItem('teraswap_orders_v4')!)
    // AES-GCM EncryptedPayload shape { v, iv, ct } — never a plain order array.
    expect(Array.isArray(parsed)).toBe(false)
    expect(parsed.v).toBe(1)
    expect(typeof parsed.iv).toBe('string')
    expect(typeof parsed.ct).toBe('string')
    // The legacy v3 key is never written by the encrypted path.
    expect(localStorage.getItem('teraswap_orders_v3')).toBeNull()
  })

  it('survives unmount + remount via localStorage (Supabase yields no rows)', async () => {
    vi.useRealTimers()
    const first = renderHook(() => useOrderEngine())
    await createAndConfirm(first.result)
    const firstOrders = first.result.current.orders
    expect(firstOrders).toHaveLength(1)
    // Wait for the encrypted write OF THIS ORDER to land before tearing the hook down. "The key
    // exists" is not enough: right after load the save effect persists the EMPTY list first, so a
    // slow runner would unmount between that write and the order write and the remount would
    // decrypt `[]`. Decrypt the store and wait for the actual condition the remount depends on.
    await waitFor(async () => {
      const persisted = await secureGet<Array<{ orderHash: string }>>('teraswap_orders_v4')
      expect(persisted?.map((o) => o.orderHash)).toEqual([firstOrders[0].orderHash])
    })
    first.unmount()

    // Second mount: Supabase returns no rows → encrypted localStorage fallback.
    mockFetchUserOrders.mockResolvedValue([])
    const second = renderHook(() => useOrderEngine())
    await waitFor(() => {
      expect(second.result.current.orders).toHaveLength(1)
    })
    expect(second.result.current.orders[0].orderHash).toBe(firstOrders[0].orderHash)
  })

  it('migrates plain-JSON localStorage (pre-obfuscation) without crashing', async () => {
    // Pre-seed with a plain-JSON order, matching the old format.
    const plain = [
      {
        id: 'old-1',
        orderHash: '0x' + 'aa'.repeat(32),
        order: { owner: ADDRESS },
        signature: FAKE_SIG,
        status: 'active',
        orderType: OrderType.LIMIT,
        tokenInSymbol: 'WETH',
        tokenInDecimals: 18,
        tokenOutSymbol: 'USDC',
        tokenOutDecimals: 6,
        dcaExecuted: 0,
        dcaTotal: 1,
        createdAt: Date.now(),
        executedAt: null,
        expiresAt: Date.now() + 86_400_000,
        error: null,
        amountOut: null,
        txHash: null,
      },
    ]
    localStorage.setItem('teraswap_orders_v3', JSON.stringify(plain))

    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    // The hook either reads the plain JSON or treats it as missing —
    // either way it must not crash.
    expect(Array.isArray(result.current.orders)).toBe(true)
  })
})

describe('useOrderEngine: polling', () => {
  it('does not poll when there are no active orders', async () => {
    mockFetchUserOrders.mockResolvedValue([makeRow({ status: 'filled' })])
    renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    mockFetchActiveOrders.mockClear()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(mockFetchActiveOrders).not.toHaveBeenCalled()
  })

  it('polls fetchActiveOrders while at least one active order exists', async () => {
    mockFetchUserOrders.mockResolvedValue([makeRow({ status: 'active' })])
    renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    mockFetchActiveOrders.mockClear()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
      await Promise.resolve()
    })
    expect(mockFetchActiveOrders).toHaveBeenCalled()
  })

  // [CHORE-DCA-UX-FIXES] Bug 3b: when the keeper marks a tracked order 'failed', the poll must move it
  // to 'error' (Failed/history) instead of leaving it stuck "active" / silently vanishing.
  it('moves a keeper-failed order from active → error (Failed), never stuck/vanished', async () => {
    const HASH = '0x' + 'ab'.repeat(32)
    mockFetchUserOrders.mockResolvedValue([makeRow({ id: 'r1', order_hash: HASH, status: 'active' })])
    // The poll observes the keeper's terminal transition (DB 'failed' → UI 'error').
    mockFetchActiveOrders.mockResolvedValue([
      makeRow({ id: 'r1', order_hash: HASH, status: 'failed' as unknown as 'error', error: null }),
    ])
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
      await Promise.resolve()
    })

    // The order is reconciled to 'error' (Failed) and lives in history — never stuck active / vanished.
    const order = result.current.orders.find(o => o.id === 'r1')!
    expect(order.status).toBe('error')
    expect(result.current.historyOrders.map(o => o.id)).toContain('r1')
    expect(result.current.activeOrders.map(o => o.id)).not.toContain('r1')
  })
})

// [fix/user-ip-privacy] With the realtime socket gone, the poll carries everything that socket used to push.
describe('useOrderEngine: polling replaces the realtime socket', () => {
  const HASH = '0x' + 'cd'.repeat(32)
  const dcaRow = (over: Partial<OrderRow>) =>
    makeRow({ id: 'd1', order_hash: HASH, order_type: 'dca', status: 'partially_filled' as unknown as 'active', dca_total: 5, dca_executed: 1, ...over })

  async function mountWith(row: OrderRow) {
    mockFetchUserOrders.mockResolvedValue([row])
    const hook = renderHook(() => useOrderEngine())
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    return hook
  }
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(150); await Promise.resolve() })

  it('refreshes a DCA’s fill count and tx hash while its status stays partially_filled', async () => {
    const { result } = await mountWith(dcaRow({ dca_executed: 1, tx_hash: '0x01' }))
    const initial = result.current.orders.find((o) => o.id === 'd1')!
    expect(initial.dcaExecuted).toBe(1)
    expect(initial.status).toBe('partially_filled')

    mockFetchActiveOrders.mockResolvedValue([dcaRow({ dca_executed: 2, tx_hash: '0x02', amount_out: '777', executed_at: '2026-11-06T12:00:00.000Z' })])
    await tick()
    const after2 = result.current.orders.find((o) => o.id === 'd1')!
    expect(after2.status).toBe('partially_filled') // NO status change: the old poll skipped this row entirely
    expect(after2.dcaExecuted).toBe(2)
    expect(after2.txHash).toBe('0x02')
    expect(after2.amountOut).toBe('777')
    expect(after2.executedAt).toBe(Date.parse('2026-11-06T12:00:00.000Z'))

    mockFetchActiveOrders.mockResolvedValue([dcaRow({ dca_executed: 3, tx_hash: '0x03' })])
    await tick()
    const after3 = result.current.orders.find((o) => o.id === 'd1')!
    expect(after3.dcaExecuted).toBe(3)
    expect(after3.txHash).toBe('0x03')
    expect(after3.executedAt).toBe(Date.parse('2026-11-06T12:00:00.000Z')) // a row without executed_at keeps the last known time
  })

  it('surfaces a keeper error message that arrives without a status change', async () => {
    const { result } = await mountWith(dcaRow({ error: null }))
    mockFetchActiveOrders.mockResolvedValue([dcaRow({ error: 'slippage exceeded, will retry' })])
    await tick()
    expect(result.current.orders.find((o) => o.id === 'd1')!.error).toBe('slippage exceeded, will retry')
  })

  it('fires order_filled exactly once: on the transition, not on every later poll of the filled row', async () => {
    const { result } = await mountWith(dcaRow({ dca_executed: 4 }))
    expect(result.current.latestEvent).toBeNull()

    mockFetchActiveOrders.mockResolvedValue([dcaRow({ status: 'executed' as unknown as 'active', dca_executed: 5, tx_hash: '0x05' })])
    await tick()
    const filled = result.current.latestEvent
    expect(filled).toMatchObject({ type: 'order_filled', orderId: 'd1', txHash: '0x05' })
    expect(result.current.orders.find((o) => o.id === 'd1')!.status).toBe('filled')

    // No active order is left, so the poll stops; and an identical row would not re-fire the event anyway.
    await tick()
    expect(result.current.latestEvent).toBe(filled)
  })

  it('an identical row changes nothing (same order object identity)', async () => {
    const row = dcaRow({ dca_executed: 2, tx_hash: '0x02' })
    const { result } = await mountWith(row)
    const before = result.current.orders.find((o) => o.id === 'd1')!
    mockFetchActiveOrders.mockResolvedValue([row])
    await tick()
    expect(result.current.orders.find((o) => o.id === 'd1')!).toBe(before)
  })
})

// ─────────────────────────────────────────────────────────────
// [SPRINT-9U U2] EIP-712 order review gate — no signature without a frozen review.
// ─────────────────────────────────────────────────────────────
describe('useOrderEngine: [SPRINT-9U U2] order review gate', () => {
  afterEach(async () => {
    const wagmi = await import('wagmi')
    ;(wagmi.useAccount as ReturnType<typeof vi.fn>).mockReturnValue({ address: ADDRESS })
    ;(wagmi.useChainId as ReturnType<typeof vi.fn>).mockReturnValue(1)
  })

  it('createOrder FREEZES the order for review and signs NOTHING', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.createOrder(makeConfig()) })
    expect(mockSignTypedDataAsync).not.toHaveBeenCalled()
    expect(result.current.pendingOrder).toBeTruthy()
    expect(result.current.pendingOrder!.order.amountIn).toBe(1000000000000000000n)
    expect(result.current.pendingOrder!.config.orderType).toBe(OrderType.LIMIT)
    expect(result.current.orders).toHaveLength(0) // no record / no submit until confirm
    expect(mockCreateOrderInSupabase).not.toHaveBeenCalled()
  })

  // [CHORE-DCA-WETH-INPUT] Defense-in-depth: a conditional order's tokenIn (spend token) can
  // never be the native-ETH sentinel — it must resolve to the chain's WETH before freezing, so
  // confirmOrder signs WETH 1:1 (the contract can't pull native ETH via Permit2/transferFrom).
  it('resolves a native-ETH tokenIn to the chain WETH before freezing (never the sentinel)', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => {
      await result.current.createOrder(makeConfig({ tokenIn: { address: NATIVE_ETH, symbol: 'ETH', decimals: 18 } }))
    })
    const frozen = result.current.pendingOrder!.order
    expect(frozen.tokenIn.toLowerCase()).toBe(getWrappedNative(1).toLowerCase())
    expect(frozen.tokenIn.toLowerCase()).not.toBe(NATIVE_ETH.toLowerCase())
  })

  it('resolves a native-ETH tokenIn to the active chain WETH (Base 8453)', async () => {
    const wagmi = await import('wagmi')
    ;(wagmi.useChainId as ReturnType<typeof vi.fn>).mockReturnValue(8453)
    const { result, rerender } = renderHook(() => useOrderEngine())
    await act(async () => { rerender() })
    await act(async () => {
      await result.current.createOrder(makeConfig({ tokenIn: { address: NATIVE_ETH, symbol: 'ETH', decimals: 18 } }))
    })
    const frozen = result.current.pendingOrder!.order
    expect(frozen.tokenIn.toLowerCase()).toBe(getWrappedNative(8453).toLowerCase())
    expect(frozen.tokenIn.toLowerCase()).not.toBe(getWrappedNative(1).toLowerCase())
  })

  it('a non-native tokenIn passes through unchanged (WETH stays WETH)', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.createOrder(makeConfig()) })
    const frozen = result.current.pendingOrder!.order
    // makeConfig() default tokenIn is mainnet WETH — must be byte-identical (no remap).
    expect(frozen.tokenIn.toLowerCase()).toBe('0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
  })

  // [CHORE-DCA-WETH-INPUT] When a native-ETH input is remapped to WETH, the persisted display
  // metadata must follow the signed address — a WETH token_in row must not keep saying "ETH".
  it('persists WETH symbol/decimals (not the ETH input) when native-ETH is remapped', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await createAndConfirm(result, makeConfig({ tokenIn: { address: NATIVE_ETH, symbol: 'ETH', decimals: 18 } }))
    expect(mockCreateOrderInSupabase).toHaveBeenCalledTimes(1)
    const arg = mockCreateOrderInSupabase.mock.calls[0][0] as { tokenIn: string; tokenInSymbol: string; tokenInDecimals: number }
    expect(arg.tokenIn.toLowerCase()).toBe(getWrappedNative(1).toLowerCase())
    expect(arg.tokenInSymbol).toBe('WETH')
    expect(arg.tokenInSymbol).not.toBe('ETH')
    expect(arg.tokenInDecimals).toBe(18)
  })

  it('confirmOrder signs EXACTLY the frozen order (modal == signed) + submits', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.createOrder(makeConfig()) })
    const frozen = result.current.pendingOrder!.order
    await act(async () => { await result.current.confirmOrder() })
    expect(mockSignTypedDataAsync).toHaveBeenCalledTimes(1)
    const msg = (mockSignTypedDataAsync.mock.calls[0][0] as { message: Record<string, bigint> }).message
    expect(msg.amountIn).toBe(frozen.amountIn)
    expect(msg.minAmountOut).toBe(frozen.minAmountOut)
    expect(msg.targetPrice).toBe(frozen.targetPrice)
    expect(msg.nonce).toBe(frozen.nonce)
    expect(result.current.orders[0].status).toBe('active')
    expect(result.current.pendingOrder).toBeNull()
  })

  it('confirmOrder is a no-op when there is no pending review', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.confirmOrder() })
    expect(mockSignTypedDataAsync).not.toHaveBeenCalled()
  })

  it('an account switch INVALIDATES the frozen order (no sign under wallet B)', async () => {
    const wagmi = await import('wagmi')
    const { result, rerender } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.createOrder(makeConfig()) })
    expect(result.current.pendingOrder).toBeTruthy()
    ;(wagmi.useAccount as ReturnType<typeof vi.fn>).mockReturnValue({ address: '0x9999999999999999999999999999999999999999' })
    await act(async () => { rerender() })
    expect(result.current.pendingOrder).toBeNull()
    await act(async () => { await result.current.confirmOrder() })
    expect(mockSignTypedDataAsync).not.toHaveBeenCalled()
  })

  it('a chain switch INVALIDATES the frozen order', async () => {
    const wagmi = await import('wagmi')
    const { result, rerender } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.createOrder(makeConfig()) })
    expect(result.current.pendingOrder).toBeTruthy()
    ;(wagmi.useChainId as ReturnType<typeof vi.fn>).mockReturnValue(8453)
    await act(async () => { rerender() })
    expect(result.current.pendingOrder).toBeNull()
  })

  it('clearPendingOrder discards the review without signing', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.createOrder(makeConfig()) })
    await act(async () => { result.current.clearPendingOrder() })
    expect(result.current.pendingOrder).toBeNull()
    await act(async () => { await result.current.confirmOrder() })
    expect(mockSignTypedDataAsync).not.toHaveBeenCalled()
  })
})

describe('useOrderEngine: [SPRINT-9U audit] freshness guard', () => {
  it('confirmOrder refuses to sign an already-expired order (fail-safe, no wasted signature)', async () => {
    const { result } = renderHook(() => useOrderEngine())
    await act(async () => { await result.current.createOrder(makeConfig({ expirySeconds: -100 })) }) // expiry in the past
    expect(result.current.pendingOrder).toBeTruthy()
    await act(async () => { await result.current.confirmOrder() })
    expect(mockSignTypedDataAsync).not.toHaveBeenCalled()
    expect(mockCreateOrderInSupabase).not.toHaveBeenCalled()
    expect(result.current.pendingOrder).toBeNull()
  })
})
