// [goal 162 C, owner decision 2026-12-11] A stopped leg (chunks left, its order cancelled, expired or failed) no longer
// blocks its basket: through the SHIPPED cycle (executor.js under the cycle fixture, setTimeout faked).
//   1. a whole basket: the other two legs complete, the stopped one is never sent again, the ticks left are journaled idle
//      `complete` (on a chain with no active order too), the basket ends `expired`;
//   2. what the operator sees: `stopped=N` on the scan line and in /health, ONE `basket-leg-stopped` alert per basket and
//      process with the basket, the leg and the status in it and nothing else, no `basket-blocked`;
//   3. a leg the keeper itself marks `failed` is the same: the basket goes on without it.
//
// Run: node --test contracts/order-engine/executor/basket-stopped-leg.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"

import { FAKE_API_URL, loadExecutor } from "./executor-cycle.fixture.mjs"
import { BASE, makeBasket } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld, cycleOnFakeTimers, loadedAt } from "./basket-cycle.fixture.mjs"

const T = 86_400
const TICKS = 9 // N + 3
const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

const opsAlerts = (world, kind) => world.telegram.filter((t) => t.includes(`Ops issue: ${kind}`))

/** `count` baskets of 3 + 2 + 1 chunks over 6 daily cycles, tick 0 current (`now` mode, created 100 s ago). */
async function worldOf(count = 1) {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = Array.from({ length: count }, (_, i) => makeBasket(i + 1, { firstBuy: "now", t0, cadence: T }))
  const world = await basketWorld({ loaded, baskets: made })
  return { world, made, t0 }
}

/** One cycle at `offset` seconds into `tick`, every unfinished leg ready on the chain. */
async function cycleAt(world, t0, tick, offset) {
  for (const row of world.db.tables.orders) world.chain.set(row, { ready: row.dca_executed < row.dca_total })
  world.clock.now = (t0 + tick * T + offset) * 1000
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}

