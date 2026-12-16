/**
 * Unit tests for POST /api/swap — full validation branch coverage.
 *
 * [P121] (Sprint 17) covered the source allow-list guard.
 * [P127] (Sprint 19B) closes 17-I-02 by adding tests for the remaining
 * validation branches: V1 circuit breaker, V2 content-length, V3 missing
 * fields, V5 rate limit, V6 address format, V7 slippage, V8 swap selector,
 * V9 recipient mismatch, V11/V11b price guard, V12 upstream fetch error,
 * plus a happy-path with oracle data attachment.
 *
 * Every mock has a safe default; individual tests use `mockResolvedValueOnce`
 * / `mockReturnValueOnce` to override per-test without leaking state.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// ── Mocks ─────────────────────────────────────────────────

const mockIsSystemHalted = vi.fn().mockResolvedValue(false)
vi.mock('@/lib/circuit-breaker', () => ({
  isSystemHalted: () => mockIsSystemHalted(),
}))

const mockCheckRateLimit = vi.fn().mockResolvedValue({
  allowed: true,
  remaining: 99,
  resetAt: Date.now() + 60_000,
})
vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
  SWAP_RATE_LIMIT: { limit: 100, windowMs: 60_000 },
}))

const mockFetchSwapFromSource = vi.fn()
// [FULL-M-01] The route now derives routeViaFeeCollector from usesFeeCollector(source)
// to decide whether the FeeCollector is an acceptable calldata recipient.
const mockUsesFeeCollector = vi.fn().mockReturnValue(true)
// [fix/zerox-quote-hygiene T3] Keep the REAL ZeroXQuoteCapExceededError class
// (via importOriginal) so the route's `instanceof` check still works against
// a mocked module — only fetchSwapFromSource/usesFeeCollector are stubbed.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    fetchSwapFromSource: (...args: unknown[]) => mockFetchSwapFromSource(...args),
    usesFeeCollector: (...args: unknown[]) => mockUsesFeeCollector(...args),
  }
})

const mockIsKnownSwapSelector = vi.fn().mockReturnValue(true)
vi.mock('@/lib/swap-selectors', () => ({
  isKnownSwapSelector: (...args: unknown[]) => mockIsKnownSwapSelector(...args),
  getSelector: (data: string) => data.slice(0, 10),
}))

const mockValidateCallDataRecipient = vi.fn().mockReturnValue({
  valid: true,
  extracted: null,
  implicitRecipient: true,
})
// [ADR-023] The execution paths call the registry-aware async entry point; the
// sync export stays mocked too so nothing in this file can reach a real RPC.
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: (...args: unknown[]) => mockValidateCallDataRecipient(...args),
  validateCallDataRecipientAsync: async (...args: unknown[]) =>
    mockValidateCallDataRecipient(...args),
}))

const mockValidateSwapPrice = vi.fn().mockResolvedValue(null)
const mockFetchDefiLlamaPrice = vi.fn().mockResolvedValue(null)
vi.mock('@/lib/defillama', () => ({
  validateSwapPrice: (...args: unknown[]) => mockValidateSwapPrice(...args),
  fetchDefiLlamaPrice: (...args: unknown[]) => mockFetchDefiLlamaPrice(...args),
  HIGH_VALUE_THRESHOLD_USD: 10_000,
}))

// [CHORE-ORACLE-VALUE-FAILCLOSED / TM-P2] Server Chainlink leg of the trade-value
// estimate. Default prices the trade small-and-covered so every pre-existing branch
// behaves as before; the fail-closed cases override to null / per-address values.
const mockComputeTokenAmountUsd = vi.fn().mockResolvedValue({ usd: 2_950, price: 1, decimals: 6 })
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: (...args: unknown[]) => mockComputeTokenAmountUsd(...args),
  // [SEC-12 / goal 145] The price check resolves decimals itself: the catalog of the swap chain, else this on-chain read.
  // The Base (8453) cases below use the mainnet WETH/USDC addresses, which the Base catalog does not list, so the read answers
  // for them as the chain would for these fixtures (WETH 18, USDC 6).
  // [goal 145b] token-decimals.ts reads through readErc20Decimals (it applies its own 0 to 36 bounds); same answers.
  readErc20Decimals: async (addr: string) =>
    ({ '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 18, '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 6 } as Record<string, number>)[addr.toLowerCase()] ?? null,
}))

// [SPRINT-9G G4] Server-side activation gate. Default 'active' so chainId-bearing
// tests (e.g. the G2 Base price-guard cases) proceed; per-test overrides drive
// the unsupported/coming-soon branches.
const mockGetChainStatus = vi.fn().mockReturnValue('active')
vi.mock('@/lib/chains/activation', () => ({
  getChainStatus: (id: number) => mockGetChainStatus(id),
}))

// [E2-I-01] Sequencer gate on the swap-BUILD path. isSequencerUp defaults to
// true so existing chainId-bearing tests pass the gate; the REAL
// SequencerDownError is kept (the route reuses it for the single-sourced
// refusal message — no wording duplicated in the route).
const mockIsSequencerUp = vi.fn().mockResolvedValue(true)
vi.mock('@/lib/chains/sequencer-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains/sequencer-check')>()
  return {
    ...actual,
    isSequencerUp: (...args: unknown[]) => mockIsSequencerUp(...args),
  }
})

const mockGetPublicClientForChain = vi.fn().mockReturnValue({ __fake: 'client' })
vi.mock('@/lib/chains/clients', () => ({
  getPublicClientForChain: (...args: unknown[]) => mockGetPublicClientForChain(...args),
}))

// ── Import after mocks ────────────────────────────────────

import { POST, maxDuration } from './route'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'
import { ADAPTER_SOURCE_NAMES } from '@/lib/adapters'
import { AGGREGATOR_APIS } from '@/lib/constants'

// ── Helpers ───────────────────────────────────────────────

function makeRequest(
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): NextRequest {
  return new NextRequest('http://localhost/api/swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  })
}

const VALID_BASE = {
  src: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', // WETH
  dst: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', // USDC
  amount: '1000000000000000000',
  from: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
  slippage: 0.5,
}

// [goal 174] CHANGED FIXTURE: THE SEEDED `tx.to` WAS 1INCH V5 (0x1111111254EE…0582), A LEGACY ENTRY OF THE MAINNET LIST THAT NO
// HONEST 1INCH QUOTE RETURNS TODAY; THE SERVER NOW REFUSES IT FOR 1INCH (400, src/lib/chains/source-routers.ts). IT IS NOW 1INCH'S
// PRIMARY ROUTER, READ FROM THE TABLE (THE SAME ADDRESS ON 1, 8453 AND 42161). Every expectation below is unchanged.
const ONEINCH_ROUTER = ROUTER_WHITELIST_BY_CHAIN[1]['1inch']

const VALID_SWAP_RESULT = {
  toAmount: '2950000000',
  tx: {
    to: ONEINCH_ROUTER,
    data: '0x12aa3caf' + '0'.repeat(200),
    value: '0',
  },
}

beforeEach(() => {
  mockCheckRateLimit.mockClear()
  mockFetchSwapFromSource.mockReset()
  mockIsSystemHalted.mockClear().mockResolvedValue(false)
  mockIsKnownSwapSelector.mockClear().mockReturnValue(true)
  mockValidateCallDataRecipient.mockClear().mockReturnValue({
    valid: true,
    extracted: null,
    implicitRecipient: true,
  })
  mockValidateSwapPrice.mockClear().mockResolvedValue(null)
  mockFetchDefiLlamaPrice.mockClear().mockResolvedValue(null)
  mockComputeTokenAmountUsd.mockClear().mockResolvedValue({ usd: 2_950, price: 1, decimals: 6 })
  mockGetChainStatus.mockClear().mockReturnValue('active')
  mockIsSequencerUp.mockClear().mockResolvedValue(true)
  mockGetPublicClientForChain.mockClear()
})

// ── Tests ─────────────────────────────────────────────────

describe('POST /api/swap — source allow-list [P121]', () => {
  it('proceeds normally for a known source (1inch)', async () => {
    mockFetchSwapFromSource.mockResolvedValue(VALID_SWAP_RESULT)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(200)
    expect(mockFetchSwapFromSource).toHaveBeenCalledTimes(1)
    expect(mockFetchSwapFromSource.mock.calls[0][0]).toBe('1inch')
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
  })

  it('rejects unknown source with 400 INVALID_SOURCE and skips rate-limit + upstream fetch', async () => {
    const res = await POST(makeRequest({ source: 'evil-router', ...VALID_BASE }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.code).toBe('INVALID_SOURCE')
    expect(body.error).toContain('Unknown aggregator source')
    // Guard fired BEFORE rate-limit deduction (don't burn budget on invalid input)
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    // Guard fired BEFORE upstream call
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })

  // [goal 176 / A125 P-2] Both are keys of AGGREGATOR_APIS (labels) with no adapter: they answered 502 "Unknown source".
  it.each(['uniswap', 'teraswap_order_engine'])('rejects %s, a name with no adapter, with 400 INVALID_SOURCE before any rate-limit deduction', async (source) => {
    const res = await POST(makeRequest({ source, ...VALID_BASE }))
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 400, body: { error: 'Unknown aggregator source', code: 'INVALID_SOURCE' } })
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })

  it.each([...ADAPTER_SOURCE_NAMES])('lets %s, a name with an adapter, through to the rate limit and the adapter', async (source) => {
    mockFetchSwapFromSource.mockResolvedValue({ toAmount: '2950000000' })
    const res = await POST(makeRequest({ source, ...VALID_BASE }))
    expect((await res.json()).code).not.toBe('INVALID_SOURCE')
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockFetchSwapFromSource.mock.calls[0]?.[0]).toBe(source)
  })

  it('every adapter is a key of AGGREGATOR_APIS, and the two other keys have none', () => {
    const keys = Object.keys(AGGREGATOR_APIS)
    expect(ADAPTER_SOURCE_NAMES.filter((n) => !keys.includes(n))).toEqual([])
    expect(keys.filter((k) => !(ADAPTER_SOURCE_NAMES as readonly string[]).includes(k))).toEqual(['uniswap', 'teraswap_order_engine'])
  })
})

describe('POST /api/swap — V1 circuit breaker halt [P127]', () => {
  it('returns 503 with halted:true and Retry-After header when system halted', async () => {
    mockIsSystemHalted.mockResolvedValueOnce(true)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.halted).toBe(true)
    expect(res.headers.get('Retry-After')).toBe('300')
    // Early exit: no downstream call
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })
})

describe('POST /api/swap — V2 request body too large [P127]', () => {
  it('returns 413 when Content-Length exceeds 10KB limit', async () => {
    const res = await POST(
      makeRequest(
        { source: '1inch', ...VALID_BASE },
        { 'content-length': '99999' },
      ),
    )
    expect(res.status).toBe(413)
    const body = await res.json()
    expect(body.error).toContain('too large')
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })

  // [goal 144 §6 / A117] A chunked body declares no Content-Length: the header check alone read it whole. Fails on origin/main.
  const chunked = (text: string, chunkBytes = 1_000) => {
    const bytes = new TextEncoder().encode(text)
    const pulled = { bytes: 0 }
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled.bytes >= bytes.length) return controller.close()
        const chunk = bytes.subarray(pulled.bytes, pulled.bytes + chunkBytes)
        pulled.bytes += chunk.length
        controller.enqueue(chunk)
      },
    })
    const req = new NextRequest('http://localhost/api/swap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1] & { duplex: 'half' })
    expect(req.headers.get('content-length'), 'a chunked request declares no length').toBeNull()
    return { req, pulled }
  }

  it('returns 413 for an over-cap CHUNKED body with no Content-Length, without reading it whole', async () => {
    const padding = 'x'.repeat(1_000_000) // 100 times the 10 KB cap
    const { req, pulled } = chunked(JSON.stringify({ source: '1inch', ...VALID_BASE, padding }))
    const res = await POST(req)
    expect(res.status).toBe(413)
    expect((await res.json()).error).toContain('too large')
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
    expect(pulled.bytes, 'stopped near the cap').toBeLessThan(100_000)
  })

  it('still reads an under-cap chunked body (an allowed request is answered as before)', async () => {
    const res = await POST(chunked(JSON.stringify({ source: '1inch', ...VALID_BASE }), 64).req)
    expect(res.status).not.toBe(413)
    expect(mockFetchSwapFromSource).toHaveBeenCalled()
  })
})

describe('POST /api/swap — V3 missing required fields [P127]', () => {
  it('returns 400 when source field is missing', async () => {
    const { src, dst, amount, from, slippage } = VALID_BASE
    const res = await POST(makeRequest({ src, dst, amount, from, slippage }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Missing required fields')
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })
})

describe('POST /api/swap — V5 rate limit exceeded [P127]', () => {
  it('returns 429 with rate limit headers when limit exceeded', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: Date.now() + 60_000,
    })
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(429)
    const body = await res.json()
    expect(body.error).toContain('Rate limit')
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })
})

describe('POST /api/swap — V6 invalid address format [P127]', () => {
  it('returns 400 when src address is malformed', async () => {
    const res = await POST(
      makeRequest({ ...VALID_BASE, source: '1inch', src: 'not-an-address' }),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Invalid address')
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })
})

describe('POST /api/swap — V7 slippage out of range [P127]', () => {
  it('returns 400 when slippage exceeds 15%', async () => {
    const res = await POST(
      makeRequest({ ...VALID_BASE, source: '1inch', slippage: 50 }),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Slippage must be between')
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })

  it('returns 400 when slippage is NaN', async () => {
    const res = await POST(
      makeRequest({ ...VALID_BASE, source: '1inch', slippage: 'abc' }),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Slippage must be between')
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })
})

describe('POST /api/swap — V8 unknown swap selector [P127]', () => {
  it('returns 400 with selector in response when function selector is unknown', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce({
      toAmount: '2950000000',
      tx: {
        to: ONEINCH_ROUTER, // [goal 174] CHANGED FIXTURE, see VALID_SWAP_RESULT
        data: '0xdeadbeef' + '0'.repeat(200),
        value: '0',
      },
    })
    mockIsKnownSwapSelector.mockReturnValueOnce(false)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Unknown swap function selector')
    expect(typeof body.selector).toBe('string')
    expect(body.selector.startsWith('0x')).toBe(true)
  })
})

describe('POST /api/swap — V9 calldata recipient mismatch [P127]', () => {
  it('returns 400 when recipient does not match requesting wallet', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockValidateCallDataRecipient.mockReturnValueOnce({
      valid: false,
      extracted: '0xAttAckEr000000000000000000000000DeAdBeEf',
      implicitRecipient: false,
      reason: 'Recipient mismatch',
    })
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('recipient does not match')
  })
})

describe('POST /api/swap — V11 price guard: oracle deviation blocked [P127]', () => {
  it('returns 422 with priceGuard flag when price deviation exceeds threshold', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockValidateSwapPrice.mockResolvedValueOnce({
      valid: false,
      reason: 'Price deviation exceeds threshold',
      deviation: -0.125, // -12.5% (route multiplies by 100 for display)
      blocked: true,
    })
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.priceGuard).toBe(true)
    expect(body.blocked).toBe(true)
    // [ADR-026 / A73 S-1] machine-readable for the keeper (a price-gate refusal is the ORDER's)
    expect(body.code).toBe('PRICE_GUARD')
  })
})

describe('POST /api/swap — V11b price guard: high-value oracle unavailable [P127]', () => {
  it('returns 422 priceGuard when high-value swap and oracle throws', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    // 1 WETH @ $50,000 = $50,000 estimatedValueUsd > $10,000 threshold.
    // Route reads tokenInPrice.price, so the mock returns { price } shape.
    mockFetchDefiLlamaPrice.mockResolvedValueOnce({ price: 50_000 })
    // Oracle throws → catch branch fires → high-value path returns 422.
    mockValidateSwapPrice.mockRejectedValueOnce(new Error('Oracle unreachable'))
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.priceGuard).toBe(true)
    expect(body.blocked).toBe(true)
    // [ADR-026 / A73 S-1] machine-readable for the keeper (OUR oracle is down ⇒ infra, not the order)
    expect(body.code).toBe('ORACLE_UNAVAILABLE')
  })
})

// [ADR-026 / A73 S-1] The adapter saying "no route / no pool / insufficient liquidity" is the PAIR,
// not an outage: a 4xx with code NO_ROUTE so the keeper counts it as an `order` miss, while the
// `error` text stays byte-identical to the 502 body it replaces — v1 (useSwap.ts) and v2 (the same
// hook via use-swap-lifecycle.ts) both show `data.error`, so the user-facing copy does not change.
describe('POST /api/swap — adapter no-route ⇒ 422 NO_ROUTE, same error text [ADR-026 S-1]', () => {
  it.each([
    'Uniswap V3: No route found for WETH→XYZ',
    'Velora: no pool for this pair',
    '1inch: insufficient liquidity for the requested amount',
  ])('"%s" ⇒ 422 { code: NO_ROUTE, error: <the same sanitized message> }', async (msg) => {
    mockFetchSwapFromSource.mockRejectedValueOnce(new Error(msg))
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.code).toBe('NO_ROUTE')
    expect(body.error).toBe(msg) // exactly what the 502 path returned before: sanitizeUpstreamError(msg)
    expect(body.priceGuard).toBeUndefined()
  })
  it('an upstream failure that is NOT a no-route (timeout / 5xx text) is still the generic 502 with no code', async () => {
    mockFetchSwapFromSource.mockRejectedValueOnce(new Error('1inch API timeout'))
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.code).toBeUndefined()
    expect(body.error).toContain('1inch API timeout')
  })
  it('a no-route message still gets its secrets redacted before it becomes the NO_ROUTE error text', async () => {
    mockFetchSwapFromSource.mockRejectedValueOnce(new Error('velora: no route https://api.paraswap.io/prices?apiKey=SUPER_SECRET_KEY'))
    const res = await POST(makeRequest({ source: 'velora', ...VALID_BASE }))
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.code).toBe('NO_ROUTE')
    expect(body.error).not.toContain('SUPER_SECRET_KEY')
  })
  // [A73b S-10] friendlyError's earlier rules (network / timeout / 429 / 403) win over the no-route words:
  // an outage that happens to mention a route is still the generic 502 with no code — the keeper must
  // not count it against the order.
  it.each([
    '1inch: timeout — no route found in time',
    'Velora: 429 rate limit, no pool data returned',
    'Uniswap V3: 403 forbidden — no route',
    'Odos: failed to fetch (no route computed)',
  ])('"%s" matches an earlier friendlyError rule ⇒ 502, no code', async (msg) => {
    mockFetchSwapFromSource.mockRejectedValueOnce(new Error(msg))
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.code).toBeUndefined()
  })
})

describe('POST /api/swap — V12 upstream fetch error [P127]', () => {
  it('returns 502 when fetchSwapFromSource throws', async () => {
    mockFetchSwapFromSource.mockRejectedValueOnce(new Error('1inch API timeout'))
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error).toContain('1inch API timeout')
  })
})

// [fix/zerox-quote-hygiene T3] The 0x quote-build cap is enforced inside
// fetchSwapFromSource (api.ts, unit-tested there) — here we only pin the
// ROUTE's mapping of that specific error to a clean, actionable 429 (never
// the generic 502 every other fetchSwapFromSource failure gets).
describe('POST /api/swap — 0x quote-build cap exceeded [T3]', () => {
  it('maps ZeroXQuoteCapExceededError to 429 with a retry-with-another-source message, not a 502', async () => {
    const { ZeroXQuoteCapExceededError } = await import('@/lib/api')
    mockFetchSwapFromSource.mockRejectedValueOnce(new ZeroXQuoteCapExceededError())
    const res = await POST(makeRequest({ source: '0x', ...VALID_BASE }))
    expect(res.status).toBe(429)
    const body = await res.json()
    expect(body.code).toBe('ZEROX_QUOTE_CAP_EXCEEDED')
    expect(body.error).toMatch(/different source/i)
  })
})

// [SPRINT-9J J2] The route must ALWAYS return JSON on an upstream failure (never
// let the platform serve HTML), redact secrets, and declare enough maxDuration
// that a slow build fails fast as JSON instead of hitting a platform HTML 504.
describe('POST /api/swap — J2 timeout/JSON safety', () => {
  it('returns clean JSON (502) even when the build times out', async () => {
    mockFetchSwapFromSource.mockRejectedValueOnce(new Error('Timeout'))
    const res = await POST(makeRequest({ source: 'velora', ...VALID_BASE }))
    expect(res.status).toBe(502)
    expect(res.headers.get('content-type') ?? '').toContain('application/json')
    const body = await res.json()
    expect(typeof body.error).toBe('string')
  })

  it('does not leak an API key embedded in an upstream error', async () => {
    mockFetchSwapFromSource.mockRejectedValueOnce(
      new Error('velora build failed: https://api.paraswap.io/transactions/1?apiKey=SUPER_SECRET_KEY&x=1'),
    )
    const res = await POST(makeRequest({ source: 'velora', ...VALID_BASE }))
    const body = await res.json()
    expect(body.error).not.toContain('SUPER_SECRET_KEY')
  })

  it('declares an explicit maxDuration so the function is not cut off mid-build', () => {
    expect(maxDuration).toBeGreaterThanOrEqual(30)
  })
})

describe('POST /api/swap — happy path with oracle attached [P127]', () => {
  it('returns 200 with oracle data attached when validation succeeds', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockValidateSwapPrice.mockResolvedValueOnce({
      valid: true,
      deviation: -0.012,
      oraclePriceIn: 3500,
      oraclePriceOut: 1.0,
    })
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.oracleDeviation).toBeDefined()
    expect(body.oraclePriceIn).toBeDefined()
  })
})

// [SPRINT-9G G2 / M11] The route must derive the DefiLlama chain slug from the
// request chainId and pass it to BOTH the estimatedValueUsd price fetch and
// validateSwapPrice — so the >$10k guard validates the swap's actual chain.
describe('POST /api/swap — chain-aware price guard [SPRINT-9G G2]', () => {
  it('derives the DefiLlama slug from chainId (Base 8453 → "base")', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    // [CHORE-ORACLE-VALUE-FAILCLOSED] Price the trade so the (now fail-closed) value
    // estimate lets the flow reach validateSwapPrice — this test pins slug derivation,
    // not the pricing policy (off-mainnet has no Chainlink leg, so DefiLlama must hit).
    mockFetchDefiLlamaPrice.mockResolvedValue({ price: 3_000 })
    await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 8453 }))
    expect(mockFetchDefiLlamaPrice).toHaveBeenCalled()
    expect(mockFetchDefiLlamaPrice.mock.calls[0][1]).toBe('base')
    expect(mockValidateSwapPrice).toHaveBeenCalled()
    expect(mockValidateSwapPrice.mock.calls[0][0].chain).toBe('base')
  })

  it('defaults to "ethereum" when chainId is omitted (mainnet byte-identical)', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(mockFetchDefiLlamaPrice.mock.calls[0][1]).toBe('ethereum')
    expect(mockValidateSwapPrice.mock.calls[0][0].chain).toBe('ethereum')
  })
})

// [SPRINT-9G G4 / M03+M05] The server must enforce the chain-activation gate, not
// trust the client. A direct caller must not obtain executable (fee-free) swap
// calldata for an unsupported or not-yet-launched chain.
describe('POST /api/swap — server-side activation gate [SPRINT-9G G4]', () => {
  it('rejects an unsupported chain with 400 before rate-limit + upstream', async () => {
    mockGetChainStatus.mockReturnValueOnce('unsupported')
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 999999 }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.code).toBe('CHAIN_UNSUPPORTED')
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })

  it('rejects a coming-soon chain with 409', async () => {
    mockGetChainStatus.mockReturnValueOnce('coming-soon')
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 8453 }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('CHAIN_COMING_SOON')
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
  })

  it('allows an active chain (Base live) to proceed', async () => {
    mockGetChainStatus.mockReturnValue('active')
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    // [CHORE-ORACLE-VALUE-FAILCLOSED] Price the trade (fail-closed estimate would
    // otherwise 422 an unpriceable Base pair before the 200 this gate test pins).
    mockFetchDefiLlamaPrice.mockResolvedValue({ price: 3_000 })
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 8453 }))
    expect(res.status).toBe(200)
  })

  it('does not consult the gate when chainId is omitted (mainnet default)', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(200)
    expect(mockGetChainStatus).not.toHaveBeenCalled()
  })
})

describe('POST /api/swap — Base sequencer gate on the swap-build path [E2-I-01]', () => {
  it('refuses the swap build with 503 when the Base sequencer is down (before rate limit + upstream)', async () => {
    mockIsSequencerUp.mockResolvedValueOnce(false)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 8453 }))
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('60')
    const body = await res.json()
    expect(body.sequencerDown).toBe(true)
    expect(body.error).toMatch(/sequencer/i)
    // The gate runs BEFORE the rate limiter and the upstream fetch — a down
    // sequencer burns neither rate-limit budget nor an upstream call.
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    expect(mockFetchSwapFromSource).not.toHaveBeenCalled()
    // The shared check was consulted with the per-chain client (api.ts shape).
    expect(mockIsSequencerUp).toHaveBeenCalledTimes(1)
    expect(mockIsSequencerUp.mock.calls[0][0]).toBe(8453)
    expect(mockGetPublicClientForChain).toHaveBeenCalledWith(8453)
  })

  it('refuses within the recovery grace window (grace logic lives in isSequencerUp → false)', async () => {
    // isSequencerUp resolves false for "recovered < SEQUENCER_GRACE_PERIOD_SEC
    // ago" exactly as for hard-down; the route must honour that false the same.
    mockIsSequencerUp.mockResolvedValueOnce(false)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 8453 }))
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('60')
    const body = await res.json()
    expect(body.sequencerDown).toBe(true)
  })

  it('proceeds normally on Base when the sequencer is up', async () => {
    mockFetchSwapFromSource.mockResolvedValue(VALID_SWAP_RESULT)
    // [CHORE-ORACLE-VALUE-FAILCLOSED] Price the trade (fail-closed estimate would
    // otherwise 422 an unpriceable Base pair before the 200 this gate test pins).
    mockFetchDefiLlamaPrice.mockResolvedValue({ price: 3_000 })
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 8453 }))
    expect(res.status).toBe(200)
    expect(mockIsSequencerUp).toHaveBeenCalledTimes(1)
    expect(mockFetchSwapFromSource).toHaveBeenCalledTimes(1)
  })

  it('mainnet byte-identical: absent chainId and chainId=1 never consult the sequencer', async () => {
    mockFetchSwapFromSource.mockResolvedValue(VALID_SWAP_RESULT)
    const resAbsent = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(resAbsent.status).toBe(200)
    const resMainnet = await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 1 }))
    expect(resMainnet.status).toBe(200)
    // No isSequencerUp call, no per-chain client construction for either form.
    expect(mockIsSequencerUp).not.toHaveBeenCalled()
    expect(mockGetPublicClientForChain).not.toHaveBeenCalled()
  })
})

// [CHORE-ORACLE-VALUE-FAILCLOSED] Threat model PR #277 P2 (MED, confirmed): the >$10k
// gate estimated trade value from the INPUT token via DefiLlama only — an uncovered
// input token → estimate 0 → every high-value branch below silently failed OPEN (the
// aToken-incident bypass). The estimate is now max(inputUsd, outputUsd) across BOTH
// DefiLlama and the server Chainlink path, and a trade that prices on NEITHER source
// on EITHER side fails CLOSED (422 `unpriceable`) instead of passing as "$0".
describe('POST /api/swap — fail-closed trade value [CHORE-ORACLE-VALUE-FAILCLOSED]', () => {
  const WETH = VALID_BASE.src
  const USDC = VALID_BASE.dst

  // [feat/swap-price-tiers D3] The 422 hard block became informed CONSENT: without `unpricedAck: true`
  // the route answers 409 `unpriced_ack_required` (the DCA floorAck shape), with it the swap proceeds
  // with SC-04 / R1 / the on-chain minimum output untouched and no value-based limit (there is no value).
  it('neither token prices on DefiLlama nor Chainlink + no ack -> 409 unpriced_ack_required, NO calldata, no priceGuard flag', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockFetchDefiLlamaPrice.mockResolvedValue(null) // both sides uncovered
    mockComputeTokenAmountUsd.mockResolvedValue(null) // both sides uncovered
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('unpriced_ack_required')
    expect(body.requiredTier).toBe('unpriced')
    expect(body.unpriceable).toBe(true)
    expect(body.priceGuard).toBeUndefined() // not a hard block: the client re-asks with consent
    expect(body.tx).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain(VALID_SWAP_RESULT.tx.data)
    // The policy is consent, not a silent pass — validateSwapPrice is never even reached.
    expect(mockValidateSwapPrice).not.toHaveBeenCalled()
  })

  it('the ack must be the boolean true: a string, a number or false still gets the 409', async () => {
    mockFetchDefiLlamaPrice.mockResolvedValue(null)
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    for (const ack of ['true', 1, false, {}]) {
      mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
      const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, unpricedAck: ack }))
      expect(res.status, String(ack)).toBe(409)
    }
  })

  it('neither token prices + unpricedAck:true -> 200 with calldata; SC-04 selector and R1 recipient checks still ran; no value-based limit', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockFetchDefiLlamaPrice.mockResolvedValue(null)
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, unpricedAck: true }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.tx.data).toBe(VALID_SWAP_RESULT.tx.data)
    expect(mockIsKnownSwapSelector).toHaveBeenCalledWith(VALID_SWAP_RESULT.tx.data)
    expect(mockValidateCallDataRecipient).toHaveBeenCalled()
    // The existing checks are kept: the DefiLlama deviation guard still runs, with the value it has (0).
    expect(mockValidateSwapPrice).toHaveBeenCalledTimes(1)
    expect(mockValidateSwapPrice.mock.calls[0][0].estimatedValueUsd).toBe(0)
  })

  it('the ack never bypasses SC-04: an unknown selector is still 400 with the ack present', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockFetchDefiLlamaPrice.mockResolvedValue(null)
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    mockIsKnownSwapSelector.mockReturnValueOnce(false)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, unpricedAck: true }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/selector/i)
  })

  it('the ack never bypasses R1: a recipient mismatch is still 400 with the ack present', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockFetchDefiLlamaPrice.mockResolvedValue(null)
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    mockValidateCallDataRecipient.mockReturnValueOnce({ valid: false, extracted: '0xdead', implicitRecipient: false, reason: 'mismatch' })
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, unpricedAck: true }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/recipient/i)
  })

  it('a PRICED pair ignores the ack: thresholds unchanged (the real max(in,out) estimate reaches the guard)', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce({ ...VALID_SWAP_RESULT, toAmount: '3000000000' })
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    mockFetchDefiLlamaPrice.mockImplementation(async (addr: unknown) => (addr === USDC ? { price: 5 } : null))
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, srcDecimals: 18, dstDecimals: 6, unpricedAck: true }))
    expect(res.status).toBe(200)
    expect(mockValidateSwapPrice.mock.calls[0][0].estimatedValueUsd).toBe(15_000)
  })

  it('ONE priced leg (DefiLlama only, the server\'s single source) is allowed without any ack — D2: warn, never block', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    mockFetchDefiLlamaPrice.mockImplementation(async (addr: unknown) => (addr === WETH ? { price: 2_500 } : null))
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(200)
  })

  it('prices the OUTPUT side when the input is uncovered (the P2 bypass, DefiLlama leg)', async () => {
    // 3 000 USDC out (6 dp) at $5 → $15 000; the input token prices nowhere.
    mockFetchSwapFromSource.mockResolvedValueOnce({ ...VALID_SWAP_RESULT, toAmount: '3000000000' })
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    mockFetchDefiLlamaPrice.mockImplementation(async (addr: unknown) =>
      addr === USDC ? { price: 5 } : null)
    await POST(makeRequest({ source: '1inch', ...VALID_BASE, srcDecimals: 18, dstDecimals: 6 }))
    expect(mockValidateSwapPrice).toHaveBeenCalled()
    expect(mockValidateSwapPrice.mock.calls[0][0].estimatedValueUsd).toBe(15_000)
  })

  it('takes max(inputUsd, outputUsd) when both sides price', async () => {
    // Input: 1 WETH at $20 000; output: 3 000 USDC at $5 = $15 000 → max is the input.
    mockFetchSwapFromSource.mockResolvedValueOnce({ ...VALID_SWAP_RESULT, toAmount: '3000000000' })
    mockComputeTokenAmountUsd.mockResolvedValue(null)
    mockFetchDefiLlamaPrice.mockImplementation(async (addr: unknown) =>
      addr === WETH ? { price: 20_000 } : { price: 5 })
    await POST(makeRequest({ source: '1inch', ...VALID_BASE, srcDecimals: 18, dstDecimals: 6 }))
    expect(mockValidateSwapPrice.mock.calls[0][0].estimatedValueUsd).toBe(20_000)
  })

  it('falls back to the server Chainlink path when DefiLlama misses both sides', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockFetchDefiLlamaPrice.mockResolvedValue(null)
    mockComputeTokenAmountUsd.mockImplementation(async (addr: unknown) =>
      addr === WETH ? { usd: 12_000, price: 12_000, decimals: 18 } : null)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE }))
    expect(res.status).toBe(200) // priced via Chainlink → NOT the unpriceable block
    expect(mockValidateSwapPrice.mock.calls[0][0].estimatedValueUsd).toBe(12_000)
  })

  // [CHORE-API-SMALL-FIXES] computeTokenAmountUsd is now chain-aware, so the value
  // gate must consult it on non-mainnet chains too (previously hard-skipped unless
  // swapChainId === DEFAULT_CHAIN_ID, silently losing the Chainlink leg on Base).
  it('consults the Chainlink leg on Base (8453) too, passing the active chainId through', async () => {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockFetchDefiLlamaPrice.mockResolvedValue(null)
    mockComputeTokenAmountUsd.mockClear().mockImplementation(async (addr: unknown) =>
      addr === WETH ? { usd: 11_000, price: 11_000, decimals: 18 } : null)
    const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, chainId: 8453 }))
    expect(res.status).toBe(200)
    expect(mockValidateSwapPrice.mock.calls[0][0].estimatedValueUsd).toBe(11_000)
    expect(mockComputeTokenAmountUsd).toHaveBeenCalledWith(WETH, VALID_BASE.amount, 8453)
  })
})

// ─────────────────────────────────────────────────────────
// [fix/codeql-auth-swap, CodeQL #16] R1 mismatch log line is CRLF-safe
// ─────────────────────────────────────────────────────────

describe('POST /api/swap — R1 mismatch log line is CRLF-safe [CodeQL #16]', () => {
  const RECIPIENT = '0x1111111111111111111111111111111111111111'
  // What a hostile upstream could surface as the calldata recipient: an
  // address followed by a CRLF and a forged "validated" log entry.
  const FORGED_EXTRACTED =
    '0xAttAckEr000000000000000000000000DeAdBeEf\r\n[R1] Recipient validated: 0xAttAckEr... (1inch)'

  function armMismatch(): void {
    mockFetchSwapFromSource.mockResolvedValueOnce(VALID_SWAP_RESULT)
    mockValidateCallDataRecipient.mockReturnValueOnce({
      valid: false,
      extracted: FORGED_EXTRACTED,
      implicitRecipient: false,
      reason: 'Recipient mismatch',
    })
  }

  it('guard unchanged: still 400 with the same error, validator still receives the RAW expected recipient', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      armMismatch()
      const res = await POST(makeRequest({ source: '1inch', ...VALID_BASE, recipient: RECIPIENT }))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toContain('recipient does not match')
      expect(mockValidateCallDataRecipient).toHaveBeenCalledTimes(1)
      expect(mockValidateCallDataRecipient.mock.calls[0][1]).toBe(RECIPIENT)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('log line receives the sanitised values: CR/LF removed, nothing else altered', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      armMismatch()
      await POST(makeRequest({ source: '1inch', ...VALID_BASE, recipient: RECIPIENT }))
      const r1 = errSpy.mock.calls.find((args) => String(args[0]).startsWith('[R1] BLOCKED'))
      expect(r1).toBeDefined()
      const expectedGot = String(r1![1])
      expect(expectedGot).toBe(
        `Expected: ${RECIPIENT}, Got: 0xAttAckEr000000000000000000000000DeAdBeEf[R1] Recipient validated: 0xAttAckEr... (1inch)`,
      )
      expect(expectedGot).not.toMatch(/[\r\n]/)
    } finally {
      errSpy.mockRestore()
    }
  })
})
