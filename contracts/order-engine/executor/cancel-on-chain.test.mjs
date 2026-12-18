// [goal 184 C3] A cancel made on the chain becomes a cancelled row. The owner cancels an order through the executor's
// cancelOrder (v2 TeraSwapOrderExecutor.sol:576-581, v3 TeraSwapOrderExecutorV3.sol:636-641): its hash joins the public
// mapping `cancelledOrders(bytes32) -> bool` (v2 :146, v3 :173) and canExecute answers false, "Order cancelled" (v2 :325,
// v3 :364). On origin/main the database never hears of it: the row stays `active` for ever, asked every cycle
// (measurement 177 §7).
// Here (owner decision 2026-12-18, "Path + scan, cancel text"): the keeper READS cancelledOrders(orderHash) at every refusal
// of the path's canExecute, and in the scan for each refused row whose canExecute answer is "Order cancelled" (that text
// only chooses the rows read; the mapping alone decides). True: the row becomes `cancelled` (from `active` in the scan,
// from `executing` at the path; a status someone else wrote is kept), its `error` the existing code "cancelled", one
// ops alert `order-cancelled-on-chain` per order, and it is never tried again. A false, failed or timed-out read
// changes nothing. A basket leg so cancelled is a stopped leg (the coordinator's; `basket-leg-stopped` unchanged).
//
// Run: node --test contracts/order-engine/executor/cancel-on-chain.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, cycleOnFakeTimers } from "./basket-cycle.fixture.mjs"
import { T, cancelOnChain, contractGate, cycleAt, legWorld, opsAlertsOf, sendsOf } from "./basket-leg-send.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const START = Date.parse("2026-12-01T00:00:00.000Z")
const KIND = "order-cancelled-on-chain"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

async function ordinaryWorld(rows, { untrusted = [] } = {}) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  contractGate(world)
  for (const r of untrusted) world.chain.markUntrusted(r)
  return world
}
async function cycleAtSec(world, sec) {
  world.clock.now = START + sec * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}
const readsOfMapping = (world) => {
  let n = 0
  const prev = world.chain.fail
  world.chain.fail = (info) => {
    if (info.method === "readContract" && info.kind === "cancelledOrders") n++
    return prev(info)
  }
  return () => n
}

