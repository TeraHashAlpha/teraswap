// [goal 168c R2-1, audit A123b] A Split DCA leg's found fill held for a failed write is found again after a restart: the
// leg's row stays `executing` (where the next process's boot reconcile reads it) until EVERY fill the search found is
// recorded. On bacd3dd7 the row went `active` as soon as the first found fill landed (reconcile.js), so a later fill held
// for a failed write lived only in memory, and a restart lost it for good (the row ends at 2 fills, the chain at 3).
// The Auditor's four cases, each through the shipped keeper, each failing on bacd3dd7 (the database ends at 2):
//   H1  the third fill's execution row fails once, the process restarts before the next cycle, after the basket's last tick;
//   H5  the same inside the basket's window, the owner cancelling the leg once it is `active` (as the API does);
//   H6  the third fill's RECEIPT read fails once (RPC), the process restarts before the next cycle;
//   H8  execution-row writes fail for 20 minutes from the third fill's, the operator restarts at minute 10.
// And the not-ready pick (P): its FIRST found fill held (nothing recorded yet), a restart, no pick of the leg in the rest
// of the tick: the row was locked before the fills were recorded, so the next process finds it at boot (bacd3dd7: the
// row stayed `active`, nothing found it before the leg's next pick, if any).
// [goal 168d] P2: the same pick, its SECOND found fill held (the first recorded): the first's patch keeps the row
// `executing` (`hold`), so the next process finds the second at boot. On a boot path the recount (round 4) also keeps the
// row held while the chain is beyond it; on a pick path only `hold` does (mutant N2). C: the control, a leg left `executing` with
// no fill in the boot window and the chain at the row's count: released to the normal flow, as before.
// The previous process is simulated by the row itself (as basket-leg-boot-search.test.mjs): `executing`, locked 50 s
// before the newest fill made elsewhere. The chain's blocks follow the clock (2 s, as on Base).
//
// Run: node --test contracts/order-engine/executor/basket-leg-held-fill-restart.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, contractGate, cycleAt, executionsOf, fillElsewhere, legWorld, opsAlertsOf, restart, sendsOf } from "./basket-leg-send.fixture.mjs"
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

const rowsOf = (world, leg) => executionsOf(world, leg).map((e) => [e.execution_number, e.tx_hash])
const sameHash = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()
const isRowOf = (req, hash) => req.method === "POST" && req.table === "order_executions" && sameHash(req.body?.tx_hash, hash)

/**
 * A daily basket of 12 cycles; leg 0 bought by the keeper at tick 0, a fill made elsewhere one cadence later, then the
 * row locked `executing` 50 s before a second fill made elsewhere two cadences later (the previous process died there).
 * Returns the world of a NEW process (a restart).
 */
async function leftExecuting() {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
  let world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  blocksFollowTime(world)
  const leg = made[0].legs[0]
  await cycleAt(world, t0, 0, 100)
  const own = sendsOf(world, leg).map((s) => s.hash)
  assert.equal(own.length, 1, "control: the keeper bought leg 0's first chunk")
  world.clock.now = (t0 + T + 200) * 1000
  const second = await fillElsewhere(world, leg)
  world.clock.now = (t0 + 2 * T + 250) * 1000
  Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
  world.clock.now = (t0 + 2 * T + 300) * 1000
  const third = await fillElsewhere(world, leg)
  assert.equal(chainCountOf(world, leg), 3)
  assert.equal(world.db.row(leg.id).dca_executed, 1)
  world = await restart(world)
  return { world, t0, leg, first: own[0], second, third }
}

/**
 * Cycles 60 s apart from `fromSec`, `n` of them. `before(i)` runs first (it may set world.db.fail); `restartAfter(i)`
 * true: a new process right after cycle i (before the next). Returns { restartedAt, atRestart } (the row as the new
 * process found it).
 */
async function run(s, fromSec, { n, before = () => {}, restartAfter = () => false }) {
  let restartedAt = null
  let atRestart = null
  for (let i = 0; i < n; i++) {
    await before(i)
    const at = fromSec + i * 60
    await cycleAt(s.world, s.t0, Math.floor((at - s.t0) / T), (at - s.t0) % T)
    s.world.db.fail = () => null
    if (restartedAt === null && restartAfter(i)) {
      restartedAt = i
      s.world = await restart(s.world)
      const row = s.world.db.row(s.leg.id)
      atRestart = { status: row.status, dca_executed: row.dca_executed }
    }
  }
  return { restartedAt, atRestart }
}

