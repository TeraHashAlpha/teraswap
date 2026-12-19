// [goal 158 details B.7] basket-prices.js: a leg's decision price comes from the existing DCA price path (the ADR-024
// quorum; no new source), and the stable leg's from its own USD feed with bandAdd = the feed's deviation threshold
// (SPEC §4a), else the quorum price with bandAdd 0, else no price.
//
// Run: node --test contracts/order-engine/executor/basket-prices.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { getAddress } from "viem"

import { CHAINLINK_USD_FEED_BY_CHAIN, FUTURE_SKEW_SEC, isFresh } from "./price-sources.js"
import { CONTRACT_MAX_STALENESS_S, OWN_FEED_SOURCE, PEG_MAX_AGE_MARGIN_S, createBasketPriceResolver, readOwnFeed, readPegFeed } from "./basket-prices.js"
import { BASE, BASE_FEEDS } from "./basket.fixture.mjs"

const NOW = 1_800_000_000
const V3 = "0x686b4f812291f4de238e59ed00ba6dd6129e60a0"

/** A public client answering tokenUsdFeeds and latestRoundData; `calls` records what was read. */
function client({ registry = {}, rounds = {}, maxStaleness = 90_000n, fail = null } = {}) {
  const calls = []
  return {
    calls,
    async readContract({ address, functionName, args }) {
      calls.push(functionName)
      if (fail && fail(functionName)) throw new Error("https://rpc.example/v2/SECRETKEY: boom")
      if (functionName === "tokenUsdFeeds") {
        const feed = registry[String(args[0]).toLowerCase()]
        return [feed ?? "0x0000000000000000000000000000000000000000", feed ? 8 : 0, feed ? 6 : 0, feed ? maxStaleness : 0n, Boolean(feed)]
      }
      if (functionName === "latestRoundData") {
        const r = rounds[String(address).toLowerCase()]
        if (!r) throw new Error("no round")
        return [r.roundId ?? 5n, r.answer, 0n, BigInt(r.updatedAt ?? NOW - 60), r.answeredInRound ?? 5n]
      }
      throw new Error(`not modelled: ${functionName}`)
    },
  }
}
const usdtClient = (round = {}, opts = {}) =>
  client({ registry: { [BASE.USDT]: BASE_FEEDS[BASE.USDT] }, rounds: { [BASE_FEEDS[BASE.USDT]]: { answer: 100_020_000n, ...round } }, ...opts })

/** A quote context whose legQuotes answers from a table: token → [{ source, price }]. */
function quotes(table) {
  const asked = []
  return {
    asked,
    registerTokens() {},
    async legQuotes(token) {
      asked.push(token)
      return (table[token] ?? []).map((q) => ({ ts: NOW - 10, ...q }))
    },
  }
}

