// [goal 168c R2-2, audit A123b] The boot search's give-up is bound by the WALL CLOCK from a time stored in the keeper's
// state folder: 2 hours after the search began, the same across restarts. On bacd3dd7 the bound was 10 failed reads in a
// row inside one process (the count in memory): a restart every hour never reached it, and the Auditor's L1 held a row
// `executing` 30 hours. At the give-up: the fill the FIRST boot reconcile found (what origin/main records at that boot)
// is recorded under its own number, and a newer one a later boot found after it; ONE `basket-leg-fill-unrecorded` alert;
// the row leaves `executing`.
//   B1  every leg-search range fails, a restart every hour: given up 2 hours after the search began (B1 fails on bacd3dd7);
//   B2  a fill made elsewhere during the search, then a restart: both fills recorded, each under its own number, in chain
//       order (on bacd3dd7 the restart's boot found only the newer one: origin/main's fill was never recorded);
//   B4  a fill made elsewhere during the search, no restart: the given-up fill under its own number (#3), not the count (#4);
//   B5  the given-up fill's row fails and the process restarts before it lands: given up again at once, not 2 more hours;
//   B6  the search finds every fill and their rows fail for 3 hours, a restart: searched again, never given up;
//   B7  the search finds every fill, the first's row fails, a fill elsewhere, a restart, the new search fails: the first
//       boot's fill and the newer one recorded (the held search keeps its entry's fill);
//   B8  another row left executing released before the leg's row is handed out: the leg's stored start is kept;
//   B3  the stored file: written when the search begins, kept across a restart, gone when the search ends; an entry of an
//       older lock (another episode of the row) is never used; a file that cannot be parsed: every search starts now.
//   B9  [A123e R5-1, mutant N6] a fill made elsewhere during the search, then a process whose boot reconcile cannot read the
//       window (the search adopts the stored fill, the count is read later and is higher) and a node without the past
//       block's state: the latest found fill keeps its own number, never the count at the give-up;
//   B10 [A123e R5-1, mutant N7] a fill made elsewhere during the search, then a process that reconciles the newer fill and
//       hands the row back to a boot search (legSearchFromReconcile): the first boot's fill is still recorded at the give-up.
//   G1 [goal 168d R3-5, audit A123c] a leg left executing with no fill in its boot window, its executor count refused for
//       2 hours: given up, nothing recorded, released, and NO alert (the count that would name the missing fills was
//       never read; nothing pinned it on f12409b8: the Auditor's P12 survived); G2, the control: the count answering,
//       every range refused: ONE alert naming the counts.
// The previous process is simulated by the row itself (basket-leg-boot-search.test.mjs): `executing`, locked 50 s before
// the newest fill made elsewhere. The chain's blocks follow the clock (2 s, as on Base).
//
// Run: node --test contracts/order-engine/executor/basket-leg-boot-search-bound.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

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

const HOUR_S = 3600
const rowsOf = (world, leg) => executionsOf(world, leg).map((e) => [e.execution_number, e.tx_hash])
const storedFile = (world) => join(world.machine.home, ".teraswap-keeper", "leg-boot-searches-8453.json")
const storedOf = (world) => (existsSync(storedFile(world)) ? JSON.parse(readFileSync(storedFile(world), "utf-8")) : null)

/** As basket-leg-boot-search.test.mjs: leg 0 of a daily basket, the keeper's fill, one elsewhere, the lock, one more elsewhere; a NEW process. */
async function leftExecuting() {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
  let world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  blocksFollowTime(world)
  const leg = made[0].legs[0]
  await cycleAt(world, t0, 0, 100)
  const own = sendsOf(world, leg).map((x) => x.hash)
  world.clock.now = (t0 + T + 200) * 1000
  const second = await fillElsewhere(world, leg)
  world.clock.now = (t0 + 2 * T + 250) * 1000
  const lock = new Date(world.clock.now).toISOString()
  Object.assign(world.db.row(leg.id), { status: "executing", updated_at: lock })
  world.clock.now = (t0 + 2 * T + 300) * 1000
  const third = await fillElsewhere(world, leg)
  assert.equal(chainCountOf(world, leg), 3)
  world = await restart(world)
  return { world, t0, leg, lock, first: own[0], second, third }
}