/** The end: the database equals the chain, each fill once, in chain order; the row no longer held; no alert. */
function equalsChain(s, label) {
  assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]], `${label}: every fill recorded once, in chain order`)
  assert.equal(s.world.db.row(s.leg.id).dca_executed, 3, `${label}: the database equals the chain`)
  assert.notEqual(s.world.db.row(s.leg.id).status, "executing", `${label}: the row is released once every fill is recorded`)
  assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0, `${label}: nothing given up`)
  assert.equal(sendsOf(s.world, s.leg).length, 3, `${label}: nothing sent by the keeper meanwhile`)
}

describe("[168c R2-1] a found fill held for a failed write is found again after a restart", () => {
  test("H1: the third fill's row fails once, a restart before the next cycle (after the basket's last tick): recorded", async () => {
    const s = await leftExecuting()
    let faultAt = null
    const r = await run(s, s.t0 + 16 * T + 100, {
      n: 30,
      before: (i) => {
        s.world.db.fail = (req) => {
          if (faultAt !== null || !isRowOf(req, s.third)) return null
          faultAt = i
          return { status: 503 }
        }
      },
      restartAfter: (i) => faultAt === i,
    })
    assert.notEqual(r.restartedAt, null, "control: the third fill's row failed, and the process restarted right after")
    assert.deepEqual(r.atRestart, { status: "executing", dca_executed: 2 }, "the second recorded, the row still `executing` at the restart")
    equalsChain(s, "H1")
  })

  test("H1b: as H1, every leg-search range failing after the restart: the boot window still holds the third fill (the row's lock kept)", async () => {
    const s = await leftExecuting()
    let faultAt = null
    let restarted = false
    let refused = 0
    const chain = s.world.chain
    const getLogs = chain.publicClient.getLogs
    chain.publicClient.getLogs = async (args) => {
      if (restarted && typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) {
        refused++
        throw new Error("fixture: the node refused the range")
      }
      return getLogs(args)
    }
    const r = await run(s, s.t0 + 16 * T + 100, {
      n: 30,
      before: (i) => {
        s.world.db.fail = (req) => {
          if (faultAt !== null || !isRowOf(req, s.third)) return null
          faultAt = i
          return { status: 503 }
        }
      },
      restartAfter: (i) => {
        restarted = restarted || faultAt === i // the searches after it fail
        return faultAt === i
      },
    })
    assert.notEqual(r.restartedAt, null, "control: the third fill's row failed, and the process restarted right after")
    // the hold kept the row's updated_at (its lock): the boot reconcile's window, from it, still holds the third fill, so
    // it is recorded one fill behind, with no search (origin/main's own path); moved to the second's record, the window
    // held none and only the (failing) search could find it
    assert.equal(refused, 0, "no leg search was needed after the restart")
    equalsChain(s, "H1b")
  })

  test("H5: the same inside the window, the owner cancelling the leg once it is active: recorded, the row cancelled", async () => {
    const s = await leftExecuting()
    let faultAt = null
    let refused = 0
    const r = await run(s, s.t0 + 3 * T + 100, {
      n: 30,
      before: (i) => {
        s.world.db.fail = (req) => {
          if (faultAt !== null || !isRowOf(req, s.third)) return null
          faultAt = i
          return { status: 503 }
        }
        if (faultAt === null || i <= faultAt) return
        // the owner cancels as src/app/api/orders/[id]/route.ts does: only an `active` row; an `executing` one is refused
        const row = s.world.db.row(s.leg.id)
        if (row.status === "active") row.status = "cancelled"
        else if (row.status === "executing") refused++
      },
      restartAfter: (i) => faultAt === i,
    })
    assert.notEqual(r.restartedAt, null, "control: the third fill's row failed, and the process restarted right after")
    assert.deepEqual(r.atRestart, { status: "executing", dca_executed: 2 }, "the row still `executing` at the restart")
    assert.ok(refused >= 1, "control: the owner was refused while the row was held")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]])
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 3)
    assert.equal(s.world.db.row(s.leg.id).status, "cancelled", "the owner's cancel lands once the row is released")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0)
  })

  test("H6: the third fill's RECEIPT read fails once, a restart before the next cycle: recorded", async () => {
    const s = await leftExecuting()
    const chain = s.world.chain
    const getReceipt = chain.publicClient.getTransactionReceipt
    let faultAt = null
    let cycle = 0
    chain.publicClient.getTransactionReceipt = async (a) => {
      if (faultAt === null && sameHash(a?.hash, s.third)) {
        faultAt = cycle
        throw new Error("fixture: the node did not answer")
      }
      return getReceipt(a)
    }
    const r = await run(s, s.t0 + 16 * T + 100, {
      n: 30,
      before: (i) => {
        cycle = i
      },
      restartAfter: (i) => faultAt === i,
    })
    assert.notEqual(r.restartedAt, null, "control: the third fill's receipt read failed, and the process restarted right after")
    assert.deepEqual(r.atRestart, { status: "executing", dca_executed: 2 }, "the row still `executing` at the restart")
    equalsChain(s, "H6")
  })

  test("H8: execution-row writes fail for 20 minutes from the third fill's, a restart at minute 10: recorded", async () => {
    const s = await leftExecuting()
    let from = null
    const r = await run(s, s.t0 + 16 * T + 100, {
      n: 40,
      before: (i) => {
        s.world.db.fail = (req) => {
          if (req.method !== "POST" || req.table !== "order_executions") return null
          if (from === null && isRowOf(req, s.third)) from = i
          return from !== null && i < from + 20 ? { status: 503 } : null
        }
      },
      restartAfter: (i) => from !== null && i === from + 10,
    })
    assert.notEqual(r.restartedAt, null, "control: the outage began at the third fill's row, the process restarted at minute 10")
    assert.deepEqual(r.atRestart, { status: "executing", dca_executed: 2 }, "the row still `executing` at the restart")
    equalsChain(s, "H8")
  })
})

