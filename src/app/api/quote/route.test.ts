// @vitest-environment node
/**
 * [diag] GET /api/quote — debug=sources per-source diagnostic branch.
 *
 * Verifies (1) the normal (no-debug) response is unchanged, (2) the debug
 * branch is admin-gated via DEBUG_QUOTE_TOKEN, and (3) when authorised it
 * returns the per-source diagnostics plus a pipeline-timing block. The
 * adapter-level diagnostic logic is covered in src/lib/api.diagnose.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

// ── Mocks (hoisted) ──────────────────────────────────────────
const fetchMetaQuoteMock = vi.fn()
const diagnoseQuoteSourcesMock = vi.fn()
vi.mock('@/lib/api', () => ({
  fetchMetaQuote: (...a: unknown[]) => fetchMetaQuoteMock(...a),
  diagnoseQuoteSources: (...a: unknown[]) => diagnoseQuoteSourcesMock(...a),
}))

vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimitWithin: vi.fn().mockResolvedValue({ allowed: true, remaining: 99, resetAt: 1_000 }),
  QUOTE_RATE_LIMIT: { limit: 120, windowMs: 60_000 },
}))

vi.mock('@/lib/circuit-breaker', () => ({
  isSystemHalted: vi.fn().mockResolvedValue(false),
}))

// [feat/quote-before-wallet] In-memory fake standing in for Upstash — real
// get/set/TTL semantics (good enough for these tests) without hitting a
// real KV instance. Reset per-test in beforeEach below. `kvShouldFail` lets a
// test simulate Upstash being completely down (used by the dampener tests)
// without fighting mockRejectedValue-vs-clearAllMocks persistence semantics.
const fakeKvStore = new Map<string, unknown>()
let kvShouldFail = false
vi.mock('@/lib/kv', () => ({
  kv: {
    get: vi.fn((key: string) => kvShouldFail ? Promise.reject(new Error('Upstash unreachable')) : Promise.resolve(fakeKvStore.get(key) ?? null)),
    set: vi.fn((key: string, value: unknown) => {
      if (kvShouldFail) return Promise.reject(new Error('Upstash unreachable'))
      fakeKvStore.set(key, value)
      return Promise.resolve('OK')
    }),
  },
}))

const DEBUG_TOKEN = 'debug-quote-token-xyz-padded-to-32-characters'
// A valid checksummed-looking address so the real isValidAddress passes.
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const WETH = '0xC02aaA39b223FE8D0A6e5c4F27eAD9083C756Cc2'

const META_RESULT = {
  best: { source: 'uniswapv3', toAmount: '123', estimatedGas: 0, gasUsd: 0, routes: [] },
  all: [{ source: 'uniswapv3', toAmount: '123', estimatedGas: 0, gasUsd: 0, routes: [] }],
  fetchedAt: 42,
}

const DIAG_RESULT = {
  chainId: 8453,
  sources: [
    { source: 'uniswapv3', status: 'ok', toAmount: '123', latencyMs: 5 },
    { source: '1inch', status: 'error', error: '1inch 401: bad key', latencyMs: 3 },
  ],
  env: {
    ONEINCH_API_KEY: false,
    ZEROX_API_KEY: false,
    ODOS_API_KEY: false,
    NEXT_PUBLIC_BASE_RPC_URL: false,
    rpcPrimaryConfigured: false,
    rpcReachable: null,
  },
}

function url(params: Record<string, string>): string {
  const qs = new URLSearchParams(params).toString()
  return `http://localhost/api/quote?${qs}`
}

async function callGET(params: Record<string, string>, headers: Record<string, string> = {}) {
  process.env.DEBUG_QUOTE_TOKEN = DEBUG_TOKEN
  const { GET } = await import('./route')
  const req = new NextRequest(url(params), { headers })
  return GET(req)
}

describe('GET /api/quote — debug=sources', () => {
  let originalToken: string | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    fakeKvStore.clear()
    kvShouldFail = false
    originalToken = process.env.DEBUG_QUOTE_TOKEN
    fetchMetaQuoteMock.mockResolvedValue(META_RESULT)
    diagnoseQuoteSourcesMock.mockResolvedValue(DIAG_RESULT)
  })

  afterEach(() => {
    if (originalToken !== undefined) process.env.DEBUG_QUOTE_TOKEN = originalToken
    else delete process.env.DEBUG_QUOTE_TOKEN
  })

  it('default request (no debug param) is unchanged — returns the meta-quote, never touches the diagnostic', async () => {
    const res = await callGET({ src: USDC, dst: WETH, amount: '1000000', chainId: '8453' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject(META_RESULT)
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)
    expect(diagnoseQuoteSourcesMock).not.toHaveBeenCalled()
  })

  // [fix/stale-quote-pair-flip] Response shape. BEFORE: exactly META_RESULT's keys
  // (best, all, fetchedAt, + optional quorum fields) — no pair, decimals, amount or chain.
  // AFTER: the same keys PLUS six additive echo fields, pinned exactly here.
  it('[fix/stale-quote-pair-flip] echoes tokenIn/tokenOut/chainId/decimalsIn/decimalsOut/amountIn (shape pinned, original keys untouched)', async () => {
    const res = await callGET({ src: USDC, dst: WETH, amount: '1000000', srcDecimals: '6', dstDecimals: '18', chainId: '8453' })
    const body = await res.json()
    expect(Object.keys(body).sort()).toEqual(
      ['all', 'amountIn', 'best', 'chainId', 'decimalsIn', 'decimalsOut', 'fetchedAt', 'tokenIn', 'tokenOut'],
    )
    expect(body).toEqual({
      ...META_RESULT,
      tokenIn: USDC,
      tokenOut: WETH,
      chainId: 8453,
      decimalsIn: 6,
      decimalsOut: 18,
      amountIn: '1000000',
    })
  })

  it('[fix/stale-quote-pair-flip] chainId defaults to mainnet (1) when the request carries none, and the echo is per-response (cached result not mutated)', async () => {
    const a = await callGET({ src: USDC, dst: WETH, amount: '1000000', srcDecimals: '6', dstDecimals: '18' })
    expect((await a.json()).chainId).toBe(1)
    // Same cache key (no chainId), different caller-visible echo source: the shared object must stay clean.
    expect(Object.keys(META_RESULT)).toEqual(['best', 'all', 'fetchedAt'])
  })

  it('debug=sources WITHOUT auth → 401 and the diagnostic never runs', async () => {
    const res = await callGET({ src: USDC, dst: WETH, amount: '1000000', chainId: '8453', debug: 'sources' })
    expect(res.status).toBe(401)
    expect(diagnoseQuoteSourcesMock).not.toHaveBeenCalled()
  })

  it('debug=sources with the WRONG token → 401', async () => {
    const res = await callGET(
      { src: USDC, dst: WETH, amount: '1000000', chainId: '8453', debug: 'sources' },
      { Authorization: 'Bearer not-the-token' },
    )
    expect(res.status).toBe(401)
    expect(diagnoseQuoteSourcesMock).not.toHaveBeenCalled()
  })

  it('debug=sources with the correct Bearer → per-source diagnostics + pipeline timing', async () => {
    const res = await callGET(
      { src: USDC, dst: WETH, amount: '1000000', chainId: '8453', debug: 'sources' },
      { Authorization: `Bearer ${DEBUG_TOKEN}` },
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    // diagnostic ran with the requested chainId threaded through (decimals default to 18)
    expect(diagnoseQuoteSourcesMock).toHaveBeenCalledWith(USDC, WETH, '1000000', 18, 18, 8453)
    expect(body.sources).toEqual(DIAG_RESULT.sources)
    expect(body.env).toEqual(DIAG_RESULT.env)
    // pipeline block times the real fetchMetaQuote on the same chain
    expect(body.pipeline.status).toBe('ok')
    expect(typeof body.pipeline.totalMs).toBe('number')
    expect(body.pipeline.bestSource).toBe('uniswapv3')
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)
  })

  it('debug pipeline reports an error when fetchMetaQuote throws (so a pipeline-level failure is visible)', async () => {
    fetchMetaQuoteMock.mockRejectedValueOnce(new Error('No valid quotes. All sources timed out.'))
    const res = await callGET(
      { src: USDC, dst: WETH, amount: '1000000', chainId: '8453', debug: 'sources' },
      { Authorization: `Bearer ${DEBUG_TOKEN}` },
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.pipeline.status).toBe('error')
    expect(body.pipeline.error).toContain('No valid quotes')
    // diagnostics still returned alongside the failed pipeline
    expect(body.sources).toEqual(DIAG_RESULT.sources)
  })

  // [SPRINT-9G G4] Quote stays multi-chain-OPEN for supported chains (incl.
  // coming-soon, for browsing) but rejects a genuinely unsupported chain. Uses
  // the REAL getChainStatus (no mock) — chainId 8453 is supported and unaffected.
  it('rejects an unsupported chainId with 400 (and never calls fetchMetaQuote)', async () => {
    const res = await callGET({ src: USDC, dst: WETH, amount: '1000000', chainId: '999999' })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.code).toBe('CHAIN_UNSUPPORTED')
    expect(fetchMetaQuoteMock).not.toHaveBeenCalled()
  })
})

describe('[SPRINT-9X X2] quote function ceiling', () => {
  it('exports maxDuration = 60 (parity with /api/swap) so the platform never kills it → HTML 504', async () => {
    const mod = await import('./route')
    expect(mod.maxDuration).toBe(60)
  })
})

// ── [E-2] sequencer-down mapping ─────────────────────────────────────────────

describe('/api/quote — L2 sequencer gate mapping [E-2]', () => {
  it('maps SequencerDownError to a calm 503 JSON with sequencerDown: true', async () => {
    // The harness vi.resetModules()-then-dynamically-imports the route, so the
    // error must come from the SAME (fresh) module registry for instanceof to hold.
    const { SequencerDownError } = await import('@/lib/chains/sequencer-check')
    fetchMetaQuoteMock.mockRejectedValueOnce(new SequencerDownError(8453))
    const res = await callGET({ src: USDC, dst: WETH, amount: '1000000', chainId: '8453' })
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.sequencerDown).toBe(true)
    expect(body.error).toMatch(/^Base sequencer is down or recovering/i)
    expect(body.error).toMatch(/quotes are paused/i)
    expect(res.headers.get('Retry-After')).toBe('60')
  })
})

// ── [E2-AUDIT] POST handler: chainId coercion + sequencer mapping ────────────

describe('POST /api/quote — chainId coercion + sequencer mapping [E2-AUDIT]', () => {
  // [T2] POST now shares the KV cache with GET (meta-quote-cache.ts) — reset
  // module state + the fake KV store per test so one test's cached result
  // (or a queued mock rejection left unconsumed by a cache hit) can't leak
  // into the next test in this describe, which previously couldn't happen
  // because POST had no caching at all.
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    fakeKvStore.clear()
    kvShouldFail = false
    fetchMetaQuoteMock.mockResolvedValue(META_RESULT)
  })

  async function callPOST(body: Record<string, unknown>) {
    const { POST } = await import('./route')
    const req = new NextRequest('http://localhost/api/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return POST(req)
  }

  it('coerces a STRING chainId from the JSON body to a number before fetchMetaQuote', async () => {
    fetchMetaQuoteMock.mockResolvedValueOnce(META_RESULT)
    const res = await callPOST({ src: USDC, dst: WETH, amount: '1000000', chainId: '8453' })
    expect(res.status).toBe(200)
    // 7th arg (chainId) must be the NUMBER 8453 — a raw string would defeat the
    // strict mainnet short-circuit in fetchMetaQuote ("1" !== 1) and leak a
    // string chainId into every adapter.
    const args = fetchMetaQuoteMock.mock.calls.at(-1)!
    expect(args[6]).toBe(8453)
  })

  it('maps SequencerDownError to the same calm 503 JSON as GET', async () => {
    const { SequencerDownError } = await import('@/lib/chains/sequencer-check')
    fetchMetaQuoteMock.mockRejectedValueOnce(new SequencerDownError(8453))
    const res = await callPOST({ src: USDC, dst: WETH, amount: '1000000', chainId: 8453 })
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.sequencerDown).toBe(true)
    expect(body.error).toMatch(/^Base sequencer is down or recovering/i)
    expect(res.headers.get('Retry-After')).toBe('60')
  })
})

// ── [feat/quote-before-wallet] Shared server-side quote cache ───────────────

describe('GET /api/quote — shared cache [feat/quote-before-wallet acceptance 5]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    fakeKvStore.clear()
    kvShouldFail = false
    fetchMetaQuoteMock.mockResolvedValue(META_RESULT)
  })

  it('N identical requests within the TTL produce exactly 1 upstream fetchMetaQuote call', async () => {
    const params = { src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' }
    for (let i = 0; i < 5; i++) {
      const res = await callGET(params)
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject(META_RESULT)
    }
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)
  })

  it('marks the first request a cache miss and subsequent identical requests a cache hit', async () => {
    const params = { src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' }
    const first = await callGET(params)
    expect(first.headers.get('X-Quote-Cache')).toBe('miss')
    const second = await callGET(params)
    expect(second.headers.get('X-Quote-Cache')).toBe('hit')
  })

  it('a different amount is a separate cache key — still fetches live', async () => {
    await callGET({ src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' })
    await callGET({ src: USDC, dst: WETH, amount: '1000000000000000000', chainId: '1' })
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(2)
  })

  it('a KV read failure fails OPEN — still returns a live quote, never a broken response', async () => {
    const { kv } = await import('@/lib/kv')
    vi.mocked(kv.get).mockRejectedValueOnce(new Error('upstash unreachable'))
    const res = await callGET({ src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject(META_RESULT)
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)
  })
})

// [fix/zerox-quote-hygiene T2] POST previously bypassed this cache entirely
// (it called fetchMetaQuote directly) — now it shares the exact same KV
// cache as GET via meta-quote-cache.ts.
describe('POST /api/quote — shared cache [T2]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    fakeKvStore.clear()
    kvShouldFail = false
    fetchMetaQuoteMock.mockResolvedValue(META_RESULT)
  })

  async function callPOST(body: Record<string, unknown>) {
    const { POST } = await import('./route')
    const req = new NextRequest('http://localhost/api/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return POST(req)
  }

  it('[fix/stale-quote-pair-flip] POST echoes the same six identity fields (numeric strings coerced, chainId defaults to 1)', async () => {
    const res = await callPOST({ src: USDC, dst: WETH, amount: 1000000, srcDecimals: '6', dstDecimals: 18 })
    expect(await res.json()).toEqual({
      ...META_RESULT,
      tokenIn: USDC,
      tokenOut: WETH,
      chainId: 1,
      decimalsIn: 6,
      decimalsOut: 18,
      amountIn: '1000000',
    })
  })

  it('N identical POST requests within the TTL produce exactly 1 upstream fetchMetaQuote call', async () => {
    const params = { src: USDC, dst: WETH, amount: '500000000000000000', chainId: 1 }
    for (let i = 0; i < 5; i++) {
      const res = await callPOST(params)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Quote-Cache')).toBe(i === 0 ? 'miss' : 'hit')
    }
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)
  })

  it('a GET and a POST for the identical pair share ONE cache entry — the POST warms it, the GET hits', async () => {
    const { GET } = await import('./route')
    const params = { src: USDC, dst: WETH, amount: '500000000000000000', chainId: 1 }
    const postRes = await callPOST(params)
    expect(postRes.headers.get('X-Quote-Cache')).toBe('miss')

    const getReq = new NextRequest(url({ src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' }))
    const getRes = await GET(getReq)
    expect(getRes.headers.get('X-Quote-Cache')).toBe('hit')
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)
  })
})

// ── [feat/quote-before-wallet] Process-local dampener (Upstash-independent) ─
//
// COST DAMPENING, never a security cap or a rate limit — see the block comment
// above getOrFetchDampened in route.ts. These tests pin exactly the three
// numbered acceptance criteria from the follow-up goal: fewer-than-N upstream
// calls when Upstash is fully down (1), zero change to the KV hit path when
// Upstash is healthy (2), and a staleness bound strictly inside the KV TTL (3).

describe('GET /api/quote — process-local dampener [acceptance 1–3]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    fakeKvStore.clear()
    kvShouldFail = false
    fetchMetaQuoteMock.mockResolvedValue(META_RESULT)
  })

  it('[acceptance 1] with kv.get AND kv.set both throwing, N concurrent identical requests produce FEWER than N upstream calls', async () => {
    kvShouldFail = true
    let resolveFetch!: (v: unknown) => void
    fetchMetaQuoteMock.mockImplementation(() => new Promise((resolve) => { resolveFetch = resolve }))

    const params = { src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' }
    const N = 5
    const inFlight = Array.from({ length: N }, () => callGET(params))
    // Let every concurrent request run up to (and start) its upstream fetch before any resolves.
    await new Promise((r) => setTimeout(r, 20))
    resolveFetch(META_RESULT)
    const responses = await Promise.all(inFlight)

    for (const res of responses) {
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject(META_RESULT)
    }
    // The whole point: fewer than N (in fact exactly 1) upstream calls despite Upstash being
    // fully down for both reads AND writes on every one of the N requests.
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)
    expect(fetchMetaQuoteMock.mock.calls.length).toBeLessThan(N)
  })

  it('[regression] a genuinely DIFFERENT query, concurrent with the first, still gets its own upstream call (coalescing is keyed, not global)', async () => {
    // Sanity check on test 1's premise: coalescing must key on the request signature, not
    // collapse everything indiscriminately. Two distinct amounts fired concurrently must each
    // still reach fetchMetaQuote once — proving the single call in test 1 comes from the SAME
    // key overlapping, not from some global one-fetch-at-a-time serialization.
    kvShouldFail = true
    fetchMetaQuoteMock.mockResolvedValue(META_RESULT)
    const paramsA = { src: USDC, dst: WETH, amount: '111000000000000000', chainId: '1' }
    const paramsB = { src: USDC, dst: WETH, amount: '222000000000000000', chainId: '1' }
    await Promise.all([callGET(paramsA), callGET(paramsB)])
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(2)
  })

  it('[acceptance 2] with Upstash healthy, a KV hit is served unchanged — the dampener never runs', async () => {
    const params = { src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' }
    const first = await callGET(params)
    expect(first.headers.get('X-Quote-Cache')).toBe('miss')
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)

    // Second request: KV already holds the value (kvShouldFail is false — Upstash is healthy).
    // This must be a plain KV 'hit', not a dampener path, and must add zero upstream calls —
    // exactly today's (pre-dampener) behavior.
    const second = await callGET(params)
    expect(second.headers.get('X-Quote-Cache')).toBe('hit')
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)
  })

  it('[acceptance 3] the dampener\'s own TTL is strictly shorter than the KV cache TTL, so it never outlives what KV would already allow', async () => {
    vi.useFakeTimers()
    try {
      kvShouldFail = true
      const params = { src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' }

      const r1 = await callGET(params)
      expect(r1.headers.get('X-Quote-Cache')).toBe('miss')
      expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)

      // 3s later — inside the dampener's own (5s) local-cache TTL: still served locally, no
      // new upstream call, and NOT reported as a plain KV hit (Upstash is still down).
      await vi.advanceTimersByTimeAsync(3_000)
      const r2 = await callGET(params)
      expect(r2.headers.get('X-Quote-Cache')).toBe('miss-dampened-local-cache')
      expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)

      // 3s more (6s total) — past the dampener's 5s TTL but still under the KV cache's 12s TTL.
      // The dampener refuses to serve anything that old on its own and refetches — proving its
      // bound sits strictly inside the KV TTL window rather than reaching or exceeding it.
      await vi.advanceTimersByTimeAsync(3_000)
      const r3 = await callGET(params)
      expect(r3.headers.get('X-Quote-Cache')).toBe('miss')
      expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('[bound] localQuoteDampenerCache never exceeds its max entry count — the oldest key is evicted first', async () => {
    kvShouldFail = true
    fetchMetaQuoteMock.mockResolvedValue(META_RESULT)
    const MAX = 50
    const amountFor = (i: number) => String(1_000_000_000_000_000 + i)

    // Insert MAX + 1 distinct keys sequentially — each awaited so it lands in the local cache
    // before the next request starts, guaranteeing insertion order.
    for (let i = 0; i < MAX + 1; i++) {
      await callGET({ src: USDC, dst: WETH, amount: amountFor(i), chainId: '1' })
    }
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(MAX + 1)

    // The oldest key (index 0) must have been evicted to stay within the bound — re-querying it
    // is a fresh upstream call, not a local-cache hit. Without the bound, this would be a hit.
    const evicted = await callGET({ src: USDC, dst: WETH, amount: amountFor(0), chainId: '1' })
    expect(evicted.headers.get('X-Quote-Cache')).toBe('miss')
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(MAX + 2)

    // The most recently inserted key (well within the bound) is still served locally.
    const recent = await callGET({ src: USDC, dst: WETH, amount: amountFor(MAX), chainId: '1' })
    expect(recent.headers.get('X-Quote-Cache')).toBe('miss-dampened-local-cache')
    expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(MAX + 2)
  })

  it('[expiry] an expired local-cache entry is not served and does not persist — a later request refetches and re-caches fresh', async () => {
    vi.useFakeTimers()
    try {
      kvShouldFail = true
      const params = { src: USDC, dst: WETH, amount: '500000000000000000', chainId: '1' }
      fetchMetaQuoteMock.mockResolvedValueOnce(META_RESULT)
      const r1 = await callGET(params)
      expect(r1.headers.get('X-Quote-Cache')).toBe('miss')
      expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(1)

      // Past the dampener's 5s TTL — the stale entry must not be served.
      await vi.advanceTimersByTimeAsync(6_000)
      const NEW_RESULT = { ...META_RESULT, fetchedAt: 999 }
      fetchMetaQuoteMock.mockResolvedValueOnce(NEW_RESULT)
      const r2 = await callGET(params)
      expect(r2.headers.get('X-Quote-Cache')).toBe('miss')
      expect(await r2.json()).toMatchObject(NEW_RESULT)
      expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(2)

      // Immediately after, within the new TTL: served locally with the NEW value — proving the
      // expired entry was actually removed rather than left to be silently overwritten later.
      const r3 = await callGET(params)
      expect(r3.headers.get('X-Quote-Cache')).toBe('miss-dampened-local-cache')
      expect(await r3.json()).toMatchObject(NEW_RESULT)
      expect(fetchMetaQuoteMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
