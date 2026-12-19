/**
 * [goal 188] The network edges of POST / GET /api/baskets, mocked the same way in every route test file. A test file
 * declares each mock with a factory taken from here, so the state below (`basketRoute`) is the one its cases change:
 *
 *   vi.mock('@supabase/supabase-js', () => import('@/test-utils/orders-memory-db'))
 *   vi.mock('@/lib/kv-rate-limiter', async (orig) => (await import('@/test-utils/basket-route-mocks')).rateLimiterMock(await orig()))
 *   vi.mock('@/lib/basket/capability', async () => (await import('@/test-utils/basket-route-mocks')).capabilityMock())
 *   … (see src/app/api/baskets/route.test.ts)
 *
 * Every address is generated (basket-request.ts); nothing here reaches a network.
 */
import { vi } from 'vitest'
import { BASKET_TOKENS } from './basket-request'

type Tier = string
export const basketRoute = {
  /** the per-client limiter allows */
  rate: true,
  capability: { capable: true, reason: null } as { capable: boolean; reason: string | null },
  frozen: false,
  /** the registry read: the tokens, or null (cannot be read) */
  tokens: 'ok' as 'ok' | 'null',
  /** checkTokenOnChain: true, false (no code) or null (cannot tell) */
  onChain: true as boolean | null,
  tier: 'onchain-feed' as Tier,
  trust: 'trusted' as 'trusted' | 'untrusted',
  /** the trusted registry the class of a new leg carries (token → feed), counted by the ceilings */
  countRegistry: new Map<string, string>(),
  /** DefiLlama's price of a token (lower case address); null = none */
  llama: (_token: string): number | null => 2_000,
  /** Chainlink's USD value of an amount of a token; null = none */
  linkUsd: (_token: string, _amount: string): number | null => 50,
  /** the on-chain decimals of a token: the registry's unless overridden here (null = unreadable) */
  decimals: {} as Record<string, number | null>,
  rateCalls: [] as { key: string; limit: number; windowMs: number }[],
  reset() {
    Object.assign(this, {
      rate: true, capability: { capable: true, reason: null }, frozen: false, tokens: 'ok', onChain: true, tier: 'onchain-feed',
      trust: 'trusted', countRegistry: new Map(), llama: () => 2_000, linkUsd: () => 50, decimals: {},
    })
    this.rateCalls.length = 0
  },
}

const registryDecimals = (token: string): number => {
  const t = [BASKET_TOKENS.tokenIn, ...BASKET_TOKENS.legs].find((x) => x.address === token.toLowerCase())
  return t ? t.decimals : 18
}

export function rateLimiterMock<T extends object>(actual: T) {
  const answer = async (key: string, limit: number, windowMs: number) => {
    basketRoute.rateCalls.push({ key, limit, windowMs })
    return basketRoute.rate ? { allowed: true, remaining: 4, resetAt: 1_900_000_000_000 } : { allowed: false, remaining: 0, resetAt: 1_900_000_060_000 }
  }
  return { ...actual, checkRateLimit: vi.fn(answer), checkRateLimitWithin: vi.fn(answer) }
}
export const capabilityMock = () => ({ readBasketCapability: vi.fn(async () => basketRoute.capability) })
export const legsMock = () => ({ readBasketTokens: vi.fn(async () => (basketRoute.tokens === 'ok' ? BASKET_TOKENS : null)) })
export const freezeMock = () => ({
  getDcaFreezeState: vi.fn(async () => (basketRoute.frozen ? { frozen: true, reason: 'operator text that must not be echoed' } : { frozen: false })),
})
export const tokenOnChainMock = () => ({
  checkTokenOnChain: vi.fn(async () =>
    basketRoute.onChain === true ? { onChain: true } : basketRoute.onChain === false ? { onChain: false, reason: 'no_code' } : { onChain: null }),
  _clearTokenOnChainCache: vi.fn(),
})
export function floorTierMock<T extends object>(actual: T) {
  return { ...actual, classifyDcaFloor: vi.fn(async () => basketRoute.tier) }
}
export function trustClassMock<T extends object>(actual: T) {
  return { ...actual, classifyNewOrder: vi.fn(async () => ({ trust: basketRoute.trust, registry: new Map(), countRegistry: basketRoute.countRegistry })) }
}
export const defillamaMock = () => ({
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  validateSwapPrice: vi.fn(),
  fetchDefiLlamaPrice: vi.fn(async (token: string) => {
    const price = basketRoute.llama(token.toLowerCase())
    return price === null ? null : { price, symbol: 'X', timestamp: 0, confidence: 1 }
  }),
})
export const chainlinkMock = () => ({
  computeTokenAmountUsd: vi.fn(async (token: string, amount: string) => {
    const usd = basketRoute.linkUsd(token.toLowerCase(), amount)
    return usd === null ? null : { usd, price: usd, decimals: 18 }
  }),
  fetchErc20Decimals: vi.fn(async (token: string) => {
    const key = token.toLowerCase()
    return Object.hasOwn(basketRoute.decimals, key) ? basketRoute.decimals[key] : registryDecimals(key)
  }),
})
