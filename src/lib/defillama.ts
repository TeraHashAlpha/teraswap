/**
 * DefiLlama Price API — free, no API key required.
 * Used as a secondary oracle for server-side price validation.
 *
 * API docs: https://defillama.com/docs/api
 * Endpoint: https://coins.llama.fi/prices/current/{chain}:{address}
 */

import { fmtInt, fmtPct } from '@/lib/format'

const DEFILLAMA_BASE = 'https://coins.llama.fi/prices/current'
const FETCH_TIMEOUT_MS = 3_000 // 3s — don't block swap flow

export interface DefiLlamaPrice {
  price: number       // USD price
  symbol: string
  timestamp: number
  confidence: number  // 0-1
}

// ── Simple in-memory cache (5 min TTL) ────────────────────
const cache = new Map<string, { data: DefiLlamaPrice; expiresAt: number }>()
const CACHE_TTL_MS = 120_000 // 2 minutes (Q60: reduced from 5min for faster price updates)

// [INT-01] High-value swap threshold — above this, DefiLlama validation is blocking
export const HIGH_VALUE_THRESHOLD_USD = 10_000

// ── Consecutive block tracking ──────────────────────────────
const CONSECUTIVE_BLOCK_THRESHOLD = 3
const CONSECUTIVE_BLOCK_WINDOW_MS = 10 * 60 * 1000
const consecutiveBlocksMap = new Map<string, { count: number; firstBlockAt: number }>()

function getTokenPairKey(tokenIn: string, tokenOut: string): string {
  const [a, b] = [tokenIn.toLowerCase(), tokenOut.toLowerCase()].sort()
  return `${a}:${b}`
}

function trackConsecutiveBlock(tokenIn: string, tokenOut: string): void {
  const key = getTokenPairKey(tokenIn, tokenOut)
  const now = Date.now()
  const state = consecutiveBlocksMap.get(key)
  if (state && now - state.firstBlockAt < CONSECUTIVE_BLOCK_WINDOW_MS) {
    state.count++
  } else {
    consecutiveBlocksMap.set(key, { count: 1, firstBlockAt: now })
    return
  }
  if (state.count >= CONSECUTIVE_BLOCK_THRESHOLD) {
    console.warn(`[PRICE-GUARD] ${state.count} consecutive blocks for ${key} in ${Math.round((now - state.firstBlockAt) / 1000)}s`)
  }
}

function resetConsecutiveBlocks(tokenIn: string, tokenOut: string): void {
  consecutiveBlocksMap.delete(getTokenPairKey(tokenIn, tokenOut))
}

/**
 * Fetch current USD price for an Ethereum token from DefiLlama.
 * Returns null on any error (non-blocking — swaps should never fail because of this).
 */
export async function fetchDefiLlamaPrice(
  tokenAddress: string,
  chain: string = 'ethereum',
): Promise<DefiLlamaPrice | null> {
  const key = `${chain}:${tokenAddress.toLowerCase()}`

  // Check cache
  const cached = cache.get(key)
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data
  }

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

    // [RQ-2026-06-11] The timeout stays armed through res.json(): a stalled
    // response BODY would otherwise hang past the 3s budget (the timer used to
    // be cleared as soon as the headers arrived, leaving the parse unbounded).
    let json: { coins?: Record<string, { price?: unknown; symbol?: string; timestamp?: number; confidence?: number }> }
    try {
      const res = await fetch(`${DEFILLAMA_BASE}/${key}`, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json' },
      })
      if (!res.ok) return null
      json = await res.json()
    } finally {
      clearTimeout(timeout)
    }
    const coin = json.coins?.[key]
    // Q59: Validate response structure — reject malformed/zero/negative prices
    if (!coin || typeof coin.price !== 'number' || coin.price <= 0 || !isFinite(coin.price)) return null
    // Reject low-confidence prices (< 0.5) — could be stale or unreliable
    if (typeof coin.confidence === 'number' && coin.confidence < 0.5) return null

    const data: DefiLlamaPrice = {
      price: coin.price,
      symbol: coin.symbol || '?',
      timestamp: coin.timestamp || Math.floor(Date.now() / 1000),
      confidence: coin.confidence ?? 1,
    }

    // Cache result
    cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS })
    return data
  } catch {
    return null // Never block swaps on oracle failure
  }
}