describe("the deviation threshold comes from the keeper's feed table, pinned to SPEC §4a", () => {
  // [goal 162 A, owner decision 2026-12-11] CHANGED EXPECTATION: FOUR BASE STABLES HAVE A THRESHOLD, NOT TWO. USDS / USD 0.5%
  // AND EURC / USD 0.3% ARE ADDED (Chainlink's reference directory, the entries quoted in the goal's evidence file).
  test("Base USDT, DAI and EURC / USD: 30 bps (0.3%), USDS / USD: 50 bps (0.5%); no other entry of any chain has one", () => {
    const spec = readFileSync(new URL("../../../docs/Prompts/SPEC-BASKET-DCA.md", import.meta.url), "utf8")
    assert.match(spec, /USDT\/USD and DAI\/USD on Base: deviation threshold 0\.3%/)
    const withOne = Object.entries(CHAINLINK_USD_FEED_BY_CHAIN).flatMap(([c, m]) => Object.entries(m).filter(([, e]) => e.deviationBps !== undefined).map(([t, e]) => [`${c} ${e.pair}`, t, e.deviationBps]))
    assert.deepEqual(withOne.sort(), [
      ["8453 DAI / USD", BASE.DAI, 30],
      ["8453 EURC / USD", BASE.EURC, 30],
      ["8453 USDS / USD", BASE.USDS, 50],
      ["8453 USDT / USD", BASE.USDT, 30],
    ])
  })
  test("one token of any chain has a peg: Base EURC, the EUR / USD feed, 10 bps (0.1%), heartbeat 3 600 s; its own feed is another contract", () => {
    const pegged = Object.entries(CHAINLINK_USD_FEED_BY_CHAIN).flatMap(([c, m]) => Object.entries(m).filter(([, e]) => e.peg !== undefined).map(([t, e]) => [c, t, e]))
    assert.deepEqual(pegged.map(([c, t]) => [c, t]), [["8453", BASE.EURC]])
    const { feed, peg } = pegged[0][2]
    assert.deepEqual({ ...peg, feed: "checked below" }, { feed: "checked below", decimals: 8, pair: "EUR / USD", deviationBps: 10, heartbeat: 3_600 })
    assert.match(peg.feed, /^0x[0-9a-fA-F]{40}$/)
    assert.equal(peg.feed, getAddress(peg.feed), "checksummed, as the directory gives it")
    assert.notEqual(peg.feed.toLowerCase(), feed.toLowerCase())
    const everyFeed = Object.values(CHAINLINK_USD_FEED_BY_CHAIN).flatMap((m) => Object.values(m).map((e) => e.feed.toLowerCase()))
    assert.ok(!everyFeed.includes(peg.feed.toLowerCase()), "the peg's feed is no token's own feed")
  })
  test("the contract's MAX_STALENESS is 300 s (a feed registered with 0 uses it)", () => {
    const sol = readFileSync(new URL("../TeraSwapOrderExecutorV3.sol", import.meta.url), "utf8")
    assert.match(sol, /MAX_STALENESS = 300\b|MAX_STALENESS = 5 minutes/)
    assert.equal(CONTRACT_MAX_STALENESS_S, 300)
  })
})

describe("readOwnFeed (SPEC §4a): the stable's own feed, up to its maxStaleness", () => {
  const read = (pc, token = BASE.USDT, nowSec = NOW) => readOwnFeed({ token, chainId: 8453, publicClient: pc, v3Address: V3, nowSec })
  test("a fresh round: price and bandAdd = 0.003", async () => {
    assert.deepEqual(await read(usdtClient()), { price: 1.0002, bandAdd: 0.003 })
  })
  // [goal 187 §3] CHANGED EXPECTATION: A ROUND UP TO FUTURE_SKEW_SEC (300 s) AHEAD OF THE KEEPER'S CLOCK IS READ, AS THE
  // ORDINARY PRICE PATH READS IT; ONE SECOND MORE IS REFUSED (WAS: A ROUND ONE SECOND AHEAD REFUSED).
  test("accepted up to maxStaleness (90 000 s), not one second more; a round up to FUTURE_SKEW_SEC ahead is accepted, not one second more", async () => {
    assert.ok(await read(usdtClient({ updatedAt: NOW - 90_000 })))
    assert.equal(await read(usdtClient({ updatedAt: NOW - 90_001 })), null)
    assert.equal(FUTURE_SKEW_SEC, 300, "control: the ordinary path's tolerance")
    for (const ahead of [1, 60, FUTURE_SKEW_SEC]) assert.deepEqual(await read(usdtClient({ updatedAt: NOW + ahead })), { price: 1.0002, bandAdd: 0.003 }, `${ahead} s ahead`)
    assert.equal(await read(usdtClient({ updatedAt: NOW + FUTURE_SKEW_SEC + 1 })), null)
    assert.equal(await read(usdtClient({ updatedAt: NOW + 3_600 })), null)
  })
  test("[187 §3] the same rounds the ordinary path's freshness gate takes on the future side (price-sources.js isFresh)", async () => {
    for (const ahead of [0, 1, 299, 300, 301, 302, 3_600]) {
      const own = (await read(usdtClient({ updatedAt: NOW + ahead }))) !== null
      assert.equal(own, isFresh(NOW + ahead, NOW, 90_000), `${ahead} s ahead`)
    }
  })
  test("registered with maxStaleness 0: the contract's 300 s", async () => {
    assert.ok(await read(usdtClient({ updatedAt: NOW - 300 }, { maxStaleness: 0n })))
    assert.equal(await read(usdtClient({ updatedAt: NOW - 301 }, { maxStaleness: 0n })), null)
  })
  test("refused: an answer of 0 or less, a round not answered, not registered, a feed other than the table's, a read error, no threshold", async () => {
    assert.equal(await read(usdtClient({ answer: 0n })), null)
    assert.equal(await read(usdtClient({ answer: -1n })), null)
    assert.equal(await read(usdtClient({ roundId: 6n, answeredInRound: 5n })), null)
    assert.equal(await read(client()), null)
    assert.equal(await read(client({ registry: { [BASE.USDT]: BASE_FEEDS[BASE.DAI] }, rounds: { [BASE_FEEDS[BASE.DAI]]: { answer: 100_000_000n } } })), null)
    assert.equal(await read(usdtClient({}, { fail: (f) => f === "latestRoundData" })), null)
    const usdc = client({ registry: { [BASE.USDC]: BASE_FEEDS[BASE.USDC] }, rounds: { [BASE_FEEDS[BASE.USDC]]: { answer: 100_000_000n } } })
    assert.equal(await read(usdc, BASE.USDC), null, "USDC has no deviationBps in the table: no own-feed price")
    assert.deepEqual(usdc.calls, [], "and nothing is read for it")
  })
})

