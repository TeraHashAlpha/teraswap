/**
 * [SEC-11 / goal 145] The checks a swap-data answer must pass before EITHER swap route hands it out, in one function.
 *
 * /api/swap (in-app) and /api/v1/swap (keyed, public) both call runSwapChecks, so the two routes cannot drift: before this,
 * /api/v1/swap ran neither the selector allow-list nor the oracle price check (A85 SEC-11). The body below is /api/swap's
 * own check section (route.ts:221-402 at origin/main f34f8632), moved here unchanged; route.differential.test.ts pins
 * /api/swap byte-identical to main over seeded requests and upstream answers.
 *
 * [goal 174] Order: a router check FIRST, then the three checks exactly as /api/swap always ran them:
 *   0. The swap target: whenever the adapter returned a transaction, its `to` must be in that source's set of routers for the
 *      swap's chain (src/lib/chains/source-routers.ts, the table the browser's validateRouterAddress uses too). `to` missing,
 *      not an address, or not in the set → 400 { error, source, chainId } (no address echoed back) and one warn line. Before
 *      this, a `tx.to` the browser would refuse was handed out by both routes. CoW and other signature-only sources return no
 *      transaction: the check does not run for them.
 *   1. [SC-04] selector allow-list on the adapter's router calldata (when it returned calldata) → 400.
 *   2. The ROUTE's own recipient check (R1), passed in as `recipientCheck`. It is not shared: the two routes differ on
 *      purpose (v1 lets an unverifiable recipient through because FeeCollector's on-chain minimumOutput guards the sender).
 *   3. The oracle price check (when the adapter quoted an output): USD value from DefiLlama + server Chainlink, max(in, out);
 *      nothing priced → 409 `unpriced_ack_required` unless `unpricedAck === true`; then the DefiLlama deviation verdict
 *      (422 PRICE_GUARD), and an oracle error above $10k → 422 ORACLE_UNAVAILABLE.
 *
 * [SEC-12] Decimals come from token-decimals.ts (catalog, else an on-chain read), never from the request.
 * [goal 145b / A116 S-1] A side with no server decimals FAILS CLOSED; per side (price = DefiLlama or server Chainlink):
 *   price + decimals     → valued, exactly as before (max(in, out), deviation, thresholds).
 *   price, NO decimals   → its value is unknown, taken as above $10k: 422 ORACLE_UNAVAILABLE, whatever `unpricedAck` says.
 *   no price + decimals  → unpriced, exactly as before.
 *   NO price, NO decimals → the pair is unpriceable: a valued other side above $10k → 422 ORACLE_UNAVAILABLE, else the
 *                           consent path (409 `unpriced_ack_required` unless `unpricedAck === true`).
 *
 * A refusal is returned as { status, body }; each route renders it with its own headers (v1 adds CORS and its key's
 * rate-limit headers), so both answer a failed check with the same status and the same JSON body.
 */
import { validateSwapPrice, fetchDefiLlamaPrice, HIGH_VALUE_THRESHOLD_USD } from '@/lib/defillama'
import { computeTokenAmountUsd } from '@/lib/chainlink'
import { isKnownSwapSelector, getSelector } from '@/lib/swap-selectors'
import { getChainConfig } from '@/lib/chains/registry'
import { resolveTokenDecimals, noteRequestDecimals } from '@/lib/token-decimals'
import { isSourceRouter } from '@/lib/chains/source-routers'
import { forLog } from '@/lib/log-sanitize'

export interface SwapCheckRefusal {
  status: number
  body: Record<string, unknown>
}

/** Oracle readings /api/swap attaches to its answer for client-side display. */
export interface SwapOracleInfo {
  deviation: number
  oraclePriceIn: number | null
  oraclePriceOut: number | null
}

export type SwapCheckResult = { ok: true; oracle: SwapOracleInfo | null } | ({ ok: false } & SwapCheckRefusal)

/** [INT-01] The price check cannot vouch for a trade that may be above $10k: OUR oracle side is missing (keeper: infra). */
function oracleUnavailable(): { ok: false } & SwapCheckRefusal {
  return {
    ok: false,
    status: 422,
    body: {
      error: 'Price validation unavailable for high-value swap. Please try again.',
      // [ADR-026 / A73 S-1] additive, for the keeper: OUR oracle is down ⇒ infra, not the order
      code: 'ORACLE_UNAVAILABLE',
      priceGuard: true,
      blocked: true,
    },
  }
}

