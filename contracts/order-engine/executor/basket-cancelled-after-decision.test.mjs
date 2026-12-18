// [goal 184 C4] A pick is not sent when its basket was cancelled after the decision. The cycle's basket step decides the
// picks from the baskets it read; a pick runs later in the same cycle, through the execution path. Before its lock, the
// keeper reads the pick's row again (goal 168, readPickRowAgain) and now, with it, the pick's BASKET (basket-db.js
// readBasketStatus: `baskets?id=eq.<id>&chain_id=eq.<chain>&select=id,status`). A basket whose status is no longer
// `active` (the API's `cancelled`, or the coordinator's `completed` / `expired`), or a basket that cannot be read: the
// pick is not sent, its line says why. The decision journal is not rewritten.
// On origin/main the basket is not read again: a basket cancelled between the decision and the send had its pick sent.
//
// Run: node --test contracts/order-engine/executor/basket-cancelled-after-decision.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { cycleAt, legWorld, sendsOf } from "./basket-leg-send.fixture.mjs"
import { createBasketDb } from "./basket-db.js"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** The GET that reads a pick's row again before its lock (readPickRowAgain). */
const isPickReread = (req, id) => req.method === "GET" && req.table === "orders" && req.search.startsWith(`?id=eq.${id}&status=eq.active`)
/** The GET that reads the pick's basket again (readBasketStatus). */
const isBasketReread = (req, basketId) => req.method === "GET" && req.table === "baskets" && req.search.startsWith(`?id=eq.${basketId}&chain_id=eq.`) && req.search.endsWith("&select=id,status")

const journalOf = (world, basketId) => JSON.stringify(world.db.tables.basket_ticks.filter((r) => r.basket_id === basketId))

describe("[184 C4] a pick whose basket left `active` after the decision is not sent", () => {
  for (const status of ["cancelled", "expired", "completed"]) {
    test(`the basket is ${status} between the decision and the lock: nothing sent, the line says why, the journal as decided`, async () => {
      const { world, made, t0 } = await legWorld()
      const basket = made[0].basket
      const legs = made[0].legs
      let journal = null
      world.db.fail = (req) => {
        if (journal === null && legs.some((l) => isPickReread(req, l.id))) {
          journal = journalOf(world, basket.id) // the decision is stored before any pick runs
          world.db.tables.baskets.find((b) => b.id === basket.id).status = status
        }
        return null
      }
      await cycleAt(world, t0, 0, 100)
      assert.ok(journal !== null && journal !== "[]", "control: the decision was stored and a pick reached its re-read")
      for (const leg of legs) assert.equal(sendsOf(world, leg).length, 0, `leg ${leg.id.slice(0, 8)}: nothing sent`)
      assert.ok(world.logs.some((l) => l.includes(`Split DCA leg NOT run: its basket is ${status} since the decision: the pick is not sent`)), "the line")
      assert.equal(journalOf(world, basket.id), journal, "the decision journal is not rewritten")
      for (const leg of legs) assert.equal(world.db.row(leg.id).status, "active", "no leg row was locked")
    })
  }

  test("the basket cannot be read again: nothing sent, the line says why", async () => {
    const { world, made, t0 } = await legWorld()
    const basket = made[0].basket
    world.db.fail = (req) => (isBasketReread(req, basket.id) ? { status: 503 } : null)
    await cycleAt(world, t0, 0, 100)
    for (const leg of made[0].legs) assert.equal(sendsOf(world, leg).length, 0)
    assert.ok(world.logs.some((l) => /Split DCA leg NOT run: its basket cannot be read again \(.+\): the pick is not sent/.test(l)), "the line")
  })

  test("control: the basket still active: the picks are sent as before, one basket read per pick, beside its row's", async () => {
    const { world, made, t0 } = await legWorld()
    const basket = made[0].basket
    await cycleAt(world, t0, 0, 100)
    const sent = made[0].legs.map((l) => sendsOf(world, l).length)
    assert.ok(sent.reduce((a, b) => a + b, 0) >= 1, `control: picks sent at tick 0: ${sent}`)
    const rereads = world.db.requests.filter((r) => made[0].legs.some((l) => isPickReread(r, l.id))).length
    const basketReads = world.db.requests.filter((r) => isBasketReread(r, basket.id)).length
    assert.equal(basketReads, rereads, "one basket read per pick re-read")
  })
})

describe("[184 C4] basket-db.js readBasketStatus: the status, or a rejection", () => {
  const ID = "00000000-0000-4000-b000-000000000001"
  const answering = (status, body) => {
    const asked = []
    const db = createBasketDb({
      chainId: 8453,
      supabaseFetch: async (path) => {
        asked.push(path)
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
      },
    })
    return { db, asked }
  }
  test("one row of that basket: its status; the request names its columns and this chain", async () => {
    const { db, asked } = answering(200, [{ id: ID, status: "cancelled" }])
    assert.equal(await db.readBasketStatus(ID), "cancelled")
    assert.deepEqual(asked, [`baskets?id=eq.${ID}&chain_id=eq.8453&select=id,status`])
  })
  for (const [name, status, body] of [
    ["no row (not this chain's, or gone)", 200, []],
    ["two rows", 200, [{ id: ID, status: "active" }, { id: ID, status: "active" }]],
    ["another basket's row", 200, [{ id: "00000000-0000-4000-b000-000000000002", status: "active" }]],
    ["a row with no status", 200, [{ id: ID }]],
    ["not a list", 200, { id: ID, status: "active" }],
    ["a 503", 503, { message: "x" }],
  ]) {
    test(`${name}: rejects`, async () => {
      const { db } = answering(status, body)
      await assert.rejects(db.readBasketStatus(ID))
    })
  }
  test("an id that is not an id: rejects before any request", async () => {
    const { db, asked } = answering(200, [])
    await assert.rejects(db.readBasketStatus("x'); drop"))
    assert.deepEqual(asked, [])
  })
})
