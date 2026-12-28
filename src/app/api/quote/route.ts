import { NextResponse, type NextRequest } from 'next/server'
import { bodySizeGuard, readJsonObject } from '@/lib/body-limit'
import { fetchMetaQuote, diagnoseQuoteSources, type NormalizedQuote } from '@/lib/api'
import { isValidAddress } from '@/lib/validation'
import { SequencerDownError, sequencerDownMessage } from '@/lib/chains/sequencer-check'
import { errorDetailForLog } from '@/lib/sanitize-error'
import { publicQuoteError, QUOTE_FAILED } from '@/lib/quote-errors'
import { checkRateLimitWithin, QUOTE_RATE_LIMIT, QUOTE_SPLIT_RATE_LIMIT } from '@/lib/kv-rate-limiter'
import { splitSubAmounts, type SplitBatch } from '@/lib/split-routing-types'
import { isSystemHalted } from '@/lib/circuit-breaker'
import { configuredSecret, verifyBearerToken } from '@/lib/auth'
import { DEFAULT_CHAIN_ID, getChainStatus } from '@/lib/chains'
import { withTimeout } from '@/lib/adapters/shared'
import { clientIpKey } from '@/lib/client-ip-key'
import { getMetaQuoteCached } from '@/lib/meta-quote-cache'
import { leaveOutOpenSources } from '@/lib/open-breaker'

/**
 * [SPRINT-9X X2] Give the quote function the SAME 60s ceiling as /api/swap (9J/J2). Previously this
 * route exported NO maxDuration → it ran under the low Vercel plan default (10–15s). The parallel
 * source fan-out is bounded to QUOTE_TIMEOUT_MS (10s, slow sources are excluded — see fetchMetaQuote),
 * but with three pre-fan-out Upstash KV awaits the op could brush past that default ceiling, so the
 * PLATFORM killed the function and returned an HTML 504 — which the browser's res.json() can't parse
 * ("Unexpected token '<', \"<!DOCTYPE\"..."). 60s leaves the bounded ~10–13s op huge headroom so the
 * function always completes and returns JSON.
 */
export const maxDuration = 60

/**
 * [SPRINT-9X X2] Bound the halt check (a hung Upstash connection added unbounded wall-clock before any source
 * was contacted). It fails OPEN on timeout and on a KV error (quotes are read-only price info) — the halt flag is
 * the only gate left on this constant; the rate limit has its own 1 s deadline (checkRateLimitWithin) and degrades
 * to the in-memory half-rate limiter, and the quote cache has its own shorter bound (meta-quote-cache.ts). The
 * three waits are sequential, so their sum is the route's worst case with Redis hung: 3 + 1 + 0.5 s.
 */
const KV_GATE_TIMEOUT_MS = 3_000

/**
 * Fail OPEN only when a KV gate TIMED OUT (a hung Upstash connection). A REAL thrown error is
 * re-thrown so the GET/POST try/catch still converts it to a JSON 500 — preserving the
 * INC-2026-05-31-001 "never escapes to HTML" contract (which the route integration tests pin).
 */
function onKvTimeout<T>(fallback: T) {
  return (e: unknown): T => {
    if (e instanceof Error && e.message === 'Timeout') return fallback
    throw e
  }
}

/**
 * [fix/zerox-quote-hygiene T2] The shared KV cache + single-flight dampener
 * that used to live entirely in this file (feat/quote-before-wallet) now
 * lives in @/lib/meta-quote-cache, so POST (below) and GET /api/v1/quote can
 * collapse onto the SAME cache instead of each running an independent
 * fan-out. Behaviour here (TTL, cache headers) is byte-identical — see that
 * module's doc comment for the full design rationale.
 */

/**
 * [fix/stale-quote-pair-flip] Echo what the quote answers (additive fields). The client
 * keys a stored quote by THIS identity — never by what it believes it asked — so a
 * response can't be mistaken for another pair's. Built per response over a COPY: the
 * shared-cache result is never mutated and its keys/TTL are untouched.
 */
