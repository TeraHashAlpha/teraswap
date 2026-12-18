// [goal 158b §5, audit A118 S-4 / S-5] The basket step on the "no active orders" path (its read and its status work, no
// price, no decision), against origin/main's executor.js for the ordinary work of that path; and the ONE boot line with
// the tables missing. Through the shipped keeper. This file imports nothing new in round 2, so it runs unchanged against
// round 1's e3b7a76b (the failing-first proof).
//
// Run: node --test contracts/order-engine/executor/basket-idle-path.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor } from "./executor-cycle.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { MAIN_COPY, START } from "./basket-read-failing.fixture.mjs"
import { isBootMarkedRead, withoutBootMarkedReads } from "./boot-marked-read.fixture.mjs"

const T = 86_400
const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

/** Every RPC the fake chain is asked, as `method:kind` (the price resolver's are `call:registry` and its feed reads). */
function recordRpc(world) {
  const seen = []
  const fail = world.chain.fail
  world.chain.fail = (info) => {
    seen[seen.length] = `${info.method}:${info.kind}`
    return fail(info)
  }
  return seen
}

/** A world with the basket tables present, the given baskets (made at the loaded clock), no ordinary row. */
async function idleWorld(make = () => [], { tables = "present" } = {}) {
  const { loaded, nowSec } = await loadedAt(BASKET_EXPORTS)
  const made = make(nowSec)
  const world = await basketWorld({ loaded, rows: [], baskets: made, tables, boot: false })
  world.db.tables.keeper_runtime_config.push({ chain_id: 8453, updated_at: null })
  await world.run((mod) => mod.bootBaskets())
  return { world, made }
}

const legRows = (world, m) => m.legs.map((l) => world.db.tables.orders.find((o) => o.id === l.id))
const statusWrites = (world) => world.db.writes().filter((w) => w.table === "baskets" && w.method === "PATCH").map((w) => w.body.status)