/**
 * [chore/oracle-less-advisory] Tri-state DefiLlama coverage probe for the
 * creation-time "no price oracle" note. Unlike fetchDefiLlamaPrice (which
 * collapses "no price" and "network error" both to null), this distinguishes:
 *   - 'covered' → a usable, sufficiently-confident price exists;
 *   - 'none'    → the API responded but has no usable price for this coin;
 *   - 'unknown' → the probe itself failed (HTTP error / timeout / abort) so
 *                 coverage can't be determined → the caller FAILS OPEN.
 * Never throws. Reuses the same cache/timeout as fetchDefiLlamaPrice.
 */
export async function probeDefiLlamaCoverage(
  tokenAddress: string,
  chain: string = 'ethereum',
): Promise<'covered' | 'none' | 'unknown'> {
  const key = `${chain}:${tokenAddress.toLowerCase()}`

  const cached = cache.get(key)
  if (cached && Date.now() < cached.expiresAt) return 'covered'

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let json: { coins?: Record<string, { price?: unknown; symbol?: string; timestamp?: number; confidence?: number }> }
    try {
      const res = await fetch(`${DEFILLAMA_BASE}/${key}`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      })
      if (!res.ok) return 'unknown' // transient upstream error — don't assert "none"
      json = await res.json()
    } finally {
      clearTimeout(timeout)
    }
    const coin = json.coins?.[key]
    const usable =
      !!coin &&
      typeof coin.price === 'number' &&
      coin.price > 0 &&
      isFinite(coin.price) &&
      !(typeof coin.confidence === 'number' && coin.confidence < 0.5)
    if (usable) {
      cache.set(key, {
        data: {
          price: coin!.price as number,
          symbol: coin!.symbol || '?',
          timestamp: coin!.timestamp || Math.floor(Date.now() / 1000),
          confidence: coin!.confidence ?? 1,
        },
        expiresAt: Date.now() + CACHE_TTL_MS,
      })
      return 'covered'
    }
    return 'none' // responded, but no usable price → definitively uncovered
  } catch {
    return 'unknown' // network / timeout / abort → can't determine
  }
}

/**
 * Fetch prices for multiple tokens in a single API call.
 * DefiLlama supports comma-separated coin IDs.
 */
export async function fetchDefiLlamaPrices(
  tokenAddresses: string[],
  chain: string = 'ethereum',
): Promise<Map<string, DefiLlamaPrice>> {
  const result = new Map<string, DefiLlamaPrice>()
  if (tokenAddresses.length === 0) return result

  const keys = tokenAddresses.map(a => `${chain}:${a.toLowerCase()}`)

  // Check cache first, only fetch missing
  const missing: string[] = []
  for (const key of keys) {
    const cached = cache.get(key)
    if (cached && Date.now() < cached.expiresAt) {
      result.set(key.split(':')[1], cached.data)
    } else {
      missing.push(key)
    }
  }

  if (missing.length === 0) return result

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

    // [RQ-2026-06-11] Same parse-timeout coverage as fetchDefiLlamaPrice above.
    let json: { coins?: Record<string, { price?: number; symbol?: string; timestamp?: number; confidence?: number }> }
    try {
      const res = await fetch(`${DEFILLAMA_BASE}/${missing.join(',')}`, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json' },
      })
      if (!res.ok) return result
      json = await res.json()
    } finally {
      clearTimeout(timeout)
    }
    for (const key of missing) {
      const coin = json.coins?.[key]
      if (!coin || !coin.price || coin.price <= 0) continue

      const data: DefiLlamaPrice = {
        price: coin.price,
        symbol: coin.symbol || '?',
        timestamp: coin.timestamp || Math.floor(Date.now() / 1000),
        confidence: coin.confidence ?? 1,
      }

      cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS })
      result.set(key.split(':')[1], data)
    }
  } catch {
    // Best-effort — return whatever we got from cache
  }

  return result
}

