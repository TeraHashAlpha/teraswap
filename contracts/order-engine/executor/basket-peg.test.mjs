// [goal 162 A, owner decision 2026-12-11] A stable leg pegged to something other than the dollar: EURC, whose peg is one
// euro (SPEC-BASKET-DCA §4a). The whole way, with the shipped modules: the two Chainlink feeds (EURC / USD and EUR / USD)
// behind a fake RPC client -> basket-prices.js -> basket-coordinator.js -> decideTick -> the journal row.
//
// Run: node --test contracts/order-engine/executor/basket-peg.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { BASE, BASE_FEEDS, makeBasket } from "./basket.fixture.mjs"
import { COORDINATOR_REASONS as R, basketTimeline, coordinateBasket } from "./basket-coordinator.js"
import { createBasketPriceResolver } from "./basket-prices.js"
import { LEG_REASONS } from "./basket-scheduler.js"
import { CHAINLINK_USD_FEED_BY_CHAIN } from "./price-sources.js"

const T0 = 1_800_000_000
const V3 = `0x${"c3".repeat(20)}`
const OWN = BASE_FEEDS[BASE.EURC]
const PEG = CHAINLINK_USD_FEED_BY_CHAIN[8453][BASE.EURC].peg?.feed.toLowerCase()
const through = (x) => JSON.parse(JSON.stringify(x))

/**
 * One basket of WETH, cbBTC and EURC (the stable leg, a 1% band), its journal and its two EURC feeds. `feeds` is live:
 * { own, peg } as { usd, age } (age in seconds at the poll), or null (the read fails).
 */
function world({ bandBps = 100, own = { usd: 1.079, age: 60 }, peg = { usd: 1.0785, age: 60 }, quorum = null } = {}) {
  const w = { feeds: { own, peg }, quorum, ticks: [], reads: [], now: T0 }
  const { basket, legs } = makeBasket(1, { t0: T0, tokens: [BASE.WETH, BASE.CBBTC, BASE.EURC], weights: [1, 1, 1], stableLeg: 2, bandBps })
  w.basket = basket
  w.legs = legs
  w.tl = basketTimeline(basket)
  const publicClient = {
    async readContract({ address, functionName }) {
      const at = address.toLowerCase()
      w.reads.push(functionName === "tokenUsdFeeds" ? "registry" : at === OWN ? "own" : at === PEG ? "peg" : at)
      if (functionName === "tokenUsdFeeds") return [OWN, 8, 6, 90_000n, true]
      const feed = at === OWN ? w.feeds.own : at === PEG ? w.feeds.peg : null
      if (!feed) throw new Error("https://rpc.example/v2/SECRETKEY: no answer")
      return [7n, BigInt(Math.round(feed.usd * 1e8)), 0n, BigInt(w.now - feed.age), 7n]
    },
  }
  const quotesOf = (token) => {
    const usd = { [BASE.WETH]: 3000, [BASE.CBBTC]: 90_000, [BASE.EURC]: w.quorum }[token]
    return usd === null || usd === undefined ? [] : ["chainlink", "coingecko"].map((source) => ({ source, price: usd, ts: w.now - 5 }))
  }
  const db = {
    readTicks: async () => through(w.ticks),
    insertTick: async (row) => {
      w.ticks.push(through(row))
      return through(row)
    },
    setBasketStatus: async () => true,
  }
  w.poll = (now) => {
    w.now = now
    w.reads.length = 0
    // a resolver per cycle, as the keeper has it
    const resolvePrice = createBasketPriceResolver({
      chainId: 8453,
      publicClient,
      v3Address: V3,
      nowSec: () => w.now,
      quoteContext: { registerTokens() {}, legQuotes: async (token) => quotesOf(token) },
    })
    return coordinateBasket({ basket: through(w.basket), orders: through(w.legs), inFlight: [] }, { now: () => w.now, db, resolvePrice, chainId: 8453 })
  }
  w.first = async () => {
    await w.poll(T0 + 1)
    const result = await w.poll(w.tl.tickTime(0) + 1)
    assert.equal(result.failClosed, false, result.detail)
    return { result, row: w.ticks.find((row) => row.tick === 0) }
  }
  return w
}