// [goal 162 A, owner decision 2026-12-11]
const PEG = CHAINLINK_USD_FEED_BY_CHAIN[8453][BASE.EURC].peg
const pegFeed = () => PEG.feed.toLowerCase()
/** EURC's own feed at `own`, the EUR / USD feed at `peg` (round overrides; null = that feed answers nothing). */
const eurcClient = ({ own = {}, peg = {}, ...opts } = {}) =>
  client({
    registry: { [BASE.EURC]: BASE_FEEDS[BASE.EURC] },
    rounds: {
      ...(own === null ? {} : { [BASE_FEEDS[BASE.EURC]]: { answer: 107_900_000n, ...own } }),
      ...(peg === null ? {} : { [pegFeed()]: { answer: 107_850_000n, ...peg } }),
    },
    ...opts,
  })

describe("[162 A] readPegFeed: what a pegged token is worth when it is on its peg", () => {
  const read = (pc, token = BASE.EURC) => readPegFeed({ token, chainId: 8453, publicClient: pc, nowSec: NOW })
  test("a fresh round: the peg's price in USD and its own deviation threshold; a token with no peg entry is not read at all", async () => {
    assert.deepEqual(await read(eurcClient()), { peg: 1.0785, bandAdd: 0.001 })
    const pc = usdtClient()
    assert.equal(await read(pc, BASE.USDT), undefined, "undefined: no peg entry, as opposed to null: a peg that cannot be used")
    assert.deepEqual(pc.calls, [])
  })
  test("its largest age is its heartbeat + 3 600 s (7 200 s), not one second more; a round from the future is refused", async () => {
    assert.equal(PEG_MAX_AGE_MARGIN_S, 3_600)
    assert.ok(await read(eurcClient({ peg: { updatedAt: NOW - 7_200 } })))
    assert.equal(await read(eurcClient({ peg: { updatedAt: NOW - 7_201 } })), null)
    assert.equal(await read(eurcClient({ peg: { updatedAt: NOW + 1 } })), null)
  })
  test("the round checks of the own feed: an answer of 0 or less, a round not answered, a read error", async () => {
    assert.equal(await read(eurcClient({ peg: { answer: 0n } })), null)
    assert.equal(await read(eurcClient({ peg: { answer: -107_850_000n } })), null)
    assert.equal(await read(eurcClient({ peg: { roundId: 6n, answeredInRound: 5n } })), null)
    assert.equal(await read(eurcClient({ peg: null })), null)
    assert.equal(await read(eurcClient({ fail: () => true })), null)
  })
  test("a peg entry that cannot be used (no threshold, no heartbeat, no decimals) is no peg, never 1", async () => {
    const entry = CHAINLINK_USD_FEED_BY_CHAIN[8453][BASE.EURC]
    for (const change of [{ deviationBps: undefined }, { deviationBps: 0 }, { heartbeat: undefined }, { heartbeat: 0 }, { decimals: undefined }, { feed: undefined }]) {
      const feedTable = { 8453: { [BASE.EURC]: { ...entry, peg: { ...entry.peg, ...change } } } }
      assert.equal(await readPegFeed({ token: BASE.EURC, chainId: 8453, publicClient: eurcClient(), nowSec: NOW, feedTable }), null, JSON.stringify(change))
    }
  })
})