function withQuoteEcho<T extends object>(
  result: T,
  q: { src: string; dst: string; amount: string | number; srcDecimals: number | string; dstDecimals: number | string; chainId: number | undefined },
) {
  return {
    ...result,
    tokenIn: q.src,
    tokenOut: q.dst,
    chainId: q.chainId ?? DEFAULT_CHAIN_ID,
    decimalsIn: Number(q.srcDecimals),
    decimalsOut: Number(q.dstDecimals),
    amountIn: String(q.amount),
  }
}

/** The sub-amounts of a base-unit amount; a malformed amount has none (the quote itself then fails as it always did). */
function splitSubAmountsOf(amount: string): string[] {
  return /^\d+$/.test(amount) ? splitSubAmounts(BigInt(amount)) : []
}

/**
 * [fix/quote-rate-limit-normal-use] One fan-out per sub-amount, each exactly what a plain request for that amount ran:
 * the same shared cache, no source exclusions (the split analysis never sent any). A sub-amount that fails answers an
 * empty list, as the failed request did for the hook — it never fails the request.
 */
async function quoteSubAmounts(
  subAmounts: string[],
  q: { src: string; dst: string; srcDecimals: number; dstDecimals: number; chainId: number | undefined },
): Promise<SplitBatch> {
  const { src, dst, srcDecimals, dstDecimals, chainId } = q
  const entries = await Promise.all(
    subAmounts.map(async (amount): Promise<[string, NormalizedQuote[]]> => {
      try {
        const { result } = await getMetaQuoteCached(
          { src, dst, amount, srcDecimals, dstDecimals, chainId },
          () => fetchMetaQuote(src, dst, amount, srcDecimals, dstDecimals, undefined, chainId),
        )
        return [amount, (await leaveOutOpenSources(result, chainId)).all]
      } catch {
        return [amount, []]
      }
    }),
  )
  return { status: 'ok', quotes: Object.fromEntries(entries) }
}

/**
 * Shared 503 response for when the circuit breaker has halted routing.
 * Returns Retry-After: 300 (5 min) so clients back off without hammering.
 */
function haltResponse(): NextResponse {
  return NextResponse.json(
    { error: 'System temporarily paused for safety. Please try again later.', halted: true },
    {
      status: 503,
      headers: { 'Retry-After': '300' },
    },
  )
}

/**
 * [INC-2026-05-31-001] Last-resort error envelope. ANY uncaught throw in a
 * handler — the halt check, rate-limit (Upstash), request parsing, or the
 * debug branch, all of which run OUTSIDE the inner fetchMetaQuote try/catch —
 * is converted to a JSON 500. /api/quote must NEVER return an HTML 502 again
 * (the browser can't JSON-parse it → "Unexpected token '<'").
 * [goal 143 §2 / A85 SEC-7] The answer is a fixed text; the throw's detail goes to the server log (logQuoteError).
 */
function jsonServerError(): NextResponse {
  return NextResponse.json({ error: QUOTE_FAILED }, { status: 500 })
}

/** [goal 143 §2] A quote failure's detail, for the server log only (redacted, one line). */
function logQuoteError(where: string, err: unknown): void {
  console.error(`[quote] ${where}:`, errorDetailForLog(err))
}

