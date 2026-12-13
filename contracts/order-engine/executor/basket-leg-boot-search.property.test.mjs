// [goal 168b S-1, audit A123] The property of the boot search: a Split DCA leg the previous keeper process left
// `executing`, with fills made elsewhere, under faults. Each seed draws ONE scenario and runs it twice, on this tree and
// on origin/main's keeper (main-copy.fixture.mjs, 08c697db: main hands the latest fill the boot reconcile finds to the
// ordinary reconcile, which records it as the executor's count). Per seed:
//   the database never ends below origin/main's: every fill made before the boot that main recorded, this tree recorded
//     too, and each side's count ends equal to its chain's;
//   once this tree's search has ended (not given up), the database equals the chain: one execution row per fill, in
//     chain order, numbered 1..n;
//   given up: one `basket-leg-fill-unrecorded` alert, and what main records.
// Drawn from the seed:
//   cadence   daily (12 cycles: legs of 5, 5, 2 chunks) or weekly (6 cycles: 3, 2, 1)
//   leg, k    the leg (one of 3 chunks or more) and how many fills are made elsewhere after the keeper's own (1 to n-1; k = 1
//             is main's path on both trees: the control)
//   boot      during the basket (the tick after the last fill made elsewhere) or after its last tick
//   faults    the probability (0, 0.25, 0.6 or 1) that the leg search's ranges fail in a cycle (drawn per cycle from a
//             second stream of the seed)
//   cancel    the owner cancels the leg from a cycle after the boot on (probability 0.3), as the API does: only an
//             `active` row is cancelled (an `executing` one is refused), so the owner tries again every cycle
//   restart   a new keeper process at a cycle after the boot (probability 0.15)
// Cycles 60 s apart after the boot, on this tree until its row has left `executing` (its search ended: recorded, or given
// up) and at least 40, at most 3 000; origin/main then runs exactly as many.
//
// Run: node --test contracts/order-engine/executor/basket-leg-boot-search.property.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, chainHashOf, contractGate, cycleAt, executionsOf, fillElsewhere, opsAlertsOf, sendsOf } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"
import { blocksFollowTime } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { FAKE_API_URL, loadExecutor } from "./executor-cycle.fixture.mjs"
import { MAIN_SHA_168, mainExecutorSource } from "./main-copy.fixture.mjs"

const SEEDS = 300
const MAX_CYCLES = 3_000 // 50 h of 60 s cycles: past any search's bound with these faults (the FEEDBACK states the bound)
const MIN_CYCLES = 40
const STEP_S = 60
const W = 7 * T

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

const START = Date.parse("2026-12-01T00:00:00.000Z")
const lower = (h) => String(h).toLowerCase()

/** One scenario, drawn up front (both trees replay the same one). */
function scenarioOf(seed) {
  const rng = mulberry32(seed)
  const weekly = rng() < 0.4
  const cadence = weekly ? W : T
  const cycles = weekly ? 6 : 12
  const sizes = weekly ? [3, 2, 1] : [5, 5, 2]
  const legs = sizes.map((n, i) => [n, i]).filter(([n]) => n >= 3)
  const [n, leg] = legs[Math.floor(rng() * legs.length)]
  const k = 1 + Math.floor(rng() * (n - 1))
  const lastTick = cycles + 2 // the grace ticks of "buy now" end here
  const bootTick = rng() < 0.5 ? k + 1 : lastTick + 1
  const p = [0, 0.25, 0.6, 1][Math.floor(rng() * 4)]
  const faultRng = mulberry32(seed * 7919 + 17)
  const drawn = []
  const fails = (c) => {
    while (drawn.length <= c) drawn.push(faultRng() < p)
    return drawn[c]
  }
  const cancelAt = rng() < 0.3 ? Math.floor(rng() * 20) : null
  const restartAt = rng() < 0.15 ? 1 + Math.floor(rng() * 30) : null
  return { seed, weekly, cadence, cycles, leg, n, k, bootTick, p, fails, cancelAt, restartAt }
}

const load = (source, startAt) => loadExecutor({ ...(source ? { source } : {}), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt })

async function restartOf(world, source) {
  const next = await basketWorld({ loaded: await load(source, world.clock.now), from: world })
  contractGate(next)
  return next
}

/**
 * One run of a scenario on one tree (`source`: null for this tree): `cycles` cycles after the boot, or (null) until the
 * leg's row has left `executing` and at least MIN_CYCLES ran (at most MAX_CYCLES). Returns the cycles run.
 */
