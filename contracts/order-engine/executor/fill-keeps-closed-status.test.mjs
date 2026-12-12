// [goal 167 C] Recording a fill never moves a row out of `cancelled`, `expired` or `failed`; the fill is still recorded
// (its execution row, `dca_executed`, the transaction). Through the SHIPPED cycle (setTimeout faked), for the three
// writers that record a fill: the order loop's DCA patch, its Limit / Stop-Loss patch, and the reconcile's patch.
//
// Audit A121 (pre-existing, executor.js about :1943 on main): an order cancelled while its transaction is in flight returns
// to `active` (or `executed`) once the fill is recorded, which for Split DCA undoes a basket cancellation.
// How a row gets there while its transaction is in flight does not matter to the rule; in production: the user cancels a
// row the keeper left `active` after a lost receipt (held for reconcile), or the stale unlock returned a locked row to
// `active` and the user cancelled it, or a row past its expiry was expired. The tests make the change directly in the
// database at that moment.
//
// Run: node --test contracts/order-engine/executor/fill-keeps-closed-status.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, cycleOnFakeTimers } from "./basket-cycle.fixture.mjs"
import { T, contractGate, cycleAt, executionsOf, legWorld, sendsOf } from "./basket-leg-send.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const START = Date.parse("2026-12-01T00:00:00.000Z")

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** The API's cancel of an order (`src/app/api/orders/[id]/route.ts`: only a row still `active`). */
function apiCancel(world, id) {
  const row = world.db.row(id)
  if (row.status === "active") row.status = "cancelled"
}

/** A world of ordinary orders on the V3 executor, the chain's DCA gate installed. */
async function ordinaryWorld(rows) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  contractGate(world)
  return world
}

/** One shipped cycle `sec` seconds after START (the chain's gate applied; a Limit row is ready until it has filled). */
async function cycleAtSec(world, sec) {
  world.clock.now = START + sec * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  for (const row of world.db.tables.orders) {
    if (row.order_type === "limit") world.chain.set(row, world.chain.fills.some((f) => f.nonce === String(row.order_data.nonce)) ? { ready: false, reason: "Price condition not met" } : { ready: true })
  }
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}

/** While the keeper waits for its transaction's receipt, `change(row)` is made to the row in the database, once. */
function duringReceiptWait(world, id, change) {
  let done = false
  world.chain.fail = (info) => {
    if (!done && info.method === "waitForTransactionReceipt") {
      done = true
      change(world.db.row(id))
    }
    return null
  }
}

