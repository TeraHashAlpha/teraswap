// [goal 168b S-3, audit A123] The search of a picked Split DCA leg that is not ready backs off on errors exactly as the
// boot search does (executor.js legSearchWaits / legSearchNoted: retry-policy.js's 30 s doubling to 30 min, on the failed
// steps in a row). On 8dc89e4e a node that served no logs cost about 120 each of count, block, receipt and log reads in
// 120 cycles (A123 check 3, S-3): the search was asked again every cycle.
// Both not-ready paths: the pick's count read (legPickCount) and the catch-up after a lost receipt (catchUpLegFills).
// Leg 0 (3 chunks) is bought by the keeper at tick 0, a second fill is made elsewhere; at tick 3 (a pick of leg 0) its
// owner is short of balance (canExecute says no), and the node refuses every log range for an hour of 30 s cycles.
//
// Run: node --test contracts/order-engine/executor/basket-leg-search-backoff.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { T, chainCountOf, chainHashOf, cycleAt, executionsOf, fillElsewhere, legWorld, sendsOf } from "./basket-leg-send.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** The boot search's back-off between failed steps, as cycles of 30 s see it: 30 s doubling (retry-policy.js backoffMs). */
const BOOT_GAPS_S = [30, 60, 120, 240, 480, 960]

async function notReadyAhead({ lostReceipt = false } = {}) {
  const { world, made, t0 } = await legWorld()
  const leg0 = made[0].legs[0]
  await cycleAt(world, t0, 0, 100)
  const own = sendsOf(world, leg0)[0].hash
  world.clock.now = (t0 + T + 300) * 1000
  const second = await fillElsewhere(world, leg0)
  for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
  assert.equal(chainCountOf(world, leg0), 2)
  world.chain.gate.short.set(String(leg0.order_data.nonce), "balance")
  if (lostReceipt) {
    // the row says its last transaction's receipt could not be read after its last recorded fill
    Object.assign(world.db.row(leg0.id), { last_infra_miss_reason: "receipt-unavailable", last_infra_miss_at: new Date((t0 + 3 * T) * 1000).toISOString() })
  }
  const hash = chainHashOf(world, leg0)
  let refusing = true
  const asked = { ranges: 0, counts: 0 }
  const getLogs = world.chain.publicClient.getLogs
  world.chain.publicClient.getLogs = async (args) => {
    if (typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) {
      asked.ranges++
      if (refusing) throw new Error("fixture: the node serves no logs")
    }
    return getLogs(args)
  }
  const readContract = world.chain.publicClient.readContract
  world.chain.publicClient.readContract = async (args) => {
    if (args?.functionName === "dcaExecutions" && String(args.args?.[0]).toLowerCase() === hash) asked.counts++
    return readContract(args)
  }
  return { world, t0, leg0, own, second, asked, stopRefusing: () => (refusing = false) }
}

/** 120 cycles of 30 s from tick 3; returns the seconds (from the first) of the cycles in which the leg's search asked a range. */
async function anHour(s) {
  const at = []
  for (let i = 0; i < 120; i++) {
    const before = s.asked.ranges
    await cycleAt(s.world, s.t0, 3, 100 + 30 * i)
    if (s.asked.ranges > before) at.push(30 * i)
  }
  return at
}

const gaps = (at) => at.slice(1).map((t, i) => t - at[i])

describe("[168b S-3] a picked leg that is not ready: its search backs off on errors as the boot search does", () => {
  for (const lostReceipt of [false, true]) {
    const path = lostReceipt ? "the catch-up after a lost receipt" : "the pick's count read"
    test(`${path}: an hour of refused log ranges asks 7 times, spaced 30 s doubling; then the fill is recorded`, async () => {
      const s = await notReadyAhead({ lostReceipt })
      const at = await anHour(s)
      assert.ok(s.world.logs.some((l) => /the search for its missing fill\(s\) is not answered/.test(l)), "control: the search met the refusal")
      assert.equal(at.length, 7, `asked in ${at.length} of 120 cycles (${at.join(",")})`)
      assert.deepEqual(gaps(at), BOOT_GAPS_S, "the boot search's back-off")
      // [goal 168e R4-6, audit A123d] each refusal's line names the wait that follows it (on dc887eba: "it goes on next cycle")
      const waits = s.world.logs.filter((l) => /the search for its missing fill\(s\) is not answered/.test(l)).map((l) => l.replace(/^.* -- /, ""))
      assert.deepEqual(waits, ["next try in 30 s", "next try in 1 min", "next try in 2 min", "next try in 4 min", "next try in 8 min", "next try in 16 min", "next try in 30 min"])
      assert.deepEqual(gaps(at), waits.slice(0, -1).map((w) => Number(w.match(/\d+/)[0]) * (w.endsWith(" s") ? 1 : 60)), "control: each wait is the gap to the next try")
      assert.ok(s.asked.counts <= 7, `the count read is not asked meanwhile either (${s.asked.counts})`)
      assert.equal(sendsOf(s.world, s.leg0).length, 2, "nothing sent by the keeper")
      // the node serves the logs again: the next step after the back-off records the fill
      s.stopRefusing()
      for (let i = 120; i < 120 + 70 && s.world.db.row(s.leg0.id).dca_executed !== 2; i++) await cycleAt(s.world, s.t0, 3, 100 + 30 * i)
      assert.deepEqual(executionsOf(s.world, s.leg0).map((e) => [e.execution_number, e.tx_hash]), [[1, s.own], [2, s.second]])
    })
  }
})