async function runOn(sc, source, cycles = null) {
  const t0 = Math.floor(START / 1000) - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: sc.cadence, cycles: sc.cycles })]
  let world = await basketWorld({ loaded: await load(source, START), baskets: made })
  contractGate(world)
  blocksFollowTime(world)
  const leg = made[0].legs[sc.leg]
  assert.equal(Number(leg.dca_total), sc.n, "control: the leg's chunks")
  await cycleAt(world, t0, 0, 100)
  // k fills elsewhere, one cadence apart; the row locked 50 s before the last (the previous process died there)
  for (let j = 1; j <= sc.k; j++) {
    if (j === sc.k) {
      world.clock.now = (t0 + j * sc.cadence + 250) * 1000
      Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
    }
    world.clock.now = (t0 + j * sc.cadence + 300) * 1000
    await fillElsewhere(world, leg)
  }
  const preBoot = new Set(world.chain.fills.filter((f) => f.nonce === String(leg.order_data.nonce)).map((f) => lower(f.hash)))
  world = await restartOf(world, source)
  // the fault: the leg search's ranges (one order hash, more than one block) in the drawn cycles
  let cycleNo = 0
  const getLogs = world.chain.publicClient.getLogs
  world.chain.publicClient.getLogs = async (args) => {
    if (sc.fails(cycleNo) && typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) throw new Error("fixture: the node refused the range")
    return getLogs(args)
  }
  const bootSec = t0 + sc.bootTick * sc.cadence + 100
  const last = cycles ?? MAX_CYCLES
  for (cycleNo = 0; cycleNo < last; cycleNo++) {
    if (cycles === null && cycleNo >= MIN_CYCLES && world.db.row(leg.id).status !== "executing") break
    // the owner's cancel, as src/app/api/orders/[id]/route.ts: only an `active` row; refused, tried again next cycle
    if (sc.cancelAt !== null && cycleNo >= sc.cancelAt && world.db.row(leg.id).status === "active") world.db.row(leg.id).status = "cancelled"
    if (cycleNo === sc.restartAt) world = await restartOf(world, source)
    const at = bootSec + cycleNo * STEP_S
    await cycleAt(world, t0, Math.floor((at - t0) / T), (at - t0) % T)
  }
  return { world, leg, preBoot, cycles: cycleNo }
}

describe("[168b S-1] property: the boot search never leaves the database below origin/main's", () => {
  test(`${SEEDS} seeds, this tree and origin/main ${MAIN_SHA_168}`, async () => {
    const violations = []
    const totals = { maxCycles: 0, seeds: 0, searched: 0, gaveUp: 0, weekly: 0, afterLastTick: 0, cancelled: 0, restarted: 0, faulty: 0, k1: 0, mainBelowChainFills: 0, headRows: 0, mainRows: 0 }
    for (let seed = 1; seed <= SEEDS; seed++) {
      const sc = scenarioOf(seed)
      const head = await runOn(sc, null)
      const main = await runOn(sc, mainExecutorSource(MAIN_SHA_168), head.cycles)
      totals.maxCycles = Math.max(totals.maxCycles, head.cycles)
      totals.seeds++
      if (sc.weekly) totals.weekly++
      if (sc.bootTick > sc.k + 1) totals.afterLastTick++
      if (sc.cancelAt !== null) totals.cancelled++
      if (sc.restartAt !== null) totals.restarted++
      if (sc.p > 0) totals.faulty++
      if (sc.k === 1) totals.k1++
      const searched = head.world.logs.some((l) => /Boot reconcile: order .* -- every missing fill is recorded from the chain/.test(l))
      const gaveUp = head.world.logs.some((l) => /the search for its missing fill\(s\) gave up/.test(l))
      if (searched) totals.searched++
      if (gaveUp) totals.gaveUp++
      const hRows = executionsOf(head.world, head.leg)
      const mRows = executionsOf(main.world, main.leg)
      totals.headRows += hRows.length
      totals.mainRows += mRows.length
      const hTx = new Set(hRows.map((e) => lower(e.tx_hash)))
      for (const e of mRows) {
        if (head.preBoot.has(lower(e.tx_hash)) && !hTx.has(lower(e.tx_hash))) violations.push(`seed ${seed} below main: main recorded ${e.tx_hash} (#${e.execution_number}), this tree did not`)
      }
      const hCount = head.world.db.row(head.leg.id).dca_executed
      const mCount = main.world.db.row(main.leg.id).dca_executed
      if (hCount !== chainCountOf(head.world, head.leg)) violations.push(`seed ${seed} count: this tree ${hCount}, its chain ${chainCountOf(head.world, head.leg)}`)
      if (mCount !== chainCountOf(main.world, main.leg)) totals.mainBelowChainFills++
      if (head.world.db.row(head.leg.id).status === "executing") violations.push(`seed ${seed} the row is still executing at the end`)
      // ended, not given up: the database equals the chain, row by row
      if (!gaveUp) {
        const chainTx = [...head.world.chain.receipts.values()]
          .filter((r) => r.status === "success" && r.logs.some((lg) => lg.topics[1].toLowerCase() === chainHashOf(head.world, head.leg)))
          .sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0))
          .map((r) => lower(r.transactionHash))
        const rows = hRows.slice().sort((a, b) => a.execution_number - b.execution_number)
        if (rows.length !== chainTx.length || rows.some((e, x) => e.execution_number !== x + 1 || lower(e.tx_hash) !== chainTx[x])) {
          violations.push(`seed ${seed} database != chain: rows ${rows.map((e) => `${e.execution_number}:${String(e.tx_hash).slice(0, 8)}`).join(",")}, chain ${chainTx.map((h) => h.slice(0, 8)).join(",")}`)
        }
      } else {
        const alerts = opsAlertsOf(head.world, "basket-leg-fill-unrecorded").length
        if (alerts !== 1) violations.push(`seed ${seed} gave up with ${alerts} alert(s)`)
      }
      if (sendsOf(head.world, head.leg).length > sc.n) violations.push(`seed ${seed} double send`)
    }
    console.log(`[168b S-1 property] ${JSON.stringify(totals)}`)
    assert.deepEqual(violations.slice(0, 20), [], `${violations.length} violation(s)`)
    // the property drew what it is about
    assert.equal(totals.seeds, SEEDS)
    for (const key of ["searched", "gaveUp", "weekly", "afterLastTick", "cancelled", "restarted", "faulty", "k1"]) assert.ok(totals[key] > 0, `control: no seed with ${key}`)
    assert.ok(totals.headRows > totals.mainRows, "control: this tree records fills main does not")
  })
})