describe("158b §5 S-4: the basket step on the no-active-orders path", () => {
  test("every leg finished, no active order on the chain: the basket is completed in that cycle; no price, no decision, no RPC of its own", async () => {
    const { world, made } = await idleWorld((nowSec) => [makeBasket(1, { firstBuy: "now", t0: nowSec - 5 * T, cadence: T })])
    for (const row of legRows(world, made[0])) {
      row.status = "executed"
      row.dca_executed = row.dca_total
    }
    const control = await idleWorld()
    const rpc = recordRpc(world)
    const rpcControl = recordRpc(control.world)
    await world.cycle()
    await control.world.cycle()
    assert.ok(world.logs.some((l) => l.includes("  No active orders")), "the no-active-orders path")
    assert.deepEqual(statusWrites(world), ["completed"])
    assert.equal(world.db.tables.baskets[0].status, "completed")
    assert.deepEqual(world.db.tables.basket_ticks, [], "nothing decided")
    assert.deepEqual(rpc, rpcControl, "the same RPC as the chain without the basket: no price was asked")
    // [goal 162 C] CHANGED EXPECTATION: THE TAIL HAS ONE MORE NUMBER, `stopped=N` (LEGS OF THE ACTIVE BASKETS WHOSE ORDER IS
    // CANCELLED, EXPIRED OR FAILED WITH CHUNKS LEFT), BETWEEN `held` AND `basket_read_errors`; HERE AND BELOW.
    // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
    // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
    assert.match(world.lastLine("scan "), / baskets=1 decided=0 picks=0 blocked=0 held=0 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=0$/)
  })

  test("past its end with legs that did not finish (expired rows): the basket is expired in that cycle", async () => {
    const { world, made } = await idleWorld((nowSec) => [makeBasket(2, { firstBuy: "now", t0: nowSec - 30 * T, cadence: T })])
    for (const row of legRows(world, made[0])) row.status = "expired"
    await world.cycle()
    assert.deepEqual(statusWrites(world), ["expired"])
    assert.equal(world.db.tables.baskets[0].status, "expired")
    assert.deepEqual(world.db.tables.basket_ticks, [])
  })

  test("no price is ever asked on this path: three legs locked before t0 (the coordinator would ask) are refused, nothing written, no RPC of the basket's", async () => {
    // first_buy 'reference', t0 just past: before the first tick and before t0 + T / 2 the coordinator records the
    // reference prices, the one place it asks prices with no leg row active (each leg is 'executing', so executable)
    const { world, made } = await idleWorld((nowSec) => [makeBasket(3, { firstBuy: "reference", t0: nowSec - 100, cadence: T })])
    const lockedAt = new Date(world.clock.now).toISOString()
    for (const row of legRows(world, made[0])) {
      row.status = "executing"
      row.locked_at = lockedAt
      row.updated_at = lockedAt
    }
    const control = await idleWorld()
    const rpc = recordRpc(world)
    const rpcControl = recordRpc(control.world)
    // ONE cycle: the boot reconcile of this process releases rows left 'executing', so the next one is another path
    await world.cycle()
    await control.world.cycle()
    assert.ok(world.logs.some((l) => l.includes("  No active orders")))
    assert.deepEqual(world.db.tables.basket_ticks, [], "no reference row: no price, no decision")
    // The boot reconcile of the three 'executing' rows reads the chain (block, logs, nonces): ordinary work the empty
    // control world has no row for. The price reads are the registry batch and the feed reads: the same as the control.
    // [goal 168c R2-1] CHANGED EXPECTATION: EACH LEG THE BOOT RECONCILE RELEASES (NO FILL IN ITS WINDOW) HAS ITS EXECUTOR
    // COUNT READ ONCE (`dcaExecutions`, NOT A PRICE): A FOUND FILL HELD FOR A FAILED WRITE IS OLDER THAN THE WINDOW
    const priceShaped = (r) => r === "call:registry" || (r.startsWith("readContract:") && r !== "readContract:path" && r !== "readContract:dcaExecutions")
    assert.deepEqual(rpc.filter(priceShaped), rpcControl.filter(priceShaped), "no registry or feed read of the basket's")
    assert.equal(rpc.filter((r) => r === "readContract:dcaExecutions").length, 3, "one count read per leg released at boot")
    assert.equal(rpcControl.filter((r) => r === "readContract:dcaExecutions").length, 0, "control: none in the empty world")
    assert.ok(world.logs.some((l) => l.endsWith("baskets: 00000000 tick - BLOCKED price_error (resolvePrice failed (Error))")))
    const blocked = world.mod.stats.baskets.lastBlocked.map((e) => e.reason)
    assert.deepEqual(blocked, ["price_error"], "refused, fail closed: the basket waits for a cycle with an active leg")
  })

  test("0 baskets, against origin/main: the same requests plus the one basket read (and the capability's refresh once a minute), the same RPC, lines and alerts", { timeout: 120_000 }, async () => {
    const cycles = 6
    const mainLoaded = await loadExecutor({ source: MAIN_COPY, exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
    const main = createWorld({ loaded: mainLoaded, rows: [], abis: [mainLoaded.mod.ORDER_EXECUTOR_ABI, mainLoaded.mod.ORDER_EXECUTOR_V3_ABI] })
    const treeLoaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
    const runs = {}
    for (const tables of ["present", "missing"]) {
      const loaded = tables === "present" ? treeLoaded : await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
      const world = createWorld({ loaded, rows: [], abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI], baskets: tables })
      world.db.tables.keeper_runtime_config.push({ chain_id: 8453, updated_at: null })
      await world.run((mod) => mod.bootBaskets())
      runs[tables] = world
    }
    const worlds = { main, present: runs.present, missing: runs.missing }
    const rpc = Object.fromEntries(Object.entries(worlds).map(([k, w]) => [k, recordRpc(w)]))
    const per = { main: [], present: [], missing: [] }
    for (let c = 0; c < cycles; c++) {
      for (const [name, w] of Object.entries(worlds)) {
        const mark = { req: w.db.requests.length, rpc: rpc[name].length, logs: w.logs.length, tg: w.telegram.length }
        await w.cycle()
        per[name][c] = {
          // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): THE BOOT RECONCILE'S ONE READ OF THE MARKED ROWS PER PROCESS
          // (boot-marked-read.fixture.mjs) TAKEN OFF HERE, counted in `bootMarkedReads` (main's: none, checked below)
          requests: withoutBootMarkedReads(w.db.requests.slice(mark.req)).map((r) => `${r.method} ${r.table}${r.search}`),
          bootMarkedReads: w.db.requests.slice(mark.req).filter(isBootMarkedRead).length,
          rpc: rpc[name].slice(mark.rpc),
          // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
          // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
          logs: w.logs.slice(mark.logs).map((l) => l.replace(/ baskets=\d+\?? decided=\d+ picks=\d+ blocked=\d+ held=\d+ stopped=\d+ chain_ahead=\d+ unfunded=\d+ basket_read_errors=\d+$/, "")),
          telegram: w.telegram.slice(mark.tg).map((m) => m.replace(/^Time: .*$/m, "Time: (wall clock)")),
        }
      }
    }
    const basketRead = (r) => r.startsWith("GET baskets?")
    const refresh = (r) => r.startsWith("PATCH keeper_runtime_config?")
    for (let c = 0; c < cycles; c++) {
      const m = per.main[c]
      assert.ok(m.logs.some((l) => l.includes("  No active orders")), `cycle ${c}: the no-active-orders path on main`)
      assert.equal(m.bootMarkedReads, 0, `cycle ${c}: main read marked rows`) // [goal 184b §2] the one taken off is this tree's
      const p = per.present[c]
      assert.deepEqual(p.requests.filter((r) => !basketRead(r) && !refresh(r)), m.requests, `cycle ${c}: present, the other requests`)
      assert.equal(p.requests.filter(basketRead).length, 1, `cycle ${c}: one basket read`)
      assert.equal(p.requests.filter(refresh).length, c >= 2 && c % 2 === 0 ? 1 : 0, `cycle ${c}: the refresh, once a minute`)
      const x = per.missing[c]
      assert.deepEqual(x.requests, m.requests, `cycle ${c}: missing, every request as main`)
      for (const w of [p, x]) {
        assert.deepEqual(w.rpc, m.rpc, `cycle ${c}: RPC`)
        assert.deepEqual(w.logs, m.logs, `cycle ${c}: lines (the scan line up to its basket tail)`)
        assert.deepEqual(w.telegram, m.telegram, `cycle ${c}: alerts`)
      }
      // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
      // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
      assert.match(runs.present.lastLine("scan "), / baskets=0 decided=0 picks=0 blocked=0 held=0 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=0$/)
    }
  })

  test("a failed basket read on this path is counted and alerted as on the full path", async () => {
    const { world } = await idleWorld()
    world.db.fail = (req) => (req.table === "baskets" ? { status: 503 } : null)
    for (let c = 0; c < 10; c++) await world.cycle()
    // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
    // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
    assert.match(world.lastLine("scan "), / baskets=0\? decided=0 picks=0 blocked=0 held=0 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=1$/)
    assert.equal(world.telegram.filter((t) => t.includes("Ops issue: basket-read-failing")).length, 1)
  })
})

describe("158b §5 S-5: tables missing at boot = exactly ONE line", () => {
  test("one basket line at boot, nothing else of the basket code; the hourly line is one line too", async () => {
    const { world } = await idleWorld(() => [], { tables: "missing" })
    const lines = world.logs.filter((l) => l.includes("baskets:"))
    assert.equal(lines.length, 1, lines.join("\n"))
    assert.match(lines[0], /baskets: tables missing on chain 8453 \(/)
    const mark = world.logs.length
    world.clock.now += 3_600_000
    await world.cycle()
    assert.equal(world.logs.slice(mark).filter((l) => l.includes("baskets:")).length, 1)
  })
})
