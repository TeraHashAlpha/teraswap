/**
 * [goal 191, owner decision of 2026-12-21: "I want transparency"] The USD a confirmed swap adds to the Analytics volume, in ONE
 * function. A swap counts ONLY by what it SOLD; what it bought is never its value, on any row, old or new. NOTHING IN THIS FILE
 * VALUES A TRADE BY ITS SYMBOL: a symbol is text the caller typed, and the table that priced it is gone.
 *
 * In order:
 *   1. the stored `amount_in_usd` (what was sold) when it is above 0; the server decided it once, at confirmation
 *      (usd-rules.ts), by the sold side's price and source;
 *   2. else 0: the trade still counts as a trade, and `basis` says it is unpriced (an ETH-in router row whose USD was withheld,
 *      ADR-029 8.2, is one of them: its amount-in is the transaction value, which a refund can make almost all of).
 *
 * `basis` is what the API reports as `unpricedTradeCount` ('none'); `estimatedTradeCount` stays in the answer and is always 0.
 * The server prices a side only from Chainlink or from DefiLlama under the confidence rule (swap-log/second-price.ts),
 * never from the caller.
 */
import { NATIVE_ETH } from '@/lib/constants'
import { SECOND_SOURCE_ONLY_MAX_USD } from '@/lib/swap-log/usd-rules'

export type VolumeBasis = 'in' | 'none'

export interface SwapVolume {
  usd: number
  basis: VolumeBasis
}

// Token decimals for converting raw wei to human-readable amounts
export const TOKEN_DECIMALS: Record<string, number> = {
  ETH: 18, WETH: 18, stETH: 18, wstETH: 18, cbETH: 18, rETH: 18,
  USDC: 6, USDT: 6,
  DAI: 18, FRAX: 18, LUSD: 18, sUSD: 18, crvUSD: 18, GHO: 18, PYUSD: 6,
  WBTC: 8, renBTC: 8, tBTC: 18,
  UNI: 18, LINK: 18, AAVE: 18, MKR: 18, SNX: 18, CRV: 18, LDO: 18,
  COMP: 18, BAL: 18, SUSHI: 18, '1INCH': 18, MATIC: 18, ARB: 18, OP: 18,
}

export function rawToHuman(rawVal: string, symbol: string): number {
  try {
    const decimals = TOKEN_DECIMALS[symbol?.toUpperCase()] ?? 18
    const intPart = rawVal.split('.')[0]
    return Number(BigInt(intPart)) / Math.pow(10, decimals)
  } catch {
    return Number(rawVal) || 0
  }
}

/**
 * [ADR-029 8.2, details O of goal 133c] A row the server verified as a router swap that paid ETH in carries USD only when
 * what came back was worth about as much (src/lib/swap-log/confirm.ts); with no USD it enters no total. Its amount-in
 * is the transaction value, which a refund (no log) can make almost all of. Rows written before ADR-029 have no `verified_kind`; with no stored value they add 0 like every other row (goal 191).
 */
export function ethInUsdWithheld(row: Record<string, unknown>): boolean {
  return row.verified_kind === 'router' && String(row.token_in ?? '').toLowerCase() === NATIVE_ETH.toLowerCase() && (row.amount_in_usd === null || row.amount_in_usd === undefined)
}

/** A stored USD column as a number: finite and above 0, else 0 (null, text, NaN and Infinity are all "no value"). */
function storedUsd(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** What a confirmed `swaps` row adds to the volume, and on what basis. See the header for the order. */
export function swapVolume(row: Record<string, unknown>): SwapVolume {
  const usdIn = storedUsd(row.amount_in_usd)
  return usdIn > 0 ? { usd: usdIn, basis: 'in' } : { usd: 0, basis: 'none' }
}

/** An execution's volume: a SwapVolume that also says whether the stored value was above the ceiling (and was clamped to it). */
export interface ExecutionVolume extends SwapVolume {
  aboveCeiling: boolean
}

/**
 * [goal 191, audit A130 S-1] An execution's stored USD, or null when there is none: a JSON NUMBER (text is not one) that is
 * finite and at least 0. Unlike a swap's, a stored 0 IS a value. A column that does not exist yet reads as undefined, so it
 * is "none" like null. The only writer of this column is the second-source script (scripts/swaps/backfill-usd.ts), which never
 * writes above SECOND_SOURCE_ONLY_MAX_USD: a larger number did not come from it.
 */
function storedExecutionUsd(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * What an order execution (DCA, limit, stop-loss fill) adds to the volume: the stored USD of what the fill SOLD
 * (written by scripts/swaps/backfill-usd.ts), counted as real and never above SECOND_SOURCE_ONLY_MAX_USD (10 000: a larger
 * stored value counts as 10 000 and `aboveCeiling` says so); else 0 and unpriced. Its symbol and its amount are not read:
 * both come from the order the caller signed (goal 191, audit A130).
 */
export function executionVolume(storedAmountInUsd?: unknown): ExecutionVolume {
  const stored = storedExecutionUsd(storedAmountInUsd)
  if (stored === null) return { usd: 0, basis: 'none', aboveCeiling: false }
  if (stored > SECOND_SOURCE_ONLY_MAX_USD) return { usd: SECOND_SOURCE_ONLY_MAX_USD, basis: 'in', aboveCeiling: true }
  return { usd: stored, basis: 'in', aboveCeiling: false }
}

/**
 * What one fill of an order SELLS, in raw token units: the signed order amount over its number of fills (dca_total; 1 for
 * limit and stop-loss), BigInt floor division, string out. The execution row's own amount_in is not used: older keeper rows
 * hold the whole order amount there. One definition for the page and for the backfill script.
 */
export function perChunkAmount(amountInRaw: unknown, dcaTotal: number): string {
  try {
    const total = BigInt(String(amountInRaw ?? '0').split('.')[0] || '0')
    const n = BigInt(Math.max(Math.floor(dcaTotal) || 1, 1))
    return (total / n).toString()
  } catch {
    // Non-numeric amount_in (DB stores it as free TEXT). Fall back to 0 — the
    // execution still counts as a trade but contributes $0, the same as an
    // instant swap with an unpriceable token. Warn so silent data corruption is
    // visible in logs rather than vanishing into a zero-volume row.
    console.warn('[analytics] perChunkAmount: invalid amount_in', { amountInRaw, dcaTotal })
    return '0'
  }
}

/**
 * The page counts each transaction once: the FIRST item of each hash is kept, an item with no hash is always kept. The page
 * puts swaps before executions, so a transaction in both tables resolves to the swap row.
 */
export function onePerTransaction<T>(items: readonly T[], txOf: (item: T) => string): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const tx = txOf(item)
    if (!tx) return true
    if (seen.has(tx)) return false
    seen.add(tx)
    return true
  })
}