describe("[162 C] a whole basket with a stopped leg, through the shipped cycle", () => {
  for (const status of ["cancelled", "expired", "failed"]) {
    test(`leg 0 ${status} after tick 0: legs 1 and 2 complete, leg 0 is never sent again, the ticks left are idle (complete), the basket ends expired`, async () => {
      const { world, made, t0 } = await worldOf()
      const [{ basket, legs }] = made
      const rowOf = (i) => world.db.row(legs[i].id)
      await cycleAt(world, t0, 0, 100)
      assert.equal(rowOf(0).dca_executed, 1, "tick 0 buys leg 0's first chunk")
      rowOf(0).status = status
      let idleChain = 0
      for (let tick = 1; tick < TICKS; tick += 1) {
        for (const offset of [100, T / 2 + 100]) {
          const logsFrom = world.logs.length
          await cycleAt(world, t0, tick, offset)
          // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
          // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
          assert.match(world.lastLine("scan "), / baskets=1 .* blocked=0 .* stopped=1 chain_ahead=0 unfunded=0 basket_read_errors=0$/, `tick ${tick}`)
          if (world.logs.slice(logsFrom).some((l) => l.includes("No active orders"))) idleChain += 1
        }
      }
      assert.deepEqual([0, 1, 2].map((i) => [rowOf(i).dca_executed, rowOf(i).dca_total]), [[1, 3], [2, 2], [1, 1]])
      assert.deepEqual(world.chain.fills.filter((f) => f.nonce === String(legs[0].order_data.nonce)).length, 1, "leg 0: the one fill of tick 0")
      assert.equal(rowOf(0).status, status, "the keeper does not touch the stopped order")
      const ticks = world.db.tables.basket_ticks.toSorted((a, b) => a.tick - b.tick)
      assert.deepEqual(ticks.map((row) => row.tick), Array.from({ length: TICKS }, (_, i) => i), "every tick has its row")
      for (const row of ticks.slice(1)) {
        assert.equal(row.per_leg[0].reason, "stopped")
        assert.ok(row.picks.every((p) => p.leg !== 0))
      }
      assert.equal(ticks.at(-1).idle_reason, "complete")
      assert.ok(idleChain >= 2, `the last ticks ran on a chain with no active order (${idleChain} cycles), where no price is asked`)
      assert.equal(world.db.tables.baskets[0].status, "active", "active to its last grace tick")
      assert.deepEqual(opsAlerts(world, "basket-blocked"), [])
      await cycleAt(world, t0, TICKS, 1)
      assert.equal(world.db.tables.baskets.find((b) => b.id === basket.id).status, "expired")
    })
  }

  test("a leg that comes back to active is bought again, to its last chunk, and the basket completes", async () => {
    const { world, made, t0 } = await worldOf()
    const rowOf = (i) => world.db.row(made[0].legs[i].id)
    for (let tick = 0; tick < TICKS; tick += 1) {
      if (tick === 1) rowOf(0).status = "cancelled"
      if (tick === 3) rowOf(0).status = "active"
      for (const offset of [100, T / 2 + 100]) await cycleAt(world, t0, tick, offset)
    }
    assert.deepEqual([0, 1, 2].map((i) => rowOf(i).dca_executed), [3, 2, 1])
    assert.equal(world.chain.fills.length, 6, "six chunks, six fills")
    assert.equal(world.db.tables.baskets[0].status, "completed")
  })

  test("a leg the keeper itself fails (the cap of 8 misses): the basket goes on without it", async () => {
    const { world, made, t0 } = await worldOf()
    const leg0 = made[0].legs[0]
    const swap = world.api.swap
    world.api.swap = (body) => (String(body.dst).toLowerCase() === BASE.WETH ? { status: 422, json: { error: "no route", code: "NO_ROUTE" } } : swap(body))
    world.db.row(leg0.id).consecutive_failures = 7
    await cycleAt(world, t0, 0, 100)
    const failed = world.db.row(leg0.id)
    assert.deepEqual([failed.status, failed.dca_executed], ["failed", 0], "the keeper's own ladder wrote it")
    for (let tick = 1; tick < TICKS; tick += 1) for (const offset of [100, T / 2 + 100]) await cycleAt(world, t0, tick, offset)
    assert.deepEqual([1, 2].map((i) => world.db.row(made[0].legs[i].id).dca_executed), [2, 1])
    assert.equal(world.db.row(leg0.id).status, "failed")
    assert.equal(opsAlerts(world, "basket-leg-stopped").length, 1)
  })
})

