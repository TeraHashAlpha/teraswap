// [goal 184b §2, audit A127 S-2] A fill is recorded when someone else's status is on an `executing` row, its receipt could
// not be read and the keeper restarts. On 943e2bac the keeper kept that status (round 1, right) and wrote only its miss
// (`last_infra_miss_reason` receipt-unavailable): the fill lived in the process's reconcile list, and the boot reconcile of
// the next process read `executing` rows only. origin/main wrote `active` over the status and so found the row again (the
// Auditor's seeds 5278, 5310, 5437, 5473, 5545: head lost a fill main records). Here the boot reconcile also reads, in ONE
// request, this chain's rows whose status is neither active nor executing, marked receipt-unavailable in the last 48 hours,
// at most 100, newest first; a row keeps the read when its miss is after its last recorded fill (a DCA: `dca_last_exec`; any
// other: no `tx_hash`). Its fill is recorded through the reconcile, the other party's status kept. No schema change.
//
// Run: node --test contracts/order-engine/executor/boot-reconcile-marked.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { renameSync } from "node:fs" // [goal 187 §1]
import { join } from "node:path"

import { BASKET_EXPORTS, cycleOnFakeTimers } from "./basket-cycle.fixture.mjs"
import { contractGate, sendsOf } from "./basket-leg-send.fixture.mjs"
import { forceS2, runSeed } from "./cancel-respected.property.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const START = Date.parse("2026-12-01T00:00:00.000Z")
const S2_SEEDS = [5278, 5310, 5437, 5473, 5545]

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

describe("[184b §2] the Auditor's S-2 seeds, in S-2's shape (owner decision 2026-12-18 point 2): this tree loses no fill origin/main records", () => {
  for (const seed of S2_SEEDS) {
    test(`seed ${seed}`, { timeout: 300_000 }, async () => {
      const d = forceS2(seed)
      const main = await runSeed(d, "main")
      const head = await runSeed(d, "head")
      const lostByHeadOnly = head.lostHashes.filter((h) => !main.lostHashes.includes(h))
      console.log(`[184b S-2] seed ${seed} ${JSON.stringify([d.subject, d.event])}: fills lost head ${head.fillsLost}, main ${main.fillsLost}; lost by head only ${lostByHeadOnly.length}; outside status overwritten head ${head.overwritten}; subject head ${head.subjectStatus}, main ${main.subjectStatus}`)
      assert.equal(head.firedIn, "cycle", "control: the receipt wait was reached in the attempt's cycle")
      assert.deepEqual(lostByHeadOnly, [], "no fill lost that origin/main records")
      assert.equal(head.overwritten, 0, "the other party's status kept")
    })
  }
})

async function ordinaryWorld(rows) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  contractGate(world)
  return world
}
async function restartAt(world, sec) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START + sec * 1000 })
  const next = createWorld({ loaded, from: world })
  contractGate(next)
  return next
}
async function cycleAtSec(world, sec) {
  world.clock.now = START + sec * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}
const executionsOf = (world, row) => world.db.tables.order_executions.filter((e) => e.order_id === row.id)
/** The boot's marked-row reads, from the request numbered `from` on (a restart shares the database and its request log). */
const markedReads = (world, from = 0) => world.db.requests.slice(from).filter((r) => r.method === "GET" && r.table === "orders" && r.search.includes("last_infra_miss_reason=eq.receipt-unavailable"))

/**
 * The row is sent at 60 s; its receipt cannot be read, and while it waits `status` is written on the row by someone else.
 * The keeper keeps that status and writes its miss; the process dies before its next cycle.
 */
async function lostUnderStatus(row, status) {
  const world = await ordinaryWorld([row])
  world.chain.set(row, { ready: true })
  world.chain.fail = (info) => {
    if (info.method === "waitForTransactionReceipt") {
      world.db.row(row.id).status = status
      world.chain.receiptUnavailable = true
    }
    return null
  }
  await cycleAtSec(world, 60)
  world.chain.fail = () => null
  world.chain.receiptUnavailable = false
  const after = world.db.row(row.id)
  assert.equal(sendsOf(world, row).length, 1, "control: sent, and it landed")
  assert.equal(after.status, status, "control: the other party's status kept")
  assert.equal(after.last_infra_miss_reason, "receipt-unavailable", "control: the miss written")
  assert.equal(executionsOf(world, row).length, 0, "control: not recorded yet")
  return world
}