describe("[184 C3] an order cancelled on the chain only: the row becomes cancelled, once, and is not tried again", () => {
  for (const [name, make, opts] of [
    ["a trusted limit order (the scan's batch)", () => makeRow(1, { type: "limit" }), {}],
    ["a trusted DCA order (the scan's batch)", () => makeRow(2, { type: "dca", dcaTotal: 4 }), {}],
    ["an untrusted limit order (the scan's single call)", () => makeRow(3, { type: "limit", tokenIn: "0x00000000000000000000000000000000000000c1" }), { untrusted: true }],
  ]) {
    test(name, async () => {
      const row = make()
      const world = await ordinaryWorld([row], opts.untrusted ? { untrusted: [row] } : {})
      const reads = readsOfMapping(world)
      cancelOnChain(world, row)
      await cycleAtSec(world, 60)
      const after = world.db.row(row.id)
      assert.equal(after.status, "cancelled", "the row is cancelled")
      assert.equal(after.error, "cancelled", "the existing reason code says so (FAILURE_REASON.CANCELLED)")
      assert.equal(opsAlertsOf(world, KIND).length, 1, "one alert")
      assert.equal(reads(), 1, "one read of the mapping")
      const move = world.db.writes().filter((w) => w.method === "PATCH" && w.table === "orders" && w.body?.status === "cancelled")
      assert.equal(move.length, 1, "one write")
      assert.ok(move[0].search.endsWith("&status=eq.active"), `from active only: ${move[0].search}`)
      for (const sec of [120, 3_700, 7_300]) await cycleAtSec(world, sec)
      assert.equal(world.db.row(row.id).status, "cancelled")
      assert.equal(opsAlertsOf(world, KIND).length, 1, "still one alert")
      assert.equal(reads(), 1, "never read again (the row is no longer asked)")
      assert.equal(sendsOf(world, row).length, 0, "nothing sent")
      assert.ok(world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... is cancelled on the chain`)), "the line")
    })
  }

  test("at the path: cancelled on the chain after the scan found it ready (the row was locked): executing -> cancelled", async () => {
    const row = makeRow(4, { type: "limit" })
    const world = await ordinaryWorld([row])
    world.chain.set(row, { ready: true })
    world.chain.fail = (info) => {
      if (info.method === "readContract" && info.kind === "path") cancelOnChain(world, row)
      return null
    }
    await cycleAtSec(world, 60)
    world.chain.fail = () => null
    const after = world.db.row(row.id)
    assert.equal(after.status, "cancelled")
    assert.equal(after.error, "cancelled")
    assert.equal(opsAlertsOf(world, KIND).length, 1)
    const move = world.db.writes().filter((w) => w.method === "PATCH" && w.table === "orders" && w.body?.status === "cancelled")
    assert.equal(move.length, 1)
    assert.ok(move[0].search.endsWith("&status=eq.executing"), `from the keeper's own lock: ${move[0].search}`)
    const unlocks = world.db.writes().filter((w) => w.method === "PATCH" && w.table === "orders" && w.search.includes(`id=eq.${row.id}`) && w.body?.status === "active")
    assert.deepEqual(unlocks.map((w) => w.search), [], "never unlocked")
    for (const sec of [3_700, 7_300]) await cycleAtSec(world, sec)
    assert.equal(sendsOf(world, row).length, 0)
    assert.equal(world.db.row(row.id).status, "cancelled")
  })

  test("two orders cancelled on the chain in one cycle: one alert each (never held back by the cooldown)", async () => {
    const a = makeRow(5, { type: "limit" })
    const b = makeRow(6, { type: "dca", dcaTotal: 4 })
    const world = await ordinaryWorld([a, b])
    cancelOnChain(world, a)
    cancelOnChain(world, b)
    await cycleAtSec(world, 60)
    assert.deepEqual([a, b].map((r) => world.db.row(r.id).status), ["cancelled", "cancelled"])
    assert.equal(opsAlertsOf(world, KIND).length, 2)
  })
})

describe("[184 C3] what changes nothing", () => {
  test("a failed read of the mapping: the row stays as it was, no alert; the next refusal reads again and moves it", async () => {
    const row = makeRow(7, { type: "limit" })
    const world = await ordinaryWorld([row])
    cancelOnChain(world, row)
    let fail = true
    world.chain.fail = (info) => (info.method === "readContract" && info.kind === "cancelledOrders" && fail ? new Error("fixture: the node did not answer") : null)
    await cycleAtSec(world, 60)
    assert.equal(world.db.row(row.id).status, "active", "unchanged")
    assert.equal(opsAlertsOf(world, KIND).length, 0)
    assert.ok(world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... the executor's cancelled state could not be read`)), "the line")
    fail = false
    await cycleAtSec(world, 120)
    assert.equal(world.db.row(row.id).status, "cancelled")
    assert.equal(opsAlertsOf(world, KIND).length, 1)
  })

  test("a read that never answers: given up at the read's time limit, the row unchanged, the cycle goes on", async () => {
    const row = makeRow(8, { type: "limit" })
    const other = makeRow(9, { type: "limit" })
    const world = await ordinaryWorld([row, other])
    cancelOnChain(world, row)
    world.chain.set(other, { ready: true })
    const real = world.chain.publicClient.readContract
    world.chain.publicClient.readContract = (args) => (args.functionName === "cancelledOrders" ? new Promise(() => {}) : real(args))
    await cycleOnFakeTimersAt(world, 60, 6_000)
    assert.ok(world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... the executor's cancelled state could not be read`)), "control: the read was asked, and given up")
    assert.equal(world.db.row(row.id).status, "active", "unchanged")
    assert.equal(sendsOf(world, other).length, 1, "the cycle went on: the other order was sent")
  })

  test("canExecute says \"Order cancelled\" but the mapping says false: nothing changes (the text only chooses the read)", async () => {
    const row = makeRow(10, { type: "limit" })
    const world = await ordinaryWorld([row])
    world.chain.set(row, { ready: false, reason: "Order cancelled" })
    const reads = readsOfMapping(world)
    await cycleAtSec(world, 60)
    assert.equal(world.db.row(row.id).status, "active")
    assert.equal(reads(), 1, "read")
    assert.equal(opsAlertsOf(world, KIND).length, 0)
  })

  // [goal 184b §5, audit A127 L-1] the read's answer must be a boolean (`typeof raw === "boolean"`): no test failed when that
  // guard was loosened (the Auditor's mutant C1m, e.g. `cancelled = raw` or `Boolean(raw)`). A node that answers something
  // else for the mapping (a number, a string) moves nothing.
  for (const answer of [1n, "true", "0x01", 0n]) {
    test(`the mapping's answer is not a boolean (${typeof answer} ${String(answer)}): nothing changes, one line, no alert`, async () => {
      const row = makeRow(12, { type: "limit" })
      const world = await ordinaryWorld([row])
      world.chain.set(row, { ready: false, reason: "Order cancelled" })
      const inner = world.chain.publicClient.readContract.bind(world.chain.publicClient)
      world.chain.publicClient.readContract = async (args) => {
        const real = await inner(args) // the fixture's own read (its guard)
        return args.functionName === "cancelledOrders" ? answer : real
      }
      await cycleAtSec(world, 60)
      assert.equal(world.db.row(row.id).status, "active")
      assert.equal(opsAlertsOf(world, KIND).length, 0)
      assert.equal(world.logs.filter((l) => l.includes(`Order ${row.id.slice(0, 8)}... the executor's cancelled state is not a yes or a no -- nothing changed`)).length, 1)
    })
  }

  test("any other refusal in the scan: the mapping is not read (no extra RPC when nothing is cancelled)", async () => {
    const row = makeRow(11, { type: "limit" })
    const world = await ordinaryWorld([row])
    world.chain.set(row, { ready: false, reason: "Insufficient balance" })
    const reads = readsOfMapping(world)
    for (const sec of [60, 120, 180]) await cycleAtSec(world, sec)
    assert.equal(reads(), 0)
  })
})

// "Cancelled in the database first, then on the chain" is not here: such a row is never asked (the scan reads `active`
// rows only), on origin/main as here; the property (commit 5) runs it against main.
describe("[184 C3] both cancels: on the chain first, then in the database", () => {
  test("on the chain first, then in the database just before the keeper's write: the database's cancel is kept, no alert", async () => {
    const row = makeRow(13, { type: "limit" })
    const world = await ordinaryWorld([row])
    cancelOnChain(world, row)
    world.db.fail = (req) => {
      if (req.method === "PATCH" && req.table === "orders" && req.body?.status === "cancelled") world.db.row(row.id).status = "cancelled"
      return null
    }
    await cycleAtSec(world, 60)
    const after = world.db.row(row.id)
    assert.equal(after.status, "cancelled")
    assert.equal(after.error, null, "the keeper's error is not written over another party's cancel")
    assert.equal(opsAlertsOf(world, KIND).length, 0, "the keeper moved nothing: no alert")
    assert.ok(world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... status kept: cancelled`)))
  })
})

describe("[184 C3] a Split DCA leg cancelled on the chain is a stopped leg", () => {
  test("its pick's canExecute says so: the leg row is cancelled, the coordinator stops it, basket-leg-stopped once", async () => {
    const { world, made, t0 } = await legWorld()
    const legs = made[0].legs
    cancelOnChain(world, legs[1])
    for (const offset of [100, 130, 400]) await cycleAt(world, t0, 0, offset)
    for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
    assert.equal(world.db.row(legs[1].id).status, "cancelled")
    assert.equal(world.db.row(legs[1].id).error, "cancelled")
    assert.equal(sendsOf(world, legs[1]).length, 0, "never sent")
    assert.equal(opsAlertsOf(world, KIND).length, 1, "one alert for the order")
    assert.equal(opsAlertsOf(world, "basket-leg-stopped").length, 1, "the coordinator's alert, as for any stopped leg")
  })
})

async function cycleOnFakeTimersAt(world, sec, advanceMs) {
  world.clock.now = START + sec * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  return cycleOnFakeTimers(world, { advanceMs })
}