describe("[162 C] what the operator sees", () => {
  // [goal 168 S-5] CHANGED EXPECTATION: A NEW PROCESS ON THE SAME MACHINE NO LONGER SAYS IT ONCE MORE (WAS: 2 ALERTS AFTER
  // THE RESTART, NOW 1): the mark of the first alert survives the restart (executor.js legAlertSentBefore). Removing the
  // mark (the operator's way to hear it again) brings the alert back.
  test("one basket-leg-stopped alert per basket in this process, whatever the legs do next; A NEW PROCESS ON THE SAME MACHINE DOES NOT SAY IT AGAIN; the text is the basket, the legs and their status, nothing else", async () => {
    const { world, made, t0 } = await worldOf()
    const rowOf = (i) => world.db.row(made[0].legs[i].id)
    rowOf(1).status = "cancelled"
    for (let c = 0; c < 3; c += 1) await cycleAt(world, t0, 0, 100 + c * 30)
    assert.equal(opsAlerts(world, "basket-leg-stopped").length, 1)
    const [text] = opsAlerts(world, "basket-leg-stopped")
    assert.ok(
      text.includes(
        `Detail: Split DCA basket ${made[0].basket.id.slice(0, 8)}... on chain 8453 has a stopped leg: leg 1 (cancelled). A stopped leg is not bought; the other legs go on. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11.`,
      ),
      text,
    )
    const { basket, legs } = made[0]
    for (const secret of [basket.wallet, basket.id, basket.capital, ...legs.flatMap((l) => [l.id, l.order_hash, l.token_out, l.token_out_symbol, l.amount_in, l.signature])]) {
      assert.ok(!text.toLowerCase().includes(String(secret).toLowerCase()), `the alert says ${secret}`)
    }
    // back to active, and stopped again a tick later, with another leg: the process has said it
    rowOf(1).status = "active"
    await cycleAt(world, t0, 1, 100)
    assert.match(world.lastLine("scan "), / stopped=0 /)
    rowOf(1).status = "failed"
    rowOf(2).status = "cancelled"
    await cycleAt(world, t0, 2, 100)
    assert.match(world.lastLine("scan "), / stopped=2 /)
    assert.equal(opsAlerts(world, "basket-leg-stopped").length, 1)
    // a new process on the same database AND THE SAME MACHINE: NOT SAID AGAIN [goal 168 S-5]
    const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: world.clock.now })
    const next = await basketWorld({ loaded, from: world })
    for (const offset of [200, 300]) await cycleAt(next, t0, 2, offset)
    assert.equal(opsAlerts(next, "basket-leg-stopped").length, 1) // CHANGED EXPECTATION: WAS 2
    assert.ok(next.logs.some((l) => /basket-leg-stopped for .* was already sent by an earlier keeper process -- not sent again/.test(l)))
    // the mark: one owned file in the machine's keeper state directory (0700), 0600
    const dir = join(next.machine.home, ".teraswap-keeper")
    const marks = readdirSync(dir).filter((f) => /^leg-alert-8453-[0-9a-f]{32}\.json$/.test(f))
    assert.equal(marks.length, 1, `marks: ${readdirSync(dir).join(", ")}`)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(join(dir, marks[0])).mode & 0o777, 0o600)
    // positive control: the mark removed, a new process says it once more, with what it sees now
    rmSync(join(dir, marks[0]))
    const loaded3 = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: next.clock.now })
    const third = await basketWorld({ loaded: loaded3, from: next })
    for (const offset of [400, 500]) await cycleAt(third, t0, 2, offset)
    assert.equal(opsAlerts(third, "basket-leg-stopped").length, 2)
    assert.ok(opsAlerts(third, "basket-leg-stopped")[1].includes("has 2 stopped legs: leg 1 (failed), leg 2 (cancelled)."))
  })

  test("two baskets found with a stopped leg in the same cycle: two alerts (the ops cooldown never holds this kind back); `stopped` counts legs, in the line and in /health", async () => {
    const { world, made, t0 } = await worldOf(2)
    world.db.row(made[0].legs[0].id).status = "expired"
    world.db.row(made[1].legs[1].id).status = "cancelled"
    world.db.row(made[1].legs[2].id).status = "failed"
    await cycleAt(world, t0, 0, 100)
    assert.equal(opsAlerts(world, "basket-leg-stopped").length, 2)
    // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
    // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
    assert.match(world.lastLine("scan "), / baskets=2 decided=2 .* blocked=0 .* stopped=3 chain_ahead=0 unfunded=0 basket_read_errors=0$/)
    assert.equal(world.mod.stats.baskets.stopped, 3)
  })

  test("not stopped: a leg whose last chunk is bought, whatever its status, and a status the keeper does not know (that one refuses its basket, as before)", async () => {
    const { world, made, t0 } = await worldOf(2)
    const done = world.db.row(made[0].legs[2].id)
    done.status = "cancelled"
    done.dca_executed = done.dca_total
    world.db.row(made[1].legs[0].id).status = "executed"
    await cycleAt(world, t0, 0, 100)
    assert.match(world.lastLine("scan "), / blocked=1 .* stopped=0 /)
    assert.deepEqual(opsAlerts(world, "basket-leg-stopped"), [])
    assert.deepEqual(world.mod.stats.baskets.lastBlocked.map((b) => b.reason), ["leg_not_executable"])
  })
})