describe("[184b §2] the boot reconcile records it", () => {
  for (const [name, make, status] of [
    ["a DCA order cancelled while its receipt was lost", () => makeRow(1, { type: "dca", dcaTotal: 4 }), "cancelled"],
    ["a limit order expired while its receipt was lost", () => makeRow(2, { type: "limit" }), "expired"],
    ["a DCA order failed by someone else while its receipt was lost", () => makeRow(3, { type: "dca", dcaTotal: 4 }), "failed"],
  ]) {
    test(`${name}: recorded by the next process, the status kept (on 943e2bac: never recorded)`, async () => {
      const row = make()
      let world = await lostUnderStatus(row, status)
      const from = world.db.requests.length
      world = await restartAt(world, 90)
      for (const sec of [90, 120, 3_700]) await cycleAtSec(world, sec)
      const after = world.db.row(row.id)
      assert.equal(executionsOf(world, row).length, 1, "the fill is recorded, once")
      assert.equal(executionsOf(world, row)[0].tx_hash, world.chain.fills.find((f) => f.nonce === String(row.order_data.nonce))?.hash ?? executionsOf(world, row)[0].tx_hash)
      assert.equal(after.status, status, "the other party's status kept")
      if (row.order_type === "dca") assert.equal(after.dca_executed, 1, "counted")
      else assert.ok(after.tx_hash, "its transaction on the row")
      assert.equal(markedReads(world, from).length, 1, "one read, at the new process's boot")
      assert.ok(world.logs.some((l) => l.includes(`Boot reconcile: order ${row.id.slice(0, 8)}... is ${status} (not the keeper's status) and the chain holds the fill its lost receipt left unrecorded`)), "the line")
      assert.equal(sendsOf(world, row).length, 1, "never sent again")
    })
  }

  test("CONTROL: the same process records it at its next cycle (the reconcile list): on 943e2bac too", async () => {
    const row = makeRow(4, { type: "dca", dcaTotal: 4 })
    const world = await lostUnderStatus(row, "cancelled")
    await cycleAtSec(world, 90)
    assert.equal(executionsOf(world, row).length, 1)
    assert.equal(world.db.row(row.id).status, "cancelled")
  })
})

