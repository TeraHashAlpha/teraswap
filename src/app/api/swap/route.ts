import { NextResponse, type NextRequest } from 'next/server'
import { fetchSwapFromSource, usesFeeCollector, ZeroXQuoteCapExceededError } from '@/lib/api'
import { AGGREGATOR_APIS, type AggregatorName } from '@/lib/constants'
import { isAdapterSourceName } from '@/lib/adapters'
import { runSwapChecks } from '@/lib/swap-checks'
import { validateCallDataRecipientAsync } from '@/lib/calldata-recipient'
import { checkRateLimit, SWAP_RATE_LIMIT } from '@/lib/kv-rate-limiter'
import { isSystemHalted } from '@/lib/circuit-breaker'
import { DEFAULT_CHAIN_ID } from '@/lib/chains/registry'
import { getChainStatus } from '@/lib/chains/activation'
import { isSequencerUp, SequencerDownError } from '@/lib/chains/sequencer-check'
import { getPublicClientForChain } from '@/lib/chains/clients'
import { sanitizeUpstreamError } from '@/lib/sanitize-error'
import { shouldWalkNow, SOURCE_UNAVAILABLE } from '@/lib/open-breaker'
import { isNoRouteError } from '@/lib/adapters/shared'
import { clientIpKey } from '@/lib/client-ip-key'
import { forLog } from '@/lib/log-sanitize'
import { bodySizeGuard, readJsonObject } from '@/lib/body-limit'

// [SPRINT-9J J2] Give the function enough headroom that a slow swap-build never
// hits the platform's default ceiling (which serves an HTML 504 the route never
// produced → client "Unexpected token '<' … not valid JSON"). The build itself
// is bounded far lower by SWAP_BUILD_TIMEOUT_MS×attempts, so we fail fast as
// clean JSON well inside this window rather than ever using it all.
export const maxDuration = 60

// [P121] Source allow-list — built from the canonical AGGREGATOR_APIS map so
// adding/removing a source in constants.ts automatically updates this guard.
// Rejects unknown sources at the entry point before any upstream fetch,
// rate-limit deduction, or Supabase write.
// [goal 176] Only the keys that also have an adapter: AGGREGATOR_APIS names two sources this route cannot serve
// ('uniswap', 'teraswap_order_engine'), which used to pass here and answer 502 "Unknown source".
const ALLOWED_SOURCES: Set<string> = new Set(Object.keys(AGGREGATOR_APIS).filter(isAdapterSourceName))

/**
 * Server-side proxy for swap calldata requests.
 *
 * Like the quote route, this avoids browser CORS restrictions
 * when fetching swap calldata from external DEX APIs.
 */

// ── [Audit] Max request body size (prevent oversized payloads)
const MAX_BODY_SIZE = 10_000 // 10KB

