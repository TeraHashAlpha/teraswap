// [goal 168 commit 4, audit A122 pre-existing] A Split DCA leg whose whole remainder was filled elsewhere: the contract
// says complete, canExecute says no, so the scan never finds it ready and the executor's count, read just before a send,
// was never read. On origin/main 08c697db the row stayed active and unrecorded, with no alert, for good. Now the count is
// read for a leg the journal picked even when canExecute says no (once per pick and row count, in each process), and the
// missing fills go through the same search as at the gate (recordChainAhead).
// The request counts, before (08c697db) and after, are measured here: one dcaExecutions read per pick of a leg the scan
// did not find ready, never per cycle; nothing else; the send and idle cycles of a funded leg unchanged.
//
// Run: node --test contracts/order-engine/executor/basket-leg-pick-count.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { T, chainCountOf, cycleAt, executionsOf, fillElsewhere, legWorld, opsAlertsOf, restart, sendsOf } from "./basket-leg-send.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** Every RPC call of the world from now on, as `method:kind`. */
const tapCalls = (world) => {
  const calls = []
  world.chain.fail = (info) => {
    calls.splice(calls.length, 0, `${info.method}:${info.kind}`)
    return null
  }
  return calls
}
const countOf = (calls, call) => calls.filter((c) => c === call).length
const rowsOf = (world, leg) => executionsOf(world, leg).map((e) => [e.execution_number, e.tx_hash])

describe("[168 commit 4] a picked leg the scan did not find ready: its count is read once per pick", () => {
  test("the whole remainder filled elsewhere: at the leg's next pick both fills are recorded, the leg is executed", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0] // 3 chunks, picked at ticks 0, 3, ...
    await cycleAt(world, t0, 0, 100)
    const own = sendsOf(world, leg0)[0].hash
    world.clock.now = (t0 + T / 2 + 200) * 1000
    const second = await fillElsewhere(world, leg0)
    world.clock.now = (t0 + T + 300) * 1000
    const third = await fillElsewhere(world, leg0)
    assert.equal(chainCountOf(world, leg0), 3, "control: the chain says complete")
    assert.equal(world.db.row(leg0.id).dca_executed, 1)
    for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
    const calls = tapCalls(world)
    await cycleAt(world, t0, 3, 100)
    assert.deepEqual(rowsOf(world, leg0), [[1, own], [2, second], [3, third]], "both fills recorded, in chain order")
    const row = world.db.row(leg0.id)
    assert.deepEqual([row.status, row.dca_executed, row.tx_hash], ["executed", 3, third])
    assert.ok(world.lastLine("scan ")?.includes(" ready=0 "), "control: the scan did not find leg 0 ready (DCA complete)")
    // the requests this costs: the pick's count read, the search (the latest block, the row's receipt, its range), and
    // the reconcile of each fill (its receipt, its block's logs, the count): printed for the evidence file
    console.log(`[168 commit 4] the cycle that records the remainder: ${JSON.stringify(calls)}`)
    assert.equal(countOf(calls, "readContract:dcaExecutions"), 3, "the pick's read and one per fill recorded")
    assert.equal(countOf(calls, "getLogs:logs"), 3, "the search's one range and one per fill recorded")
    assert.equal(countOf(calls, "writeContract:send"), 0)
    assert.equal(opsAlertsOf(world, "basket-leg-fill-unrecorded").length, 0)
    // nothing sent after either; the read is not asked again for a complete leg
    const later = tapCalls(world)
    for (const [tick, offset] of [[3, 130], [4, 100], [5, 100]]) await cycleAt(world, t0, tick, offset)
    assert.equal(world.chain.fills.filter((f) => f.nonce === String(leg0.order_data.nonce)).length, 3)
    assert.equal(countOf(later, "readContract:dcaExecutions"), countOf(later, "writeContract:send"), "only the gate's read before each send of the other legs")
  })

  test("request count: an unfunded leg picked for a whole tick: ONE dcaExecutions read per pick and process (0 on origin/main), nothing else", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    world.chain.gate.short.set(String(leg0.order_data.nonce), "balance")
    const offsets = [100, 130, 160, 190, T / 2, T / 2 + 30, T - 100, T - 70]
    const calls = tapCalls(world)
    const perCycle = []
    for (const offset of offsets) {
      const mark = calls.length
      await cycleAt(world, t0, 0, offset)
      perCycle.push(countOf(calls.slice(mark), "readContract:dcaExecutions"))
    }
    assert.equal(sendsOf(world, leg0).length, 0, "control: never sent (the owner is short)")
    assert.deepEqual(perCycle, [1, 0, 0, 0, 0, 0, 0, 0], "one read, in the pick's first cycle")
    // a new process reads it once more
    const next = await restart(world)
    const callsNext = tapCalls(next)
    for (const offset of [T - 40, T - 10]) await cycleAt(next, t0, 0, offset)
    assert.equal(countOf(callsNext, "readContract:dcaExecutions"), 1, "one read in the new process")
    // the row is untouched by it: no write, no line, no alert
    assert.equal(next.db.row(leg0.id).dca_executed, 0)
    assert.equal(next.db.row(leg0.id).status, "active")
    assert.ok(!next.logs.some((l) => /picked, not ready/.test(l)), "no line when the counts agree")
    assert.equal(next.telegram.filter((t) => /basket-leg-(fill-unrecorded|chain-behind)/.test(t)).length, 0)
  })

  test("the read fails: asked again next cycle (counted as a read error), never on the ladder; then it answers once", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    world.chain.gate.short.set(String(leg0.order_data.nonce), "balance")
    let refused = 0
    const reads = []
    world.chain.fail = (info) => {
      if (info.method === "readContract" && info.kind === "dcaExecutions") {
        reads.push(info)
        if (refused < 2) {
          refused++
          return new Error("fetch failed")
        }
      }
      return null
    }
    for (const offset of [100, 130, 160, 190]) await cycleAt(world, t0, 0, offset)
    assert.equal(refused, 2)
    assert.equal(reads.length, 3, "two refused, the third answers, then none")
    assert.equal(world.logs.filter((l) => /picked, not ready: the executor's count could not be read/.test(l)).length, 2)
    const row = world.db.row(leg0.id)
    assert.deepEqual([row.status, row.dca_executed, row.consecutive_failures ?? 0], ["active", 0, 0], "nothing on the ladder")
  })

  test("the send and idle cycles of a funded leg are unchanged (one read just before the send, as with PR #773)", async () => {
    const { world, made, t0 } = await legWorld()
    const calls = tapCalls(world)
    await cycleAt(world, t0, 0, 100)
    const send = calls.splice(0)
    await cycleAt(world, t0, 0, 130)
    const idle = calls.splice(0)
    assert.equal(sendsOf(world, made[0].legs[0]).length, 1)
    assert.equal(countOf(send, "readContract:dcaExecutions"), 1, "the gate's read only")
    assert.deepEqual(idle, ["getBalance:balance", "readContract:latestRoundData", "getBalance:balance"])
  })
})
