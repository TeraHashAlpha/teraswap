/**
 * [SEC-12 / goal 145] /api/swap prices a swap with the CHAIN's decimals, never the request's srcDecimals/dstDecimals.
 *
 * A request that lies about decimals can no longer move the trade's USD estimate (the >$10k gate) or the deviation check: the
 * route resolves them itself (catalog, else one on-chain read), ignores the request value and logs that it disagreed without
 * logging the value. [goal 145b] With no decimals for a side the check FAILS CLOSED (swap-checks.ts header table): a priced side
 * without decimals is 422 ORACLE_UNAVAILABLE whatever unpricedAck says; a side with neither price nor decimals makes the pair
 * unpriceable (422 above $10k, else 409 unless unpricedAck). The Auditor's five end-to-end scenarios: route.no-decimals.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 1 }),
  SWAP_RATE_LIMIT: { limit: 100, windowMs: 60_000 },
}))
const mockFetchSwapFromSource = vi.fn()
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, fetchSwapFromSource: (...a: unknown[]) => mockFetchSwapFromSource(...a), usesFeeCollector: () => true }
})
vi.mock('@/lib/swap-selectors', () => ({ isKnownSwapSelector: () => true, getSelector: (d: string) => d.slice(0, 10) }))
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: () => ({ valid: true, extracted: null, implicitRecipient: true }),
  validateCallDataRecipientAsync: async () => ({ valid: true, extracted: null, implicitRecipient: true }),
}))
const mockValidateSwapPrice = vi.fn()
const mockFetchDefiLlamaPrice = vi.fn()
vi.mock('@/lib/defillama', () => ({
  validateSwapPrice: (...a: unknown[]) => mockValidateSwapPrice(...a),
  fetchDefiLlamaPrice: (...a: unknown[]) => mockFetchDefiLlamaPrice(...a),
  HIGH_VALUE_THRESHOLD_USD: 10_000,
}))
const mockComputeTokenAmountUsd = vi.fn()
// [goal 145b] token-decimals.ts reads decimals() through readErc20Decimals (no range check; it applies 0 to 36 itself).
const mockReadErc20Decimals = vi.fn()
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: (...a: unknown[]) => mockComputeTokenAmountUsd(...a),
  readErc20Decimals: (...a: unknown[]) => mockReadErc20Decimals(...a),
}))
vi.mock('@/lib/chains/activation', () => ({ getChainStatus: () => 'active' }))
vi.mock('@/lib/chains/sequencer-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains/sequencer-check')>()
  return { ...actual, isSequencerUp: async () => true }
})
vi.mock('@/lib/chains/clients', () => ({ getPublicClientForChain: () => ({}) }))

import { POST } from './route'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'

// [goal 174] CHANGED FIXTURE: THE SEEDED `tx.to` WAS 1INCH V5 (0x1111111254EE…0582), A LEGACY ENTRY OF THE MAINNET LIST THAT NO
// HONEST 1INCH QUOTE RETURNS TODAY AND THE SERVER NOW REFUSES FOR 1INCH; IT IS NOW 1INCH'S PRIMARY ROUTER (THE SAME ON 1 AND 8453).
const ONEINCH_ROUTER = ROUTER_WHITELIST_BY_CHAIN[1]['1inch']

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' // catalog: 18
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' // catalog: 6
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
const OFF_CATALOG = '0x00000000000000000000000000000000DeaDBeef'
const FROM = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'

function post(body: Record<string, unknown>) {
  return POST(new NextRequest('http://localhost/api/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
}

let warn: { mock: { calls: unknown[][] } }
beforeEach(() => {
  vi.clearAllMocks()
  // No cache reset needed: the one successful on-chain read (chain 8453) has its own cache key; failed reads are not cached.
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  mockFetchSwapFromSource.mockResolvedValue({ toAmount: '3000000000', tx: { to: ONEINCH_ROUTER, data: '0x12aa3caf00', value: '0' } })
  mockValidateSwapPrice.mockResolvedValue({ valid: true, blocked: false, deviation: -0.001, oraclePriceIn: 3000, oraclePriceOut: 1 })
  mockFetchDefiLlamaPrice.mockImplementation(async (token: string) => {
    const t = token.toLowerCase()
    if (t === WETH.toLowerCase() || t === NATIVE.toLowerCase()) return { price: 3000, confidence: 0.99 }
    if (t === USDC.toLowerCase()) return { price: 1, confidence: 0.99 }
    return null
  })
  mockComputeTokenAmountUsd.mockResolvedValue(null)
  mockReadErc20Decimals.mockResolvedValue(null)
})
afterEach(() => vi.restoreAllMocks())

describe('/api/swap price check: decimals from the chain [SEC-12]', () => {
  it('ignores lying request decimals: the deviation check gets the catalog values', async () => {
    const res = await post({ source: '1inch', src: WETH, dst: USDC, amount: '1000000000000000000', from: FROM, srcDecimals: 6, dstDecimals: 18 })
    expect(res.status).toBe(200)
    expect(mockValidateSwapPrice).toHaveBeenCalledTimes(1)
    const args = mockValidateSwapPrice.mock.calls[0][0]
    expect(args.decimalsIn).toBe(18)
    expect(args.decimalsOut).toBe(6)
    // 1 WETH x $3000 and 3000 USDC x $1: the estimate is $3000, not the 1e12-scaled value 6 decimals would give.
    expect(args.estimatedValueUsd).toBeCloseTo(3000, 6)
  })

  it('a lie cannot pull a high-value trade under the $10k gate', async () => {
    // 10 WETH = $30k. Claiming srcDecimals 24 / dstDecimals 12 would price it at $0.03.
    mockFetchSwapFromSource.mockResolvedValue({ toAmount: '30000000000', tx: { to: ONEINCH_ROUTER, data: '0x12aa3caf00', value: '0' } })
    mockValidateSwapPrice.mockRejectedValue(new Error('defillama down'))
    const res = await post({ source: '1inch', src: WETH, dst: USDC, amount: '10000000000000000000', from: FROM, srcDecimals: 24, dstDecimals: 12 })
    expect(res.status).toBe(422)
    expect((await res.json()).code).toBe('ORACLE_UNAVAILABLE')
  })

  it('logs that the request disagreed, without the request value', async () => {
    await post({ source: '1inch', src: WETH, dst: USDC, amount: '1000000000000000000', from: FROM, srcDecimals: 27, dstDecimals: 29 })
    const lines = warn.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).filter((l: string) => l.includes('[SEC-12]'))
    expect(lines).toHaveLength(2)
    for (const l of lines) expect(l).not.toMatch(/27|29/)
  })

  it('native ETH is 18 whatever the request says', async () => {
    await post({ source: '1inch', src: NATIVE, dst: USDC, amount: '1000000000000000000', from: FROM, srcDecimals: 8 })
    expect(mockValidateSwapPrice.mock.calls[0][0].decimalsIn).toBe(18)
  })

  it('a token outside the catalog is read on-chain, on the swap chain', async () => {
    mockReadErc20Decimals.mockResolvedValue(9)
    await post({ source: '1inch', src: OFF_CATALOG, dst: USDC, amount: '1000000000', from: FROM, srcDecimals: 18, chainId: 8453 })
    expect(mockReadErc20Decimals).toHaveBeenCalledWith(OFF_CATALOG.toLowerCase(), 8453, expect.any(AbortSignal))
    expect(mockValidateSwapPrice.mock.calls[0][0].decimalsIn).toBe(9)
  })

  it('no decimals for a side, high value: refused as an oracle error (422), the request value is not used', async () => {
    // OFF_CATALOG has no decimals (read fails); the USDC side alone prices the trade at $30k.
    mockFetchSwapFromSource.mockResolvedValue({ toAmount: '30000000000', tx: { to: ONEINCH_ROUTER, data: '0x12aa3caf00', value: '0' } })
    const res = await post({ source: '1inch', src: OFF_CATALOG, dst: USDC, amount: '1000', from: FROM, srcDecimals: 18 })
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.code).toBe('ORACLE_UNAVAILABLE')
    expect(body.blocked).toBe(true)
    expect(mockValidateSwapPrice).not.toHaveBeenCalled()
  })

  // CHANGED EXPECTATION (goal 145b, owner's answer 2026-12-04): WAS 409 unpriced_ack_required, NOW 422 ORACLE_UNAVAILABLE, WITH OR
  // WITHOUT unpricedAck. BOTH SIDES HAVE A PRICE BUT NO SERVER DECIMALS: THEIR SIZE IS UNKNOWN, AND CONSENT WOULD HAVE LET
  // unpricedAck: true EXECUTE A PAIR THAT MAIN PRICES (REQUEST DECIMALS) AND CAN REFUSE ON DEVIATION.
  it('no decimals for either side, DefiLlama prices both: their value is unknown, so 422 ORACLE_UNAVAILABLE, and unpricedAck does not open it', async () => {
    // DefiLlama prices both tokens, but a USD value needs decimals the chain cannot confirm: the request's 18 are not used.
    const OFF_CATALOG_2 = '0x00000000000000000000000000000000DeaDBee2'
    mockFetchDefiLlamaPrice.mockResolvedValue({ price: 1, confidence: 0.99 })
    for (const unpricedAck of [undefined, true]) {
      const res = await post({ source: '1inch', src: OFF_CATALOG, dst: OFF_CATALOG_2, amount: '1000', from: FROM, srcDecimals: 18, dstDecimals: 18, unpricedAck })
      expect(res.status).toBe(422)
      expect((await res.json()).code).toBe('ORACLE_UNAVAILABLE')
    }
    expect(mockValidateSwapPrice).not.toHaveBeenCalled()
  })

  // CHANGED EXPECTATION (goal 145b, A116 S-1): WAS 200 (EXECUTABLE BELOW $10k WITH NO DEVIATION CHECK AND NO CONSENT: THE
  // CRITICAL FINDING), NOW 409 unpriced_ack_required. THE SIDE WITHOUT DECIMALS HAS NO PRICE EITHER, SO THE PAIR IS UNPRICEABLE:
  // ONLY THE EXISTING CONSENT PATH (unpricedAck === true) LETS IT THROUGH.
  it('no decimals for a side, small value: the pair is unpriceable, so consent is required (409); only unpricedAck: true proceeds', async () => {
    const res = await post({ source: '1inch', src: OFF_CATALOG, dst: USDC, amount: '1000', from: FROM, srcDecimals: 18 })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('unpriced_ack_required')
    for (const notConsent of ['true', 1, false]) {
      const again = await post({ source: '1inch', src: OFF_CATALOG, dst: USDC, amount: '1000', from: FROM, srcDecimals: 18, unpricedAck: notConsent })
      expect(again.status).toBe(409)
    }
    const acked = await post({ source: '1inch', src: OFF_CATALOG, dst: USDC, amount: '1000', from: FROM, srcDecimals: 18, unpricedAck: true })
    expect(acked.status).toBe(200)
    expect((await acked.json()).oracleDeviation).toBeUndefined()
    expect(mockValidateSwapPrice).not.toHaveBeenCalled()
  })

  it('an on-chain decimals() of 0 is a real answer: that side is priced and the deviation check gets 0', async () => {
    mockReadErc20Decimals.mockResolvedValue(0)
    mockFetchDefiLlamaPrice.mockImplementation(async (token: string) => (token.toLowerCase() === USDC.toLowerCase() ? { price: 1, confidence: 0.99 } : { price: 60, confidence: 0.99 }))
    const res = await post({ source: '1inch', src: OFF_CATALOG, dst: USDC, amount: '50', from: FROM, srcDecimals: 0 })
    expect(res.status).toBe(200)
    expect(mockValidateSwapPrice).toHaveBeenCalledTimes(1)
    expect(mockValidateSwapPrice.mock.calls[0][0]).toMatchObject({ decimalsIn: 0, decimalsOut: 6 })
  })
})