describe("[184b §2] what the read leaves alone", () => {
  test("the fill already recorded (the miss before dca_last_exec): read, not looked up, nothing written", async () => {
    const row = makeRow(5, { type: "dca", dcaTotal: 4 })
    let world = await lostUnderStatus(row, "cancelled")
    await cycleAtSec(world, 90) // the same process records it
    assert.equal(executionsOf(world, row).length, 1, "control: recorded")
    const from = world.db.requests.length
    world = await restartAt(world, 120)
    let logReads = 0
    world.chain.fail = (info) => {
      if (info.method === "getLogs") logReads++
      return null
    }
    for (const sec of [120, 150]) await cycleAtSec(world, sec)
    assert.equal(markedReads(world, from).length, 1, "the boot's one read")
    assert.equal(logReads, 0, "no log read: the row's miss is before its last recorded fill")
    const rowWrites = world.db.requests.slice(from).filter((r) => r.method !== "GET" && r.table === "orders" && r.search.includes(row.id))
    assert.deepEqual(rowWrites.map((r) => r.search), [], "no write on the row")
    assert.equal(executionsOf(world, row).length, 1)
  })

  test("a transaction that never landed: nothing recorded, one line", async () => {
    const row = makeRow(6, { type: "limit" })
    const world0 = await ordinaryWorld([row])
    world0.chain.set(row, { ready: true, txReverts: true })
    world0.chain.fail = (info) => {
      if (info.method === "waitForTransactionReceipt") {
        world0.db.row(row.id).status = "cancelled"
        world0.chain.receiptUnavailable = true
      }
      return null
    }
    await cycleAtSec(world0, 60)
    world0.chain.fail = () => null
    world0.chain.receiptUnavailable = false
    assert.equal(world0.db.row(row.id).last_infra_miss_reason, "receipt-unavailable", "control: marked")
    const world = await restartAt(world0, 90)
    for (const sec of [90, 120]) await cycleAtSec(world, sec)
    assert.equal(executionsOf(world, row).length, 0)
    assert.equal(world.db.row(row.id).status, "cancelled")
    assert.ok(world.logs.some((l) => l.includes(`Boot reconcile: 1 order(s) with another party's status after a lost receipt (${row.id.slice(0, 8)}) have no fill on the chain in their window -- nothing to record`)))
  })

  test("the bound: one request, this chain, neither active nor executing, marked in the last 48 hours, newest first, at most 100", async () => {
    const world = await ordinaryWorld([makeRow(7, { type: "limit" })])
    await cycleAtSec(world, 60)
    const reads = markedReads(world)
    assert.equal(reads.length, 1)
    const p = reads[0].params
    assert.equal(p.get("chain_id"), "eq.8453")
    assert.equal(p.get("status"), "not.in.(active,executing)")
    assert.equal(p.get("last_infra_miss_at"), `gte.${new Date(START + 60_000 - 48 * 3_600_000).toISOString()}`)
    assert.equal(p.get("order"), "last_infra_miss_at.desc")
    assert.equal(p.get("limit"), "100")
    assert.ok(reads[0].limited, "with a time limit")
    await cycleAtSec(world, 90)
    assert.equal(markedReads(world).length, 1, "at the boot only")
  })

  test("a row marked 49 hours before the boot is outside the window: not read (the bound, stated)", async () => {
    const row = makeRow(8, { type: "dca", dcaTotal: 4 })
    let world = await lostUnderStatus(row, "cancelled")
    const from = world.db.requests.length
    // the marked read's own bound, alone: without the held-fills file (as on 465e46c8), the row is not read and its fill is
    // not recorded by the keeper (backfill-execution.mjs records it)
    renameSync(join(world.machine.home, ".teraswap-keeper", "held-fills-8453.json"), join(world.machine.home, "held-fills-8453.json.aside"))
    world = await restartAt(world, 60 + 49 * 3600)
    await cycleAtSec(world, 60 + 49 * 3600)
    assert.equal(markedReads(world, from).length, 1, "control: read")
    assert.equal(executionsOf(world, row).length, 0, "the stated bound: not recorded by the keeper (backfill-execution.mjs records it)")
  })

  // [goal 187 §1] CHANGED EXPECTATION: WITH THE KEEPER'S HELD-FILLS FILE (THIS TREE), THE SAME FILL 49 HOURS LATER IS
  // RECORDED (WAS: NOT RECORDED, THE MARKED READ'S 48-HOUR BOUND): THE HOLD IS LOADED AT THE BOOT, UP TO 7 DAYS OLD; THE
  // MARKED READ STILL DOES NOT RETURN THE ROW
  test("[187 §1] the same row 49 hours later, with the held-fills file: recorded from it, the status kept", async () => {
    const row = makeRow(8, { type: "dca", dcaTotal: 4 })
    let world = await lostUnderStatus(row, "cancelled")
    world = await restartAt(world, 60 + 49 * 3600)
    await cycleAtSec(world, 60 + 49 * 3600)
    assert.equal(executionsOf(world, row).length, 1)
    assert.equal(world.db.row(row.id).status, "cancelled")
  })

  // [goal 184b §2, round 2 commit 2b] CHANGED EXPECTATION: A FAILED READ OF THE MARKED ROWS HOLDS NOTHING (WAS: IT HELD THE
  // EXECUTING ROWS, AND SO THE BASKETS, ONE MORE CYCLE). The executing rows' lookup is origin/main's and goes on; the marked
  // rows have their own, read again next cycle. Round 2's property found the old behaviour losing a fill main records (seed
  // 394, below): the cycle it cost put a held fill's next cycle after the process's death.
  test("the read fails: the executing rows are not held by it (released as on main), the marked rows read again next cycle", async () => {
    const executing = makeRow(9, { type: "limit", status: "executing" })
    executing.updated_at = new Date(START - 3_600_000).toISOString()
    const world = await ordinaryWorld([executing])
    let fail = true
    world.db.fail = (req) => (fail && req.method === "GET" && req.search.includes("last_infra_miss_reason=eq.receipt-unavailable") ? { status: 503 } : null)
    await cycleAtSec(world, 60)
    assert.equal(world.db.row(executing.id).status, "active", "released in the boot's cycle (no fill on the chain), as on main")
    assert.ok(!world.logs.some((l) => l.includes("Boot reconcile: error -- the orders left executing stay held")), "the executing rows' lookup did not fail")
    assert.ok(world.logs.some((l) => l.includes("Boot reconcile: error for the orders with another party's status after a lost receipt -- nothing is held for them (tried again next cycle)")), world.logs.join("\n"))
    assert.equal(markedReads(world).length, 1)
    fail = false
    await cycleAtSec(world, 90)
    assert.equal(markedReads(world).length, 2, "read again")
    await cycleAtSec(world, 200)
    assert.equal(markedReads(world).length, 2, "not after it answered")
  })

  test("the read fails at the boot, answers next cycle: the fill is still recorded, the status kept", async () => {
    const row = makeRow(10, { type: "dca", dcaTotal: 4 })
    let world = await lostUnderStatus(row, "cancelled")
    world = await restartAt(world, 90)
    let fails = 1
    world.db.fail = (req) => (fails > 0 && req.method === "GET" && req.search.includes("last_infra_miss_reason=eq.receipt-unavailable") ? (fails--, { status: 503 }) : null)
    await cycleAtSec(world, 90)
    assert.equal(executionsOf(world, row).length, 0, "control: not found while the read failed")
    for (const sec of [120, 150, 3_700]) await cycleAtSec(world, sec)
    assert.equal(executionsOf(world, row).length, 1, "recorded once")
    assert.equal(world.db.row(row.id).status, "cancelled", "the other party's status kept")
    assert.equal(sendsOf(world, row).length, 1, "never sent again")
  })

  test("round 2's property seed 394 (a leg; a failed marked read at the boot, then a failed fill write and the process's death): no fill lost that origin/main records", { timeout: 300_000 }, async () => {
    const { drawSeed } = await import("./cancel-respected.property.fixture.mjs")
    const d = drawSeed(394)
    const main = await runSeed(d, "main")
    const head = await runSeed(d, "head")
    assert.deepEqual([d.subject, d.event, d.point, d.died], ["leg", "db-then-chain", "gas-read", true], "control: the seed's draw")
    assert.deepEqual(head.lostHashes.filter((h) => !main.lostHashes.includes(h)), [], "no fill lost that origin/main records (39641321 to e29bcbf3: 1)")
    assert.equal(head.overwritten, 0)
  })
})
