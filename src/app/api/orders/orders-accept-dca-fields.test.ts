// @vitest-environment node
/**
 * [goal 200 R3, proof 4] The DCA kinds POST /api/orders accepts (v3 on Base and on Arbitrum) with ONE signed field that is
 * not the one the DCA panels sign. Every order here is correctly signed AFTER the change, so only the pins of
 * src/lib/order-engine/site-orders.ts refuse it: 400, the field's own code, no database call.
 * That every order the panels do produce is still stored, byte for byte: orders-accept-grid.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keccak256, zeroAddress, zeroHash } from 'viem'

vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS', '')
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', `0x${'a3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM', `0x${'a4'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_BASE_FEE_COLLECTOR', `0x${'c3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_ARBITRUM_FEE_COLLECTOR', `0x${'c4'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_DCA_MIN_CHUNK_USD', '')
  vi.stubEnv('NEXT_PUBLIC_DCA_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_LIMIT_ENABLED', '')
  vi.stubEnv('SUPABASE_URL', 'https://db.example.invalid')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-for-tests')
})
vi.mock('@supabase/supabase-js', async () => {
  const { memoryDb } = await import('@/test-utils/site-order-requests')
  return { createClient: () => memoryDb() }
})
vi.mock('@/lib/kv-rate-limiter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/kv-rate-limiter')>()
  return { ...actual, checkRateLimitWithin: async () => ({ allowed: true, remaining: 9, resetAt: 0 }) }
})
vi.mock('@/lib/dca-freeze', () => ({ getDcaFreezeState: async () => ({ frozen: false }) }))
vi.mock('@/lib/order-engine/token-on-chain', () => ({ checkTokenOnChain: async () => ({ onChain: true }) }))
vi.mock('@/lib/order-engine/dca-floor-tier', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/order-engine/dca-floor-tier')>()),
  classifyDcaFloor: async () => 'onchain-feed',
}))
vi.mock('@/lib/defillama', () => ({
  fetchDefiLlamaPrice: async () => ({ price: 1, symbol: 'X', timestamp: 0, confidence: 1 }),
}))
vi.mock('@/lib/chainlink', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/chainlink')>()),
  computeTokenAmountUsd: async () => null,
  // [goal 201] the two tokens' real decimals (it said 6 for WETH too, which nothing compared until the route read tokenIn)
  fetchErc20Decimals: async (address: string, chainId: number) => {
    const { getWrappedNative } = await import('@/lib/chains/registry')
    return address.toLowerCase() === getWrappedNative(chainId).toLowerCase() ? 18 : 6
  },
}))

import { POST } from './route'
import { getDefaultRouter, getOrderExecutor, getWhitelistedRouters } from '@/lib/order-engine/config'
import { getChainlinkFeed } from '@/lib/chains/chainlink-feeds'
import { getWrappedNative } from '@/lib/chains/registry'
import { NOW_MS, OTHER_ADDRESS, SOME_FEED, memory, orderRequest, resetMemory, signedOrder, type Body } from '@/test-utils/site-order-requests'

const DAY = 86_400
const INT32_MAX = 2 ** 31 - 1

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW_MS)
  resetMemory()
  for (const f of ['warn', 'error', 'log'] as const) vi.spyOn(console, f).mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
afterAll(() => vi.unstubAllEnvs())

async function post(body: Body) {
  const res = await POST(orderRequest(body))
  const json = (await res.json()) as Record<string, unknown>
  return { status: res.status, code: json.code, error: json.error, calls: memory.calls, stored: memory.rows.length }
}

describe.each([8453, 42161])('a v3 DCA on chain %i signs the panel\'s fields, or is refused [goal 200 R3]', (chainId) => {
  const pinned = `0x04e45aaf${'22'.repeat(224)}` as const
  const otherRouters = Object.values(getWhitelistedRouters(chainId)).map((r) => r.address).filter((a) => a !== getDefaultRouter(chainId)!.address)

  it('control: the same order with the panel\'s fields is stored', async () => {
    expect(await post(await signedOrder(chainId, 3, 'dca'))).toMatchObject({ status: 201, stored: 1 })
  })

  it('control: the texts that sign the same fields are stored too (lower-case router, no routerDataHash, targetPrice 0)', async () => {
    const router = getDefaultRouter(chainId)!.address.toLowerCase()
    const body = await signedOrder(chainId, 3, 'dca', { router, targetPrice: 0 })
    delete body.routerDataHash
    expect(await post(body)).toMatchObject({ status: 201, stored: 1 })
  })

  it('another router of the chain exists, so "other router" below is not only an unknown address', () => {
    expect(otherRouters.length).toBeGreaterThan(0)
  })

  const HOSTILE: [string, Body, string][] = [
    ...otherRouters.map((router): [string, Body, string] => [`the chain's other router ${router}`, { router }, 'dca_router']),
    ['mainnet\'s default router', { router: getDefaultRouter(1)!.address }, 'dca_router'],
    ['an unknown router', { router: OTHER_ADDRESS }, 'dca_router'],
    ['the zero router', { router: zeroAddress }, 'dca_router'],
    ['a pinned route, its calldata beside it', { routerDataHash: keccak256(pinned), routerData: pinned }, 'dca_router_data_hash'],
    ['a pinned hash without calldata', { routerDataHash: keccak256(pinned) }, 'dca_router_data_hash'],
    ['the registry\'s feed of the token sold', { priceFeed: getChainlinkFeed(getWrappedNative(chainId), chainId) }, 'dca_price_feed'],
    ['a feed of another pair', { priceFeed: SOME_FEED }, 'dca_price_feed'],
    ['condition below', { priceCondition: 'below' }, 'dca_price_condition'],
    ['target 1, as on 22 Dec', { targetPrice: '1' }, 'dca_target_price'],
    ['a real target', { targetPrice: '250000000000' }, 'dca_target_price'],
    ['a zero target in hex', { targetPrice: '0x0' }, 'dca_target_price'],
    ['a zero target as empty text', { targetPrice: '' }, 'dca_target_price'],
    ['one second past the longest interval', { dcaInterval: 10 * DAY + 1 }, 'dca_interval_too_long'],
    ['an interval of 2^40 s', { dcaInterval: 2 ** 40 }, 'dca_interval_too_long'],
    ['a nonce past the column', { nonce: INT32_MAX + 1 }, 'dca_nonce'],
  ]
  it.each(HOSTILE)('%s: refused, not stored', async (_, over, code) => {
    const got = await post(await signedOrder(chainId, 3, 'dca', over))
    expect(got).toMatchObject({ status: 400, code, calls: [], stored: 0 })
    expect(got.error).toMatch(/^[A-Z][^{}0-9]+\.$/) // one plain sentence, nothing the caller sent
  })

  it('the bounds themselves are accepted: ten days, the largest nonce', async () => {
    expect(await post(await signedOrder(chainId, 3, 'dca', { dcaInterval: 10 * DAY, dcaTotal: 3 }))).toMatchObject({ status: 201 })
    expect(await post(await signedOrder(chainId, 3, 'dca', { nonce: INT32_MAX }))).toMatchObject({ status: 201 })
  })

  it('signed for the other executor version: refused, not stored', async () => {
    // as v2 (a chain without v2 has no executor to sign for), and a v2 signature relabelled as v3
    const v2 = await signedOrder(chainId, 2, 'dca')
    const asV2 = await post(v2)
    expect(asV2).toMatchObject({ status: 400, calls: [], stored: 0 })
    if (getOrderExecutor(chainId)) expect(asV2.code).toBe('order_kind_not_available')
    const relabelled = await post({ ...v2, maxSlippageBps: 300, minAmountOut: '2900000000', orderData: undefined })
    expect(relabelled).toMatchObject({ status: 400, error: 'Signature mismatch', calls: [], stored: 0 })
  })

  it('a zero hash with calldata beside it is stored without the calldata, as on main', async () => {
    const res = await post(await signedOrder(chainId, 3, 'dca', { routerDataHash: zeroHash, routerData: pinned }))
    expect(res).toMatchObject({ status: 201, stored: 1 })
    expect(memory.rows[0].order_data).not.toHaveProperty('routerData')
  })
})
