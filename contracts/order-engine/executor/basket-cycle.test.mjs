// [goal 158 details B.7, B.8] The SHIPPED cycle (executor.js, loaded by the cycle fixture) with the basket tables
// present: the order of work is the reconcile, then the baskets, then the scan, then the execution path; the decision
// prices come from the keeper's own sources (Chainlink through the cycle's client, DefiLlama, CoinGecko) and the stable
// leg's from its own feed with the table's deviation threshold.
//
// Run: node --test contracts/order-engine/executor/basket-cycle.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { makeRow } from "./executor-cycle.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { basketWorld, loadedAt, recordOrder } from "./basket-cycle.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

describe("B.8: reconcile, then baskets, then the scan, then execution", () => {
  test("the basket reads and the journal write come after the active-orders read and before the first canExecute of the cycle", async () => {
    const { loaded, nowSec } = await loadedAt()
    const world = await basketWorld({ loaded, rows: [makeRow(1), makeRow(2)], baskets: [makeBasket(1, { firstBuy: "now", t0: nowSec - 100 })] })
    for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
    const events = recordOrder(world)
    await world.cycle()
    const at = (pred) => events.findIndex(pred)
    const scanRead = at((e) => e === "db GET orders")
    const basketRead = at((e) => e === "db GET baskets")
    const journalRead = at((e) => e === "db GET basket_ticks")
    const journalWrite = at((e) => e === "db POST basket_ticks")
    const firstAsk = at((e) => e === "chain call call" || e === "chain readContract canExecute")
    assert.ok(scanRead >= 0 && basketRead > scanRead, events.join("\n"))
    assert.ok(journalRead > basketRead && journalWrite > journalRead, events.join("\n"))
    assert.ok(firstAsk > journalWrite, `the scan asked before the baskets were decided:\n${events.join("\n")}`)
    assert.deepEqual(world.db.unexpected, [])
    assert.equal(world.db.tables.basket_ticks.length, 1)
  })
})

describe("B.7: the decision prices are the keeper's own", () => {
  test("WETH and cbBTC: the quorum of Chainlink (the cycle's client), DefiLlama and CoinGecko; USDT: its own feed with bandAdd 0.003", async () => {
    const { loaded, nowSec } = await loadedAt()
    const world = await basketWorld({ loaded, rows: [makeRow(1)], baskets: [makeBasket(1, { firstBuy: "now", t0: nowSec - 100 })] })
    const events = recordOrder(world)
    await world.cycle()
    const [row] = world.db.tables.basket_ticks
    assert.equal(row.leg0_price, 3000)
    assert.equal(row.leg0_price_source, "quorum:chainlink+coingecko+defillama")
    assert.equal(row.leg1_price, 90_000)
    assert.equal(row.leg2_price, 1.0002)
    assert.equal(row.leg2_price_source, "chainlink-own-feed")
    assert.equal(row.band_add, 0.003)
    assert.ok(events.includes("chain readContract tokenUsdFeeds") && events.includes("chain readContract latestRoundData"))
    assert.deepEqual(world.other, [], "no host the keeper does not already use")
  })
})