describe("[162 A] EURC in a basket: its band is one euro, at what a euro is worth", () => {
  test("in band: 1.0790 USD with the euro at 1.0785; the journal holds the USD price, both thresholds added, the peg and the verdict", async () => {
    const { row } = await world().first()
    assert.equal(row.leg2_price, 1.079)
    assert.equal(row.leg2_price_source, "chainlink-own-feed")
    assert.equal(row.band_add, 0.004)
    assert.equal(row.per_leg[2].peg, 1.0785)
    assert.equal(row.per_leg[2].inBand, true)
    assert.notEqual(row.per_leg[2].reason, LEG_REASONS.BAND)
    assert.deepEqual(row.per_leg.map((leg) => "peg" in leg), [false, false, true], "the stable leg's entry only")
    assert.equal(row.next_state.legs[2].last, 1.079, "the state keeps the USD price")
  })

  test("out of band on each side of the peg: 0.7% under and 0.7% over, with bandAdd 0.4% against a 1% band", async () => {
    for (const usd of [1.0785 * 0.993, 1.0785 * 1.007]) {
      const { row, result } = await world({ own: { usd, age: 60 } }).first()
      assert.equal(row.per_leg[2].inBand, false, String(usd))
      assert.equal(row.per_leg[2].reason, LEG_REASONS.BAND, String(usd))
      assert.ok(!result.picks.some((pick) => pick.leg === 2))
    }
  })

  test("the peg's own deviation threshold counts: 0.65% from the peg is out at 1% only because its 0.1% is added to the 0.3%", async () => {
    const { row } = await world({ own: { usd: 1.0785 * 1.0065, age: 60 } }).first()
    assert.equal(row.band_add, 0.004)
    assert.ok(Math.abs(row.leg2_price / 1.0785 - 1) + 0.003 < 0.01, "with the own feed's threshold alone it would be in band")
    assert.equal(row.per_leg[2].reason, LEG_REASONS.BAND)
  })

  test("the peg feed stale or failing: the leg has no price this tick (never a band against 1), the other legs go on", async () => {
    // EURC at 1.0000 USD: against 1 it would be at the band's centre, and it must not buy.
    for (const peg of [{ usd: 1.0785, age: 7_201 }, null]) {
      const { row, result } = await world({ own: { usd: 1, age: 60 }, peg, quorum: 1 }).first()
      assert.equal(row.leg2_price, null)
      assert.equal(row.band_add, null)
      assert.equal(row.per_leg[2].reason, LEG_REASONS.NO_PRICE)
      assert.equal(row.per_leg[2].inBand, null)
      assert.ok(!("peg" in row.per_leg[2]))
      assert.ok(result.picks.length > 0 && result.picks.every((pick) => pick.leg !== 2))
    }
    const { row } = await world({ peg: { usd: 1.0785, age: 7_200 } }).first()
    assert.equal(row.per_leg[2].peg, 1.0785, "one second younger, it is used")
  })

  test("its own feed stale and a quorum there: the quorum's price against the peg, with the peg's threshold alone", async () => {
    const { row } = await world({ own: { usd: 1.079, age: 90_001 }, quorum: 1.0795 }).first()
    assert.equal(row.leg2_price, 1.0795)
    assert.equal(row.leg2_price_source, "quorum:chainlink+coingecko")
    assert.equal(row.band_add, 0.001)
    assert.equal(row.per_leg[2].peg, 1.0785)
    assert.equal(row.per_leg[2].inBand, true)
  })

  test("a stored tick is read, never recomputed: the peg moves, the picks stay, no feed is read", async () => {
    const w = world()
    const { result, row } = await w.first()
    const before = JSON.stringify(row)
    w.feeds.peg = { usd: 1.2, age: 10 }
    const again = await w.poll(w.tl.tickTime(0) + 60)
    assert.deepEqual(again.picks, result.picks)
    assert.deepEqual(w.reads, [])
    assert.equal(JSON.stringify(w.ticks.find((r) => r.tick === 0)), before)
  })
})

describe("[162 A] the coordinator's side of the answer { price, bandAdd, peg }", () => {
  const { basket, legs } = makeBasket(2, { t0: T0, tokens: [BASE.WETH, BASE.CBBTC, BASE.EURC], weights: [1, 1, 1], stableLeg: 2 })
  const at = basketTimeline(basket).tickTime(0) + 1
  async function decide(answerOf) {
    const rows = []
    const result = await coordinateBasket(
      { basket: through(basket), orders: through(legs), inFlight: [] },
      {
        now: () => at,
        chainId: 8453,
        db: {
          readTicks: async () => [],
          insertTick: async (row) => {
            rows[rows.length] = through(row)
            return through(row)
          },
          setBasketStatus: async () => true,
        },
        resolvePrice: async (token) => answerOf(basket.leg2_token_out === token ? 2 : 0),
      },
    )
    return { result, rows }
  }

  test("a peg that is not a positive finite number is no answer: nothing is decided, nothing is written, and it is never read as 1", async () => {
    for (const peg of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1.08", null, true]) {
      const { result, rows } = await decide((leg) => ({ price: leg === 2 ? 1.08 : 100, source: "test", bandAdd: 0.004, ...(leg === 2 ? { peg } : {}) }))
      assert.equal(result.reason, R.PRICE_ERROR, String(peg))
      assert.match(result.detail, /leg 2: .*peg/)
      assert.deepEqual(rows, [])
    }
  })

  test("only the stable leg's peg is used; with none the row is the one before", async () => {
    const other = await decide((leg) => ({ price: 100, source: "test", ...(leg === 2 ? { price: 1.001, bandAdd: 0.003 } : { peg: 55 }) }))
    assert.equal(other.result.failClosed, false, other.result.detail)
    assert.deepEqual(other.rows[0].per_leg[2], { variation: null, protected: false, inBand: true, reason: LEG_REASONS.NOT_DUE })
    assert.ok(!JSON.stringify(other.rows).includes("peg"))
  })
})