export interface SwapCheckInput {
  /** Aggregator source id (already on the route's allow-list): picks the source's routers (goal 174) and names log lines. */
  source: string
  src: string
  dst: string
  /** Raw input amount the router calldata swaps. */
  amount: string
  /** [goal 174] The adapter's transaction, when it returned one: only its `to` (the swap target) is read. `null` or absent =
   *  no transaction (CoW and other signature-only sources), and the router check does not run. */
  tx?: { to: unknown } | null
  /** The adapter's router calldata (`tx.data`), if it returned any. */
  txData: unknown
  /** The adapter's quoted output (raw), if any. */
  toAmount: unknown
  /** Chain the swap executes on (already validated by the route). */
  chainId: number
  /** Informed consent for an unpriceable pair: only the boolean `true` counts. */
  unpricedAck: unknown
  /** [SEC-12] The request's own decimals, ONLY to log that they disagreed. Never used to price. */
  requestDecimals?: { src?: unknown; dst?: unknown }
  /** The route's recipient check (R1). Runs after the selector check, before the price check, only when there is calldata. */
  recipientCheck?: (txData: string) => Promise<SwapCheckRefusal | null>
}

export async function runSwapChecks(input: SwapCheckInput): Promise<SwapCheckResult> {
  const { source, src, dst, amount, txData, toAmount, chainId: swapChainId, unpricedAck } = input

  // [goal 174] The swap target, before anything else reads the transaction: it must be this source's own router on this chain.
  if (input.tx) {
    const to = input.tx.to
    if (!isSourceRouter(to, source, swapChainId)) {
      // codeql[js/log-injection] `source` is on the route's closed allow-list; `to` comes from the vendor, so it is logged
      // through forLog (no control characters, bounded length).
      console.warn(`[ROUTER] Refused swap target for ${source} on chain ${swapChainId}: ${forLog(to, 64)}`)
      return {
        ok: false,
        status: 400,
        body: { error: 'Swap target is not the router for this source', source, chainId: swapChainId },
      }
    }
  }

  // [SC-04] Server-side defense-in-depth — mirrors frontend KNOWN_SWAP_SELECTORS
  if (txData) {
    if (!isKnownSwapSelector(txData as string)) {
      const selector = getSelector(txData as string)
      console.warn('[SC-04] Rejected unknown swap selector:', selector, 'source:', source)
      return { ok: false, status: 400, body: { error: 'Unknown swap function selector', selector } }
    }

    if (input.recipientCheck) {
      const refusal = await input.recipientCheck(txData as string)
      if (refusal) return { ok: false, ...refusal }
    }
  }

  let oracle: SwapOracleInfo | null = null

  // ── [Security] Server-side price validation via DefiLlama ──
  // Validates swap output against independent oracle to catch
  // price manipulation, extreme slippage, or rogue aggregator responses.
  // [INT-01] Blocking for high-value swaps (>$10k). Fail-open for small swaps.
  if (toAmount) {
    // [SPRINT-9G G2 / M11] DefiLlama chain slug for the swap's chain. Default
    // mainnet 'ethereum' keeps the guard byte-identical; an unknown chainId
    // falls back to 'ethereum' rather than throwing. A Base swap now validates
    // Base prices instead of always-blocking (>$10k) / silently failing open.
    const llamaChain = (() => {
      try { return getChainConfig(swapChainId).slug } catch { return 'ethereum' }
    })()
    // [SEC-12 / goal 145] Decimals come from the chain's own records (token catalog, else one bounded on-chain read),
    // never from srcDecimals/dstDecimals in the request: a request value is ignored and only logged (without it) when it
    // disagrees. Started here so the read runs beside the oracle fetches. [goal 145b] Null decimals for a side fail closed
    // (the per-side table in the header; the decision is right after the valuation below).
    const decimalsReady = Promise.all([
      resolveTokenDecimals(src, swapChainId),
      resolveTokenDecimals(dst, swapChainId),
    ]).then(([decIn, decOut]) => {
      noteRequestDecimals('src', input.requestDecimals?.src, decIn, swapChainId)
      noteRequestDecimals('dst', input.requestDecimals?.dst, decOut, swapChainId)
      return { decIn: decIn.decimals, decOut: decOut.decimals }
    })
    // [INT-01 → CHORE-ORACLE-VALUE-FAILCLOSED / TM-P2] Estimate swap value in USD for
    // threshold-based blocking. Previously: INPUT token × DefiLlama only — an
    // uncovered input priced the whole trade at $0 and every high-value branch below
    // failed OPEN (the aToken-incident bypass: route size through a token DefiLlama
    // cannot price). Now: max(inputUsd, outputUsd) across BOTH DefiLlama and the
    // server Chainlink path (computeTokenAmountUsd — existing plumbing, no new
    // oracle). [CHORE-API-SMALL-FIXES] computeTokenAmountUsd is now chain-aware
    // (threads chainId to the price + decimals RPC calls), so non-mainnet chains
    // consult their own Chainlink feed config (CHAINLINK_FEEDS_BY_CHAIN) instead of
    // skipping straight to DefiLlama. On Base only WETH/USDC/DAI are mapped today —
    // getChainlinkFeed returns null for everything else, so those legs still fall
    // back to the chain-correct DefiLlama leg above (max(in,out) unchanged).
    let estimatedValueUsd = 0
    let valuePriced = false
    // [goal 145b] Whether each side has a reference price at all (DefiLlama, or the server Chainlink leg), decimals aside.
    let pricedIn = false
    let pricedOut = false
    try {
      const [llamaIn, llamaOut, linkIn, linkOut] = await Promise.all([
        fetchDefiLlamaPrice(src, llamaChain).catch(() => null),
        fetchDefiLlamaPrice(dst, llamaChain).catch(() => null),
        computeTokenAmountUsd(src, amount, swapChainId).catch(() => null),
        computeTokenAmountUsd(dst, toAmount as string, swapChainId).catch(() => null),
      ])
      pricedIn = llamaIn != null || linkIn != null
      pricedOut = llamaOut != null || linkOut != null
      const { decIn, decOut } = await decimalsReady
      const inFloat = decIn !== null ? Number(amount) / 10 ** decIn : NaN
      const outFloat = decOut !== null ? Number(toAmount) / 10 ** decOut : NaN
      const candidates = [
        llamaIn ? inFloat * llamaIn.price : null,
        llamaOut ? outFloat * llamaOut.price : null,
        linkIn?.usd ?? null,
        linkOut?.usd ?? null,
      ].filter((v): v is number => v != null && Number.isFinite(v) && v > 0)
      if (candidates.length > 0) {
        valuePriced = true
        estimatedValueUsd = Math.max(...candidates)
      }
    } catch {
      // Each leg already degrades to null individually; a wholesale failure leaves the
      // trade unpriced and the fail-CLOSED branch below fires.
    }

    // [goal 145b / A116 S-1] No server decimals for a side: that side cannot be valued and the deviation cannot be computed.
    // Round 1 sent this to the oracle-error branch below, which refuses only above $10k of the side it COULD value, so the
    // swap was executable with no deviation check and no consent. Now it fails closed (the per-side table in the header):
    //  - a side WITH a reference price but no decimals: its size is unknown, so it is taken as above the threshold → 422,
    //    whatever unpricedAck says (owner 2026-12-04): main priced such a pair with the request's decimals and could refuse it
    //    on deviation, so consent must not open it. The input side's value never drops out to leave the output deciding.
    //  - a side with NEITHER a price nor decimals: the pair is unpriceable. A valued other side above the threshold → 422,
    //    else the consent path below.
    const { decIn, decOut } = await decimalsReady
    const sideWithoutDecimals = decIn === null || decOut === null
    if (sideWithoutDecimals) {
      if ((decIn === null && pricedIn) || (decOut === null && pricedOut)) {
        console.warn('[PRICE-GUARD] A priced side has no server decimals: its value is unknown, refusing (422)')
        return oracleUnavailable()
      }
      if (estimatedValueUsd > HIGH_VALUE_THRESHOLD_USD) {
        console.warn('[PRICE-GUARD] Unpriceable pair (a side without price or decimals) above the high-value threshold, refusing (422)')
        return oracleUnavailable()
      }
    }

    // [CHORE-ORACLE-VALUE-FAILCLOSED] Neither side priced on either source → the
    // high-value gate cannot size the trade. A USD "safe size ceiling" is
    // unimplementable without a USD measure. Only exotic↔exotic pairs (both tokens
    // outside DefiLlama AND Chainlink coverage) reach this; a trade with ANY priceable
    // side gets a real max(in,out) estimate and the normal >$10k threshold (unchanged)
    // downstream.
    //
    // [feat/swap-price-tiers D3, owner 2026-10-26] The hard 422 block became informed
    // CONSENT: without `unpricedAck: true` the answer is 409 `unpriced_ack_required`
    // (the DCA floorAck shape — the client opens the consent dialog and re-asks); with it
    // the swap proceeds with NO value-based limit (there is no value to limit), while
    // SC-04 (selector), R1 (recipient) above and the on-chain minimum output are
    // untouched. Deliberately NOT `priceGuard: true` — that flag is the client's
    // non-overridable hard block. [goal 145b] Also the path of a pair with a side that has
    // neither a price nor server decimals (above: the only no-decimals case that gets here).
    if (!valuePriced || sideWithoutDecimals) {
      if (unpricedAck !== true) {
        console.warn('[PRICE-GUARD] Unpriceable trade (no DefiLlama/Chainlink coverage on either side, or a side without price or decimals) — acknowledgement required (409)')
        return {
          ok: false,
          status: 409,
          body: {
            error: 'No reference price for this pair: neither token has DefiLlama or Chainlink coverage, so the trade value cannot be verified. Resubmit with unpricedAck: true after informed consent.',
            code: 'unpriced_ack_required',
            requiredTier: 'unpriced',
            unpriceable: true,
          },
        }
      }
      console.warn('[PRICE-GUARD] Unpriceable trade acknowledged by the user (unpricedAck) — proceeding without value-based limits; SC-04 / R1 / on-chain minimum output unchanged')
    }

    // [goal 145b] Only an acknowledged unpriceable pair gets here without decimals on both sides; the side without them has
    // no reference price, so there is no deviation to compute (main's check returned nothing for such a pair either).
    if (decIn === null || decOut === null) return { ok: true, oracle }

    try {
      const priceCheck = await validateSwapPrice({
        tokenIn: src,
        tokenOut: dst,
        amountIn: amount,
        amountOut: toAmount as string,
        decimalsIn: decIn,
        decimalsOut: decOut,
        estimatedValueUsd,
        chain: llamaChain,
      })

      if (priceCheck && !priceCheck.valid) {
        console.warn(
          `[PRICE-GUARD] Blocked swap ${source}: ${src} → ${dst}`,
          `deviation=${(priceCheck.deviation * 100).toFixed(1)}%`,
          `estimatedUsd=$${Math.round(priceCheck.estimatedValueUsd ?? 0)}`,
          `reason=${priceCheck.reason}`,
        )
        return {
          ok: false,
          status: 422,
          body: {
            error: priceCheck.reason,
            // [ADR-026 / A73 S-1] additive, for the keeper: a price-gate refusal is the ORDER's
            code: 'PRICE_GUARD',
            priceGuard: true,
            deviation: priceCheck.deviation,
            blocked: priceCheck.blocked,
          },
        }
      }

      // Oracle info for client-side display (non-blocking data)
      if (priceCheck) {
        oracle = {
          deviation: priceCheck.deviation,
          oraclePriceIn: priceCheck.oraclePriceIn,
          oraclePriceOut: priceCheck.oraclePriceOut,
        }
      }
    } catch (oracleErr) {
      // [INT-01] For high-value swaps, oracle failures are blocking
      if (estimatedValueUsd > HIGH_VALUE_THRESHOLD_USD) {
        console.warn('[PRICE-GUARD] Oracle error on high-value swap, blocking:', oracleErr)
        return oracleUnavailable()
      }
      // Small swaps: fail-open (original behaviour)
      console.warn('[PRICE-GUARD] Oracle error (non-blocking):', oracleErr)
    }
  }

  return { ok: true, oracle }
}
