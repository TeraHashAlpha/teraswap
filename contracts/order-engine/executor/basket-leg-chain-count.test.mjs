// [goal 167 A] A stored pick is never sent twice, through the SHIPPED cycle (setTimeout faked).
//
// Audit A121 (pre-existing, 12 of 12 on main): a leg's transaction is sent, its receipt read fails, and the process
// restarts before its next cycle. The row is left `active` (the infra miss), the hold lived only in memory, the boot
// reconcile reads only rows left `executing`, and the leg guard compares the pick with the DATABASE's count. Half a tick
// later, once the contract's interval has passed, the same pick is sent again: the chain counts 2, the database 1.
//
// Run: node --test contracts/order-engine/executor/basket-leg-chain-count.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { T, chainCountOf, chainHashOf, cycleAt, executionsOf, fillElsewhere, legWorld, opsAlertsOf, restart, sendsOf } from "./basket-leg-send.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** Tick 0's pick of leg 0 is sent at +100 s, its receipt cannot be read, and the process dies before its next cycle. */
async function sentThenRestarted() {
  const { world, made, t0 } = await legWorld()
  const leg0 = made[0].legs[0]
  world.chain.receiptUnavailable = true
  await cycleAt(world, t0, 0, 100)
  world.chain.receiptUnavailable = false
  assert.equal(sendsOf(world, leg0).length, 1, "tick 0 sent leg 0's pick")
  assert.equal(chainCountOf(world, leg0), 1, "the chain holds the fill")
  assert.equal(world.db.row(leg0.id).dca_executed, 0, "the database does not")
  assert.equal(world.db.row(leg0.id).status, "active", "the receipt miss left the row active (ADR-026 infra miss)")
  const next = await restart(world)
  return { world: next, leg0, t0 }
}

describe("[167 A] the Auditor's trigger: send, receipt read fails, restart before the next cycle", () => {
  test(
    "A1: one transaction, one execution row, database count = chain count, through the rest of the tick",
    async () => {
      const { world, leg0, t0 } = await sentThenRestarted()
      for (const offset of [130, 160, T / 2 + 100, T / 2 + 130, T - 100]) await cycleAt(world, t0, 0, offset)
      assert.equal(sendsOf(world, leg0).length, 1, "the stored pick was sent once")
      assert.equal(executionsOf(world, leg0).length, 1, "one execution row")
      assert.equal(world.db.row(leg0.id).dca_executed, chainCountOf(world, leg0), "the database counts what the chain counts")
      assert.equal(chainCountOf(world, leg0), 1)
    },
  )
})

