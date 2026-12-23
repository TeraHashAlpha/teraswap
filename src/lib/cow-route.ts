/**
 * [goal 199 R2-5] Every route of the walk has failed, but CoW has a quote. CoW is never walked to (it signs an order of its own), so the
 * last screen offers it, and the person's press selects it: its ordinary review and signature follow, unchanged.
 */
import type { MetaQuoteResult } from '@/lib/adapters/types'
import { isExecutableSource } from '@/lib/executable-sources'
import { lessPercent } from '@/lib/swap-fallback'
import { isNativeETH, type Token } from '@/lib/tokens'
import { safeBigInt } from '@/lib/utils'

export interface CowRoute {
  /** Base units of the bought token, as CoW quotes it: its own fees are already out. */
  toAmount: string
  /** How much less than the amount last accepted, or null when it is not less (or nothing was accepted). */
  lessPercent: string | null
}

/** Title (owner text): NEW_ROUTE_TITLE, the same as the question's. */
export const USE_COW_LABEL = 'Use CoW Swap'
export const cowRouteBody = (i: { amount: string; symbol: string; lessPercent: string | null }) =>
  `CoW Swap can still do this trade. You receive ${i.amount} ${i.symbol}${i.lessPercent ? ` (${i.lessPercent} less)` : ''}.`

/** CoW's quote for this trade when CoW can really settle it: on this chain, not just failed, and not selling native ETH. */
export function cowRouteLeft(i: { meta: MetaQuoteResult | null; failed: ReadonlySet<string>; tokenIn: Token; chainId: number; accepted: bigint | null }): CowRoute | null {
  if (isNativeETH(i.tokenIn) || i.failed.has('cowswap') || !isExecutableSource('cowswap', i.chainId)) return null
  const toAmount = i.meta?.all.find((q) => q.source === 'cowswap')?.toAmount
  const amount = safeBigInt(toAmount)
  if (toAmount === undefined || amount === null || amount <= 0n) return null
  return { toAmount, lessPercent: i.accepted === null ? null : lessPercent(i.accepted, amount) }
}

/** The sources to pass over so that CoW is the one selected; the failed ones as they are when CoW has none, or has just failed itself. */
export function allButCow(meta: MetaQuoteResult | null, failed: ReadonlySet<string>): ReadonlySet<string> {
  if (!meta || failed.has('cowswap') || !meta.all.some((q) => q.source === 'cowswap')) return failed
  return new Set(meta.all.map((q) => q.source).filter((s) => s !== 'cowswap'))
}
