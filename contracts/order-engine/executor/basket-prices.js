// basket-prices.js — Split DCA: the decision price of one leg token, for coordinateBasket's deps.resolvePrice.
// Goal 158 details B.7: the prices come from the existing DCA price path, and no new source is added.
//
//   An ordinary leg   the ADR-024 quorum of the keeper's three sources (Chainlink, DefiLlama, CoinGecko: the cycle
//                     quote context of price-sources.js) through resolveFloorPrice("out"), exactly as a DCA order's
//                     floor gets its price. ONLY a quorum decides: a single source or no source is "no price" (the
//                     leg skips the tick, SPEC §4), never a fallback.
//   The stable leg    (SPEC §4a) its own USD feed, accepted up to the feed's maxStaleness, PAIRED with bandAdd = the
//                     feed's deviation threshold. The feed and maxStaleness are read on-chain from the V3 executor's
//                     tokenUsdFeeds; the deviation threshold from the keeper's feed table (CHAINLINK_USD_FEED_BY_CHAIN,
//                     `deviationBps`: owner answer 2). When the own feed is not usable (no deviation threshold in the
//                     table, not registered, a feed other than the table's, a round not answered, a stale or future
//                     round, an answer of 0 or less, a read error), the quorum price decides with bandAdd 0 (the
//                     SPEC's "else the quorum price with nothing added"); no quorum either: no price.
//
// A resolver serves ONE chain: a request for another chain rejects (the coordinator turns it into price_error).
// Each token is resolved once per cycle (the promise is kept for the cycle). Nothing here logs: the answer's
// `source` is a fixed label (`quorum:chainlink+defillama`, `chainlink-own-feed`), never a URL or a provider's text.

import { CHAINLINK_USD_FEED_BY_CHAIN, TOKEN_USD_FEEDS_ABI, AGGREGATOR_V3_ABI, createCycleQuoteContext, normalizeToken } from "./price-sources.js"
import { resolveFloorPrice } from "./order-floor.js"

/** The V3 contract's MAX_STALENESS (TeraSwapOrderExecutorV3.sol): the staleness of a feed registered with 0. */
export const CONTRACT_MAX_STALENESS_S = 300
export const OWN_FEED_SOURCE = "chainlink-own-feed"
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

class PriceRefused extends Error {
  constructor(what) {
    super(what)
    this.name = "PriceRefused"
  }
}

/**
 * The stable leg's own feed price, or null when it is not usable. Never throws.
 * @returns {Promise<null | { price: number, bandAdd: number }>}
 */
export async function readOwnFeed({ token, chainId, publicClient, v3Address, nowSec, feedTable = CHAINLINK_USD_FEED_BY_CHAIN }) {
  try {
    const entry = feedTable[Number(chainId)]?.[token]
    const bps = entry?.deviationBps
    if (!entry || !Number.isInteger(bps) || bps < 1 || bps > 10_000) return null
    if (!v3Address || !publicClient || typeof publicClient.readContract !== "function") return null
    const reg = await publicClient.readContract({ address: v3Address, abi: TOKEN_USD_FEEDS_ABI, functionName: "tokenUsdFeeds", args: [token] })
    const [feed, feedDecimals, , maxStaleness, registered] = Array.isArray(reg) ? reg : []
    if (registered !== true || typeof feed !== "string" || feed.toLowerCase() === ZERO_ADDRESS) return null
    if (feed.toLowerCase() !== String(entry.feed).toLowerCase()) return null
    const decimals = Number(feedDecimals)
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null
    const staleness = typeof maxStaleness === "bigint" && maxStaleness > 0n ? Number(maxStaleness) : CONTRACT_MAX_STALENESS_S
    const round = await publicClient.readContract({ address: feed, abi: AGGREGATOR_V3_ABI, functionName: "latestRoundData" })
    const [roundId, answer, , updatedAt, answeredInRound] = Array.isArray(round) ? round : []
    if (typeof answer !== "bigint" || answer <= 0n) return null
    if (typeof roundId !== "bigint" || typeof answeredInRound !== "bigint" || answeredInRound < roundId) return null
    const at = Number(updatedAt)
    if (!Number.isFinite(at) || at <= 0 || at > nowSec || nowSec - at > staleness) return null
    const price = Number(answer) / 10 ** decimals
    if (!Number.isFinite(price) || price <= 0) return null
    return { price, bandAdd: bps / 10_000 }
  } catch {
    return null
  }
}

/**
 * The resolver of one cycle.
 * @param {{ chainId: number, publicClient: object, v3Address: string, ethUsdFeed?: string|null, tokens?: string[],
 *   nowSec?: () => number, quoteContext?: object, feedTable?: object }} p
 *   `nowSec`: the clock a price's age is judged by. By default the price module's own, exactly as the ordinary DCA
 *   path judges its quotes (createCycleQuoteContext's default); the decision's clock is the coordinator's (B.5).
 *   `tokens`: every leg token of the baskets this cycle may decide (one off-chain batch for all of them).
 *   `quoteContext`: injected by a test; by default the basket step's OWN cycle quote context (the ordinary orders'
 *   context is left exactly as it was).
 */
export function createBasketPriceResolver({ chainId, publicClient, v3Address, ethUsdFeed = null, tokens = [], nowSec = () => Math.floor(Date.now() / 1000), quoteContext = null, feedTable = CHAINLINK_USD_FEED_BY_CHAIN }) {
  const ctx = quoteContext ?? createCycleQuoteContext({ chainId, publicClient, v3Address, ethUsdFeed, now: nowSec })
  ctx.registerTokens(tokens)
  const memo = new Map()

  async function quorum(token) {
    const quotes = await ctx.legQuotes(token)
    const floor = resolveFloorPrice("out", quotes)
    if (floor.mode !== "quorum" || !(floor.price > 0) || !Number.isFinite(floor.price)) return null
    const sources = [...floor.sources].sort().join("+")
    return { price: floor.price, source: `quorum:${sources}` }
  }

  async function resolve(token, stable) {
    if (stable) {
      const own = await readOwnFeed({ token, chainId, publicClient, v3Address, nowSec: nowSec(), feedTable })
      if (own) return { price: own.price, source: OWN_FEED_SOURCE, bandAdd: own.bandAdd }
      const q = await quorum(token)
      return q ? { ...q, bandAdd: 0 } : { price: null }
    }
    return (await quorum(token)) ?? { price: null }
  }

  /** deps.resolvePrice of coordinateBasket. */
  return async function resolvePrice(token, hint = {}) {
    if (Number(hint.chainId) !== Number(chainId)) throw new PriceRefused("a price for another chain")
    const addr = normalizeToken(token, chainId)
    if (!addr) return { price: null }
    const key = `${addr}|${hint.stable === true}`
    if (!memo.has(key)) memo.set(key, resolve(addr, hint.stable === true))
    return memo.get(key)
  }
}