describe("[167 A] the executor's count, read just before a leg's send", () => {
  test("A2: a restart inside the half tick, and two restarts: still one transaction, the fill recorded once", async () => {
    for (const restarts of [[T / 4], [T / 4, T / 2 + 115]]) {
      let { world, leg0, t0 } = await sentThenRestarted()
      for (const offset of [130, T / 4 - 10, T / 4, T / 4 + 30, T / 2 + 100, T / 2 + 115, T / 2 + 130, T / 2 + 200, T - 100]) {
        if (restarts.includes(offset)) world = await restart(world)
        await cycleAt(world, t0, 0, offset)
      }
      assert.equal(sendsOf(world, leg0).length, 1, `restarts at ${restarts}: one transaction`)
      assert.deepEqual(executionsOf(world, leg0).map((e) => e.execution_number), [1], `restarts at ${restarts}: the fill recorded once`)
      assert.equal(world.db.row(leg0.id).dca_executed, 1)
      assert.equal(chainCountOf(world, leg0), 1)
      // the leg's next pick (tick 3 of this basket) is sent as usual
      for (const tick of [1, 2, 3]) for (const offset of [100, 130, T / 2 + 100]) await cycleAt(world, t0, tick, offset)
      assert.equal(sendsOf(world, leg0).length, 2, `restarts at ${restarts}: tick 3 sends the leg's next chunk`)
      assert.equal(world.db.row(leg0.id).dca_executed, 2)
      assert.equal(chainCountOf(world, leg0), 2)
    }
  })

  test("A3: the chain ahead by 2: nothing sent, both fills recorded once, numbered in chain order", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    world.clock.now = (t0 - 50) * 1000
    const first = await fillElsewhere(world, leg0)
    world.clock.now = (t0 + T / 2 - 40) * 1000
    const second = await fillElsewhere(world, leg0)
    assert.equal(chainCountOf(world, leg0), 2)
    assert.equal(world.db.row(leg0.id).dca_executed, 0)
    // the contract's interval since the second fill passes at T - 40: the leg is ready again inside tick 0
    for (const offset of [100, T / 2 + 100, T - 20, T - 10]) await cycleAt(world, t0, 0, offset)
    assert.equal(sendsOf(world, leg0).length, 2, "nothing sent by the keeper")
    const execs = executionsOf(world, leg0)
    assert.deepEqual(execs.map((e) => [e.execution_number, e.tx_hash]), [[1, first], [2, second]])
    assert.equal(world.db.row(leg0.id).dca_executed, 2)
    assert.equal(world.db.row(leg0.id).status, "active")
    assert.ok(world.lastLine("scan ")?.length > 0)
    assert.ok(world.logs.some((l) => / chain_ahead=1 /.test(l)), "the scan line counts the leg once")
  })

  // [goal 167 round 2, audit A122 S-6, mutant MA1] The provider answers eth_getLogs out of order (newest first).
  test("A3c: the chain ahead by 2, its logs answered newest first: both fills recorded once, numbered in chain order", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    world.clock.now = (t0 - 50) * 1000
    const first = await fillElsewhere(world, leg0)
    world.clock.now = (t0 + T / 2 - 40) * 1000
    const second = await fillElsewhere(world, leg0)
    const getLogs = world.chain.publicClient.getLogs
    let outOfOrder = 0
    world.chain.publicClient.getLogs = async (args) => {
      const logs = await getLogs(args)
      if (logs.length > 1) outOfOrder++
      return [...logs].reverse()
    }
    for (const offset of [100, T / 2 + 100, T - 20, T - 10]) await cycleAt(world, t0, 0, offset)
    assert.ok(outOfOrder >= 1, "control: a search was answered with both fills, newest first")
    assert.equal(sendsOf(world, leg0).length, 2, "nothing sent by the keeper")
    assert.deepEqual(executionsOf(world, leg0).map((e) => [e.execution_number, e.tx_hash]), [[1, first], [2, second]])
    assert.equal(world.db.row(leg0.id).dca_executed, 2)
    assert.equal(world.db.row(leg0.id).tx_hash, second, "the row's transaction is the chain's last fill")
  })

  test("A3b: one fill recorded, one more made elsewhere: only the new one is recorded, as #2", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    await cycleAt(world, t0, 0, 100)
    const own = sendsOf(world, leg0)[0].hash
    assert.equal(world.db.row(leg0.id).tx_hash, own)
    world.clock.now = (t0 + T + 200) * 1000
    const elsewhere = await fillElsewhere(world, leg0)
    for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
    // leg 0's next pick is tick 3's; the contract's interval since the fill elsewhere has passed by then
    for (const offset of [100, 130]) await cycleAt(world, t0, 3, offset)
    assert.deepEqual(executionsOf(world, leg0).map((e) => [e.execution_number, e.tx_hash]), [[1, own], [2, elsewhere]])
    assert.equal(world.db.row(leg0.id).dca_executed, 2)
    assert.equal(sendsOf(world, leg0).length, 2, "tick 3's pick is not sent: the chain had filled it")
  })

  test("A7: a leg's execution row not written, then a restart: the row was left executing, the boot reconcile records the fill", async () => {
    const { world: first, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    first.db.fail = (req) => (req.method === "POST" && req.table === "order_executions" ? { status: 503 } : null)
    await cycleAt(first, t0, 0, 100)
    first.db.fail = () => null
    assert.equal(sendsOf(first, leg0).length, 1)
    assert.equal(first.db.row(leg0.id).status, "executing", "the order patch waits for the execution row")
    assert.equal(first.db.row(leg0.id).dca_executed, 0)
    const world = await restart(first)
    for (const offset of [130, 160, T / 2 + 100, T / 2 + 130]) await cycleAt(world, t0, 0, offset)
    assert.deepEqual(executionsOf(world, leg0).map((e) => e.execution_number), [1])
    assert.equal(world.db.row(leg0.id).dca_executed, 1)
    assert.equal(world.db.row(leg0.id).status, "active")
    assert.equal(sendsOf(world, leg0).length, 1)
  })

  test("A4: the count read fails 3 times, then answers: one transaction, nothing on the ladder", async () => {
    for (const how of ["error", "no answer"]) {
      const { world, made, t0 } = await legWorld()
      const leg0 = made[0].legs[0]
      let failures = 0
      world.chain.fail = (info) => {
        if (info.method !== "readContract" || info.kind !== "dcaExecutions" || failures >= 3) return null
        failures++
        return how === "error" ? new Error("fixture: dcaExecutions refused") : null
      }
      if (how === "no answer") {
        const real = world.chain.publicClient.readContract
        let hung = 0
        world.chain.publicClient.readContract = (args) => (args.functionName === "dcaExecutions" && hung++ < 3 ? new Promise(() => {}) : real(args))
      }
      await cycleAt(world, t0, 0, 100)
      assert.equal(sendsOf(world, leg0).length, 0, `${how}: nothing sent on a failed read`)
      for (let k = 1; k < 6; k++) await cycleAt(world, t0, 0, 100 + k * 600)
      assert.equal(sendsOf(world, leg0).length, 1, `${how}: one transaction`)
      const row = world.db.row(leg0.id)
      assert.equal(row.consecutive_failures ?? 0, 0, `${how}: nothing on the 8-miss ladder`)
      assert.equal(row.dca_executed, 1)
      assert.equal(world.logs.filter((l) => l.includes("the executor's count could not be read")).length, 3, `${how}: one line per failed read`)
    }
  })

  test("A5: the chain behind the database: nothing sent, one line per attempt, one alert", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    await cycleAt(world, t0, 0, 100)
    assert.equal(world.db.row(leg0.id).dca_executed, 1)
    // the executor answers 0 for the order (a reorganised block, a wrong executor): leg 0's next pick (tick 3) is made on 1
    world.chain.dcaCount.set(chainHashOf(world, leg0), 0)
    for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
    for (const offset of [100, 400, 1000, 2500]) await cycleAt(world, t0, 3, offset)
    assert.equal(sendsOf(world, leg0).length, 1, "only tick 0's transaction")
    const lines = world.logs.filter((l) => l.includes("Split DCA leg NOT sent: the executor counts 0 fill(s), the pick 1"))
    assert.ok(lines.length >= 2, `one line per attempt (${lines.length})`)
    assert.equal(opsAlertsOf(world, "basket-leg-chain-behind").length, 1, "one alert per order and process")
    assert.equal(world.db.row(leg0.id).consecutive_failures ?? 0, 0)
    assert.equal(world.db.row(leg0.id).status, "active")
    assert.equal(world.db.row(leg0.id).dca_executed, 1, "the database is not changed")
  })

  // [goal 167 round 2, audit A122 S-6, mutant MA5] Each of A's two alerts is once per order AND kind: one leg can meet both
  // problems in one process (the keeper runs for weeks, a leg for its basket's whole schedule).
  test("A5b: one leg, the fill-unrecorded alert, then the chain-behind one: one alert of each kind", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    world.clock.now = (t0 - 50) * 1000
    const elsewhere = await fillElsewhere(world, leg0)
    // the provider does not serve the order's logs for a while (a pruned or lagging node): the search finds none of them
    const getLogs = world.chain.publicClient.getLogs
    world.chain.publicClient.getLogs = async () => []
    for (const offset of [100, T / 2 + 100]) await cycleAt(world, t0, 0, offset)
    assert.equal(opsAlertsOf(world, "basket-leg-fill-unrecorded").length, 1, "the first problem: alerted")
    assert.equal(world.db.row(leg0.id).dca_executed, 0)
    // the logs are served again: the next attempt records the fill
    world.chain.publicClient.getLogs = getLogs
    await cycleAt(world, t0, 0, T / 2 + 400)
    assert.deepEqual(executionsOf(world, leg0).map((e) => [e.execution_number, e.tx_hash]), [[1, elsewhere]])
    assert.equal(world.db.row(leg0.id).dca_executed, 1)
    // later the executor answers 0 for the order (a reorganised block, a wrong executor), as in A5: leg 0's next pick (tick 3)
    world.chain.dcaCount.set(chainHashOf(world, leg0), 0)
    for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
    for (const offset of [100, 400]) await cycleAt(world, t0, 3, offset)
    assert.ok(world.logs.some((l) => l.includes("Split DCA leg NOT sent: the executor counts 0 fill(s), the pick 1")), "control: the chain is behind")
    assert.equal(opsAlertsOf(world, "basket-leg-chain-behind").length, 1, "the second problem: alerted too")
    assert.equal(opsAlertsOf(world, "basket-leg-fill-unrecorded").length, 1, "the first not again")
    assert.equal(sendsOf(world, leg0).length, 1, "the keeper sent nothing (the one fill is the one made elsewhere)")
  })
})