/** Every getLogs of the LEG's search throws (one order hash, a range; the boot reconcile asks a list). */
function failLegSearch(s) {
  const chain = s.world.chain
  const getLogs = chain.publicClient.getLogs
  const calls = { failed: 0 }
  chain.publicClient.getLogs = async (args) => {
    if (typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) {
      calls.failed++
      throw new Error("fixture: the node refused the range")
    }
    return getLogs(args)
  }
  return calls
}

/** Every read of the executor's count AT a block throws (a node without that block's state). */
function stateAtBlockRefused(s) {
  const pc = s.world.chain.publicClient
  const read = pc.readContract
  const calls = { refused: 0 }
  pc.readContract = async (args) => {
    if (args?.functionName === "dcaExecutions" && args.blockNumber !== undefined) {
      calls.refused++
      throw new Error("fixture: missing trie node (the node has no state at that block)")
    }
    return read(args)
  }
  return calls
}

/**
 * Cycles 60 s apart from `fromSec`, at most `max`, until `until()`. `each(i)` first (it may return { restart: true }:
 * a new process before cycle i). Returns per cycle the lines it wrote.
 */
async function cyclesFrom(s, fromSec, { max, until, each = () => null }) {
  const lines = []
  for (let i = 0; i < max; i++) {
    const r = await each(i)
    if (r?.restart) s.world = await restart(s.world)
    const mark = s.world.logs.length
    const at = fromSec + i * 60
    await cycleAt(s.world, s.t0, Math.floor((at - s.t0) / T), (at - s.t0) % T)
    lines[lines.length] = s.world.logs.slice(mark)
    if (until()) break
  }
  return lines
}
const cycleOf = (lines, re) => lines.findIndex((ls) => ls.some((l) => re.test(l)))