/**
 * Server-side proxy for meta-quote requests.
 *
 * Running quotes server-side avoids browser CORS restrictions that
 * block direct calls to 1inch, Odos, 0x, Balancer and other DEX APIs.
 * KyberSwap and ParaSwap happen to allow browser CORS, but most do not.
 *
 * [INC-2026-05-31-001] GET/POST are thin wrappers that catch EVERYTHING so a
 * throw can never escape the handler; the real logic lives in the *Handler fns.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    return await handleQuoteGet(req)
  } catch (err) {
    logQuoteError('GET unhandled', err)
    return jsonServerError()
  }
}

async function handleQuoteGet(req: NextRequest): Promise<NextResponse> {
  // [H-03] Circuit breaker halt — short-circuit before rate limiting
  if (await withTimeout(isSystemHalted(), KV_GATE_TIMEOUT_MS).catch(onKvTimeout(false))) return haltResponse()

  // [CHORE-API-HARDENING-2 / P3a] Trusted IP — the left-most x-forwarded-for
  // token is attacker-controlled on Vercel and defeats this limit; see trusted-ip.ts.
  const ip = clientIpKey(req)
  // [fix/quote-limiter-music-toggle A76b S-8] Bounded wait, then the in-memory limiter at half rate — a hung KV
  // degrades the limit, it no longer lifts it (this used to fail OPEN on timeout). Same as /api/rpc + the CoW proxy.
  const rateCheck = await checkRateLimitWithin(`quote:${ip}`, QUOTE_RATE_LIMIT.limit, QUOTE_RATE_LIMIT.windowMs)
  if (!rateCheck.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Try again in a minute.' },
      {
        status: 429,
        headers: {
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(rateCheck.resetAt),
        },
      },
    )
  }
  const { searchParams } = req.nextUrl
  const src = searchParams.get('src')
  const dst = searchParams.get('dst')
  const amount = searchParams.get('amount')
  const srcDecimals = Number(searchParams.get('srcDecimals') ?? '18')
  const dstDecimals = Number(searchParams.get('dstDecimals') ?? '18')
  const excludeParam = searchParams.get('exclude') // comma-separated source names to exclude
  // [P219 review] Optional target chain. Absent → fetchMetaQuote defaults to
  // mainnet, so existing (chainId-less) callers are unaffected.
  const chainIdParam = searchParams.get('chainId')

  if (!src || !dst || !amount) {
    return NextResponse.json(
      { error: 'Missing required params: src, dst, amount' },
      { status: 400 },
    )
  }

  // Q8: Validate address format
  if (!isValidAddress(src) || !isValidAddress(dst)) {
    return NextResponse.json({ error: 'Invalid token address format' }, { status: 400 })
  }

  // [SPRINT-9G G4] Quote stays multi-chain-OPEN (price info only — no executable
  // calldata or fee routing), so coming-soon chains may still be browsed. Reject
  // only a genuinely UNSUPPORTED chain so we never quote nonexistent-chain
  // liquidity. Absent chainId → mainnet default → unaffected.
  if (chainIdParam != null && getChainStatus(Number(chainIdParam)) === 'unsupported') {
    return NextResponse.json(
      { error: `Chain ${chainIdParam} is not supported`, code: 'CHAIN_UNSUPPORTED' },
      { status: 400 },
    )
  }

  // [diag] Admin-gated read-only per-source diagnostic. When `debug=sources` is
  // ABSENT the normal quote path below runs byte-identically — this branch is the
  // only behavioural change. Gated behind DEBUG_QUOTE_TOKEN (verifyBearerToken
  // fails closed when the env var is unset). Never alters quote/swap behaviour.
  if (searchParams.get('debug') === 'sources') {
    // [goal 143 §4] Unset or weak DEBUG_QUOTE_TOKEN: refused, logged once by NAME (configuredSecret).
    if (!verifyBearerToken(req.headers.get('authorization'), configuredSecret('DEBUG_QUOTE_TOKEN'))) {
      return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
    }
    const diagChainId = chainIdParam ? Number(chainIdParam) : DEFAULT_CHAIN_ID
    const diag = await diagnoseQuoteSources(src, dst, amount, srcDecimals, dstDecimals, diagChainId)
    // Time the REAL fetchMetaQuote on the same chain so a pipeline-level
    // failure/timeout is distinguishable from the per-source results above.
    const pipelineStart = Date.now()
    let pipeline: {
      totalMs: number
      status: 'ok' | 'error'
      quoteCount?: number
      bestSource?: string
      error?: string
    }
    try {
      const r = await fetchMetaQuote(src, dst, amount, srcDecimals, dstDecimals, undefined, diagChainId)
      pipeline = { totalMs: Date.now() - pipelineStart, status: 'ok', quoteCount: r.all.length, bestSource: r.best.source }
    } catch (e) {
      // [goal 143 §2, owner 2026-12-08 "HTTP fixed"] The case, never the text: the detail is in the server log.
      logQuoteError('debug pipeline', e)
      pipeline = {
        totalMs: Date.now() - pipelineStart,
        status: 'error',
        error: publicQuoteError(e),
      }
    }
    return NextResponse.json({ ...diag, pipeline }, { headers: { 'Cache-Control': 'no-store, max-age=0' } })
  }

  try {
    const excludeSources = excludeParam ? excludeParam.split(',').map(s => s.trim()) : undefined
    const chainId = chainIdParam ? Number(chainIdParam) : undefined

    // [T2] Shared KV cache + single-flight dampener — see meta-quote-cache.ts.
    // [fix/quote-split-followups, A108 S-1] Started FIRST: the screen's own quote never waits for the split charge.
    const quoted = getMetaQuoteCached(
      { src, dst, amount, srcDecimals, dstDecimals, excludeSources, chainId },
      () => fetchMetaQuote(src, dst, amount, srcDecimals, dstDecimals, excludeSources, chainId),
    )
    // The Promise.all below handles a failure. This only keeps one that lands during the charge from counting as unhandled.
    quoted.catch(() => {})

    // [fix/quote-rate-limit-normal-use] `split=1`: also price the split analysis' sub-amounts, in this one request.
    // They passed the same gates above, and each is charged (1 unit on quote-split:) BEFORE any sub-amount fans out.
    const subAmounts = searchParams.get('split') === '1' ? splitSubAmountsOf(amount) : null
    const splitCharge = subAmounts && subAmounts.length > 0
      ? await checkRateLimitWithin(`quote-split:${ip}`, QUOTE_SPLIT_RATE_LIMIT.limit, QUOTE_SPLIT_RATE_LIMIT.windowMs, subAmounts.length)
      : null

    const [{ result, cacheHeader }, split] = await Promise.all([
      quoted,
      !subAmounts
        ? undefined
        : splitCharge && !splitCharge.allowed
          ? ({ status: 'deferred', retryAfterMs: Math.max(1_000, splitCharge.resetAt - Date.now()) } satisfies SplitBatch)
          : quoteSubAmounts(subAmounts, { src, dst, srcDecimals, dstDecimals, chainId }),
    ])

    // Serialize BigInt-safe (toAmount is already a string in NormalizedQuote)
    const body = withQuoteEcho(await leaveOutOpenSources(result, chainId), { src, dst, amount, srcDecimals, dstDecimals, chainId })
    return NextResponse.json(split ? { ...body, split } : body, {
      headers: {
        'Cache-Control': 'no-store, max-age=0',
        'X-Quote-Cache': cacheHeader,
        'X-RateLimit-Remaining': String(rateCheck.remaining),
        'X-RateLimit-Reset': String(rateCheck.resetAt),
      },
    })
  } catch (err) {
    if (err instanceof SequencerDownError) return sequencerDownResponse(err.chainId)
    console.warn('[quote] GET no quote:', errorDetailForLog(err))
    return NextResponse.json({ error: publicQuoteError(err) }, { status: 502 })
  }
}

/*
 * [goal 143 §2 / A85 SEC-7] A failed quote answers a fixed text per case (lib/quote-errors.ts), never the error's own
 * text, which goes to the server log. "No valid quotes." still starts every no-quote 502: the order panel's route
 * check reads that text (lib/order-engine/check-route.ts).
 */