describe("[167 A] what it costs, and the leg's last chunk", () => {
  // Measured on origin/main 8ebeac6e with this same world (the fake chain's guard sees every RPC call): the cycle that
  // sends leg 0's tick-0 pick, and the next cycle (nothing to send).
  const MAIN_SEND_CYCLE = [
    "getBalance:balance", "readContract:latestRoundData", "readContract:tokenUsdFeeds", "readContract:tokenUsdFeeds", "readContract:latestRoundData",
    "readContract:latestRoundData", "readContract:tokenUsdFeeds", "readContract:latestRoundData", "call:registry", "call:multicall", "readContract:path",
    "readContract:tokenUsdFeeds", "readContract:tokenUsdFeeds", "readContract:latestRoundData", "readContract:latestRoundData", "getGasPrice:gas",
    "getBlock:gas", "writeContract:send", "waitForTransactionReceipt:receipt", "getBalance:balance",
  ]
  const MAIN_IDLE_CYCLE = ["getBalance:balance", "readContract:latestRoundData", "getBalance:balance"]

  /** Every RPC call of the world from now on, as `method:kind`. */
  const tapCalls = (world) => {
    const calls = []
    world.chain.fail = (info) => {
      calls.splice(calls.length, 0, `${info.method}:${info.kind}`)
      return null
    }
    return calls
  }

  test("RPC budget: a leg's send costs one read more than on main, just before the send; the idle cycle is unchanged", async () => {
    const { world, made, t0 } = await legWorld()
    const calls = tapCalls(world)
    await cycleAt(world, t0, 0, 100)
    const send = calls.splice(0)
    await cycleAt(world, t0, 0, 130)
    const idle = calls.splice(0)
    assert.equal(sendsOf(world, made[0].legs[0]).length, 1)
    const expected = [...MAIN_SEND_CYCLE]
    expected.splice(expected.indexOf("writeContract:send"), 0, "readContract:dcaExecutions")
    assert.deepEqual(send, expected, "main's calls and ONE dcaExecutions read, right before the send")
    assert.deepEqual(idle, MAIN_IDLE_CYCLE)
  })

  test("A6: a leg's last chunk sent, its receipt lost, a restart: the next cycle records it from the chain, and reads nothing after", async () => {
    const { world: first, made, t0 } = await legWorld()
    const leg2 = made[0].legs[2] // one chunk: tick 2's pick is its first and last
    for (const tick of [0, 1]) await cycleAt(first, t0, tick, 100)
    first.chain.receiptUnavailable = true
    await cycleAt(first, t0, 2, 100)
    first.chain.receiptUnavailable = false
    assert.equal(sendsOf(first, leg2).length, 1)
    assert.equal(first.db.row(leg2.id).dca_executed, 0)
    assert.equal(first.db.row(leg2.id).last_infra_miss_reason, "receipt-unavailable")
    const world = await restart(first)
    const calls = tapCalls(world)
    await cycleAt(world, t0, 2, 130)
    const counts = (list) => list.filter((c) => c === "readContract:dcaExecutions").length
    // [goal 187 §1] CHANGED EXPECTATION: ONE READ (WAS TWO: THE CATCH-UP'S, THEN THE RECONCILE'S). THE HOLD IS IN THE
    // KEEPER'S HELD-FILLS FILE: THE NEW PROCESS RECORDS THE FILL AT ITS FIRST CYCLE, BEFORE THE CATCH-UP, WITH THE
    // RECONCILE'S OWN READ (reconcile.js reads the count of the fill it records); the leg is then complete and no catch-up
    // reads it
    assert.equal(counts(calls.splice(0)), 1, "the next cycle: the reconcile's read only")
    assert.ok(world.logs.some((l) => l.includes("Held fills: 1 fill(s) an earlier keeper process held when it stopped")), "not settled from the held-fills file")
    for (const offset of [160, T / 2 + 100, T / 2 + 130]) await cycleAt(world, t0, 2, offset)
    assert.equal(counts(calls), 0, "none after it")
    assert.equal(sendsOf(world, leg2).length, 1, "never sent again (the contract says it is complete)")
    assert.deepEqual(executionsOf(world, leg2).map((e) => e.execution_number), [1])
    assert.equal(world.db.row(leg2.id).dca_executed, 1)
    assert.equal(world.db.row(leg2.id).status, "executed")
  })
})
