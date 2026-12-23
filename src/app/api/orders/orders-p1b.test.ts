// @vitest-environment node
/**
 * [SPRINT-P1B / ADR-014 option (a)] POST /api/orders — pinned-route integrity + Stop-Loss deferral.
 *
 * Two server-side guarantees, both fund-flow relevant:
 *
 *  1. A non-DCA order must arrive with pinned calldata that hashes to the routerDataHash the user
 *     SIGNED. The keeper replays those bytes verbatim and never rebuilds a route, so calldata that
 *     does not match would create an order that can never fill (the contract reverts
 *     RouterDataMismatch at TeraSwapOrderExecutorV3.sol:465). Reject at creation instead.
 *
 *  2. Stop-Loss creation is refused (deferred to the v4 executor, owner decision 2026-07-22).
 *     Because the contract uses OrderType.STOP_LOSS for BOTH SL and Take-Profit, the gate keys on
 *     the CONDITION — 'below' is an SL, 'above' is a TP — so TP must keep working.
 *
 * Mirrors orders-v3.test.ts's mocking conventions. [feat/arbitrum-dca-gates] The v3 fixture chain
 * is Base (8453) — where v3 is actually live — not the earlier "v3 simulated on chain 1": the route
 * now refuses non-DCA v3 orders off LIMIT_TP_CHAIN_ID server-side, so a chain-1 fixture would be
 * testing that gate instead of this file's subject. Every assertion below is otherwise unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { keccak256 } from 'viem'
import { CREATE_ORDER_RPC, createOrderRpc } from '@/test-utils/order-create-rpc'

const mockRecover = vi.fn()
// [fix/dca-chain-switch] This suite's fixture tokens are arbitrary hex with no bytecode; token
// presence on the order's chain is covered by token-on-chain.test.ts / orders-token-on-chain.test.ts.
// [goal 200] The accept table (site-orders.ts) is held open here: this suite is about the checks and the write around it, on
// orders of every kind and version. The table itself, never held open: orders-accept-*.test.ts.
vi.mock('@/lib/order-engine/site-orders', () => ({ siteOrderRefusal: () => null }))
vi.mock('@/lib/order-engine/token-on-chain', () => ({
  checkTokenOnChain: vi.fn(async () => ({ onChain: true })),
  _clearTokenOnChainCache: vi.fn(),
}))
vi.mock('viem', async () => {
  const actual = await vi.importActual<typeof import('viem')>('viem')
  return { ...actual, recoverTypedDataAddress: (...args: unknown[]) => mockRecover(...args) }
})

const mockRpc = vi.fn()
const mockSingle = vi.fn()
const mockInsert = vi.fn(() => ({ select: () => ({ single: () => mockSingle() }) }))
// [A86 S-3] The route's pre-insert lookup by signature (.select('id').eq('wallet', …).or(...).limit(1).abortSignal(…) [A89 R2-3/R2-4]): no existing row.
const mockLookup = vi.fn(() => ({ eq: () => ({ or: () => ({ limit: () => ({ abortSignal: async () => ({ data: [], error: null }) }) }) }) }))
const mockFrom = vi.fn((..._args: unknown[]) => ({ insert: mockInsert, select: mockLookup }))
// [goal 150b R2] The insert goes through the creation function: answered by mockInsert (order-create-rpc.ts).
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    rpc: (...args: unknown[]) => (args[0] === CREATE_ORDER_RPC ? createOrderRpc(mockInsert, args[1] as Record<string, unknown>) : mockRpc(...args)),
    from: (...args: unknown[]) => mockFrom(...args),
  }),
}))

vi.mock('@/lib/kv-rate-limiter', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')
  const allow = async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 })
  return { ...actual, checkRateLimit: vi.fn(allow), checkRateLimitWithin: vi.fn(allow) }
})

const V3_BASE = '0x3333333333333333333333333333333333333333'
// [ADR-020 → feat/arbitrum-dca-gates] Arbitrum One is wired in this mock ON PURPOSE: 42161 is now
// on ORDER_EXECUTOR_V3_ELIGIBLE_CHAINS for DCA, and the [ADR-020] block at the bottom pins that a
// NON-DCA order still cannot be created there. The ROUTER MAP is deliberately NOT mocked (only the
// executor getters are), so the API reads the real per-chain sets. Base (8453) is the fixture chain
// for every other case; chain 1 is not v3-eligible in production and is not simulated as such.
const V3_ARBITRUM = '0x4444444444444444444444444444444444444444'
const LIMIT_CHAIN = 8453
const V3_BY_CHAIN: Record<number, string> = { [LIMIT_CHAIN]: V3_BASE, 42161: V3_ARBITRUM }
const UNSERVED_ROUTER = '0x9999999999999999999999999999999999999999'
vi.mock('@/lib/order-engine/config', async () => {
  const actual = await vi.importActual<typeof import('@/lib/order-engine/config')>('@/lib/order-engine/config')
  return {
    ...actual,
    getOrderExecutorV3: (chainId: number) => V3_BY_CHAIN[chainId] ?? null,
    getOrderExecutorV3Domain: (chainId: number) => {
      const verifyingContract = V3_BY_CHAIN[chainId]
      if (!verifyingContract) throw new Error(`No OrderExecutorV3 deployed on chain ${chainId}`)
      return { name: 'TeraSwapOrderExecutor' as const, version: '3' as const, chainId, verifyingContract }
    },
  }
})

const mockFetchDefiLlamaPrice = vi.fn()
// [FEAT-DCA-FLOOR-TIERS] These suites predate the consent gate: classify as feed-covered so the
// pre-existing assertions stay about what they were written for (consent has its own suite).
vi.mock('@/lib/order-engine/dca-floor-tier', () => ({
  classifyDcaFloor: vi.fn().mockResolvedValue('onchain-feed'),
}))
vi.mock('@/lib/defillama', () => ({
  fetchDefiLlamaPrice: (...args: unknown[]) => mockFetchDefiLlamaPrice(...args),
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  validateSwapPrice: vi.fn(),
}))
const mockComputeTokenAmountUsd = vi.fn()
const mockFetchErc20Decimals = vi.fn()
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: (...args: unknown[]) => mockComputeTokenAmountUsd(...args),
  fetchErc20Decimals: (...args: unknown[]) => mockFetchErc20Decimals(...args),
}))

import { POST } from './route'
import { getCanonicalRouteRouter, getWhitelistedRouters } from '@/lib/order-engine/config'

// Base's pinned-route router (SwapRouter02) — READ from the real Base map, never typed, so this
// fixture cannot drift from the set the route validates against.
const SERVED_ROUTER = getCanonicalRouteRouter(LIMIT_CHAIN)!.address

const WALLET = '0x1111111111111111111111111111111111111111'
const TOKEN_IN = '0x2222222222222222222222222222222222222222'
const TOKEN_OUT = '0x3333333333333333333333333333333333333333'
const SIG = '0x' + 'cc'.repeat(65)
const ZERO_HASH = '0x' + '00'.repeat(32)

// A realistic SwapRouter02 exactInputSingle blob and its true hash.
const PINNED_CALLDATA = ('0x04e45aaf' + '11'.repeat(224)) as `0x${string}`
const PINNED_HASH = keccak256(PINNED_CALLDATA)

const NOW_MS = Date.UTC(2026, 6, 22, 0, 0, 0)
const NOW_S = Math.floor(NOW_MS / 1000)

const ENV0 = { ...process.env }
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(NOW_MS)
  process.env.SUPABASE_URL = 'https://fake.supabase.co'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-role-key'
  mockRecover.mockResolvedValue(WALLET)
  mockRpc.mockResolvedValue({ data: true })
  mockSingle.mockResolvedValue({ data: { id: 'order-uuid-1' }, error: null })
  mockFetchDefiLlamaPrice.mockResolvedValue({ price: 1, symbol: 'USDC', timestamp: 0, confidence: 1 })
  mockComputeTokenAmountUsd.mockResolvedValue(null)
  mockFetchErc20Decimals.mockResolvedValue(18)
})
afterEach(() => {
  vi.useRealTimers()
  process.env = { ...ENV0 }
})

/** A pinned Take-Profit order: non-DCA, real hash, matching stored calldata, served router. */
function tpBody(overrides: Record<string, unknown> = {}) {
  const orderData: Record<string, unknown> = {
    owner: WALLET,
    tokenIn: TOKEN_IN,
    tokenOut: TOKEN_OUT,
    amountIn: '1000000000000000000',
    minAmountOut: (100n * 10n ** 18n).toString(),
    maxSlippageBps: 300,
    router: SERVED_ROUTER,
    routerDataHash: PINNED_HASH,
    routerData: PINNED_CALLDATA,
  }
  return {
    wallet: WALLET,
    chainId: LIMIT_CHAIN,
    tokenIn: TOKEN_IN,
    tokenOut: TOKEN_OUT,
    router: SERVED_ROUTER,
    signature: SIG,
    orderHash: '0x' + 'ab'.repeat(32),
    amountIn: '1000000000000000000',
    minAmountOut: (100n * 10n ** 18n).toString(),
    tokenOutDecimals: 18,
    orderType: 'stop_loss', // the contract enum used for BOTH SL and TP
    priceCondition: 'above', // ABOVE ⇒ Take-Profit (allowed)
    targetPrice: '300000000000',
    priceFeed: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
    expiry: NOW_S + 3600,
    nonce: 0,
    routerDataHash: PINNED_HASH,
    dcaInterval: 0,
    dcaTotal: 1,
    maxSlippageBps: 300,
    orderData,
    ...overrides,
  }
}

