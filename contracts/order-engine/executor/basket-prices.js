// basket-prices.js — Split DCA: the decision price of one leg token, for coordinateBasket's deps.resolvePrice.
// Goal 158 details B.7: the prices come from the existing DCA price path, and no new source is added.
//
//   An ordinary leg   the ADR-024 quorum of the keeper's three sources (Chainlink, DefiLlama, CoinGecko: the cycle
//                     quote context of price-sources.js) through resolveFloorPrice("out"), exactly as a DCA order's
//                     floor gets its price. ONLY a quorum decides: a single source or no source is "no price" (the
//                     leg skips the tick, SPEC §4), never a fallback. A quote counts up to BASKET_DECISION_MAX_AGE_SEC
//                     old (goal 162 B, owner decision 2026-12-11): the decision only chooses WHICH leg buys. What a fill
//                     may cost is checked later by the ordinary path, with its own quotes and its own limit
//                     (MAX_PRICE_AGE_SEC), which this module does not touch.
//   The stable leg    (SPEC §4a) its own USD feed, accepted up to the feed's maxStaleness, PAIRED with bandAdd = the
//                     feed's deviation threshold. The feed and maxStaleness are read on-chain from the V3 executor's
//                     tokenUsdFeeds; the deviation threshold from the keeper's feed table (CHAINLINK_USD_FEED_BY_CHAIN,
//                     `deviationBps`: owner answer 2). When the own feed is not usable (no deviation threshold in the
//                     table, not registered, a feed other than the table's, a round not answered, a stale round, a
//                     round more than FUTURE_SKEW_SEC ahead of the keeper's clock (goal 187 §3: the ordinary price
//                     path's own tolerance, price-sources.js isFresh, the constant imported), an answer of 0 or less, a
//                     read error), the quorum price decides with bandAdd 0 (the
//                     SPEC's "else the quorum price with nothing added"); no quorum either: no price.
//   A pegged stable   (goal 162 A, owner decision 2026-12-11) a token whose table entry has a `peg` (EURC: the EUR / USD
//                     feed) is compared with its peg, not with 1. The answer is { price, bandAdd, peg }: the price in USD
//                     as above, the peg's own deviation threshold ADDED to bandAdd, and the peg's price. The peg feed
//                     gets the own feed's round checks, but a round even one second ahead of the keeper's clock is
//                     still refused (goal 187 §3 changed the own feed's read only), and a largest age of its
//                     heartbeat + 3 600 s. A peg that cannot
//                     be used, for any reason: NO price this tick, never a band test against 1. The token as an ordinary
//                     leg has no band, so its peg is not read.
//
// A resolver serves ONE chain: a request for another chain rejects (the coordinator turns it into price_error).
// Each token is resolved once per cycle (the promise is kept for the cycle). Nothing here logs: the answer's
// `source` is a fixed label (`quorum:chainlink+defillama`, `chainlink-own-feed`), never a URL or a provider's text.

import { CHAINLINK_USD_FEED_BY_CHAIN, TOKEN_USD_FEEDS_ABI, AGGREGATOR_V3_ABI, FUTURE_SKEW_SEC, createCycleQuoteContext, normalizeToken } from "./price-sources.js"
import { resolveFloorPrice } from "./order-floor.js"

/** The V3 contract's MAX_STALENESS (TeraSwapOrderExecutorV3.sol): the staleness of a feed registered with 0. */
export const CONTRACT_MAX_STALENESS_S = 300
/** [goal 162 B] The oldest source quote a basket DECISION accepts, in seconds. A constant, not an env var; nothing but this
 *  module's quote context uses it. The stable leg's own feed keeps its registered maxStaleness. */
export const BASKET_DECISION_MAX_AGE_SEC = 3_600
export const OWN_FEED_SOURCE = "chainlink-own-feed"
/** [goal 162 A] A peg feed's largest age is its heartbeat plus this (the registrations' own convention), in seconds. */
export const PEG_MAX_AGE_MARGIN_S = 3_600
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

class PriceRefused extends Error {
  constructor(what) {
    super(what)
    this.name = "PriceRefused"
  }
}

/** A feed's deviation threshold in bps, as the table gives it: an integer in [1, 10 000]. */
const isBps = (x) => Number.isInteger(x) && x >= 1 && x <= 10_000

/** One feed's latest round as a price, or null: the answer above 0, the round answered, not more than `futureSkewSec`
 *  ahead of `nowSec` (0: not from the future at all), not older than `maxAgeSec`. Throws what the read throws. */
