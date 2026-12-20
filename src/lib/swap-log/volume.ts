/**
 * [goal 183 and 183b, owner decision of 2026-12-18] The USD a confirmed swap adds to the Analytics volume, in ONE function.
 * A swap counts ONLY by what it SOLD; what it bought is never its value, on any row, old or new.
 *
 * In order:
 *   1. the stored `amount_in_usd` (what was sold) when it is above 0; the server decided it once, at confirmation
 *      (usd-rules.ts), by the sold side's price and source;
 *   2. an ETH-in router row whose USD was withheld adds 0 and nothing else is tried (ADR-029 8.2, details O of goal 133c:
 *      its amount-in is the transaction value, which a refund can make almost all of);
 *   3. ONLY UNTIL THE OWNER HAS RUN scripts/swaps/backfill-usd.ts: the typed estimate below (`APPROX_PRICES`) of the amount
 *      SOLD, for a row whose `amount_in_usd` is empty (null, 0.00, or not a number: all "no value"). `amount_out_usd` is not
 *      read here at all: a row written before ADR-029 whose only stored value is the bought side's is valued as it was
 *      before goal 183, by this estimate, not by that column;
 *   4. else 0 (the trade still counts as a trade; `basis` says it is unpriced).
 *
 * `basis` is what the API reports as `estimatedTradeCount` (3) and `unpricedTradeCount` (2 and 4).
 * The server prices a side only from Chainlink or from DefiLlama under the confidence rule (swap-log/second-price.ts),
 * never from the caller, so the stored values are the ones to trust; the estimate is the one to remove.
 */
import { NATIVE_ETH } from '@/lib/constants'
import { USD_CAP } from '@/lib/swap-log/usd-rules'

export type VolumeBasis = 'in' | 'estimate' | 'none'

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

/**
 * [goal 183: TO REMOVE after the owner has run scripts/swaps/backfill-usd.ts and seen the totals; a later change deletes it]
 * Approximate USD prices for volume estimation when a swap has no stored USD value on either side.
 * [CHORE-DCA-POSITIONS-DASHBOARD] Keys UPPERCASE to match the toUpperCase() lookup in
 * estimateUsdValue — mixed-case literals (stETH, cbETH, …) were dead keys that never resolved.
 * [goal 189] An order execution with no stored USD value (order_executions.amount_in_usd) is still valued by this table.
 */
export const APPROX_PRICES: Record<string, number> = {
  ETH: 3500, WETH: 3500, STETH: 3500, WSTETH: 4000, CBETH: 3600, RETH: 3800,
  USDC: 1, USDT: 1, DAI: 1, FRAX: 1, LUSD: 1, SUSD: 1, CRVUSD: 1, GHO: 1, PYUSD: 1,
  WBTC: 95000, RENBTC: 95000, TBTC: 95000,
  UNI: 12, LINK: 18, AAVE: 200, MKR: 1500, CRV: 0.5, LDO: 2,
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

export function estimateUsdValue(rawAmount: string, symbol: string): number {
  const human = rawToHuman(rawAmount, symbol)
  const price = APPROX_PRICES[symbol?.toUpperCase()] ?? 0
  return human * price
}

/**
 * [ADR-029 8.2, details O of goal 133c] A row the server verified as a router swap that paid ETH in carries USD only when
 * what came back was worth about as much (src/lib/swap-log/confirm.ts); with no USD it enters no total. Its amount-in
 * is the transaction value, which a refund (no log) can make almost all of: the estimate must not turn it back
 * into volume. Rows written before ADR-029 have no `verified_kind` and are estimated as before.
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
  if (usdIn > 0) return { usd: usdIn, basis: 'in' }
  if (ethInUsdWithheld(row)) return { usd: 0, basis: 'none' }
  const estimate = estimateUsdValue((row.amount_in as string) || '0', (row.token_in_symbol as string) || '')
  return estimate > 0 ? { usd: estimate, basis: 'estimate' } : { usd: 0, basis: 'none' }
}

/**
 * [goal 189] An execution's stored USD, or null when there is none: a number (or the text of one, which a database may
 * return for NUMERIC) that is finite, at least 0 and under USD_CAP (1e15). Unlike a swap's, a stored 0 IS a value. A
 * column that does not exist yet reads as undefined, so it is "none" like null.
 */
function storedExecutionUsd(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 && n < USD_CAP ? n : null
}

/**
 * What an order execution (DCA, limit, stop-loss fill) adds to the volume: the stored USD of what the fill SOLD
 * (written by scripts/swaps/backfill-usd.ts), counted as real; else the typed estimate of the sold chunk; else 0.
 */
export function executionVolume(chunkRaw: string, tokenInSymbol: string, storedAmountInUsd?: unknown): SwapVolume {
  const stored = storedExecutionUsd(storedAmountInUsd)
  if (stored !== null) return { usd: stored, basis: 'in' }
  const estimate = estimateUsdValue(chunkRaw, tokenInSymbol)
  return estimate > 0 ? { usd: estimate, basis: 'estimate' } : { usd: 0, basis: 'none' }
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