/**
 * Validate swap output against DefiLlama oracle prices.
 * Returns deviation info or null if prices unavailable.
 *
 * @param tokenIn   - Input token address
 * @param tokenOut  - Output token address
 * @param amountIn  - Raw input amount (bigint string)
 * @param amountOut - Raw output amount (bigint string)
 * @param decimalsIn  - Input token decimals
 * @param decimalsOut - Output token decimals
 */
export async function validateSwapPrice(params: {
  tokenIn: string
  tokenOut: string
  amountIn: string
  amountOut: string
  decimalsIn: number
  decimalsOut: number
  estimatedValueUsd?: number  // [INT-01] If provided, used for high-value threshold logic
  chain?: string  // [SPRINT-9G G2] DefiLlama chain slug; default 'ethereum' → mainnet byte-identical
}): Promise<{
  valid: boolean
  blocked: boolean           // [INT-01] true = swap must be blocked
  deviation: number          // 0.05 = 5%
  oraclePriceIn: number | null
  oraclePriceOut: number | null
  reason?: string
  estimatedValueUsd?: number // [INT-01] Estimated USD value of the swap
} | null> {
  const { tokenIn, tokenOut, amountIn, amountOut, decimalsIn, decimalsOut, chain = 'ethereum' } = params

  // [SPRINT-9G G2] Fetch both prices in parallel ON THE SWAP'S CHAIN. Default
  // 'ethereum' keeps mainnet byte-identical; a Base swap now validates Base
  // prices instead of looking up a Base token under the ethereum slug (which
  // always missed → always-block >$10k / silent fail-open below).
  const [priceIn, priceOut] = await Promise.all([
    fetchDefiLlamaPrice(tokenIn, chain),
    fetchDefiLlamaPrice(tokenOut, chain),
  ])

  // Need both prices to validate
  if (!priceIn || !priceOut) {
    const valueUsd = params.estimatedValueUsd ?? 0
    // [INT-01] DefiLlama blocking for high-value swaps — defense against oracle manipulation window
    if (valueUsd > HIGH_VALUE_THRESHOLD_USD) {
      trackConsecutiveBlock(tokenIn, tokenOut)
      return {
        valid: false,
        blocked: true,
        deviation: 0,
        oraclePriceIn: priceIn?.price ?? null,
        oraclePriceOut: priceOut?.price ?? null,
        estimatedValueUsd: valueUsd,
        reason: `Price validation unavailable for high-value swap (~$${fmtInt(valueUsd)}). Secondary oracle (DefiLlama) is unreachable. Try again in a few moments.`,
      }
    }
    return null // Small swaps: fail-open (current behaviour)
  }

  // Skip low-confidence prices
  if (priceIn.confidence < 0.5 || priceOut.confidence < 0.5) {
    const valueUsd = params.estimatedValueUsd ?? 0
    if (valueUsd > HIGH_VALUE_THRESHOLD_USD) {
      trackConsecutiveBlock(tokenIn, tokenOut)
      return {
        valid: false,
        blocked: true,
        deviation: 0,
        oraclePriceIn: priceIn.price,
        oraclePriceOut: priceOut.price,
        estimatedValueUsd: valueUsd,
        reason: `Price validation confidence too low for high-value swap (~$${fmtInt(valueUsd)}). Oracle data may be stale.`,
      }
    }
    return null
  }

  try {
    // Calculate fair exchange rate from oracle
    // fairAmountOut = amountIn * (priceIn / priceOut) * (10^decimalsOut / 10^decimalsIn)
    const inFloat = Number(amountIn) / 10 ** decimalsIn
    const outFloat = Number(amountOut) / 10 ** decimalsOut

    const inUsd = inFloat * priceIn.price
    const outUsd = outFloat * priceOut.price

    if (inUsd <= 0 || outUsd <= 0) return null

    // Deviation: how far is actual output from fair value
    // Negative = user gets less (normal, due to fees + slippage)
    // Positive = user gets more (suspicious if large)
    const deviation = (outUsd - inUsd) / inUsd

    // Block if user is getting >8% less than fair value
    // (accounts for: 0.1% fee + up to 5% slippage + oracle lag)
    const BLOCK_THRESHOLD = -0.08

    if (deviation < BLOCK_THRESHOLD) {
      trackConsecutiveBlock(params.tokenIn, params.tokenOut)
      return {
        valid: false,
        blocked: true,
        deviation,
        oraclePriceIn: priceIn.price,
        oraclePriceOut: priceOut.price,
        estimatedValueUsd: params.estimatedValueUsd,
        reason: `Swap output is ${fmtPct(Math.abs(deviation * 100), 1)} below fair market value (DefiLlama oracle). Possible price manipulation or extreme slippage.`,
      }
    }

    resetConsecutiveBlocks(params.tokenIn, params.tokenOut)
    return {
      valid: true,
      blocked: false,
      deviation,
      oraclePriceIn: priceIn.price,
      oraclePriceOut: priceOut.price,
      estimatedValueUsd: params.estimatedValueUsd,
    }
  } catch {
    const valueUsd = params.estimatedValueUsd ?? 0
    if (valueUsd > HIGH_VALUE_THRESHOLD_USD) {
      trackConsecutiveBlock(tokenIn, tokenOut)
      return {
        valid: false,
        blocked: true,
        deviation: 0,
        oraclePriceIn: null,
        oraclePriceOut: null,
        estimatedValueUsd: valueUsd,
        reason: 'Price validation error for high-value swap. Secondary oracle validation could not be completed.',
      }
    }
    return null // Don't block small swaps on calculation errors
  }
}

