/**
 * [goal 183] The USD rules of a row with BOTH sides priced, as a pure function: the confirmation (confirm.ts) and the
 * owner's backfill script (scripts/swaps/backfill-usd.ts) apply the same one.
 *
 * The page counts `amount_in_usd` first. Whatever the price came from (Chainlink or the second source), the stored trade
 * value never exceeds TRADE_USD_MAX_RATIO times the smaller of the two sides: when the two sides disagree by more than
 * that, the smaller one is the trade's value. An ETH-in router row has its own, stricter rule (ethInUsd in confirm.ts,
 * ADR-029 8.2 and 9.2) and does not pass through here.
 */

/** The larger side may be at most this many times the smaller one before the smaller is taken as the trade's value. */
export const TRADE_USD_MAX_RATIO = 3

export interface CappedUsd {
  /** The value to store as `amount_in_usd` (what the page counts), or null. */
  in: number | null
  /** The value to store as `amount_out_usd`: always as priced. */
  out: number | null
  /** True when the in side was replaced by the smaller out side. */
  capped: boolean
}

/** Both sides priced: the in side is replaced by the out side when it is more than TRADE_USD_MAX_RATIO times larger. */
export function capTradeUsd(usdIn: number | null, usdOut: number | null): CappedUsd {
  if (usdIn !== null && usdOut !== null && usdIn > TRADE_USD_MAX_RATIO * usdOut) return { in: usdOut, out: usdOut, capped: true }
  return { in: usdIn, out: usdOut, capped: false }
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