describe("[168c R2-2] the boot search gives up by the wall clock, from its stored start", () => {
  test("B1: every leg search failing, a restart every hour: given up 2 hours after the search began, ONE alert, the row released", async () => {
    const s = await leftExecuting()
    const calls = failLegSearch(s)
    let restarts = 0
    const lines = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 6 * 60,
      each: (i) => {
        if (i === 0 || i % 60 !== 0) return null
        restarts++
        return { restart: true }
      },
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    const began = cycleOf(lines, /every missing fill is recorded from the chain/)
    const gaveUp = cycleOf(lines, /the search for its missing fill\(s\) gave up \(not finished 2 hours after it began\)/)
    assert.ok(began >= 0, "control: the boot search began")
    assert.ok(calls.failed >= 3, "control: the leg's search failed in every process")
    assert.ok(gaveUp > began, `given up (began at cycle ${began}, ${lines.length} cycles, ${restarts} restarts)`)
    assert.equal(restarts, 2, "control: two restarts within the 2 hours (at 60 and 120 minutes)")
    assert.ok(lines.some((ls) => ls.some((l) => /its search for the missing fill\(s\) began \d+ min ago \(stored\)/.test(l))), "a later process took the stored start")
    // the bound: 2 hours after the search began, plus at most the restart's own boot reconcile (it holds the row meanwhile)
    const heldS = (gaveUp - began) * 60
    assert.ok(heldS >= 2 * HOUR_S && heldS <= 2 * HOUR_S + 5 * 60, `given up ${heldS} s after the search began`)
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 1, "one alert")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [3, s.third]], "the latest fill, under its own number: what origin/main records")
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 3)
    assert.equal(s.world.db.row(s.leg.id).status, "active", "released")
    // the give-up handed a fill to the reconcile list: its entry stays until a boot finds the row no longer `executing`
    assert.equal(typeof storedOf(s.world)[s.leg.id]?.startedAt, "number", "kept while the given-up fill was not recorded")
    s.world = await restart(s.world)
    await cyclesFrom(s, s.t0 + 15 * T + 100 + lines.length * 60, { max: 1, until: () => true })
    assert.equal(storedOf(s.world)[s.leg.id], undefined, "dropped by the next boot: the row is active")
  })

  test("B2: a fill made elsewhere during the search, then a restart: the first boot's fill AND the newer one recorded, each under its own number", async () => {
    const s = await leftExecuting()
    failLegSearch(s)
    let fourth = null
    const lines = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 3 * 60,
      each: async (i) => {
        if (i === 5) {
          s.world.chain.gate.world = s.world
          fourth = await fillElsewhere(s.world, s.leg)
        }
        return i === 10 ? { restart: true } : null
      },
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    assert.notEqual(fourth, null)
    assert.equal(chainCountOf(s.world, s.leg), 4)
    assert.ok(lines.some((ls) => ls.some((l) => /chain counts 4 fill\(s\), the database 1 -- every missing fill is recorded from the chain \(tx .* is the latest\)/.test(l))), "control: the restart's boot found the newer fill")
    // [goal 168d R3-1] CHANGED EXPECTATION: THE LINE NAMES NO NUMBER (THE FILL IS NUMBERED FROM THE CHAIN AT ITS BLOCK WHEN
    // IT IS RECORDED); the rows below still pin #3 and #4
    assert.ok(cycleOf(lines, /the fill its first boot reconcile found \(tx .*\) is recorded too, before the latest, under its number on the chain/) >= 0)
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [3, s.third], [4, fourth]], "the first boot's fill (origin/main's) and the newer one, in chain order")
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 4)
    assert.equal(s.world.db.row(s.leg.id).tx_hash, fourth)
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 1)
  })

  test("B4: a fill made elsewhere during the search, no restart: the given-up fill recorded under its OWN number, not the count its write meets", async () => {
    const s = await leftExecuting()
    failLegSearch(s)
    let fourth = null
    await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 3 * 60,
      each: async (i) => {
        if (i !== 20) return null
        s.world.chain.gate.world = s.world
        fourth = await fillElsewhere(s.world, s.leg)
        return null
      },
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    assert.notEqual(fourth, null)
    assert.equal(chainCountOf(s.world, s.leg), 4, "control: the chain moved during the search")
    // [goal 168d R3-1] CHANGED EXPECTATION: THE FILL MADE ELSEWHERE AFTER THE BOOT'S FILL IS FOUND BY THE RECOUNT (THE
    // EXECUTOR'S COUNT AT A BLOCK: NO RANGED READ, WHICH THIS TEST REFUSES) AND RECORDED UNDER ITS PLACE, #4; THE ROW COUNTS 4.
    // The given-up fill keeps its own number, #3: the count 4 its write meets is still not taken for it.
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [3, s.third], [4, String(fourth).toLowerCase()]], "the boot's fill as #3 (origin/main records it so at its boot), the count 4 not taken; the fourth under its own place")
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 4)
    assert.equal(s.world.db.row(s.leg.id).status, "active", "released once the row equals the chain")
  })

  test("B5: the given-up fill's row fails, a restart before it lands: the next process gives up again at once, with the same fill", async () => {
    const s = await leftExecuting()
    failLegSearch(s)
    let gaveUpAt = null
    let refused = 0
    let cur = 0
    const lines = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 3 * 60,
      each: (i) => {
        cur = i
        // the given-up fill's execution row fails in the cycle after the give-up; the process restarts right after that
        s.world.db.fail = (req) =>
          gaveUpAt !== null && i === gaveUpAt + 1 && req.method === "POST" && req.table === "order_executions" && String(req.body?.tx_hash).toLowerCase() === String(s.third).toLowerCase() ? (refused++, { status: 503 }) : null
        return gaveUpAt !== null && i === gaveUpAt + 2 ? { restart: true } : null
      },
      until: () => {
        if (gaveUpAt === null && s.world.logs.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l))) gaveUpAt = cur
        return s.world.db.row(s.leg.id).status !== "executing"
      },
    })
    assert.equal(refused, 1, "control: the given-up fill's row failed once")
    const restartedAt = gaveUpAt + 2
    assert.ok(lines.length - restartedAt <= 8, `recorded ${lines.length - restartedAt} cycle(s) after the restart (its boot reconcile's pass, then at once)`)
    assert.ok(lines.slice(restartedAt).some((ls) => ls.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l))), "the next process gave up at once")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [3, s.third]])
    assert.equal(s.world.db.row(s.leg.id).status, "active")
  })

  test("B6: the search finds every fill, their rows fail for 3 hours, a restart at 2.5 hours: searched again, never given up", async () => {
    // the bound is for a search that fails: a found fill held for a failed write is the reconcile list's (as on origin/main)
    const s = await leftExecuting()
    let refused = 0
    await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 4 * 60,
      each: (i) => {
        s.world.db.fail = (req) => (i < 180 && req.method === "POST" && req.table === "order_executions" ? (refused++, { status: 503 }) : null)
        return i === 150 ? { restart: true } : null
      },
      until: () => s.world.db.row(s.leg.id).dca_executed === 3,
    })
    assert.ok(refused >= 150, "control: the rows failed for 3 hours")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]], "every fill, once the writes land")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0, "never given up")
    assert.ok(!s.world.logs.some((l) => /gave up/.test(l)))
  })

  test("B7: the search finds every fill, the first's row fails, a fill elsewhere and a restart, the new search fails: the first boot's fill AND the newer one recorded", async () => {
    // the found fill is held: its bound ends (B6) but its entry keeps the fill the first boot found (origin/main's)
    const s = await leftExecuting()
    const getLogs = s.world.chain.publicClient.getLogs
    let failing = false
    s.world.chain.publicClient.getLogs = async (args) => {
      if (failing && typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) throw new Error("fixture: the node refused the range")
      return getLogs(args)
    }
    let refusedAt = null
    let fourth = null
    let cur = 0
    await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 4 * 60,
      each: async (i) => {
        cur = i
        s.world.db.fail = (req) => {
          if (refusedAt !== null || req.method !== "POST" || req.table !== "order_executions" || String(req.body?.tx_hash).toLowerCase() !== String(s.second).toLowerCase()) return null
          refusedAt = cur
          return { status: 503 }
        }
        if (refusedAt === null || i !== refusedAt + 1) return null
        s.world.chain.gate.world = s.world
        fourth = await fillElsewhere(s.world, s.leg)
        failing = true
        return { restart: true }
      },
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    assert.notEqual(refusedAt, null, "control: the second fill's row failed once")
    assert.notEqual(fourth, null, "control: a fill elsewhere before the restart")
    assert.ok(s.world.logs.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l)), "control: the new search gave up")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [3, s.third], [4, fourth]], "the first boot's fill (origin/main's) and the newer one")
  })

  test("B8: another row left executing is released before the leg's row is handed out: the leg's stored start is kept (a restart every hour, 2 hours)", async () => {
    const s = await leftExecuting()
    // an ordinary order the previous process left executing, with no order the path could have sent: released at once
    const other = { ...structuredClone(s.world.db.row(s.leg.id)), id: "ffffffff-0000-4000-8000-000000000001", order_data: null, basket_id: null, status: "executing" }
    s.world.db.tables.orders[s.world.db.tables.orders.length] = other
    failLegSearch(s)
    let restarts = 0
    const lines = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 6 * 60,
      each: (i) => {
        if (i === 0 || i % 60 !== 0) return null
        // every process leaves it executing (as a send it locked when it stopped)
        Object.assign(s.world.db.row(other.id), { status: "executing", updated_at: new Date(s.world.clock.now).toISOString() })
        restarts++
        return { restart: true }
      },
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    const began = cycleOf(lines, /every missing fill is recorded from the chain/)
    // in a restarted process: the other row released, then the leg's row handed out again (its stored start read)
    const restartedAt = 60
    const released = lines.findIndex((ls, i) => i >= restartedAt && ls.some((l) => /left executing have no fill on the chain|could not be checked/.test(l)))
    const handedOut = lines.findIndex((ls, i) => i >= restartedAt && ls.some((l) => /began \d+ min ago \(stored\)|every missing fill is recorded from the chain/.test(l)))
    const gaveUp = cycleOf(lines, /gave up \(not finished 2 hours after it began\)/)
    assert.ok(began >= 0 && gaveUp > began, `given up (began at cycle ${began}, ${lines.length} cycles)`)
    assert.ok(gaveUp - began <= 125, `given up ${gaveUp - began} cycles after the search began (2 hours: 120)`)
    assert.ok(lines.length > 60, "control: restarts happened before the give-up")
    assert.ok(restarts >= 1, "control: restarts happened")
    assert.ok(released >= 0 && released < handedOut, `control: after a restart, the other row was released (cycle ${released}) before the leg's row was handed out (cycle ${handedOut})`)
  })

  test("B9: a fill elsewhere during the search, then a boot that cannot read its window, no past state: the latest found fill keeps its OWN number", async () => {
    const s = await leftExecuting()
    const chain = s.world.chain
    const getLogs = chain.publicClient.getLogs
    let searchFails = true
    let bootReadFails = false
    let bootReadsRefused = 0
    chain.publicClient.getLogs = async (args) => {
      // the boot reconcile asks a LIST of order hashes; the leg's search asks one, over a range
      if (bootReadFails && Array.isArray(args?.args?.orderHash)) {
        bootReadsRefused++
        throw new Error("fixture: the node refused the boot window")
      }
      if (searchFails && typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) throw new Error("fixture: the node refused the range")
      return getLogs(args)
    }
    const calls = stateAtBlockRefused(s)
    let fourth = null
    await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 4 * 60,
      each: async (i) => {
        // the give-up has happened: the searches answer again, so the fill after the latest found one can be recorded
        if (s.world.logs.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l))) searchFails = false
        if (i === 5) {
          s.world.chain.gate.world = s.world
          fourth = await fillElsewhere(s.world, s.leg)
        }
        if (i !== 10) return null
        bootReadFails = true
        return { restart: true }
      },
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    const logs = s.world.logs
    assert.notEqual(fourth, null, "control: a fill elsewhere while the row was held by the search")
    assert.ok(bootReadsRefused >= 1, "control: the second process could not read its boot window")
    assert.ok(logs.some((l) => /no fill in the boot window and the chain counts 4 fill\(s\), the database 1 -- every missing fill is recorded/.test(l)), "control: a count-only search, the chain at 4")
    assert.ok(logs.some((l) => l.includes(`gave up (not finished 2 hours after it began) -- its latest fill (tx ${s.third.slice(0, 10)}...)`)), "control: the give-up of the stored fill")
    assert.ok(calls.refused >= 1, "control: the node refused the read at a past block")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [3, s.third], [4, String(fourth).toLowerCase()]], "the found fill as #3, its place on the chain, never the count 4; the fourth after it")
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 4)
    assert.equal(s.world.db.row(s.leg.id).status, "active")
  })

  test("B10: a fill elsewhere during the search, then a process that hands the newer fill back to a boot search: the first boot's fill is still recorded", async () => {
    const s = await leftExecuting()
    failLegSearch(s)
    const calls = stateAtBlockRefused(s)
    const pc = s.world.chain.publicClient
    const read = pc.readContract
    let failNextCount = false
    let countsRefused = 0
    pc.readContract = async (args) => {
      if (failNextCount && args?.functionName === "dcaExecutions" && args.blockNumber === undefined) {
        failNextCount = false
        countsRefused++
        throw new Error("fixture: the count read failed once")
      }
      return read(args)
    }
    let fourth = null
    await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 4 * 60,
      each: async (i) => {
        if (i === 5) {
          s.world.chain.gate.world = s.world
          fourth = await fillElsewhere(s.world, s.leg)
        }
        if (i !== 10) return null
        failNextCount = true // the new process's first count read: its boot's, so the fill goes to the plain reconcile
        return { restart: true }
      },
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    const logs = s.world.logs
    assert.notEqual(fourth, null, "control: a fill elsewhere while the row was held by the search")
    assert.equal(countsRefused, 1, "control: the second process's boot count read failed")
    assert.ok(calls.refused >= 1, "control: the node refused the read at a past block")
    assert.ok(logs.some((l) => l.includes(`the database 1 -- every missing fill is recorded from the chain (tx ${String(fourth).slice(0, 10)}... is the latest; the row stays held)`) && /cannot serve the state at its fill's block and the chain counts 4 fill\(s\)/.test(l)), "control: handed back by legSearchFromReconcile")
    assert.ok(logs.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l)), "control: given up")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [3, s.third], [4, fourth]], "the first boot's fill (#3) recorded before the newer one (#4)")
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 4)
    assert.equal(s.world.db.row(s.leg.id).status, "active")
  })

  test("B3: the stored file: written when the search begins, kept across a restart, gone when it ends; another lock's entry and a broken file are never used", async () => {
    const s = await leftExecuting()
    let failing = true
    const chain = s.world.chain
    const getLogs = chain.publicClient.getLogs
    chain.publicClient.getLogs = async (args) => {
      if (failing && typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) throw new Error("fixture: the node refused the range")
      return getLogs(args)
    }
    // an entry of an OLDER lock of the same row (another episode, 5 hours ago): never used
    const older = { [s.leg.id]: { lock: "2020-01-01T00:00:00.000Z", startedAt: Date.now() - 5 * HOUR_S * 1000, fill: null } }
    const fileOf = storedFile(s.world)
    const lines1 = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 5,
      each: (i) => {
        if (i !== 0) return null
        // the keeper's own folder (0700) and file (0600), as writeOwnedState makes them
        mkdirSync(dirname(fileOf), { recursive: true, mode: 0o700 })
        writeFileSync(fileOf, JSON.stringify(older), { mode: 0o600 })
        return null
      },
      until: () => false,
    })
    assert.ok(cycleOf(lines1, /every missing fill is recorded from the chain/) >= 0, "control: the boot search began")
    assert.equal(cycleOf(lines1, /began \d+ min ago \(stored\)/), -1, "the older lock's entry was not used")
    const e = storedOf(s.world)[s.leg.id]
    assert.equal(e.lock, s.lock, "stored with the row's lock")
    // [goal 168d R3-1] CHANGED EXPECTATION: THE STORED FILL IS ITS TRANSACTION AND ITS PLACE ON THE CHAIN (BLOCK, LOG
    // INDEX), WITH NO NUMBER (on f12409b8: `number: 3`, the count read after the boot window)
    // [goal 168e R4-4, audit A123d] CHANGED EXPECTATION: THE STORED FILL ALSO CARRIES `count`, THE EXECUTOR'S COUNT READ AT
    // THE BOOT THAT FOUND IT (3): ITS NUMBER ONLY WHEN THE NODE CANNOT SERVE ITS BLOCK'S STATE (THE GIVE-UP'S numberIfUnread)
    const third = s.world.chain.receipts.get(s.third)
    assert.deepEqual(e.fill, { txHash: s.third, execAddress: e.fill.execAddress, blockNumber: String(third.blockNumber), logIndex: 0, count: 3 }, "and the fill the boot found, by its place")
    assert.equal(Object.hasOwn(e.fill, "number"), false, "no number stored")
    const startedAt = e.startedAt
    // a restart: the same start
    s.world = await restart(s.world)
    const lines2 = await cyclesFrom(s, s.t0 + 15 * T + 100 + 10 * 60, { max: 5, until: () => false })
    assert.ok(cycleOf(lines2, /began 1[0-9] min ago \(stored\)/) >= 0, "the new process took the stored start")
    assert.equal(storedOf(s.world)[s.leg.id].startedAt, startedAt)
    // the node answers: every fill recorded, the entry gone
    failing = false
    await cyclesFrom(s, s.t0 + 15 * T + 100 + 20 * 60, { max: 10, until: () => s.world.db.row(s.leg.id).dca_executed === 3 })
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.first], [2, s.second], [3, s.third]])
    assert.equal(storedOf(s.world)[s.leg.id], undefined, "gone once the search ended")
  })

  test("B3b: a stored file that cannot be parsed: one line, every boot search starts now", async () => {
    const s = await leftExecuting()
    failLegSearch(s)
    const lines = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 5,
      each: (i) => {
        if (i !== 0) return null
        mkdirSync(dirname(storedFile(s.world)), { recursive: true, mode: 0o700 })
        writeFileSync(storedFile(s.world), "{not json", { mode: 0o600 })
        return null
      },
      until: () => false,
    })
    assert.ok(cycleOf(lines, /the boot searches' start times could not be read \(SyntaxError\) -- every boot search starts now/) >= 0)
    assert.ok(cycleOf(lines, /every missing fill is recorded from the chain/) >= 0)
    assert.equal(typeof storedOf(s.world)[s.leg.id].startedAt, "number", "written again, whole")
  })
})