// ══════════════════════════════════════════════════════════
//  [goal 183] A STRICT READ, for the second price of a confirmed swap's side (src/lib/swap-log/second-price.ts)
//
//  fetchDefiLlamaPrice above fills a missing `timestamp` with now and a missing `confidence` with 1, and accepts 0.5.
//  Those defaults suit a guard that fails open; they do not suit a price that is stored as the volume of a trade. This read
//  accepts a coin only when ALL of these hold, and answers null otherwise:
//    - the answer is for that exact chain and address (the key is compared whole, case ignored, and there is exactly one);
//    - `price` is a finite number above 0;
//    - `confidence` is a number from 0.9 to 1, present in the answer (never defaulted);
//    - `timestamp` is a number, present in the answer (never defaulted), no more than 1 hour older than the reference
//      time, and no more than `maxAheadSec` after it.
//  The reference time is now for a current read, the row's own time for a historical one (scripts/swaps/backfill-usd.ts).
// ══════════════════════════════════════════════════════════

const DEFILLAMA_HISTORICAL_BASE = 'https://coins.llama.fi/prices/historical'
/** Lowest `confidence` accepted as the second price of a swap's side. */
export const SECOND_SOURCE_MIN_CONFIDENCE = 0.9
/** How much older than the reference time the answer's `timestamp` may be, in seconds. */
export const SECOND_SOURCE_MAX_AGE_SEC = 3_600
/** A current read may carry a timestamp this far ahead of our clock (skew); a historical one, the same hour either side. */
const CURRENT_MAX_AHEAD_SEC = 300

export interface CheckedDefiLlamaPrice {
  price: number
  /** Unix seconds, as the answer carries it. */
  timestamp: number
  confidence: number
  /** The answer's own `decimals`, when it has one: the caller compares it with the chain's. */
  decimals: number | null
}

