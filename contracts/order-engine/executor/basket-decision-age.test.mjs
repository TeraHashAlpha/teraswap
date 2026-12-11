// [goal 162 B, owner decision 2026-12-11] A basket DECISION accepts a source quote up to 3 600 s old
// (BASKET_DECISION_MAX_AGE_SEC); the ordinary path (the floor of every fill, a leg's included) keeps its own limit.
//
//   1. the limit itself, per source, at the second, beside the ordinary context's on the same quotes;
//   2. the SHIPPED cycle (its setTimeout faked): a leg picked on 50-minute-old prices, with nothing fresher to be had, goes through the
//      execution path exactly as an ordinary DCA order with no fresh price does (ADR-024: skipped this cycle, untouched);
//   3. the stable leg's own feed keeps its maxStaleness.
//
// Run: node --test contracts/order-engine/executor/basket-decision-age.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { makeRow } from "./executor-cycle.fixture.mjs"
import { BASE, BASE_FEEDS, makeBasket } from "./basket.fixture.mjs"
import { basketWorld, cycleOnFakeTimers, loadedAt } from "./basket-cycle.fixture.mjs"
import * as basketPrices from "./basket-prices.js"
import { MAX_PRICE_AGE_SEC } from "./order-floor.js"
import { createCycleQuoteContext } from "./price-sources.js"

const NOW = 1_800_000_000
const V3 = `0x${"c3".repeat(20)}`
const realRandom = Math.random
const realFetch = globalThis.fetch
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
  globalThis.fetch = realFetch
  delete process.env.MAX_PRICE_AGE_SEC
})

/** The three sources of WETH at 3 000 USD, each `age` seconds old (null: that source answers nothing). */
function sources({ chainlink = null, defillama = null, coingecko = null }) {
  globalThis.fetch = async (url) => {
    const at = String(url)
    const body = at.startsWith("https://coins.llama.fi/")
      ? { coins: defillama === null ? {} : { [`base:${BASE.WETH}`]: { price: 3000, timestamp: NOW - defillama } } }
      : coingecko === null
        ? {}
        : { [BASE.WETH]: { usd: 3000, last_updated_at: NOW - coingecko } }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
  }
  return {
    async readContract({ functionName }) {
      if (functionName === "tokenUsdFeeds") return [BASE_FEEDS[BASE.WETH], 8, 18, 0n, true]
      if (chainlink === null) throw new Error("no round")
      return [1n, 300_000_000_000n, 0n, BigInt(NOW - chainlink), 1n]
    },
  }
}
const decisionPrice = (ages) => {
  const publicClient = sources(ages)
  return basketPrices.createBasketPriceResolver({ chainId: 8453, publicClient, v3Address: V3, tokens: [BASE.WETH], nowSec: () => NOW })(BASE.WETH, { stable: false, chainId: 8453 })
}
const ordinaryQuotes = async (ages) => {
  const publicClient = sources(ages)
  const ctx = createCycleQuoteContext({ chainId: 8453, publicClient, v3Address: V3, now: () => NOW })
  return (await ctx.legQuotes(BASE.WETH)).map((q) => q.source).sort()
}

describe("[162 B] the limit: 3 600 s for a basket decision, the ordinary context's own for everything else", () => {
  test("each source's quote is accepted at 3 600 s and absent at 3 601 s (with one fresh source beside it, so the quorum tells)", async () => {
    assert.equal(basketPrices.BASKET_DECISION_MAX_AGE_SEC, 3_600)
    const pairs = [["chainlink", "defillama"], ["defillama", "coingecko"], ["coingecko", "chainlink"]]
    for (const [aged, fresh] of pairs) {
      const at = await decisionPrice({ [aged]: 3_600, [fresh]: 5 })
      assert.deepEqual(at, { price: 3000, source: `quorum:${[aged, fresh].sort().join("+")}` }, `${aged} at 3 600 s`)
      assert.deepEqual(await decisionPrice({ [aged]: 3_601, [fresh]: 5 }), { price: null }, `${aged} at 3 601 s`)
    }
  })

  test("the ordinary context on the same quotes: 600 s, not one second more", async () => {
    assert.equal(MAX_PRICE_AGE_SEC, 600)
    assert.deepEqual(await ordinaryQuotes({ chainlink: 600, defillama: 600, coingecko: 600 }), ["chainlink", "coingecko", "defillama"])
    assert.deepEqual(await ordinaryQuotes({ chainlink: 601, defillama: 601, coingecko: 601 }), [])
  })

  test("it is a constant, not the environment's: MAX_PRICE_AGE_SEC moves the ordinary context and never the decision's limit", async () => {
    for (const value of ["30", "86400"]) {
      process.env.MAX_PRICE_AGE_SEC = value
      assert.ok((await decisionPrice({ chainlink: 3_600, defillama: 3_600 })).price, value)
      assert.deepEqual(await decisionPrice({ chainlink: 3_601, defillama: 3_601 }), { price: null }, value)
    }
    assert.deepEqual(await ordinaryQuotes({ chainlink: 3_601 }), ["chainlink"], "86 400 s there: the operator's setting, as before")
  })
})