export async function POST(req: NextRequest) {
  // [Audit] Max body size. [goal 144 §6 / A117] bodySizeGuard, not the Content-Length header alone: a chunked body with no
  // Content-Length used to be read whole. It refuses a declared over-cap body at once (413, cheap, no body read) and caps
  // what readJsonObject below reads, so an undeclared one is a 413 at MAX_BODY_SIZE bytes too.
  const tooLarge = bodySizeGuard(req, MAX_BODY_SIZE)
  if (tooLarge) return tooLarge

  // [H-03] Circuit breaker halt — short-circuit before any other work
  if (await isSystemHalted()) {
    return NextResponse.json(
      { error: 'System temporarily paused for safety. Please try again later.', halted: true },
      {
        status: 503,
        headers: { 'Retry-After': '300' },
      },
    )
  }

  try {
    // [goal 143 §1 / A110 P-3] Not JSON or not an object: 400. Both used to reach the catch below as a 502 carrying the
    // parser's text ("Unexpected token…", "Cannot destructure property 'source' of 'body' as it is null.").
    const read = await readJsonObject(req)
    if (!read.ok) return read.response
    const body = read.body
    const {
      source,
      src,
      dst,
      amount,
      from,
      slippage = 0.5,
      srcDecimals = 18,
      dstDecimals = 18,
      quoteMeta,
      chainId,
      /** Optional output destination — when present, calldata must direct
       *  tokens here instead of `from`. Required when `from` is the
       *  FeeCollector contract but the user wallet receives tokens. */
      recipient,
      /** [feat/swap-price-tiers D3] Informed consent for a pair with no reference price on EITHER
       *  leg (DefiLlama or Chainlink): must be the boolean `true`, else the 409 below. */
      unpricedAck,
      /** [goal 199 R3] The site quoted another source it can take this swap to. Only then is a source with an open breaker
       *  answered with "walk now" instead of being asked. The keeper sends nothing and keeps today's answers. */
      hasAlternative,
    } = body

    if (!source || !src || !dst || !amount || !from) {
      return NextResponse.json(
        { error: 'Missing required fields: source, src, dst, amount, from' },
        { status: 400 },
      )
    }

    // [P121] Source allow-list guard — reject unknown sources before any
    // rate-limit deduction, upstream call, or downstream side effect.
    if (typeof source !== 'string' || !ALLOWED_SOURCES.has(source)) {
      return NextResponse.json(
        { error: 'Unknown aggregator source', code: 'INVALID_SOURCE' },
        { status: 400 },
      )
    }

    // [SPRINT-9G G4 / M03+M05] Server-side chain-activation gate. The activation
    // guard must live at the trust boundary (the server), not only in the UI /
    // /v1 routes — otherwise a direct caller obtains executable, fee-free swap
    // calldata for a chain TeraSwap has not launched. Reject an unsupported chain
    // (400) and a not-yet-live "coming-soon" chain (409, FeeCollector unset).
    // Absent chainId → mainnet default → unchecked → byte-identical.
    if (chainId != null) {
      const chainStatus = getChainStatus(Number(chainId))
      if (chainStatus === 'unsupported') {
        return NextResponse.json(
          { error: `Chain ${chainId} is not supported`, code: 'CHAIN_UNSUPPORTED' },
          { status: 400 },
        )
      }
      if (chainStatus === 'coming-soon') {
        return NextResponse.json(
          { error: `Chain ${chainId} is not yet available for swaps`, code: 'CHAIN_COMING_SOON' },
          { status: 409 },
        )
      }
    }

    // [E2-I-01] L2 sequencer gate on the swap-BUILD path — belt-and-suspenders
    // to the E-2 quote gate (Audits/Sprint/SPRINT-E2-AUDIT.md). Single source of
    // truth: isSequencerUp (sequencer-check.ts) owns the feed address, the
    // recovery grace window, and the fail-safe direction (down / in-grace /
    // RPC error → false → refuse). Placed after the activation gate (chain is
    // known supported + active) and BEFORE the rate limiter and the upstream
    // fetch, so a sequencer-down request burns neither rate-limit budget nor an
    // upstream call. Mainnet is byte-identical: absent chainId or
    // DEFAULT_CHAIN_ID never consults the gate (no client construction either).
    if (chainId != null && Number(chainId) !== DEFAULT_CHAIN_ID) {
      const seqUp = await isSequencerUp(Number(chainId), getPublicClientForChain(Number(chainId)))
      if (!seqUp) {
        console.warn(`[E2-I-01] Swap build refused: chain ${Number(chainId)} sequencer down or in grace period`)
        // Reuse SequencerDownError for the message so the refusal wording stays
        // single-sourced with the quote gate (one "paused" UX client-side).
        const seqErr = new SequencerDownError(Number(chainId))
        return NextResponse.json(
          { error: seqErr.message, sequencerDown: true },
          { status: 503, headers: { 'Retry-After': '60' } },
        )
      }
    }

    // [Audit B-06] Rate limiting by IP — persistent via Vercel KV.
    // Runs AFTER the source guard so invalid requests don't burn budget.
    // [CHORE-API-HARDENING-2 / P3a] Trusted IP — see trusted-ip.ts.
    const ip = clientIpKey(req)
    const rateCheck = await checkRateLimit(`swap:${ip}`, SWAP_RATE_LIMIT.limit, SWAP_RATE_LIMIT.windowMs)

    if (!rateCheck.allowed) {
      return NextResponse.json(
        { error: 'Rate limit exceeded. Try again in 60 seconds.' },
        {
          status: 429,
          headers: {
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': String(rateCheck.resetAt),
          },
        },
      )
    }

    // [Audit] Validate address format
    const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
    if (!ADDRESS_RE.test(src) || !ADDRESS_RE.test(dst) || !ADDRESS_RE.test(from)) {
      return NextResponse.json(
        { error: 'Invalid address format' },
        { status: 400 },
      )
    }
    if (recipient != null && (typeof recipient !== 'string' || !ADDRESS_RE.test(recipient))) {
      return NextResponse.json(
        { error: 'Invalid recipient address format' },
        { status: 400 },
      )
    }

    // [Audit / L-01] Validate slippage range — max 15% for mainnet safety
    const slippageNum = Number(slippage)
    if (isNaN(slippageNum) || slippageNum < 0 || slippageNum > 15) {
      return NextResponse.json(
        { error: 'Slippage must be between 0 and 15%' },
        { status: 400 },
      )
    }

    if (hasAlternative === true && await shouldWalkNow(source, chainId ? Number(chainId) : undefined)) {
      return NextResponse.json(SOURCE_UNAVAILABLE, { status: 503 })
    }

    let result
    try {
      result = await fetchSwapFromSource(
        source as AggregatorName,
        src,
        dst,
        amount,
        from,
        slippageNum,
        srcDecimals,
        dstDecimals,
        quoteMeta,
        chainId ? Number(chainId) : undefined,
        recipient,
        // [fix/zerox-quote-hygiene T3] Client IP scopes the 0x quote-build
        // cap; no-op for every other source (fetchSwapFromSource only
        // consults it when source === '0x').
        ip,
      )
    } catch (err) {
      // [T3] Cap exceeded — 429 with a message the client can act on (pick a
      // different already-fetched quote). Never a 502: this isn't 0x itself
      // failing, it's our own self-imposed throttle protecting the 0x key.
      if (err instanceof ZeroXQuoteCapExceededError) {
        return NextResponse.json(
          { error: err.message, code: 'ZEROX_QUOTE_CAP_EXCEEDED' },
          { status: 429 },
        )
      }
      throw err
    }

    // [SEC-11 / goal 145] The selector allow-list (SC-04) and the oracle price check run in ONE function shared with
    // /api/v1/swap (src/lib/swap-checks.ts), so the two routes cannot drift. Moved there unchanged from this file
    // (route.ts:221-402 at f34f8632); route.differential.test.ts pins this route byte-identical to main. The recipient
    // check (R1) stays this route's own and runs where it always did: after the selector check, before the price check.
    // [goal 174] The adapter's `tx.to` is checked first, against this source's routers on the swap's chain (runSwapChecks).
    const swapChainId = chainId != null ? Number(chainId) : DEFAULT_CHAIN_ID
    const checks = await runSwapChecks({
      source,
      src,
      dst,
      amount,
      tx: result.tx != null ? { to: (result.tx as { to?: unknown }).to } : null,
      txData: result.tx?.data,
      toAmount: result.toAmount,
      chainId: swapChainId,
      unpricedAck,
      requestDecimals: { src: body.srcDecimals, dst: body.dstDecimals },
      recipientCheck: async (txData) => {
        // [R1] Validate recipient in calldata matches the expected destination.
        // When the request includes an explicit `recipient` (FeeCollector
        // routing: `from` = FeeCollector contract, `recipient` = user wallet)
        // the calldata must direct tokens to that recipient, not to `from`.
        const expectedRecipient = recipient || from
        if (expectedRecipient) {
          // [FULL-M-01] Only fee-routed sources may legitimately deliver output
          // to the FeeCollector. Direct sources (0x, CoW) must reject it.
          const routeViaFeeCollector = usesFeeCollector(source as AggregatorName, chainId ? Number(chainId) : undefined)
          // [ADR-023] async: 0x's exec target is checked against the chain's
          // live Settler registry, which needs an on-chain read.
          const recipientCheck = await validateCallDataRecipientAsync(txData, expectedRecipient, routeViaFeeCollector, chainId ? Number(chainId) : undefined)
          if (!recipientCheck.valid) {
            console.error(
              `[R1] BLOCKED: Recipient mismatch in ${source} calldata.`,
              `Expected: ${forLog(expectedRecipient)}, Got: ${forLog(recipientCheck.extracted)}`,
              `Reason: ${recipientCheck.reason}`,
            )
            return {
              status: 400,
              body: { error: 'Swap calldata recipient does not match your wallet. Possible API compromise.' },
            }
          }
          if (recipientCheck.extracted) {
            console.log(`[R1] Recipient validated: ${recipientCheck.extracted.slice(0, 10)}... (${source})`)
          } else if (!recipientCheck.implicitRecipient) {
            // codeql[js/log-injection] Server-side log only. `source` is checked against the AGGREGATOR_APIS allowlist earlier in this handler; an attacker can only pass one of the closed-set source ids, so newline injection is structurally impossible.
            console.warn(`[R1] Could not extract recipient for ${source} (selector unsupported)`)
          }
        }
        return null
      },
    })
    if (!checks.ok) return NextResponse.json(checks.body, { status: checks.status })

    // Attach oracle info for client-side display (non-blocking data)
    if (checks.oracle) {
      const ext = result as unknown as Record<string, unknown>
      ext.oracleDeviation = checks.oracle.deviation
      ext.oraclePriceIn = checks.oracle.oraclePriceIn
      ext.oraclePriceOut = checks.oracle.oraclePriceOut
    }

    return NextResponse.json(result, {
      headers: {
        'Cache-Control': 'no-store, max-age=0',
        'X-RateLimit-Remaining': String(rateCheck.remaining),
        'X-RateLimit-Reset': String(rateCheck.resetAt),
      },
    })
  } catch (err) {
    // [SPRINT-9J J2] Always JSON (never let the platform serve HTML), and redact
    // any secret an upstream adapter error might have echoed (URL apiKey, Bearer).
    const message = sanitizeUpstreamError(err instanceof Error ? err.message : 'Unknown error')
    // [ADR-026 / A73 S-1] The adapter said "no route / no pool / insufficient liquidity" (the same rules
    // friendlyError maps, adapters/shared.ts isNoRouteError): that is the PAIR, not an outage — a 4xx
    // with a machine-readable code so the keeper counts it as an `order` miss. The `error` text is the
    // very string the 502 carried before, so v1 (useSwap.ts `data.error`) and v2 (the same hook) show
    // the same copy. A 502 without a code remains the keeper's "ours" (never counted).
    if (isNoRouteError(message)) return NextResponse.json({ error: message, code: 'NO_ROUTE' }, { status: 422 })
    return NextResponse.json({ error: message }, { status: 502 })
  }
}
