// [goal 158 details B.1, B.2, C.3, F.3] The SHIPPED cycle with Split DCA legs among its rows:
//   B.1 a leg that is not a pick of this cycle is never asked, never ready, never executed; a pick is asked through the
//       scan's own path and executed; ordinary rows go on
//   B.2 a pick whose tick ends between the scan and the lock is refused before the lock; so is a pick whose row,
//       read again just before the lock, another process has run or holds, or that cannot be read again
//   C.3 tables missing: a row with basket_id is never executed
//   F.3 the same signed order stored again as an ordinary row is never executed on the ordinary path
//
// Run: node --test contracts/order-engine/executor/basket-legs-cycle.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { makeRow } from "./executor-cycle.fixture.mjs"
import { makeBasket, uuidOf } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"

const T = 86_400
const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

const EXPORTS = [...BASKET_EXPORTS, "scanState"]
const nonceOf = (row) => String(row.order_data.nonce)
const asked = (world) => new Set(world.chain.calls.flatMap((c) => (c.kind === "registry" ? [] : c.ids)))
const filled = (world) => world.chain.fills.map((f) => f.nonce)
/** The legs the journal picked, as order ids (every row stored so far). */
const pickedIds = (world, basket, legs) => new Set(world.db.tables.basket_ticks.filter((r) => r.basket_id === basket.id).flatMap((r) => (r.picks ?? []).map((p) => legs[p.leg].id)))

async function oneBasket({ rows = [makeRow(1), makeRow(2)], tables = "present", extraRows = [] } = {}) {
  const { loaded, nowSec } = await loadedAt(EXPORTS)
  const b = makeBasket(1, { firstBuy: "now", t0: nowSec - 100, cadence: T })
  const world = await basketWorld({ loaded, rows: [...rows, ...extraRows], baskets: [b], tables })
  for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
  return { world, ...b }
}

describe("B.1: only this cycle's picks are asked", () => {
  test("tick 0: the picked legs are asked and executed; the others are never asked, never ready; the ordinary rows execute", async () => {
    const { world, basket, legs } = await oneBasket()
    await world.cycle()
    const picks = pickedIds(world, basket, legs)
    assert.ok(picks.size >= 1)
    for (const leg of legs) {
      if (picks.has(leg.id)) assert.ok(filled(world).includes(nonceOf(leg)), "a pick is executed")
      else {
        assert.ok(!asked(world).has(nonceOf(leg)), `leg ${nonceOf(leg)} was asked without a pick`)
        assert.ok(!world.mod.scanState.ready.has(leg.id), "a non-pick leg is never ready")
      }
    }
    assert.ok(filled(world).includes("1000001") && filled(world).includes("1000002"), "the ordinary rows executed")
  })

  test("the rest of tick 0 (each pick executed): no leg is asked again, in 20 cycles", async () => {
    const { world, legs } = await oneBasket()
    await world.cycle()
    const before = world.chain.calls.length
    for (let c = 0; c < 20; c++) await world.cycle()
    const later = new Set(world.chain.calls.slice(before).flatMap((c) => c.ids))
    for (const leg of legs) assert.ok(!later.has(nonceOf(leg)))
    assert.equal(world.db.tables.basket_ticks.length, 1)
  })

  test("a pick left on the ready list (its path read failed) is not a pick of the next cycle (no basket read): it leaves the ready list, unasked", async () => {
    const { world, basket, legs } = await oneBasket({ rows: [] })
    // the path's own read of every leg fails: picked and ready, never executed
    world.chain.fail = (info) => (info.kind === "path" ? new Error("path read down") : null)
    await world.cycle()
    const picks = [...pickedIds(world, basket, legs)]
    assert.ok(picks.length >= 1)
    assert.ok(picks.every((id) => world.mod.scanState.ready.has(id)), "the picks are ready")
    assert.deepEqual(filled(world), [])
    // next cycle, same tick: the basket read fails, so this cycle has no pick at all
    world.chain.fail = () => null
    world.db.fail = (req) => (req.table === "baskets" ? { status: 503 } : null)
    const before = world.chain.calls.length
    await world.cycle()
    const askedNow = new Set(world.chain.calls.slice(before).flatMap((c) => c.ids))
    for (const leg of legs) assert.ok(!askedNow.has(nonceOf(leg)), "a leg was asked in a cycle with no pick")
    for (const id of picks) assert.ok(!world.mod.scanState.ready.has(id), "a leg that is not a pick of this cycle is still on the ready list")
    assert.deepEqual(filled(world), [])
    // the read answers again, the tick is still current: the same picks are offered, asked and executed
    world.db.fail = () => null
    await world.cycle()
    for (const id of picks) assert.ok(filled(world).includes(nonceOf(legs.find((l) => l.id === id))))
  })
})

