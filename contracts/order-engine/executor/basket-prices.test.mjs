// [goal 158 details B.7] basket-prices.js: a leg's decision price comes from the existing DCA price path (the ADR-024
// quorum; no new source), and the stable leg's from its own USD feed with bandAdd = the feed's deviation threshold
// (SPEC §4a), else the quorum price with bandAdd 0, else no price.
//
// Run: node --test contracts/order-engine/executor/basket-prices.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { CHAINLINK_USD_FEED_BY_CHAIN } from "./price-sources.js"
import { CONTRACT_MAX_STALENESS_S, OWN_FEED_SOURCE, createBasketPriceResolver, readOwnFeed } from "./basket-prices.js"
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
  test("Base USDT/USD and DAI/USD: 30 bps (0.3%); no other entry of any chain has one", () => {
    const spec = readFileSync(new URL("../../../docs/Prompts/SPEC-BASKET-DCA.md", import.meta.url), "utf8")
    assert.match(spec, /USDT\/USD and DAI\/USD on Base: deviation threshold 0\.3%/)
    assert.equal(CHAINLINK_USD_FEED_BY_CHAIN[8453][BASE.USDT].deviationBps, 30)
    assert.equal(CHAINLINK_USD_FEED_BY_CHAIN[8453][BASE.DAI].deviationBps, 30)
    const others = Object.entries(CHAINLINK_USD_FEED_BY_CHAIN).flatMap(([c, m]) => Object.entries(m).filter(([t, e]) => e.deviationBps !== undefined && !(c === "8453" && (t === BASE.USDT || t === BASE.DAI))))
    assert.deepEqual(others, [])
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
  test("accepted up to maxStaleness (90 000 s), not one second more; a round from the future is refused", async () => {
    assert.ok(await read(usdtClient({ updatedAt: NOW - 90_000 })))
    assert.equal(await read(usdtClient({ updatedAt: NOW - 90_001 })), null)
    assert.equal(await read(usdtClient({ updatedAt: NOW + 1 })), null)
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