describe("[167 C] a fill recorded on a row that left active or executing", () => {
  test("C1: a basket cancelled while its leg's transaction is in flight: the leg stays cancelled with its fill, no leg is bought again", async () => {
    const { world, made, t0 } = await legWorld()
    const legs = made[0].legs
    world.chain.receiptUnavailable = true
    await cycleAt(world, t0, 0, 100)
    world.chain.receiptUnavailable = false
    assert.equal(sendsOf(world, legs[0]).length, 1)
    assert.equal(world.db.row(legs[0].id).status, "active", "the lost receipt left the row active, held for reconcile")
    // the user cancels the basket: the basket and its legs still active
    world.db.tables.baskets.find((b) => b.id === made[0].basket.id).status = "cancelled"
    for (const leg of legs) apiCancel(world, leg.id)
    await cycleAt(world, t0, 0, 130) // the reconcile reads the receipt: the fill is recorded
    assert.equal(world.db.row(legs[0].id).status, "cancelled", "the fill did not undo the cancel")
    assert.equal(world.db.row(legs[0].id).dca_executed, 1, "the fill is counted")
    assert.equal(world.db.row(legs[0].id).tx_hash, sendsOf(world, legs[0])[0].hash)
    assert.deepEqual(executionsOf(world, legs[0]).map((e) => e.execution_number), [1], "its execution row")
    for (const tick of [1, 2, 3, 4, 5]) for (const offset of [100, T / 2 + 100]) await cycleAt(world, t0, tick, offset)
    for (const leg of legs) {
      assert.equal(world.db.row(leg.id).status, "cancelled", `leg ${leg.id.slice(0, 8)} stays cancelled`)
      assert.equal(sendsOf(world, leg).length, leg === legs[0] ? 1 : 0, "no leg is bought after the cancel")
    }
    assert.equal(world.db.tables.baskets.find((b) => b.id === made[0].basket.id).status, "cancelled")
  })

  // [goal 167 round 2, audit A122 S-6, mutant MC2] The first (conditioned) PATCH's answer cannot be read: a 200 whose body
  // was cut short (the connection dropped while it was read). Nothing tells the keeper whether the row moved, so the
  // second request is made (harmless on a row that did move: it names only the statuses the first one did not).
  test("C1b: a leg moved to cancelled in flight, the first PATCH's answer cut short: the fill is still recorded, the leg stays cancelled", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    duringReceiptWait(world, leg0.id, (row) => { row.status = "cancelled" })
    let cut = 0
    world.db.fail = (req) => {
      if (cut > 0 || req.method !== "PATCH" || req.table !== "orders" || !req.search.includes("status=in.(active,executing)") || !("tx_hash" in (req.body ?? {}))) return null
      cut++
      return { status: 200, body: '[{"id":"' } // the row is cancelled: PostgREST would have answered [] (no row moved)
    }
    await cycleAt(world, t0, 0, 100)
    assert.equal(cut, 1, "control: the fill's conditioned PATCH was answered with an unreadable body")
    const kept = world.db.requests.filter((r) => r.method === "PATCH" && r.table === "orders" && r.search.includes("status=not.in.(active,executing)"))
    assert.equal(kept.length, 1, "the second request was made")
    assert.equal(sendsOf(world, leg0).length, 1)
    assert.equal(world.db.row(leg0.id).status, "cancelled", "not moved back")
    assert.equal(world.db.row(leg0.id).dca_executed, 1, "the fill is counted")
    assert.equal(world.db.row(leg0.id).tx_hash, sendsOf(world, leg0)[0].hash)
    assert.deepEqual(executionsOf(world, leg0).map((e) => e.execution_number), [1], "its execution row")
  })

  test("C2a: an ordinary DCA order cancelled after its receipt was lost: the reconcile records the fill, the row stays cancelled", async () => {
    const dca = makeRow(1, { type: "dca", dcaTotal: 4 })
    const world = await ordinaryWorld([dca])
    world.chain.receiptUnavailable = true
    await cycleAtSec(world, 60)
    world.chain.receiptUnavailable = false
    assert.equal(world.db.row(dca.id).status, "active")
    apiCancel(world, dca.id)
    await cycleAtSec(world, 90)
    assert.equal(world.db.row(dca.id).status, "cancelled", "the reconcile kept the cancel")
    assert.equal(world.db.row(dca.id).dca_executed, 1)
    assert.deepEqual(executionsOf(world, dca).map((e) => e.execution_number), [1])
  })

  test("C2b: an ordinary DCA order's LAST chunk in flight when it is cancelled: the order loop records it, the row is not executed", async () => {
    const last = makeRow(2, { type: "dca", dcaTotal: 2 })
    const world = await ordinaryWorld([last])
    await cycleAtSec(world, 60)
    assert.equal(world.db.row(last.id).dca_executed, 1)
    duringReceiptWait(world, last.id, (row) => { row.status = "cancelled" })
    await cycleAtSec(world, 3_700)
    assert.equal(sendsOf(world, last).length, 2)
    assert.equal(world.db.row(last.id).status, "cancelled", "its total reached on a cancelled row: still cancelled")
    assert.equal(world.db.row(last.id).dca_executed, 2, "with its true count")
    assert.equal(world.db.row(last.id).executed_at ?? null, null)
    assert.deepEqual(executionsOf(world, last).map((e) => e.execution_number), [1, 2])
  })

  test("C2c: an ordinary DCA order's middle chunk in flight when it is cancelled: the order loop records it, the row stays cancelled", async () => {
    const mid = makeRow(4, { type: "dca", dcaTotal: 4 })
    const world = await ordinaryWorld([mid])
    duringReceiptWait(world, mid.id, (row) => { row.status = "cancelled" })
    await cycleAtSec(world, 60)
    assert.equal(world.db.row(mid.id).status, "cancelled", "not back to active")
    assert.equal(world.db.row(mid.id).dca_executed, 1)
    assert.deepEqual(executionsOf(world, mid).map((e) => e.execution_number), [1])
  })

  test("C2d: an ordinary Limit order cancelled while its transaction is in flight: recorded, not executed", async () => {
    const limit = makeRow(3, { type: "limit" })
    const world = await ordinaryWorld([limit])
    duringReceiptWait(world, limit.id, (row) => { row.status = "cancelled" })
    await cycleAtSec(world, 60)
    assert.equal(sendsOf(world, limit).length, 1)
    assert.equal(world.db.row(limit.id).status, "cancelled", "not executed")
    assert.equal(world.db.row(limit.id).tx_hash, sendsOf(world, limit)[0].hash, "the fill's transaction is recorded")
    assert.equal(executionsOf(world, limit).length, 1)
  })

  for (const [closed, error] of [["expired", null], ["failed", "insufficient_balance"]]) {
    const close = (row) => {
      row.status = closed
      if (error !== null) row.error = error
    }
    test(`C3 ${closed}: by the reconcile (DCA)`, async () => {
      const dca = makeRow(11, { type: "dca", dcaTotal: 4 })
      const world = await ordinaryWorld([dca])
      world.chain.receiptUnavailable = true
      await cycleAtSec(world, 60)
      world.chain.receiptUnavailable = false
      close(world.db.row(dca.id))
      await cycleAtSec(world, 90)
      assert.equal(world.db.row(dca.id).status, closed, "the reconcile kept it")
      assert.equal(world.db.row(dca.id).error ?? null, error)
      assert.equal(world.db.row(dca.id).dca_executed, 1)
      assert.deepEqual(executionsOf(world, dca).map((e) => e.execution_number), [1])
    })
    test(`C3 ${closed}: by the order loop (DCA, then Limit)`, async () => {
      const inFlight = makeRow(12, { type: "dca", dcaTotal: 4 })
      let world = await ordinaryWorld([inFlight])
      duringReceiptWait(world, inFlight.id, close)
      await cycleAtSec(world, 60)
      assert.equal(world.db.row(inFlight.id).status, closed, "the order loop kept it (DCA)")
      assert.equal(world.db.row(inFlight.id).dca_executed, 1)
      const limit = makeRow(13, { type: "limit" })
      world = await ordinaryWorld([limit])
      duringReceiptWait(world, limit.id, close)
      await cycleAtSec(world, 60)
      assert.equal(world.db.row(limit.id).status, closed, "the order loop kept it (Limit)")
      assert.equal(executionsOf(world, limit).length, 1)
    })
  }

  test("an order still active or executing moves as before: one request, the status included", async () => {
    const dca = makeRow(21, { type: "dca", dcaTotal: 2 })
    const limit = makeRow(22, { type: "limit" })
    const world = await ordinaryWorld([dca, limit])
    await cycleAtSec(world, 60)
    await cycleAtSec(world, 3_700)
    assert.equal(world.db.row(dca.id).status, "executed")
    assert.equal(world.db.row(dca.id).dca_executed, 2)
    assert.equal(world.db.row(limit.id).status, "executed")
    const fillPatches = world.db.requests.filter((r) => r.method === "PATCH" && r.table === "orders" && r.body && "tx_hash" in r.body)
    assert.equal(fillPatches.length, 3, "three fills, one patch each")
    for (const r of fillPatches) assert.ok(r.search.includes("status=in.(active,executing)"), r.search)
  })
})
