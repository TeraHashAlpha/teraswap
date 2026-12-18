/**
 * [goal 183 and 183b, owner decision of 2026-12-18] THE RULE OF A SWAP'S USD VALUE, as a pure function: the confirmation
 * (confirm.ts) and the owner's backfill script (scripts/swaps/backfill-usd.ts) apply the same one, and the page counts
 * only the result (`amount_in_usd`, volume.ts).
 *
 * A swap's value is the value of what it SOLD, decided once, when it is stored. What it bought is NEVER its value; it can
 * only lower it. By the source that priced the sold side (the first is the server's Chainlink read, the second is DefiLlama
 * under second-price.ts):
 *   - sold side priced by the FIRST source: that value, except that when both sides are priced it never exceeds
 *     TRADE_USD_MAX_RATIO times the bought side's value; above that the smaller one (the bought side's value) is taken;
 *   - sold side priced ONLY by the second source: the smaller of that value and TRADE_USD_MAX_RATIO times the bought side's
 *     value, and ONLY when the bought side is priced too; never more than SECOND_SOURCE_ONLY_MAX_USD unless the bought side
 *     is priced by the first source;
 *   - anything else (no sold value, or a second-source sold side whose bought side is unpriced): no value, the trade adds 0.
 * A sold side stored as 0.00 is "no value", exactly like null (the page reads it so). An ETH-in router row has its own,
 * stricter rule (ethInUsd in confirm.ts, ADR-029 8.2 and 9.2) and does not pass through here.
 */
import { HIGH_VALUE_THRESHOLD_USD } from '@/lib/defillama'

/** Which source priced a side. */
export type PriceSource = 'first' | 'second'

/** A side as priced: its USD (null = nobody priced it) and the source that did. */
export interface PricedSide {
  usd: number | null
  source: PriceSource | null
}

/**
 * The most a swap can add when no side is priced by the first source: the repo's own limit for a single-source price
 * (HIGH_VALUE_THRESHOLD_USD in defillama.ts, which blocks a swap above it when only DefiLlama prices it).
 */
export const SECOND_SOURCE_ONLY_MAX_USD = HIGH_VALUE_THRESHOLD_USD

/** The larger side may be at most this many times the smaller one before the smaller is taken as the trade's value. */
export const TRADE_USD_MAX_RATIO = 3

export interface SoldValue {
  /** The value to store as `amount_in_usd` (what the page counts), or null: the swap adds 0. */
  in: number | null
  /** The value to store as `amount_out_usd`: always as priced, and never read by the page. */
  out: number | null
  /** True when the stored sold value is lower than the sold side as priced. */
  capped: boolean
}

export interface CappedUsd {
  in: number | null
  out: number | null
  capped: boolean
}

/** [goal 183, round 1; the script still uses it until the next commit replaces it with soldValueUsd] */
export function capTradeUsd(usdIn: number | null, usdOut: number | null): CappedUsd {
  if (usdIn !== null && usdOut !== null && usdIn > TRADE_USD_MAX_RATIO * usdOut) return { in: usdOut, out: usdOut, capped: true }
  return { in: usdIn, out: usdOut, capped: false }
}

/** The USD rule above, for one swap. `sold` and `bought` are the two sides as priced. */
export function soldValueUsd(sold: PricedSide, bought: PricedSide): SoldValue {
  const out = bought.usd
  if (sold.usd === null || sold.source === null) return { in: null, out, capped: false }
  if (sold.source === 'first') {
    // Both priced: a sold side more than 3 times the bought side counts as the bought side's value (the smaller one).
    if (out !== null && sold.usd > TRADE_USD_MAX_RATIO * out) return { in: out, out, capped: true }
    return { in: sold.usd, out, capped: false }
  }
  // Second source only: counts only against a priced bought side, and only up to 3 times its value.
  if (out === null) return { in: null, out, capped: false }
  let value = Math.min(sold.usd, TRADE_USD_MAX_RATIO * out)
  if (bought.source !== 'first') value = Math.min(value, SECOND_SOURCE_ONLY_MAX_USD)
  const stored = cleanUsd(value)
  return { in: stored, out, capped: stored !== null && stored < sold.usd }
}

/** A USD value no stored column may hold above (the cap the first source always had). */
export const USD_CAP = 1e15

/**
 * A priced side as it is stored: finite, not negative, under USD_CAP, rounded to cents; else null. One definition for the
 * confirmation (both sources) and for the owner's backfill script.
 */
export function cleanUsd(usd: unknown): number | null {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0 || usd >= USD_CAP) return null
  return Math.round(usd * 100) / 100
}