describe("[162 A] a pegged stable leg's answer is { price, bandAdd, peg }", () => {
  const STABLE = { stable: true, chainId: 8453 }
  const QUORUM = { [BASE.EURC]: [{ source: "chainlink", price: 1.079 }, { source: "coingecko", price: 1.0795 }] }
  const ask = (pc, table = {}, token = BASE.EURC, hint = STABLE) => createBasketPriceResolver({ chainId: 8453, publicClient: pc, v3Address: V3, nowSec: () => NOW, quoteContext: quotes(table) })(token, hint)
  test("own feed and peg usable: the price in USD, the two thresholds added (0.3% + 0.1%), the peg", async () => {
    assert.deepEqual(await ask(eurcClient()), { price: 1.079, source: OWN_FEED_SOURCE, bandAdd: 0.004, peg: 1.0785 })
  })
  test("own feed not usable, a quorum, the peg usable: the quorum's price, the peg's threshold alone, the peg", async () => {
    assert.deepEqual(await ask(eurcClient({ own: { updatedAt: NOW - 90_001 } }), QUORUM), { price: 1.079, source: "quorum:chainlink+coingecko", bandAdd: 0.001, peg: 1.0785 })
  })
  test("the peg not usable, for any reason: NO price, with its own feed fine and a quorum there", async () => {
    // [goal 187 §3] the peg's read is unchanged: a peg round one second ahead is still refused (§3 is the own feed's read)
    for (const [why, peg] of [["stale", { updatedAt: NOW - 7_201 }], ["no answer", null], ["an answer of 0", { answer: 0n }], ["a round not answered", { roundId: 6n }], ["from the future", { updatedAt: NOW + 1 }]]) {
      assert.deepEqual(await ask(eurcClient({ peg }), QUORUM), { price: null }, why)
    }
  })
  test("no own feed and no quorum: no price, whatever the peg", async () => {
    assert.deepEqual(await ask(eurcClient({ own: null })), { price: null })
  })
  test("USDS: its own feed with its 0.5%, and no peg; a stable with no peg entry never carries the key", async () => {
    const usds = client({ registry: { [BASE.USDS]: BASE_FEEDS[BASE.USDS] }, rounds: { [BASE_FEEDS[BASE.USDS]]: { answer: 99_990_000n } } })
    const answer = await ask(usds, {}, BASE.USDS)
    assert.deepEqual(answer, { price: 0.9999, source: OWN_FEED_SOURCE, bandAdd: 0.005 })
    assert.ok(!("peg" in answer))
    assert.deepEqual(usds.calls, ["tokenUsdFeeds", "latestRoundData"], "no read more than before")
  })
  test("EURC as an ordinary leg: the quorum, as any other leg, and no peg is read (no band is tested)", async () => {
    const pc = eurcClient()
    assert.deepEqual(await ask(pc, QUORUM, BASE.EURC, { stable: false, chainId: 8453 }), { price: 1.079, source: "quorum:chainlink+coingecko" })
    assert.deepEqual(pc.calls, [])
  })
})