async function readRoundPrice({ publicClient, feed, decimals, maxAgeSec, nowSec, futureSkewSec = 0 }) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null
  const round = await publicClient.readContract({ address: feed, abi: AGGREGATOR_V3_ABI, functionName: "latestRoundData" })
  const [roundId, answer, , updatedAt, answeredInRound] = Array.isArray(round) ? round : []
  if (typeof answer !== "bigint" || answer <= 0n) return null
  if (typeof roundId !== "bigint" || typeof answeredInRound !== "bigint" || answeredInRound < roundId) return null
  const at = Number(updatedAt)
  if (!Number.isFinite(at) || at <= 0 || at > nowSec + futureSkewSec || nowSec - at > maxAgeSec) return null
  const price = Number(answer) / 10 ** decimals
  return Number.isFinite(price) && price > 0 ? price : null
}

/**
 * The stable leg's own feed price, or null when it is not usable. Never throws.
 * @returns {Promise<null | { price: number, bandAdd: number }>}
 */
export async function readOwnFeed({ token, chainId, publicClient, v3Address, nowSec, feedTable = CHAINLINK_USD_FEED_BY_CHAIN }) {
  try {
    const entry = feedTable[Number(chainId)]?.[token]
    const bps = entry?.deviationBps
    if (!entry || !isBps(bps)) return null
    if (!v3Address || !publicClient || typeof publicClient.readContract !== "function") return null
    const reg = await publicClient.readContract({ address: v3Address, abi: TOKEN_USD_FEEDS_ABI, functionName: "tokenUsdFeeds", args: [token] })
    const [feed, feedDecimals, , maxStaleness, registered] = Array.isArray(reg) ? reg : []
    if (registered !== true || typeof feed !== "string" || feed.toLowerCase() === ZERO_ADDRESS) return null
    if (feed.toLowerCase() !== String(entry.feed).toLowerCase()) return null
    const staleness = typeof maxStaleness === "bigint" && maxStaleness > 0n ? Number(maxStaleness) : CONTRACT_MAX_STALENESS_S
    // [goal 187 §3, audit A127 P-3] a round up to FUTURE_SKEW_SEC ahead of the keeper's clock is read, as the ordinary
    // price path reads it (price-sources.js isFresh): a clock a second behind the feed's no longer turns the stable leg's
    // own feed into the quorum price with bandAdd 0. A round further ahead is still refused.
    const price = await readRoundPrice({ publicClient, feed, decimals: Number(feedDecimals), maxAgeSec: staleness, nowSec, futureSkewSec: FUTURE_SKEW_SEC })
    return price === null ? null : { price, bandAdd: bps / 10_000 }
  } catch {
    return null
  }
}

/**
 * [goal 162 A] What the token is pegged to, in USD, with that feed's own deviation threshold. undefined: the token has no
 * peg entry (its peg is the dollar, and nothing is read). null: it has one and the feed cannot be used now. Never throws.
 * @returns {Promise<undefined | null | { peg: number, bandAdd: number }>}
 */
export async function readPegFeed({ token, chainId, publicClient, nowSec, feedTable = CHAINLINK_USD_FEED_BY_CHAIN }) {
  const entry = feedTable[Number(chainId)]?.[token]?.peg
  if (entry === undefined) return undefined
  try {
    const { feed, decimals, deviationBps, heartbeat } = entry
    if (!normalizeToken(feed, chainId) || !isBps(deviationBps) || !Number.isInteger(heartbeat) || heartbeat < 1) return null
    const peg = await readRoundPrice({ publicClient, feed, decimals, maxAgeSec: heartbeat + PEG_MAX_AGE_MARGIN_S, nowSec })
    return peg === null ? null : { peg, bandAdd: deviationBps / 10_000 }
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
  const ctx = quoteContext ?? createCycleQuoteContext({ chainId, publicClient, v3Address, ethUsdFeed, now: nowSec, maxAgeSec: BASKET_DECISION_MAX_AGE_SEC })
  ctx.registerTokens(tokens)
  const memo = new Map()

  async function quorum(token) {
    const quotes = await ctx.legQuotes(token)
    const floor = resolveFloorPrice("out", quotes)
    if (floor.mode !== "quorum" || !(floor.price > 0) || !Number.isFinite(floor.price)) return null
    const sources = [...floor.sources].sort().join("+")
    return { price: floor.price, source: `quorum:${sources}` }
  }

  /** The stable leg's price in USD, paired with its bandAdd (SPEC §4a); null = no price. */
  async function stablePrice(token) {
    const own = await readOwnFeed({ token, chainId, publicClient, v3Address, nowSec: nowSec(), feedTable })
    if (own) return { price: own.price, source: OWN_FEED_SOURCE, bandAdd: own.bandAdd }
    const q = await quorum(token)
    return q && { ...q, bandAdd: 0 }
  }

  async function resolve(token, stable) {
    if (!stable) return (await quorum(token)) ?? { price: null }
    const pegged = await readPegFeed({ token, chainId, publicClient, nowSec: nowSec(), feedTable })
    if (pegged === null) return { price: null } // a token with a peg is never compared with 1
    const answer = await stablePrice(token)
    if (answer === null) return { price: null }
    return pegged === undefined ? answer : { ...answer, bandAdd: answer.bandAdd + pegged.bandAdd, peg: pegged.peg }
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
