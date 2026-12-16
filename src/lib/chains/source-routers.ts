/**
 * [goal 174] The routers each source may return as a swap's `tx.to`, per chain: ONE table, imported by the server
 * (`runSwapChecks`, both swap routes) and by the browser (`validateRouterAddress`, single swap and every split leg).
 *
 * Before this, both sides tested membership of the CHAIN's whole list (`ROUTER_WHITELIST` on mainnet,
 * `getRouterWhitelist(chainId)` elsewhere), where the source named only the log line: 1inch answering with Uniswap's router
 * passed. Here a source may only target ITS OWN router on that chain.
 *
 * How the table is built (it can only be narrower than today's lists):
 *   - each source's entry starts from its primary router, `ROUTER_WHITELIST_BY_CHAIN[chainId][source]`;
 *   - a second address is added for a source only when an honest build was SEEN returning it AND it is already on today's list
 *     for that chain (`EXTRA_SEEN_ROUTERS` below; goal 174 commit 1 saw none, so it is empty);
 *   - a source with no entry on a chain has an empty set (every `tx.to` refused).
 * `source-routers.test.ts` proves every entry is on today's `getRouterWhitelist(chainId)`. Adding an address that is not on
 * today's list is the owner's decision, never this file's.
 *
 * Addresses are kept lowercase; callers compare a lowercased `tx.to`.
 */
import { ROUTER_WHITELIST_BY_CHAIN } from './routers'

/**
 * Routers an honest build was seen returning for a source, besides its primary, per chain. Each entry must already be on
 * today's list for that chain (test-guarded) and carry its evidence in the feedback file of the change that added it.
 * Goal 174 commit 1 (2026-12-15) saw no such address.
 */
const EXTRA_SEEN_ROUTERS: Readonly<Record<number, Readonly<Record<string, readonly string[]>>>> = {}

function build(): Readonly<Record<number, Readonly<Record<string, readonly string[]>>>> {
  const table: Record<number, Record<string, readonly string[]>> = {}
  for (const [chainKey, primaries] of Object.entries(ROUTER_WHITELIST_BY_CHAIN)) {
    const chainId = Number(chainKey)
    const perSource: Record<string, readonly string[]> = {}
    for (const [source, primary] of Object.entries(primaries)) {
      const extra = EXTRA_SEEN_ROUTERS[chainId]?.[source] ?? []
      perSource[source] = Object.freeze(Array.from(new Set([primary, ...extra].map((a) => a.toLowerCase()))))
    }
    table[chainId] = Object.freeze(perSource)
  }
  return Object.freeze(table)
}

/** chainId → source → the routers (lowercase) that source may return as `tx.to` on that chain. */
export const SOURCE_ROUTERS_BY_CHAIN = build()

const EMPTY: readonly string[] = Object.freeze([])

/** The routers (lowercase) `source` may return on `chainId`; empty when the table has no entry for it. */
export function getSourceRouters(source: string, chainId: number): readonly string[] {
  const perChain = Object.prototype.hasOwnProperty.call(SOURCE_ROUTERS_BY_CHAIN, chainId)
    ? SOURCE_ROUTERS_BY_CHAIN[chainId]
    : undefined
  if (!perChain || !Object.prototype.hasOwnProperty.call(perChain, source)) return EMPTY
  return perChain[source]
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

/** True only when `address` is a 20-byte hex address in `source`'s set for `chainId`. Anything else (not a string, not an
 *  address, an address of another source or of no source) is false. */
export function isSourceRouter(address: unknown, source: string, chainId: number): boolean {
  if (typeof address !== 'string' || !ADDRESS_RE.test(address)) return false
  return getSourceRouters(source, chainId).includes(address.toLowerCase())
}