/**
 * [goal 168d R3-5, audit A123c] A leg left `executing` with NO fill in its boot window (an earlier fill made elsewhere):
 * the boot search begins with the executor's count not read yet (legBootCountStep reads it each cycle).
 */
async function leftWithNoWindowFill() {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
  let world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  blocksFollowTime(world)
  const leg = made[0].legs[0]
  await cycleAt(world, t0, 0, 100)
  world.clock.now = (t0 + T + 200) * 1000
  const second = await fillElsewhere(world, leg)
  world.clock.now = (t0 + 2 * T + 250) * 1000
  Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
  assert.equal(chainCountOf(world, leg), 2)
  assert.equal(world.db.row(leg.id).dca_executed, 1)
  world = await restart(world)
  return { world, t0, leg, second }
}

describe("[168d R3-5] a give-up whose executor count was never read sends no alert", () => {
  test("G1: the count read refused for 2 hours: given up, nothing recorded, released, NO basket-leg-fill-unrecorded alert", async () => {
    const s = await leftWithNoWindowFill()
    let refused = 0
    s.world.chain.fail = (info) => (info.method === "readContract" && info.kind === "dcaExecutions" ? (refused++, new Error("fixture: dcaExecutions refused")) : null)
    const lines = await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 3 * 60,
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    const all = lines.flat()
    assert.ok(refused > 0 && all.some((l) => /the executor's count could not be read/.test(l)), "control: the count read was refused")
    assert.ok(all.some((l) => /gave up \(not finished 2 hours after it began\) -- nothing is recorded \(the boot window held no fill of it\): released to the normal flow/.test(l)), "given up, nothing recorded")
    assert.notEqual(s.world.db.row(s.leg.id).status, "executing", "released")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0, "no alert: the count that would name the missing fills was never read")
  })

  test("G2 (control): the same with the count read answering and every range refused: given up, ONE alert naming the counts", async () => {
    const s = await leftWithNoWindowFill()
    failLegSearch(s)
    await cyclesFrom(s, s.t0 + 15 * T + 100, {
      max: 3 * 60,
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    const alerts = opsAlertsOf(s.world, "basket-leg-fill-unrecorded")
    assert.equal(alerts.length, 1, "one alert")
    assert.ok(alerts[0].includes("the executor counts 2 fill(s), the database 1"), "it names the counts")
  })
})