async function post(body: unknown) {
  const res = await POST(
    new NextRequest('http://localhost/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

describe('POST /api/orders [SPRINT-P1B] — Stop-Loss is deferred to v4', () => {
  it('rejects a stop_loss + BELOW order with the ADR reason', async () => {
    const { status, json } = await post(tpBody({ priceCondition: 'below' }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/Stop-Loss ships with the v4 executor/i)
  })

  it('the rejection explains WHY (pinned route cannot be guaranteed to fill in a crash)', async () => {
    const { json } = await post(tpBody({ priceCondition: 'below' }))
    expect(String(json.detail)).toMatch(/pins the route when you sign/i)
  })

  it('ACCEPTS the take-profit shape (same orderType, ABOVE condition) — TP is not blocked', async () => {
    const { status } = await post(tpBody({ priceCondition: 'above' }))
    expect(status).toBe(201)
  })

  it('does not block DCA (which is neither SL nor TP)', async () => {
    const { status } = await post(
      tpBody({
        orderType: 'dca',
        priceCondition: 'below',
        priceFeed: '0x0000000000000000000000000000000000000000',
        routerDataHash: ZERO_HASH,
        dcaInterval: 3600,
        dcaTotal: 3,
        orderData: { ...(tpBody().orderData as object), routerDataHash: ZERO_HASH, routerData: undefined },
      }),
    )
    expect(status).toBe(201)
  })
})

describe('POST /api/orders [SPRINT-P1B] — pinned-route integrity (non-DCA)', () => {
  it('accepts calldata that hashes to the signed routerDataHash', async () => {
    const { status } = await post(tpBody())
    expect(status).toBe(201)
  })

  it('rejects TAMPERED calldata that does not hash to the signed value', async () => {
    const tampered = '0x04e45aaf' + '22'.repeat(224)
    const od = { ...(tpBody().orderData as Record<string, unknown>), routerData: tampered }
    const { status, json } = await post(tpBody({ orderData: od }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/does not hash to the signed routerDataHash/i)
  })

  it('rejects a non-DCA order with no pinned calldata at all', async () => {
    const od = { ...(tpBody().orderData as Record<string, unknown>) }
    delete od.routerData
    const { status, json } = await post(tpBody({ orderData: od }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/must include the pinned calldata/i)
  })

  it('rejects a non-DCA order carrying ZeroHash (the P1c landmine — could never execute)', async () => {
    const od = { ...(tpBody().orderData as Record<string, unknown>), routerDataHash: ZERO_HASH }
    const { status, json } = await post(tpBody({ routerDataHash: ZERO_HASH, orderData: od }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/real routerDataHash|RouterDataRequired/i)
  })

  it('rejects a router that is not in the served set (never widens the whitelist)', async () => {
    const od = { ...(tpBody().orderData as Record<string, unknown>), router: UNSERVED_ROUTER }
    const { status, json } = await post(tpBody({ router: UNSERVED_ROUTER, orderData: od }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/not served on chain/i)
  })

  it('rejects order_data whose routerDataHash disagrees with the SIGNED top-level hash (M-07 class)', async () => {
    const otherHash = keccak256('0xdeadbeef')
    const od = { ...(tpBody().orderData as Record<string, unknown>), routerDataHash: otherHash }
    const { status, json } = await post(tpBody({ orderData: od }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/order_data mismatch.*routerDataHash/i)
  })

  it('DCA is exempt from the pinned-route requirement (ZeroHash + no calldata is valid)', async () => {
    const { status } = await post(
      tpBody({
        orderType: 'dca',
        priceCondition: 'above',
        priceFeed: '0x0000000000000000000000000000000000000000',
        routerDataHash: ZERO_HASH,
        dcaInterval: 3600,
        dcaTotal: 3,
        orderData: { ...(tpBody().orderData as object), routerDataHash: ZERO_HASH, routerData: undefined },
      }),
    )
    expect(status).toBe(201)
  })

  it('the pinned-route check runs AFTER signature recovery (a bad signature still 400s first)', async () => {
    mockRecover.mockResolvedValue('0x000000000000000000000000000000000000dEaD')
    const { status, json } = await post(tpBody())
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/signature/i)
  })
})

// ─────────────────────────────────────────────────────────────────────────────────────────────
// [SPRINT-P1B-SEC] CodeQL "User-controlled bypass of security check" — negative tests.
//
// Root cause (one defect, nine alerts): policy gates keyed on the RAW request strings while the
// EIP-712 message derived its enums from the same strings through a LOSSY, silently-defaulting
// mapping (`=== 'above' ? 0 : 1`, `... : 2`). Unrecognised values fell through to BELOW / DCA
// instead of being refused, so a caller could desync the POLICY view from the SIGNED view with
// nothing but different casing.
//
// Every test below sends a tampered discriminator and asserts the security decision does NOT flip.
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders [SPRINT-P1B-SEC] — tampered discriminators cannot flip a security decision', () => {
  it('EXPLOIT (SL deferral): priceCondition "BELOW" cannot smuggle a stop-loss past the gate', async () => {
    // Pre-fix: 'BELOW' !== 'below' ⇒ gate bypassed, yet conditionEnum fell through to 1 (BELOW),
    // so the SIGNED struct was a real, executable on-chain stop-loss.
    const { status, json } = await post(tpBody({ orderType: 'stop_loss', priceCondition: 'BELOW' }))
    expect(status).toBe(400)
    // Refused as an invalid discriminator — it never reaches the signed struct at all.
    expect(String(json.error)).toMatch(/Invalid priceCondition/i)
  })

  it('EXPLOIT (SL deferral): mixed-case "Below" is likewise refused', async () => {
    const { status } = await post(tpBody({ orderType: 'stop_loss', priceCondition: 'Below' }))
    expect(status).toBe(400)
  })

  it('EXPLOIT (SL deferral): an unknown condition cannot default into BELOW', async () => {
    // Pre-fix `=== 'above' ? 0 : 1` mapped ANY unknown value to BELOW.
    for (const bad of ['xyz', '', 'ABOVE ', 'bel0w']) {
      const { status, json } = await post(tpBody({ orderType: 'stop_loss', priceCondition: bad }))
      expect(status).toBe(400)
      expect(String(json.error)).toMatch(/Invalid priceCondition/i)
    }
  })

  it('EXPLOIT (DCA gates): orderType "DCA" cannot skip DCA validation while signing a DCA struct', async () => {
    // Pre-fix: `body.orderType === 'dca'` was false for 'DCA', skipping the interval/chunk
    // minimums AND the freeze circuit-breaker, while orderTypeEnum fell through to 2 (a real DCA).
    const { status, json } = await post(tpBody({ orderType: 'DCA', priceCondition: 'above' }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/Invalid orderType/i)
  })

  it('EXPLOIT (native-ETH gate): an unknown orderType cannot skip the ERC-20 input requirement', async () => {
    const { status, json } = await post(tpBody({ orderType: 'Limit' }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/Invalid orderType/i)
  })

  it('non-string discriminators are refused, not coerced', async () => {
    for (const bad of [null, 1, true, { toString: () => 'below' }, ['below']]) {
      const { status } = await post(tpBody({ priceCondition: bad }))
      expect(status).toBe(400)
    }
  })

  it('inherited Object keys cannot match the enum maps (Map, not object-literal lookup)', async () => {
    for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const { status, json } = await post(tpBody({ orderType: bad }))
      expect(status).toBe(400)
      expect(String(json.error)).toMatch(/Invalid orderType/i)
    }
  })

  it('the SL decision is made AFTER signature verification (a bad signature is refused first)', async () => {
    // Proves the gate now rests on enums that recovery has already bound to the wallet, rather
    // than on pre-verification request text.
    mockRecover.mockResolvedValue('0x000000000000000000000000000000000000dEaD')
    const { status, json } = await post(tpBody({ orderType: 'stop_loss', priceCondition: 'below' }))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/signature/i)
    expect(String(json.error)).not.toMatch(/v4 executor/i)
  })

  it('the persisted row is the CANONICAL label, never the caller-supplied casing', async () => {
    await post(tpBody({ orderType: 'stop_loss', priceCondition: 'above' }))
    const calls = mockInsert.mock.calls as unknown as Array<[Record<string, unknown>]>
    const row = calls[0][0]
    expect(row.order_type).toBe('stop_loss')
    expect(row.price_condition).toBe('above')
  })

  it('valid canonical discriminators still pass end-to-end (no false rejection)', async () => {
    expect((await post(tpBody({ orderType: 'stop_loss', priceCondition: 'above' }))).status).toBe(201)
    expect((await post(tpBody({ orderType: 'limit', priceCondition: 'above' }))).status).toBe(201)
  })
})

// ── [FIX-DCA-NOFEED-CONSENT] Non-DCA (Limit/TP) is UNCHANGED by the DCA no-feed relaxation ──
describe('POST /api/orders [FIX-DCA-NOFEED-CONSENT] — non-DCA no-feed output stays hard-blocked', () => {
  it('a Take-Profit (non-DCA) with a no-feed output is still 422 unpriceable — never falls to input-valuation', async () => {
    mockFetchDefiLlamaPrice.mockResolvedValue(null)
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    const { status, json } = await post(tpBody())
    expect(status).toBe(422)
    expect(json.unpriceable).toBe(true)
    // Must be the ORIGINAL output-unpriceable message, not the new "neither input nor output" one.
    expect(String(json.error)).toMatch(/output token/i)
  })
})

// [ADR-020 / finding B6 → feat/arbitrum-dca-gates] The day this block was written, 42161 had no
// order-engine router set and the pin was "every router is refused there". 42161 now HAS a derived
// set (config.ts ARBITRUM_ROUTERS — augustusV6 + uniswapV3, whitelisted on the deployed executor),
// and is v3-eligible for DCA. The server-side question therefore moves one gate earlier: a NON-DCA
// v3 order (Limit / Take-Profit) is Base-only (limit-launch.ts LIMIT_TP_CHAIN_ID), and the route
// must refuse it on 42161 whichever router it commits — mainnet's, Arbitrum's own served
// SwapRouter02, or an unknown one — BEFORE the router gate is even consulted. Base is byte-identical.
describe('POST /api/orders [feat/arbitrum-dca-gates] — a non-DCA v3 order cannot be created off the Limit/TP chain', () => {
  const ARBITRUM_CHAIN_ID = 42161

  function tpOn(chainId: number, router: string) {
    const od = { ...(tpBody().orderData as Record<string, unknown>), router }
    return tpBody({ chainId, router, orderData: od })
  }

  it('sanity: 42161 now resolves a v3 executor AND has a served canonical router — the refusal below is the chain gate, nothing upstream', () => {
    expect(V3_BY_CHAIN[ARBITRUM_CHAIN_ID]).toBeTruthy()
    expect(getCanonicalRouteRouter(ARBITRUM_CHAIN_ID)).not.toBeNull()
    expect(Object.keys(getWhitelistedRouters(ARBITRUM_CHAIN_ID)).length).toBeGreaterThan(0)
  })

  it("refuses a pinned Take-Profit on 42161 that commits Arbitrum's OWN served router (SwapRouter02, read from the real map)", async () => {
    const arbitrumCanonical = getCanonicalRouteRouter(ARBITRUM_CHAIN_ID)!.address
    const { status, json } = await post(tpOn(ARBITRUM_CHAIN_ID, arbitrumCanonical))
    expect(status).toBe(400)
    expect(String(json.error)).toMatch(/Limit\/Take-Profit orders are not available on chain 42161/i)
  })

  it('refuses EVERY router on 42161 — the chain gate fires before the router gate, so no router can smuggle a Limit/TP onto Arbitrum', async () => {
    const arbitrumCanonical = getCanonicalRouteRouter(ARBITRUM_CHAIN_ID)!.address
    for (const router of [SERVED_ROUTER, UNSERVED_ROUTER, arbitrumCanonical, arbitrumCanonical.toLowerCase()]) {
      const { status, json } = await post(tpOn(ARBITRUM_CHAIN_ID, router))
      expect(status).toBe(400)
      expect(String(json.error)).toMatch(/not available on chain 42161/i)
      expect(String(json.error)).not.toMatch(/not served on chain/i)
    }
  })

  it('a DCA on 42161 is NOT refused by this gate (DCA is what the eligibility widening is for)', async () => {
    const od = { ...(tpBody().orderData as Record<string, unknown>), router: UNSERVED_ROUTER, routerDataHash: ZERO_HASH, routerData: undefined }
    const { status, json } = await post(tpBody({
      chainId: ARBITRUM_CHAIN_ID, orderType: 'dca', priceCondition: 'above', targetPrice: '0',
      priceFeed: '0x0000000000000000000000000000000000000000', routerDataHash: ZERO_HASH,
      dcaInterval: 3600, dcaTotal: 3, router: UNSERVED_ROUTER, orderData: od,
    }))
    expect(String(json.error ?? '')).not.toMatch(/not available on chain 42161/i)
    expect(status).not.toBe(400)
  })

  it('the identical body on Base (8453) is still ACCEPTED — the refusal is the chain, not the router', async () => {
    const { status } = await post(tpOn(LIMIT_CHAIN, SERVED_ROUTER))
    expect(status).toBe(201)
  })
})