// ── the shipped cycle ────────────────────────────────────────────────────────────────────────────
const AGED = 50 * 60
const short = (id) => `${id.slice(0, 8)}...`
/** What the keeper did with one order since `from`: its log lines (ids replaced) and every write to its row (no times). */
function traceOf(world, row, from) {
  const logs = world.logs.slice(from.logs).filter((l) => l.includes(short(row.id)))
  const writes = world.db.requests
    .slice(from.requests)
    .filter((r) => r.method !== "GET" && r.table === "orders" && r.search.includes(row.id))
    .map((r) => ({ method: r.method, search: r.search.replaceAll(row.id, "ID"), body: { ...r.body, updated_at: undefined } }))
  return { logs: logs.map((l) => l.replaceAll(short(row.id), "ID...")), writes }
}
const bookmark = (world) => ({ logs: world.logs.length, requests: world.db.requests.length })

/** A world with one basket (tick 0 due now; leg 0 is WETH) and one ordinary WETH DCA order, both ready on the chain. The
 *  two rows have ids that share no first 8 characters, so a log line names one of them. */
async function agedWorld(age) {
  const { loaded, nowSec } = await loadedAt()
  const made = makeBasket(1, { firstBuy: "now", t0: nowSec - 100, tokens: [BASE.WETH, BASE.CBBTC, BASE.USDT] })
  made.legs.forEach((leg, i) => {
    leg.id = `1e90000${i}${leg.id.slice(8)}`
  })
  const ordinary = makeRow(9, { type: "dca", tokenOut: BASE.WETH })
  const world = await basketWorld({ loaded, rows: [ordinary], baskets: [made] })
  for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
  world.chain.priceAgeSec = age
  world.api.priceAgeSec = age
  return { world, leg: made.legs[0], ordinary }
}

describe("[162 B] the shipped cycle with every source 50 minutes old", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }))
  afterEach(() => mock.timers.reset())

  test("the basket is decided, its pick goes to the ordinary path, and there it is an ordinary DCA order with no fresh price: skipped, untouched, the same lines and writes, three cycles in a row", async () => {
    const { world, leg, ordinary } = await agedWorld(AGED)
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      const from = bookmark(world)
      await cycleOnFakeTimers(world)
      assert.equal(world.db.tables.basket_ticks.length, 1, "decided once")
      const [tick] = world.db.tables.basket_ticks
      assert.equal(tick.leg0_price, 3000, "on the 50-minute-old price")
      assert.deepEqual(tick.picks, [{ leg: 0, kind: "select", slot: 1 }])
      const legTrace = traceOf(world, leg, from)
      const ordinaryTrace = traceOf(world, ordinary, from)
      assert.deepEqual(legTrace.logs, ordinaryTrace.logs, `cycle ${cycle}`)
      assert.deepEqual(legTrace.writes, ordinaryTrace.writes, `cycle ${cycle}`)
      assert.ok(legTrace.logs.some((l) => l.includes(`DCA fill SKIPPED (no price quorum)`) && l.includes(`consecutive skips=${cycle}; order untouched`)), legTrace.logs.join("\n"))
      assert.deepEqual(legTrace.writes.map((w) => w.body.status), ["executing", "active"], "locked, then unlocked")
    }
    assert.deepEqual(world.chain.fills, [], "no fill on an old price, for either")
    for (const row of [leg, ordinary].map((r) => world.db.row(r.id))) {
      assert.deepEqual([row.status, row.consecutive_failures, row.dca_executed, row.error], ["active", 0, 0, null])
    }
    // Prices come back while the tick is current: the stored pick runs, as the ordinary order does.
    world.chain.priceAgeSec = 0
    world.api.priceAgeSec = 0
    await cycleOnFakeTimers(world)
    assert.deepEqual(world.chain.fills.map((f) => f.nonce).sort(), [leg, ordinary].map((r) => String(r.order_data.nonce)).sort())
    assert.equal(world.db.tables.basket_ticks.length, 1, "and the tick was not decided again")
  })

  test("over the hour there is nothing to decide on: the tick is idle (no_price), and no leg reaches the path", async () => {
    // 10 s under and over: the fixture serves the ages from the machine's clock, the cycle takes a moment
    const { world } = await agedWorld(3_610)
    await cycleOnFakeTimers(world)
    const [tick] = world.db.tables.basket_ticks
    assert.deepEqual([tick.idle_reason, tick.picks, tick.leg0_price], ["no_price", [], null])
    const under = await agedWorld(3_590)
    await cycleOnFakeTimers(under.world)
    assert.equal(under.world.db.tables.basket_ticks[0].picks.length, 1)
  })

  test("the stable leg's own feed keeps its maxStaleness: at 50 minutes, registered with 300 s, it is not used; the quorum's price is, with nothing added", async () => {
    const { world } = await agedWorld(AGED)
    await cycleOnFakeTimers(world)
    const [tick] = world.db.tables.basket_ticks
    assert.equal(tick.leg2_price, 1.0002)
    assert.equal(tick.leg2_price_source, "quorum:chainlink+coingecko+defillama")
    assert.equal(tick.band_add, 0)
  })
})
