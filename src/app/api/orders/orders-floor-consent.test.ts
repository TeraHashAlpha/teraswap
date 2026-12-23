// @vitest-environment node
/**
 * [FEAT-DCA-FLOOR-TIERS] POST /api/orders — the server classifies the DCA pair itself and requires
 * (and records) the matching acknowledgement. Runs the REAL classifier against a mocked executor
 * registry reader and mocked price sources, so the whole decision chain is exercised.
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
const mockInsert = vi.fn((_row: Record<string, unknown>) => ({ select: () => ({ single: () => mockSingle() }) }))
// [A86 S-3] The route's pre-insert lookup by signature (.select('id').eq('wallet', …).or(...).limit(1).abortSignal(…) [A89 R2-3/R2-4]): no existing row.
const mockLookup = vi.fn(() => ({ eq: () => ({ or: () => ({ limit: () => ({ abortSignal: async () => ({ data: [], error: null }) }) }) }) }))
const mockFrom = vi.fn((..._args: unknown[]) => ({ insert: mockInsert, select: mockLookup }))
// [goal 150b R2] The insert goes through the creation function: answered by mockInsert (order-create-rpc.ts), so
// insertedRow() is still the row the route built.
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

const V3_MAINNET = '0x3333333333333333333333333333333333333333'
vi.mock('@/lib/order-engine/config', async () => {
  const actual = await vi.importActual<typeof import('@/lib/order-engine/config')>('@/lib/order-engine/config')
  return {
    ...actual,
    getOrderExecutorV3: (chainId: number) => (chainId === 1 || chainId === 8453 ? V3_MAINNET : null),
    isWhitelistedRouter: () => true,
    getOrderExecutorV3Domain: (chainId: number) => {
      if (chainId !== 1 && chainId !== 8453) throw new Error(`No OrderExecutorV3 deployed on chain ${chainId}`)
      return { name: 'TeraSwapOrderExecutor' as const, version: '3' as const, chainId, verifyingContract: V3_MAINNET }
    },
  }
})

// The executor's `tokenUsdFeeds` reader. `registryMode` drives it.
let registryMode: 'all' | 'none' | 'down' = 'none'
const readerCalls: Array<{ address: string; token: string }> = []
vi.mock('@/lib/chains/clients', () => ({
  getPublicClientForChain: () => ({
    readContract: async ({ address, args }: { address: string; args: readonly unknown[] }) => {
      readerCalls.push({ address, token: String(args[0]).toLowerCase() })
      if (registryMode === 'down') throw new Error('rpc down')
      return registryMode === 'all'
        ? ['0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70', 8, 18, 3600n, true]
        : ['0x0000000000000000000000000000000000000000', 0, 0, 0n, false]
    },
  }),
  _clearClientCache: vi.fn(),
}))

const WALLET = '0x1111111111111111111111111111111111111111'
const TOKEN_IN = '0x2222222222222222222222222222222222222222'
const TOKEN_OUT = '0x5555555555555555555555555555555555555555'
const ROUTER = '0x4444444444444444444444444444444444444444'
const SIG = '0x' + 'cc'.repeat(65)
const ZERO_HASH = '0x' + '00'.repeat(32)
const NOW_MS = Date.UTC(2026, 9, 11, 0, 0, 0)
const NOW_S = Math.floor(NOW_MS / 1000)

// Price sources: per-address. `outPriced` toggles whether TOKEN_OUT has any price.
let outPriced = true
const mockFetchDefiLlamaPrice = vi.fn(async (addr: string) => {
  if (addr.toLowerCase() === TOKEN_OUT && !outPriced) return null
  return { price: 1, symbol: 'X', timestamp: 0, confidence: 1 }
})
vi.mock('@/lib/defillama', () => ({
  fetchDefiLlamaPrice: (addr: string, ...rest: unknown[]) => mockFetchDefiLlamaPrice(addr, ...(rest as [])),
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  validateSwapPrice: vi.fn(),
}))
// [feat/dca-tier-server-side] The classifier's default price source is now the price QUORUM module
// (DefiLlama + CoinGecko). Same per-address toggle: priced / unpriced.
vi.mock('@/lib/order-engine/dca-price-quorum', async () => ({
  ...(await vi.importActual<typeof import('@/lib/order-engine/dca-price-quorum')>('@/lib/order-engine/dca-price-quorum')),
  quorumPriceUsd: async (addr: string) => (await mockFetchDefiLlamaPrice(addr))?.price ?? null,
}))
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: vi.fn(async (addr: string) => (addr.toLowerCase() === TOKEN_OUT ? null : { usd: 100, price: 1, decimals: 18 })),
  fetchErc20Decimals: vi.fn(async () => 18),
}))

import { POST } from './route'
import { classifyDcaFloor } from '@/lib/order-engine/dca-floor-tier'

const ENV0 = { ...process.env }
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(NOW_MS)
  readerCalls.length = 0
  registryMode = 'none'
  outPriced = true
  process.env.SUPABASE_URL = 'https://fake.supabase.co'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-role-key'
  mockRecover.mockResolvedValue(WALLET)
  mockRpc.mockResolvedValue({ data: true })
  mockSingle.mockResolvedValue({ data: { id: 'order-uuid-1' }, error: null })
})
afterEach(() => {
  vi.useRealTimers()
  process.env = { ...ENV0 }
})

function body(overrides: Record<string, unknown> = {}) {
  return {
    wallet: WALLET, chainId: 1, tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, router: ROUTER, signature: SIG,
    orderHash: '0x' + 'ab'.repeat(32), amountIn: '1000000000000000000',
    minAmountOut: (100n * 10n ** 18n).toString(), tokenOutDecimals: 18,
    orderType: 'dca', priceCondition: 'above', targetPrice: '0',
    priceFeed: '0x0000000000000000000000000000000000000000',
    expiry: NOW_S + 3600, nonce: 0, routerDataHash: ZERO_HASH, dcaInterval: 3600, dcaTotal: 3, maxSlippageBps: 300,
    ...overrides,
  }
}
async function post(b: unknown) {
  const res = await POST(new NextRequest('http://localhost/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b),
  }))
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}
const ack = (tier: string, at = new Date(NOW_MS - 1000).toISOString()) => ({ floorAck: { tier, acknowledgedAt: at } })
const insertedRow = () => mockInsert.mock.calls[0][0]

describe('POST /api/orders — DCA floor-tier consent [FEAT-DCA-FLOOR-TIERS]', () => {
  it('onchain-feed (both legs registered) without an ack is accepted and records no tier', async () => {
    registryMode = 'all'
    const { status } = await post(body())
    expect(status).toBe(201)
    expect(insertedRow()).not.toHaveProperty('floor_tier')
    expect(insertedRow()).not.toHaveProperty('floor_ack_at')
    // The question was asked of the CHAIN's executor, for both signed legs.
    expect(readerCalls.map(c => c.address)).toEqual([V3_MAINNET, V3_MAINNET])
  })

  it('offchain-price without an ack is rejected (409) and the 4xx names the required tier', async () => {
    const { status, json } = await post(body())
    expect(status).toBe(409)
    expect(json.requiredTier).toBe('offchain-price')
    expect(String(json.error)).toMatch(/offchain-price/)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('a tier MISMATCH is rejected: an offchain-price ack cannot cover an unpriced pair', async () => {
    outPriced = false
    const { status, json } = await post(body(ack('offchain-price')))
    expect(status).toBe(409)
    expect(json.requiredTier).toBe('unpriced')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('an "onchain-feed" ack is not a way around a weaker tier', async () => {
    const { status, json } = await post(body(ack('onchain-feed')))
    expect(status).toBe(409)
    expect(json.requiredTier).toBe('offchain-price')
  })

  it('offchain-price + correct ack is accepted and persisted', async () => {
    const { status } = await post(body(ack('offchain-price')))
    expect(status).toBe(201)
    expect(insertedRow()).toMatchObject({ floor_tier: 'offchain-price', floor_ack_at: new Date(NOW_MS - 1000).toISOString() })
  })

  it('unpriced + correct ack is accepted and persisted', async () => {
    outPriced = false
    // 100 tokens over 3 buys: the INPUT per buy ($33) clears the dust floor the no-feed branch uses.
    const { status } = await post(body({ amountIn: (100n * 10n ** 18n).toString(), ...ack('unpriced') }))
    expect(status).toBe(201)
    expect(insertedRow()).toMatchObject({ floor_tier: 'unpriced', floor_ack_at: new Date(NOW_MS - 1000).toISOString() })
  })

  it('registry DOWN classifies as unpriced: no ack is rejected naming unpriced; the unpriced ack is accepted', async () => {
    registryMode = 'down'
    const none = await post(body())
    expect(none.status).toBe(409)
    expect(none.json.requiredTier).toBe('unpriced')
    const weaker = await post(body(ack('offchain-price')))
    expect(weaker.status).toBe(409)
    const ok = await post(body({ ...ack('unpriced') }))
    expect(ok.status).toBe(201)
    expect(insertedRow()).toMatchObject({ floor_tier: 'unpriced' })
  })

  it('a STRONGER ack covers a weaker tier: an unpriced ack on an offchain-price pair is 201 and the SERVER tier is persisted', async () => {
    const { status } = await post(body(ack('unpriced')))
    expect(status).toBe(201)
    expect(insertedRow()).toMatchObject({ floor_tier: 'offchain-price', floor_ack_at: new Date(NOW_MS - 1000).toISOString() })
  })

  it('an unknown ack tier is never "stronger": 409 naming the required tier', async () => {
    for (const tier of ['UNPRICED', 'none', '', 'toString']) {
      const { status, json } = await post(body(ack(tier)))
      expect(status).toBe(409)
      expect(json.requiredTier).toBe('offchain-price')
    }
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('production repro: the browser classifies unpriced (DefiLlama CSP-blocked), the user acks it, the server sees offchain-price → 201, not 409', async () => {
    // Browser side: the REAL classifier, same executor + registry answer as the server, but every
    // price lookup throws the way a CSP-blocked fetch does.
    const blocked = async () => { throw new TypeError('Failed to fetch') }
    const browserReader = { readContract: async () => ['0x0000000000000000000000000000000000000000', 0, 0, 0n, false] }
    const browserTier = await classifyDcaFloor(
      { chainId: 1, tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT },
      { reader: browserReader, executor: V3_MAINNET, priceUsd: blocked },
    )
    expect(browserTier).toBe('unpriced')
    // Server side: price sources answer → offchain-price. The stronger browser ack must now satisfy it.
    const { status } = await post(body(ack(browserTier)))
    expect(status).toBe(201)
    expect(insertedRow()).toMatchObject({ floor_tier: 'offchain-price' })
  })

  it('an ack timestamp that is stale, future or malformed is rejected (400)', async () => {
    for (const at of [new Date(NOW_MS - 25 * 3_600_000).toISOString(), new Date(NOW_MS + 3_600_000).toISOString(), 'not-a-date']) {
      const { status } = await post(body(ack('offchain-price', at)))
      expect(status).toBe(400)
    }
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('a v2 DCA (no maxSlippageBps) is untouched: no classification, no ack needed', async () => {
    const b = body() as Record<string, unknown>
    delete b.maxSlippageBps
    const { status } = await post(b)
    expect(status).toBe(201)
    expect(readerCalls).toHaveLength(0)
    expect(insertedRow()).not.toHaveProperty('floor_tier')
  })

  it('[L-01] a v3 DCA with the native sentinel as tokenOut is rejected 400, never mapped, never classified', async () => {
    for (const sentinel of ['0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE', '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee']) {
      const { status, json } = await post(body({ tokenOut: sentinel, ...ack('offchain-price') }))
      expect(status).toBe(400)
      expect(String(json.error)).toMatch(/WETH/)
    }
    expect(readerCalls).toHaveLength(0)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('[L-02] Limit/TP v3 (Base) is outside the DCA scope: zero classifier calls, no 409, no tier recorded', async () => {
    const routerData = '0x12345678'
    for (const priceCondition of ['below', 'above']) { // limit-buy and take-profit share orderType 'limit'
      registryMode = 'none' // would classify offchain-price and 409 if the DCA-only scope check were dropped
      const { status, json } = await post(body({
        chainId: 8453, orderType: 'limit', priceCondition, priceFeed: '0x6666666666666666666666666666666666666666', targetPrice: '1',
        dcaInterval: 0, dcaTotal: 0, routerDataHash: keccak256(routerData), orderData: {
          routerData, owner: WALLET, tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, router: ROUTER, amountIn: '1000000000000000000',
          minAmountOut: (100n * 10n ** 18n).toString(), maxSlippageBps: 300, routerDataHash: keccak256(routerData),
        },
      }))
      expect(json.error ?? null, 'unexpected rejection').toBeNull()
      expect(status).toBe(201)
      expect(readerCalls).toHaveLength(0)
    }
    expect(mockInsert).toHaveBeenCalledTimes(2)
    expect(mockInsert.mock.calls.every(c => !('floor_tier' in c[0]) && !('floor_ack_at' in c[0]))).toBe(true)
  })
})
