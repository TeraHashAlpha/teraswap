/**
 * [SPRINT-9O Part B] Swap-selection resilience.
 *
 * Root cause of 9O: on mainnet the Velora route runs through Augustus V6
 * (0x6a00…1068), which is NOT whitelisted in the FeeCollector V2 — so every
 * Velora fee-routed swap reverts on-chain with RouterNotWhitelisted() during
 * pre-swap simulation. The proper fix (whitelisting the router) is an on-chain
 * admin action escalated separately (no contract edits here).
 *
 * Independent of that root cause, a route that "wins then reverts" must never
 * dead-end the user when other sources work. These helpers let the swap flow
 * walk the ranked alternatives and use the first that simulates OK.
 *
 * Pure / zero side-effects so they can be unit-tested in isolation.
 */
import type { AggregatorName } from '@/lib/constants'

/** [goal 199 R4, owner text] The route failed and no other can take its place. */
export const NO_OTHER_ROUTE_MESSAGE = 'No other route can do this trade right now. Try again in a few minutes or change the amount.'

/** [goal 199] The price check refused this route: the swap stops, it is not taken to another source. */
export const PRICE_GUARD_STOPPED_MESSAGE = 'This price is too far from the market price, so the swap was stopped. Try a smaller amount, or try again in a few minutes.'

/** [goal 199 R4, owner texts] The question asked when the route that replaces a failed one pays less than what was accepted. */
export const NEW_ROUTE_TITLE = 'This route is no longer available'
export const newRouteBody = (i: { source: string; amount: string; symbol: string; lessPercent: string }) =>
  `New route: ${i.source}. You receive ${i.amount} ${i.symbol} (${i.lessPercent} less).`

/**
 * How much less `next` pays than `accepted`, as "1.23%", or null when it is not less. Below 0.01% counts as not less, so the
 * question never says "0.00% less". Both amounts are base units of the bought token, net of the same fees.
 */
export function lessPercent(accepted: bigint, next: bigint): string | null {
  if (accepted <= 0n || (accepted - next) * 10_000n < accepted) return null
  const hundredths = ((accepted - next) * 10_000n + accepted / 2n) / accepted
  return `${hundredths / 100n}.${String(hundredths % 100n).padStart(2, '0')}%`
}

interface RankedMeta {
  /** Quotes ranked best→worst (api.ts sorts before returning). */
  all: ReadonlyArray<{ source: string }>
}

/**
 * Ranked fallback candidates to try after `primary`, in best→worst order.
 * Excludes the primary itself and, by default, CoW (it settles via a separate
 * EIP-712 intent flow, not the FeeCollector simulation path). De-duplicated.
 */
export function orderFallbackSources(
  meta: RankedMeta,
  primary: string,
  exclude: readonly string[] = ['cowswap'],
): AggregatorName[] {
  const seen = new Set<string>([primary, ...exclude])
  const ordered: AggregatorName[] = []
  for (const quote of meta.all ?? []) {
    if (seen.has(quote.source)) continue
    seen.add(quote.source)
    ordered.push(quote.source as AggregatorName)
  }
  return ordered
}

/**
 * Patterns where switching sources would NOT help or would hide something the
 * user needs to see — so we stop instead of silently trying another route:
 *   - allowance: the user must approve first (same FeeCollector for every route)
 *   - price guard: a deliberate Chainlink-deviation protection block
 *   - user rejection: the user declined the request
 */
const NO_FALLBACK_PATTERNS: readonly RegExp[] = [
  /insufficient allowance|please approve/i,
  /price guard/i,
  /user rejected|user denied|request rejected|user cancell?ed/i,
]

/**
 * Whether a failed swap attempt is worth retrying on the next-best source.
 * Conclusive on-chain reverts (RouterNotWhitelisted, "execution reverted"),
 * unusable aggregator responses (unknown selector, recipient/router mismatch),
 * and transient/unknown errors → true. User-actionable or deliberate blocks → false.
 */
export function shouldFallbackToNextSource(error: unknown): boolean {
  const msg =
    error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (!msg) return true
  return !NO_FALLBACK_PATTERNS.some((re) => re.test(msg))
}
