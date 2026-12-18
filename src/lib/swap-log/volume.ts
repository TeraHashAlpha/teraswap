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
 * Order executions (order_executions) carry no stored USD value and are valued only by this table.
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

/** An order execution carries no stored USD value: the estimate of the sold chunk, else 0. */
export function executionVolume(chunkRaw: string, tokenInSymbol: string): SwapVolume {
  const estimate = estimateUsdValue(chunkRaw, tokenInSymbol)
  return estimate > 0 ? { usd: estimate, basis: 'estimate' } : { usd: 0, basis: 'none' }
}
