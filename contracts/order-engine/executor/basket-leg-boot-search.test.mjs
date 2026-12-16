// [goal 168b S-1, audit A123] A Split DCA leg the previous keeper process left `executing`, more than one fill behind the
// chain: the boot search for its missing fills must never leave the database below what origin/main records (main hands
// the LATEST fill it finds to the ordinary reconcile, which records it as the executor's count).
// On b365caa8 / 8dc89e4e the boot search ran ONCE, at boot; unfinished or failed, only a later pick of the leg went on with
// it, so a leg never picked again kept its old count, with no alert. The Auditor's four cases, each through the shipped
// keeper, each failing on 8dc89e4e:
//   1  one search error, then the owner cancels the leg (as the API does: an `executing` row is refused, tried again);
//   2  one search error, on a boot after the basket's last tick;
//   3  a weekly basket booted after its last tick: a range over 200 000 blocks (one cycle's 20 calls), no fault;
//   4  a weekly basket, the leg cancelled after the boot (as the API does), no fault.
// The previous process is simulated by the row itself: `executing`, locked 50 s before the newest fill (as a process that
// locked it, sent, and died), the two newest fills made elsewhere. The chain's blocks follow the clock (2 s, as on Base).
//
// Run: node --test contracts/order-engine/executor/basket-leg-boot-search.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, contractGate, cycleAt, executionsOf, fillElsewhere, opsAlertsOf, restart, sendsOf } from "./basket-leg-send.fixture.mjs"
import { blocksFollowTime } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

const W = 7 * T
const rowsOf = (world, leg) => executionsOf(world, leg).map((e) => [e.execution_number, e.tx_hash])

/**
 * Leg 0 bought by the keeper at tick 0, a fill made elsewhere one cadence later, then the row locked `executing` 50 s
 * before a second fill made elsewhere two cadences later (the previous process died there). Returns the world of a
 * NEW process (a restart) with its clock where the old one stopped.
 */
async function leftExecuting({ cadence, cycles }) {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence, cycles })]
  let world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  const timed = blocksFollowTime(world)
  const leg = made[0].legs[0]
  assert.ok(Number(leg.dca_total) >= 3, "control: leg 0 has 3 chunks or more")
  await cycleAt(world, t0, 0, 100)
  const own = sendsOf(world, leg).map((s) => s.hash)
  assert.equal(own.length, 1, "control: the keeper bought leg 0's first chunk")
  world.clock.now = (t0 + cadence + 200) * 1000
  const second = await fillElsewhere(world, leg)
  world.clock.now = (t0 + 2 * cadence + 250) * 1000
  Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
  world.clock.now = (t0 + 2 * cadence + 300) * 1000
  const third = await fillElsewhere(world, leg)
  assert.equal(chainCountOf(world, leg), 3)
  assert.equal(world.db.row(leg.id).dca_executed, 1)
  world = await restart(world)
  return { world, t0, leg, first: own[0], second, third, timed }
}

/**
 * Every getLogs call of the LEG's search throws while `failing()`: one order hash (the boot reconcile asks a list) over
 * a range (the reconcile's read of a fill's own block asks one block).
 */
function failLegSearch(s, failing) {
  const chain = s.world.chain
  const getLogs = chain.publicClient.getLogs
  const calls = { failed: 0, asked: 0 }
  chain.publicClient.getLogs = async (args) => {
    if (typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) {
      calls.asked++
      if (failing()) {
        calls.failed++
        throw new Error("fixture: the node refused the range")
      }
    }
    return getLogs(args)
  }
  return calls
}

/** Cycles `stepS` seconds apart from `fromSec` (keeper clock, seconds), at most `max`, until `until()`; `each(i)` first. */
async function cyclesFrom(s, fromSec, { stepS = 60, max = 120, until, each = () => {} }) {
  for (let i = 0; i < max; i++) {
    await each(i)
    const at = fromSec + i * stepS
    await cycleAt(s.world, s.t0, Math.floor((at - s.t0) / T), (at - s.t0) % T)
    s.timed.cycle++
    if (until()) return i + 1
  }
  return null
}