/** [E-2] L2 sequencer down/recovering: a calm, typed 503 the client can surface as "quotes paused". */
function sequencerDownResponse(chainId: number): NextResponse {
  return NextResponse.json(
    { error: sequencerDownMessage(chainId), sequencerDown: true },
    { status: 503, headers: { 'Retry-After': '60' } },
  )
}

// Also support POST for larger payloads (future-proofing)
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    // [AUDIT-W6 / W6-L-01] Oversized body -> 413 before any other work.
    const tooLarge = bodySizeGuard(req)
    if (tooLarge) return tooLarge
    return await handleQuotePost(req)
  } catch (err) {
    logQuoteError('POST unhandled', err)
    return jsonServerError()
  }
}

async function handleQuotePost(req: NextRequest): Promise<NextResponse> {
  // [H-03] Circuit breaker halt — short-circuit before rate limiting
  if (await withTimeout(isSystemHalted(), KV_GATE_TIMEOUT_MS).catch(onKvTimeout(false))) return haltResponse()

  const postIp = clientIpKey(req)
  const postRateCheck = await checkRateLimitWithin(`quote:${postIp}`, QUOTE_RATE_LIMIT.limit, QUOTE_RATE_LIMIT.windowMs)
  if (!postRateCheck.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded.' },
      {
        status: 429,
        headers: {
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(postRateCheck.resetAt),
        },
      },
    )
  }
  // [goal 143 §1 / A110 P-3] Not JSON or not an object: 400; past the cap: 413 (SEC-8). Both used to end in the catch
  // below as a 502 carrying the parser's text.
  const read = await readJsonObject(req)
  if (!read.ok) return read.response
  try {
    const body = read.body
    const { src, dst, amount, srcDecimals = 18, dstDecimals = 18, chainId: chainIdRaw } = body
    // [E2-AUDIT L] Coerce ONCE at the boundary (mirrors GET): a STRING chainId
    // from the JSON body ("1"/"8453") would defeat fetchMetaQuote's strict
    // mainnet short-circuit ("1" !== 1) and leak a string into the adapters.
    const chainId = chainIdRaw != null && chainIdRaw !== '' ? Number(chainIdRaw) : undefined
    if (chainIdRaw != null && chainIdRaw !== '' && !Number.isInteger(chainId)) {
      return NextResponse.json({ error: `Invalid chainId: ${String(chainIdRaw)}` }, { status: 400 })
    }

    if (!src || !dst || !amount) {
      return NextResponse.json(
        { error: 'Missing required fields: src, dst, amount' },
        { status: 400 },
      )
    }

    // API-HIGH-05: Validate addresses in POST (was missing)
    if (!isValidAddress(src) || !isValidAddress(dst)) {
      return NextResponse.json({ error: 'Invalid token address format' }, { status: 400 })
    }

    // [SPRINT-9G G4] Reject an unsupported chain (parity with GET); supported
    // coming-soon chains stay open for browsing.
    if (chainId != null && getChainStatus(Number(chainId)) === 'unsupported') {
      return NextResponse.json(
        { error: `Chain ${chainId} is not supported`, code: 'CHAIN_UNSUPPORTED' },
        { status: 400 },
      )
    }

    // [T2] POST previously called fetchMetaQuote directly — bypassing the shared KV
    // cache/dampener GET already had (only fetchMetaQuote's own internal 3s in-memory
    // cache applied). Wired through the same shared cache as GET so identical POST +
    // GET requests for the same pair collapse onto one upstream fetch.
    const { result, cacheHeader } = await getMetaQuoteCached(
      { src, dst, amount, srcDecimals, dstDecimals, chainId },
      () => fetchMetaQuote(src, dst, amount, srcDecimals, dstDecimals, undefined, chainId),
    )

    return NextResponse.json(withQuoteEcho(await leaveOutOpenSources(result, chainId), { src, dst, amount, srcDecimals, dstDecimals, chainId }), {
      headers: {
        'Cache-Control': 'no-store, max-age=0',
        'X-Quote-Cache': cacheHeader,
        'X-RateLimit-Remaining': String(postRateCheck.remaining),
        'X-RateLimit-Reset': String(postRateCheck.resetAt),
      },
    })
  } catch (err) {
    // [SEC-8] The 413 for a read past the cap is answered above, by readJsonObject: the body is read before this try.
    // [E-2] / [goal 143 §2] the same answers as GET: the sequencer 503, else a fixed text per case.
    if (err instanceof SequencerDownError) return sequencerDownResponse(err.chainId)
    console.warn('[quote] POST no quote:', errorDetailForLog(err))
    return NextResponse.json({ error: publicQuoteError(err) }, { status: 502 })
  }
}