describe("createBasketPriceResolver: only a quorum decides", () => {
  const resolver = (table, pc = client()) => {
    const ctx = quotes(table)
    return { ctx, resolve: createBasketPriceResolver({ chainId: 8453, publicClient: pc, v3Address: V3, nowSec: () => NOW, quoteContext: ctx }) }
  }
  test("two agreeing sources: the quorum price (the lower one, as a DCA floor's 'out' leg) and a fixed label", async () => {
    const { resolve } = resolver({ [BASE.WETH]: [{ source: "chainlink", price: 3000 }, { source: "defillama", price: 3003 }] })
    assert.deepEqual(await resolve(BASE.WETH, { stable: false, chainId: 8453 }), { price: 3000, source: "quorum:chainlink+defillama" })
  })
  test("one source, or sources that disagree beyond the tolerance: no price (never a single-source decision)", async () => {
    const { resolve } = resolver({ [BASE.WETH]: [{ source: "chainlink", price: 3000 }], [BASE.CBBTC]: [{ source: "chainlink", price: 90_000 }, { source: "defillama", price: 99_000 }] })
    assert.deepEqual(await resolve(BASE.WETH, { stable: false, chainId: 8453 }), { price: null })
    assert.deepEqual(await resolve(BASE.CBBTC, { stable: false, chainId: 8453 }), { price: null })
  })
  // [goal 187 §3] The decision that changes: a stable leg whose own round is 1 to 300 s ahead of the keeper's clock is
  // priced by its own feed with bandAdd = its deviation threshold, where it fell to the quorum with bandAdd 0. Past 300 s
  // it still falls to the quorum. With no quorum either, such a leg is now priced by its own feed (as one at age 0
  // already is: the own feed never needed the quorum), where it had no price.
  test("[187 §3] the stable, its own round ahead of the keeper's clock: own feed up to 300 s, the quorum past it", async () => {
    const Q = { [BASE.USDT]: [{ source: "chainlink", price: 1.001 }, { source: "coingecko", price: 1.0 }] }
    for (const ahead of [1, 300]) {
      const r = resolver(Q, usdtClient({ updatedAt: NOW + ahead }))
      assert.deepEqual(await r.resolve(BASE.USDT, { stable: true, chainId: 8453 }), { price: 1.0002, source: OWN_FEED_SOURCE, bandAdd: 0.003 }, `${ahead} s ahead`)
      assert.deepEqual(r.ctx.asked, [], "the quorum is not asked")
    }
    const past = resolver(Q, usdtClient({ updatedAt: NOW + 301 }))
    assert.deepEqual(await past.resolve(BASE.USDT, { stable: true, chainId: 8453 }), { price: 1.0, source: "quorum:chainlink+coingecko", bandAdd: 0 })
    const noQuorum = resolver({}, usdtClient({ updatedAt: NOW + 60 }))
    assert.deepEqual(await noQuorum.resolve(BASE.USDT, { stable: true, chainId: 8453 }), { price: 1.0002, source: OWN_FEED_SOURCE, bandAdd: 0.003 })
  })
  test("the stable: own feed paired with bandAdd; own feed unusable: the quorum with bandAdd 0; neither: no price", async () => {
    const own = resolver({}, usdtClient())
    assert.deepEqual(await own.resolve(BASE.USDT, { stable: true, chainId: 8453 }), { price: 1.0002, source: OWN_FEED_SOURCE, bandAdd: 0.003 })
    assert.deepEqual(own.ctx.asked, [], "the quorum is not asked when the own feed answers")
    const stale = resolver({ [BASE.USDT]: [{ source: "chainlink", price: 1.001 }, { source: "coingecko", price: 1.0 }] }, usdtClient({ updatedAt: NOW - 100_000 }))
    assert.deepEqual(await stale.resolve(BASE.USDT, { stable: true, chainId: 8453 }), { price: 1.0, source: "quorum:chainlink+coingecko", bandAdd: 0 })
    const none = resolver({}, usdtClient({ answer: 0n }))
    assert.deepEqual(await none.resolve(BASE.USDT, { stable: true, chainId: 8453 }), { price: null })
  })
  test("another chain is refused (the coordinator makes it price_error); a token is resolved once per cycle", async () => {
    const { ctx, resolve } = resolver({ [BASE.WETH]: [{ source: "chainlink", price: 3000 }, { source: "defillama", price: 3000 }] })
    await assert.rejects(resolve(BASE.WETH, { stable: false, chainId: 42161 }), (e) => e.name === "PriceRefused" && !/https?:/.test(e.message))
    await resolve(BASE.WETH, { stable: false, chainId: 8453 })
    await resolve(BASE.WETH, { stable: false, chainId: 8453 })
    assert.deepEqual(ctx.asked, [BASE.WETH])
  })
})