/**
 * The owner cancels the leg as src/app/api/orders/[id]/route.ts does: only a row that is `active` becomes `cancelled`
 * (`.eq('status', 'active')`); an `executing` row is refused, and the owner tries again. True when it was cancelled.
 */
const cancel = (s) => {
  const row = s.world.db.row(s.leg.id)
  if (row.status !== "active") return false
  row.status = "cancelled"
  return true
}

describe("[168b S-1] an unfinished or failed boot search goes on every cycle until it records every fill or gives up", () => {
  test("1: one search error, then the owner cancels the leg: every fill recorded, the row stays cancelled", async () => {
    const s = await leftExecuting({ cadence: T, cycles: 12 })
    let first = true
    let cancelled = false
    let refused = 0
    const calls = failLegSearch(s, () => first)
    const n = await cyclesFrom(s, s.t0 + 2 * T + 400, {
      each: (i) => {
        if (i >= 1) first = false
        if (i >= 1 && !cancelled) {
          cancelled = cancel(s)
          if (!cancelled) refused++
        }
      },
      until: () => cancelled && s.world.db.row(s.leg.id).dca_executed === 3,
    })
    assert.ok(refused >= 1, "control: the owner's cancel was refused while the boot search held the row")
    assert.ok(calls.failed >= 1, "control: the boot search's first range failed")
    assert.ok(s.world.logs.some((l) => /Boot reconcile: order .* chain counts 3 fill\(s\), the database 1/.test(l)), "control: the boot search started")
    assert.ok(n, "the database reached the chain's count")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]], "every fill, in chain order")
    assert.equal(s.world.db.row(s.leg.id).status, "cancelled", "a cancelled order stays cancelled")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0, "nothing given up")
    assert.equal(sendsOf(s.world, s.leg).length, 3, "nothing sent by the keeper (its own fill and the two made elsewhere)")
  })

  test("2: one search error, on a boot after the basket's last tick: every fill recorded", async () => {
    const s = await leftExecuting({ cadence: T, cycles: 12 })
    let failingCycle = null
    let cycleNo = 0
    const calls = failLegSearch(s, () => {
      if (failingCycle === null) failingCycle = cycleNo
      return failingCycle === cycleNo
    })
    const n = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      stepS: 30,
      each: (i) => {
        cycleNo = i
      },
      until: () => s.world.db.row(s.leg.id).dca_executed === 3,
    })
    assert.ok(calls.failed >= 1, "control: one cycle of the boot search failed")
    assert.ok(n, "the database reached the chain's count")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]])
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0)
    assert.equal(sendsOf(s.world, s.leg).length, 3)
  })

  test("3: a weekly basket booted after its last tick, a range over 200 000 blocks, no fault: every fill recorded", async () => {
    const s = await leftExecuting({ cadence: W, cycles: 6 })
    const mark = s.timed.ranges.length
    const n = await cyclesFrom(s, s.t0 + 9 * W + 100, { stepS: 30, until: () => s.world.db.row(s.leg.id).dca_executed === 3 })
    assert.ok(n, "the database reached the chain's count")
    const legRanges = s.timed.ranges.slice(mark)
    const span = legRanges.reduce((k, r) => k + Number(r.to - r.from + 1n), 0)
    assert.ok(span > 2 * 200_000, `control: the ranges read span more than two cycles' calls (${span} blocks)`)
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]])
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0)
  })

  test("4: a weekly basket, the leg cancelled after the boot, no fault: every fill recorded, the row stays cancelled", async () => {
    const s = await leftExecuting({ cadence: W, cycles: 9 }) // leg 0: 4 chunks, so it is still active (cancellable) once its 3 fills are recorded
    let cancelled = false
    const n = await cyclesFrom(s, s.t0 + 3 * W + 100, {
      stepS: 30,
      each: (i) => {
        if (i >= 1 && !cancelled) cancelled = cancel(s)
      },
      until: () => cancelled && s.world.db.row(s.leg.id).dca_executed === 3,
    })
    assert.ok(s.world.logs.some((l) => /Boot reconcile: order .* chain counts 3 fill\(s\), the database 1/.test(l)), "control: the boot search started")
    assert.ok(n, "the database reached the chain's count")
    assert.ok(n > 2, `control: the search took more than the boot cycle and the next (${n} cycles)`)
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]])
    assert.equal(s.world.db.row(s.leg.id).status, "cancelled")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0)
  })

  // [goal 168c R2-2] CHANGED EXPECTATION: THE GIVE-UP IS 2 HOURS AFTER THE SEARCH BEGAN, BY THE WALL CLOCK (NOT AFTER 10
  // FAILED READS IN A ROW): 9 READS FIT IN THE 2 HOURS (THE 10TH WOULD BE AT 7 290 S), AND THE ALERT SAYS WHY
  test("gives up 2 hours after it began, the failed reads spaced by the back-off: ONE alert, the latest fill recorded as on origin/main", async () => {
    const s = await leftExecuting({ cadence: T, cycles: 12 })
    const calls = failLegSearch(s, () => true)
    const before = []
    const marks = []
    const n = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      stepS: 30,
      max: 400,
      each: () => {
        before[before.length] = calls.asked
        marks[marks.length] = s.world.logs.length
      },
      until: () => s.world.db.row(s.leg.id).dca_executed === 3,
    })
    assert.ok(n, "the database reached the chain's count")
    // the cycles in which the leg's search asked the chain: 9, spaced by the back-off
    const asking = before.map((k, i) => (i + 1 < before.length ? before[i + 1] : calls.asked) - k).filter((d) => d > 0)
    assert.equal(asking.length, 9, `the search asked in ${asking.length} cycle(s)`)
    // the cycle the search began in (the boot reconcile's end) and the one it gave up in: 2 hours apart, to the cycle
    const linesOf = (i) => s.world.logs.slice(marks[i], i + 1 < marks.length ? marks[i + 1] : s.world.logs.length)
    const began = marks.findIndex((_, i) => linesOf(i).some((l) => /every missing fill is recorded from the chain/.test(l)))
    const gaveUp = marks.findIndex((_, i) => linesOf(i).some((l) => /the search for its missing fill\(s\) gave up/.test(l)))
    assert.ok(began >= 0 && gaveUp > began, `control: began at cycle ${began}, gave up at ${gaveUp}`)
    assert.equal((gaveUp - began) * 30, 7_200, "given up at the first cycle 2 hours after it began")
    const alerts = opsAlertsOf(s.world, "basket-leg-fill-unrecorded")
    assert.equal(alerts.length, 1, "one alert")
    assert.match(alerts[0], /gave up \(not finished 2 hours after it began\)/)
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [3, s.third]], "the latest fill, recorded as the executor's count: what origin/main records")
    assert.equal(s.world.db.row(s.leg.id).tx_hash, s.third)
  })

  test("a restart while the boot search is not finished: the row is still held executing, the next process finds it again", async () => {
    const s = await leftExecuting({ cadence: W, cycles: 6 })
    await cyclesFrom(s, s.t0 + 9 * W + 100, { stepS: 30, max: 14, until: () => false })
    assert.ok(s.world.logs.some((l) => /Boot reconcile: order .* chain counts 3 fill\(s\), the database 1/.test(l)), "control: the boot search started")
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 1, "control: not finished before the restart")
    assert.equal(s.world.db.row(s.leg.id).status, "executing", "held, never unlocked, while it goes on")
    s.world = await restart(s.world)
    const n = await cyclesFrom(s, s.t0 + 9 * W + 100 + 14 * 30, { stepS: 30, max: 200, until: () => s.world.db.row(s.leg.id).dca_executed === 3 })
    assert.ok(n, "the database reached the chain's count")
    assert.ok(s.world.logs.some((l) => /Boot reconcile: order .* chain counts 3 fill\(s\), the database 1/.test(l)), "the new process's boot reconcile found it")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]])
  })
})