/** Pure: the whole acceptance rule above, on a parsed answer. Exported so the rule is tested without a network. */
export function acceptDefiLlamaCoin(
  json: unknown,
  chainSlug: string,
  tokenAddress: string,
  referenceSec: number,
  maxAheadSec: number = CURRENT_MAX_AHEAD_SEC,
): CheckedDefiLlamaPrice | null {
  if (typeof json !== 'object' || json === null) return null
  const coins = (json as { coins?: unknown }).coins
  if (typeof coins !== 'object' || coins === null || Array.isArray(coins)) return null
  const wanted = `${chainSlug}:${tokenAddress}`.toLowerCase()
  const matches = Object.entries(coins as Record<string, unknown>).filter(([key]) => key.toLowerCase() === wanted)
  if (matches.length !== 1) return null
  const coin = matches[0][1]
  if (typeof coin !== 'object' || coin === null) return null
  const { price, confidence, timestamp, decimals } = coin as Record<string, unknown>
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return null
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < SECOND_SOURCE_MIN_CONFIDENCE || confidence > 1) return null
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null
  if (timestamp < referenceSec - SECOND_SOURCE_MAX_AGE_SEC || timestamp > referenceSec + maxAheadSec) return null
  return { price, timestamp, confidence, decimals: typeof decimals === 'number' && Number.isInteger(decimals) ? decimals : null }
}

/**
 * [goal 186, commit 1] What the strict read found, with the one thing `null` cannot say: whether the source ANSWERED.
 * `answered: false` = the read FAILED (network error, timeout, HTTP error, unreadable body): nothing is known about the price.
 * `answered: true, price: null` = the source answered (or the request was never needed) and there is no price the rule accepts.
 */
export type CheckedDefiLlamaRead = { answered: true; price: CheckedDefiLlamaPrice | null } | { answered: false }

/**
 * The strict read, naming a failed read apart from "no usable price". Same request, same acceptance rule, same never-throws and
 * never-caches as `fetchDefiLlamaPriceChecked`, which is this function with the difference dropped. An address, slug or time that
 * makes no request is not a failed read: `answered: true, price: null`.
 */
export async function fetchDefiLlamaPriceCheckedRead(
  tokenAddress: string,
  chainSlug: string,
  atSec?: number,
): Promise<CheckedDefiLlamaRead> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(tokenAddress) || !/^[a-z0-9-]+$/.test(chainSlug)) return { answered: true, price: null }
  if (atSec !== undefined && (!Number.isInteger(atSec) || atSec <= 0)) return { answered: true, price: null }
  const key = `${chainSlug}:${tokenAddress.toLowerCase()}`
  const url = atSec === undefined ? `${DEFILLAMA_BASE}/${key}` : `${DEFILLAMA_HISTORICAL_BASE}/${atSec}/${key}?searchWidth=1h`
  const referenceSec = atSec ?? Math.floor(Date.now() / 1000)
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let json: unknown
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } })
      if (!res.ok) return { answered: false }
      json = await res.json()
    } finally {
      clearTimeout(timeout)
    }
    return {
      answered: true,
      price: acceptDefiLlamaCoin(json, chainSlug, tokenAddress, referenceSec, atSec === undefined ? CURRENT_MAX_AHEAD_SEC : SECOND_SOURCE_MAX_AGE_SEC),
    }
  } catch {
    return { answered: false }
  }
}

/**
 * The strict read: the price of `tokenAddress` on `chainSlug` now (`atSec` omitted) or at `atSec`, or null on any miss,
 * failure, timeout or answer the rule above refuses. Never throws, never caches (a stored value must not be a cached one).
 * The address is checked here too: the URL is built only from a 40-hex address and the registry's chain slug.
 */
export async function fetchDefiLlamaPriceChecked(
  tokenAddress: string,
  chainSlug: string,
  atSec?: number,
): Promise<CheckedDefiLlamaPrice | null> {
  const read = await fetchDefiLlamaPriceCheckedRead(tokenAddress, chainSlug, atSec)
  return read.answered ? read.price : null
}