describe("B.2: the check before the lock", () => {
  test("the tick ends between the scan and the path: the pick is refused before the lock (no lock write, no transaction)", async () => {
    const { world, basket, legs } = await oneBasket({ rows: [] })
    // the scan's ask is the last thing before the path: the clock passes into tick 1 there
    world.chain.fail = (info) => {
      if (info.kind === "multicall") world.clock.now += T * 1000
      return null
    }
    await world.cycle()
    const picks = [...pickedIds(world, basket, legs)]
    assert.ok(picks.length >= 1)
    assert.deepEqual(filled(world), [])
    const locks = world.db.writes().filter((w) => w.table === "orders" && w.body?.status === "executing")
    assert.deepEqual(locks, [], "no leg was locked")
    assert.ok(world.logs.some((l) => /Split DCA leg NOT run: tick 0 has ended \(the clock says tick 1\)/.test(l)))
  })

  // The path's rows are read once, before its loop (readRowsForPath). Whatever another keeper process does to a pick's
  // row after that read is what the check reads again, just before the lock (F.1 found two processes running one pick
  // twice through that gap).
  async function afterPathRead(change) {
    const { world, basket, legs } = await oneBasket({ rows: [] })
    const base = world.db.handle
    world.db.handle = async (url, init = {}) => {
      const res = await base(url, init)
      const id = url.searchParams.get("id") ?? ""
      if (url.pathname.endsWith("/orders") && (init.method ?? "GET") === "GET" && id.startsWith("in.") && url.searchParams.get("select") === "*") {
        const picked = pickedIds(world, basket, legs)
        for (const leg of legs.filter((l) => picked.has(l.id))) change(world, world.db.tables.orders.find((o) => o.id === leg.id))
      }
      return res
    }
    await world.cycle()
    const picks = [...pickedIds(world, basket, legs)]
    assert.ok(picks.length >= 1, "tick 0 picked a leg")
    const locks = world.db.writes().filter((w) => w.table === "orders" && w.body?.status === "executing")
    return { world, legs, picks, locks }
  }

  test("another process ran the pick after this path read its rows: the row read again says so; refused before the lock", async () => {
    const { world, locks } = await afterPathRead((w, row) => {
      // the other process's whole fill: the chain's count, the interval, the row
      const hash = row.order_hash.toLowerCase()
      w.chain.dcaCount.set(hash, (w.chain.dcaCount.get(hash) ?? 0) + 1)
      w.chain.set(row, { ready: false, reason: "DCA interval not reached" })
      row.dca_executed += 1
    })
    assert.deepEqual(locks, [], "no leg was locked")
    assert.deepEqual(filled(world), [])
    assert.ok(world.logs.some((l) => /Split DCA leg NOT run: the pick has run already \(dca_executed is 1, the pick was made at 0\)/.test(l)))
  })

  test("another process holds the pick's row (executing): refused before the lock", async () => {
    const { world, locks } = await afterPathRead((_w, row) => {
      row.status = "executing"
    })
    assert.deepEqual(locks, [], "no leg was locked")
    assert.deepEqual(filled(world), [])
    assert.ok(world.logs.some((l) => /Split DCA leg NOT run: the row is no longer active/.test(l)))
  })

  test("the row cannot be read again: refused before the lock (fail closed)", async () => {
    const { world, basket, legs } = await oneBasket({ rows: [] })
    world.db.fail = (req) => (req.table === "orders" && req.method === "GET" && (req.params.get("id") ?? "").startsWith("eq.") ? { status: 503 } : null)
    await world.cycle()
    assert.ok(pickedIds(world, basket, legs).size >= 1)
    const locks = world.db.writes().filter((w) => w.table === "orders" && w.body?.status === "executing")
    assert.deepEqual(locks, [], "no leg was locked")
    assert.deepEqual(filled(world), [])
    assert.ok(world.logs.some((l) => /Split DCA leg NOT run: the row cannot be read again \(HTTP 503\)/.test(l)))
  })
})

describe("C.3: the basket tables missing", () => {
  test("a row with basket_id (ready on chain) is never asked and never executed in 30 cycles; the ordinary rows execute", async () => {
    const { world, legs } = await oneBasket({ tables: "missing" })
    for (let c = 0; c < 30; c++) await world.cycle()
    for (const leg of legs) {
      assert.ok(!asked(world).has(nonceOf(leg)))
      assert.ok(!filled(world).includes(nonceOf(leg)))
    }
    assert.deepEqual(filled(world).sort(), ["1000001", "1000002"])
  })
})