describe("[168c R2-1] a not-ready pick locks the row before its found fills are recorded", () => {
  test("P: a not-ready pick's FIRST found fill held, a restart, no pick in the rest of the tick: the next process records both", async () => {
    // basket-leg-pick-count.test.mjs's case: leg 0 (3 chunks, picked at ticks 0, 3, ...) bought by the keeper at tick 0,
    // its whole remainder filled elsewhere; at tick 3 the contract says complete, so the scan never finds it ready
    const { world, made, t0 } = await legWorld()
    blocksFollowTime(world) // the boot window, from the row's lock at the pick, then holds neither found fill
    const leg = made[0].legs[0]
    await cycleAt(world, t0, 0, 100)
    const first = sendsOf(world, leg)[0].hash
    world.clock.now = (t0 + T / 2 + 200) * 1000
    const second = await fillElsewhere(world, leg)
    world.clock.now = (t0 + T + 300) * 1000
    const third = await fillElsewhere(world, leg)
    assert.equal(chainCountOf(world, leg), 3, "control: the chain says complete")
    for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
    const s = { world, t0, leg }
    s.world.db.fail = (req) => (isRowOf(req, second) ? { status: 503 } : null)
    const mark = s.world.logs.length
    await cycleAt(s.world, t0, 3, 100)
    s.world.db.fail = () => null
    const lines = s.world.logs.slice(mark)
    assert.ok(lines.some((l) => /Split DCA leg picked, not ready/.test(l)), "control: the pick was not ready (legPickCount)")
    assert.ok(lines.some((l) => /fill #2 is not recorded yet/.test(l)), "control: the second fill's row failed: held")
    assert.deepEqual(rowsOf(s.world, leg), [[1, first]], "control: nothing more recorded yet")
    assert.equal(s.world.db.row(leg.id).status, "executing", "the row was locked before its found fills were recorded")
    s.world = await restart(s.world)
    // the rest of tick 3, past its decision deadline (T/2): no pick of the leg
    let picks = 0
    for (let at = T / 2 + 100; at < T - 60; at += 3600) {
      const before = s.world.logs.length
      await cycleAt(s.world, t0, 3, at)
      picks += s.world.logs.slice(before).filter((l) => /Split DCA leg picked/.test(l)).length
    }
    assert.equal(picks, 0, "control: the leg was not picked again in the rest of the tick")
    assert.deepEqual(rowsOf(s.world, leg), [[1, first], [2, second], [3, third]], "both found fills recorded by the next process")
    assert.deepEqual([s.world.db.row(leg.id).status, s.world.db.row(leg.id).dca_executed], ["executed", 3])
    assert.equal(sendsOf(s.world, leg).length, 3, "nothing sent by the keeper meanwhile (its own and the two made elsewhere)")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0)
  })

  test("P2 [168d]: a not-ready pick's SECOND found fill held (the first recorded), a restart, no pick in the rest of the tick: recorded", async () => {
    const { world, made, t0 } = await legWorld()
    blocksFollowTime(world)
    const leg = made[0].legs[0]
    await cycleAt(world, t0, 0, 100)
    const first = sendsOf(world, leg)[0].hash
    world.clock.now = (t0 + T / 2 + 200) * 1000
    const second = await fillElsewhere(world, leg)
    world.clock.now = (t0 + T + 300) * 1000
    const third = await fillElsewhere(world, leg)
    assert.equal(chainCountOf(world, leg), 3, "control: the chain says complete")
    for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
    const s = { world, t0, leg }
    s.world.db.fail = (req) => (isRowOf(req, third) ? { status: 503 } : null)
    const mark = s.world.logs.length
    await cycleAt(s.world, t0, 3, 100)
    s.world.db.fail = () => null
    const lines = s.world.logs.slice(mark)
    assert.ok(lines.some((l) => /Split DCA leg picked, not ready/.test(l)), "control: the pick was not ready (legPickCount)")
    assert.ok(lines.some((l) => /fill #3 is not recorded yet/.test(l)), "control: the third fill's row failed: held")
    assert.deepEqual(rowsOf(s.world, leg), [[1, first], [2, second]], "control: the first found fill recorded")
    assert.equal(s.world.db.row(leg.id).status, "executing", "the first found fill's patch kept the row executing (hold)")
    s.world = await restart(s.world)
    let picks = 0
    for (let at = T / 2 + 100; at < T - 60; at += 3600) {
      const before = s.world.logs.length
      await cycleAt(s.world, t0, 3, at)
      picks += s.world.logs.slice(before).filter((l) => /Split DCA leg picked/.test(l)).length
    }
    assert.equal(picks, 0, "control: the leg was not picked again in the rest of the tick")
    assert.deepEqual(rowsOf(s.world, leg), [[1, first], [2, second], [3, third]], "the held fill recorded by the next process")
    assert.deepEqual([s.world.db.row(leg.id).status, s.world.db.row(leg.id).dca_executed], ["executed", 3])
  })

  test("N: one fill behind at boot, its write failing until a fill made elsewhere after it: recorded under its OWN number", async () => {
    // the boot reconcile's fill, one behind the chain, goes to the plain reconcile; the reconcile numbered a fill without
    // a number by the count it reads when its write LANDS, so a fill made elsewhere meanwhile made it the later one's
    const { loaded, nowSec } = await loadedAt()
    const t0 = nowSec - 100
    const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
    let world = await basketWorld({ loaded, baskets: made })
    contractGate(world)
    blocksFollowTime(world)
    const leg = made[0].legs[0]
    await cycleAt(world, t0, 0, 100)
    const first = sendsOf(world, leg)[0].hash
    world.clock.now = (t0 + T + 250) * 1000
    Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
    world.clock.now = (t0 + T + 300) * 1000
    const second = await fillElsewhere(world, leg)
    world = await restart(world)
    let third = null
    let refused = 0
    for (let at = T + 400; at <= 2 * T + 4000 && executionsOf(world, leg).length < 2; at += 3600) {
      if (third === null && at > 2 * T + 350) {
        world.clock.now = (t0 + 2 * T + 350) * 1000
        third = await fillElsewhere(world, leg)
      }
      world.db.fail = (req) => (third === null && isRowOf(req, second) ? (refused++, { status: 503 }) : null)
      await cycleAt(world, t0, Math.floor(at / T), at % T)
      world.db.fail = () => null
    }
    assert.ok(refused >= 2, "control: the second fill's row failed while the chain moved")
    assert.notEqual(third, null, "control: a fill made elsewhere before the second's row landed")
    assert.equal(chainCountOf(world, leg), 3)
    assert.deepEqual(rowsOf(world, leg).slice(0, 2), [[1, first], [2, second]], "the second fill recorded as #2, not as the count its write met")
  })

  test("C (control): a leg left `executing`, no fill in the boot window, the chain at the row's count: released as before", async () => {
    const { loaded, nowSec } = await loadedAt()
    const t0 = nowSec - 100
    const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
    let world = await basketWorld({ loaded, baskets: made })
    contractGate(world)
    blocksFollowTime(world)
    const leg = made[0].legs[0]
    await cycleAt(world, t0, 0, 100)
    assert.equal(chainCountOf(world, leg), 1)
    world.clock.now = (t0 + T + 250) * 1000
    Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
    world = await restart(world)
    // the boot reconcile's window (from the row's lock, 15 days back) takes a few cycles: 60 s apart until it is done
    const mark = world.logs.length
    let cycles = 0
    for (; cycles < 20 && !world.logs.slice(mark).some((l) => /released to the normal flow/.test(l)); cycles++) await cycleAt(world, t0, 16, 100 + cycles * 60)
    const lines = world.logs.slice(mark)
    assert.ok(lines.some((l) => /no fill in the boot window and the chain counts 1 fill\(s\), the database 1 -- released to the normal flow/.test(l)), "the count read, equal: released")
    assert.equal(world.db.row(leg.id).dca_executed, 1)
    assert.equal(executionsOf(world, leg).length, 1)
    assert.equal(opsAlertsOf(world, "basket-leg-fill-unrecorded").length, 0)
    assert.equal(sendsOf(world, leg).length, 1)
  })
})