describe("F.3: the same signed order stored twice", () => {
  for (const [name, change] of [
    ["with the real order hash", {}],
    ["with another order_hash text", { order_hash: `0x${"cd".repeat(32)}` }],
    ["stored as a limit order", { order_type: "limit" }],
  ]) {
    test(`a leg's signed order stored again as an ordinary row (${name}) is never asked or executed, over 3 ticks; the leg runs on its picks only`, async () => {
      const { loaded, nowSec } = await loadedAt(EXPORTS)
      const b = makeBasket(1, { firstBuy: "now", t0: nowSec - 100, cadence: T })
      const again = { ...structuredClone(b.legs[0]), id: uuidOf("9", 1), basket_id: null, ...change }
      const world = await basketWorld({ loaded, rows: [again], baskets: [b] })
      for (let tick = 0; tick < 3; tick++) {
        for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
        for (let c = 0; c < 4; c++) {
          await world.cycle()
          assert.ok(!world.mod.scanState.ready.has(again.id), "the row stored again is never ready")
        }
        world.clock.now += T * 1000 - 4 * 30_000
      }
      const legFills = world.chain.fills.filter((f) => f.nonce === nonceOf(b.legs[0])).length
      const picks0 = world.db.tables.basket_ticks.flatMap((r) => r.picks.filter((p) => p.leg === 0)).length
      assert.ok(picks0 >= 1, "the row stored again (basket_id null) does not block the basket: leg 0 was picked")
      assert.equal(legFills, picks0, "the signed order executed exactly as often as leg 0 was picked: never on the ordinary path")
      assert.equal(world.db.row(b.legs[0].id).dca_executed, legFills, "each fill was the leg's own row")
      assert.equal(world.db.row(again.id).dca_executed, 0, "the row stored again was never the one executed")
      assert.ok(!world.db.writes().some((w) => w.search.includes(again.id) && w.body?.status === "executing"), "never locked")
    })
  }
})

describe("F.3: the same signed order stored again AS A LEG OF THE SAME BASKET", () => {
  test("four rows of the basket by leg hash: the basket is blocked (the coordinator's exactly-three rule), nothing is asked or executed", async () => {
    const { loaded, nowSec } = await loadedAt(EXPORTS)
    const b = makeBasket(1, { firstBuy: "now", t0: nowSec - 100, cadence: T })
    const again = { ...structuredClone(b.legs[0]), id: uuidOf("9", 2) }
    const world = await basketWorld({ loaded, rows: [again], baskets: [b] })
    for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
    for (let c = 0; c < 4; c++) await world.cycle()
    assert.deepEqual(world.db.tables.basket_ticks, [], "no decision")
    assert.deepEqual(filled(world), [])
    for (const row of world.db.tables.orders) assert.ok(!asked(world).has(nonceOf(row)))
  })
})

// [goal 158b §1, audit A118 S-1] CHANGED EXPECTATION: WHILE NO BASKET READ HAS ANSWERED, AN ORDINARY SIGNED V3 DCA ROW
// (basket_id NULL) IS ASKED AND EXECUTED AS ON origin/main; ONLY THE ROWS WITH basket_id (THE LEGS) ARE HELD. Round 1
// asserted the opposite ("every signed V3 DCA row is held (never asked) until a read answers"): that hold stopped
// ordinary DCA for as long as the basket read failed.
describe("tables there, no basket read answered yet (a new process: no good read in it)", () => {
  test("an ordinary V3 DCA row is asked and executed; the legs (basket_id set) are held, never asked", async () => {
    const dcaRow = makeRow(3, { type: "dca" })
    const { world, legs } = await oneBasket({ extraRows: [dcaRow] })
    world.db.fail = (req) => (req.table === "baskets" ? { status: 503 } : null)
    await world.cycle()
    assert.ok(asked(world).has(nonceOf(dcaRow)), "an ordinary V3 DCA row is asked while no basket read answered")
    assert.ok(filled(world).includes(nonceOf(dcaRow)), "and executed")
    assert.ok(filled(world).includes("1000001"))
    for (const leg of legs) assert.ok(!asked(world).has(nonceOf(leg)), "a leg is never asked while no read answered")
    assert.deepEqual(world.db.tables.basket_ticks, [])
  })

  test("after a good read, failed reads keep the last good leg hashes: a copy of a leg with basket_id null stays held", async () => {
    const { loaded, nowSec } = await loadedAt(EXPORTS)
    const b = makeBasket(1, { firstBuy: "now", t0: nowSec - 100, cadence: T })
    const again = { ...structuredClone(b.legs[0]), id: uuidOf("9", 3), basket_id: null }
    const world = await basketWorld({ loaded, rows: [again], baskets: [b] })
    for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
    await world.cycle() // a good read: the copy is known by its computed hash
    const before = world.chain.calls.length
    const fillsBefore = filled(world).length
    world.db.fail = (req) => (req.table === "baskets" ? { status: 503 } : null)
    for (let c = 0; c < 5; c++) await world.cycle()
    const later = new Set(world.chain.calls.slice(before).flatMap((x) => x.ids))
    assert.ok(!later.has(nonceOf(again)), "the copy (and its leg) was asked while the reads failed")
    assert.equal(filled(world).length, fillsBefore, "nothing ran while the reads failed")
    assert.equal(world.db.row(again.id).dca_executed, 0, "the copy never ran")
    assert.ok(!world.db.writes().some((w) => w.search.includes(again.id) && w.body?.status === "executing"), "the copy was never locked")
  })
})
