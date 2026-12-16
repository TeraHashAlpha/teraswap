// [goal 168e R4-4, audit A123d] A Split DCA leg's boot-found fill on a node WITHOUT archive state. On dc887eba such a fill
// was numbered only by the executor's count AT ITS OWN BLOCK (reconcile.js numberAtBlock); a node that keeps the state of
// its last 128 blocks (about 4 minutes on Base) refused that read for good, and the fill was held for good: never recorded,
// the row `executing`, the leg never sent again. origin/main makes no state read at a past block: it numbers the fill by
// the count now. The rule: on any node the head records at least every fill origin/main records; a read at a past block
// is an improvement when the node serves it, never a requirement.
//   (a) the keeper fills a leg, every write that records it fails, the process dies; a new process 10 minutes later, on a
//       node without archive state: the fill recorded as #2, the row released, the leg sent again at its next tick (as
//       origin/main; dc887eba: held, `executing` for every cycle, never sent again);
//   (b) two fills missing (made elsewhere), the same node, every range of the leg's logs refused, the clock run past 2
//       hours: the give-up records the latest fill under the count now, #3 (origin/main's fill, under its number), ONE
//       alert, the row released (dc887eba: nothing recorded, the row `executing`);
//   (c) (a) and (b) on an archive node: unchanged from dc887eba (every number from the count at the fill's block);
//   (d) (b)'s two fills missing, the leg's search answering, the boot's count read failing once (the boot then gives the
//       latest fill to the plain reconcile): its block's state not served and the chain two beyond the row, the row goes to
//       a leg boot search: #2 and #3 recorded from the logs (origin/main: #3 only; dc887eba: nothing, held for good);
//   (e) (d) with every range of the leg's logs refused: the search's 2-hour give-up records #3 under the count now, ONE
//       alert, released (dc887eba: nothing, held for good).
// Each scenario runs on this tree and on origin/main's keeper (main-copy.fixture.mjs, 08c697db): this tree records every
// fill main records, under main's number, and counts at least as many.
// The chain's blocks follow the clock (2 s, as on Base).
//
// Run: node --test contracts/order-engine/executor/basket-leg-pruned-node.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
import { FAKE_API_URL, loadExecutor } from "./executor-cycle.fixture.mjs"
import { T, chainCountOf, contractGate, cycleAt, executionsOf, fillElsewhere, opsAlertsOf, sendsOf } from "./basket-leg-send.fixture.mjs"
import { blocksFollowTime, prunedState } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { MAIN_SHA_168, mainExecutorSource } from "./main-copy.fixture.mjs"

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
const MAIN = () => mainExecutorSource(MAIN_SHA_168)

const load = (source, startAt) => loadExecutor({ ...(source ? { source } : {}), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt })
/** A new keeper process of the tree `source` (null: this tree) on the same database, chain, APIs and machine. */
async function restartOn(world, source) {
  const next = await basketWorld({ loaded: await load(source, world.clock.now), from: world })
  contractGate(next)
  return next
}

/** Leg 0 of a daily basket of 12 cycles, on the tree `source`; the node `pruned` (or an archive node, its reads counted). */
async function legOn(source, { pruned }) {
  const t0 = Math.floor(START / 1000) - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
  const world = await basketWorld({ loaded: await load(source, START), baskets: made })
  contractGate(world)
  blocksFollowTime(world)
  // an archive node is the same wrapper keeping every block: its reads at a block are counted, never refused
  const reads = prunedState(world, pruned ? {} : { keep: 1n << 62n })
  const leg = made[0].legs[0]
  await cycleAt(world, t0, 0, 100)
  assert.equal(world.db.row(leg.id).dca_executed, 1, "control: the keeper's own fill #1 is recorded")
  return { world, t0, leg, reads }
}

/** Every getLogs of the LEG's search throws (one order hash, a range; the boot reconcile asks a list). */
function failLegSearch(world) {
  const pc = world.chain.publicClient
  const getLogs = pc.getLogs
  const calls = { failed: 0 }
  pc.getLogs = async (args) => {
    if (typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) {
      calls.failed++
      throw new Error("fixture: the node refused the range")
    }
    return getLogs(args)
  }
  return calls
}

/** Cycles 60 s apart from `fromSec`, at most `max`, until `until()`; the leg's count never goes down. Returns the lines. */
async function cyclesFrom(s, fromSec, { max, until = () => false }) {
  const lines = []
  let last = Number(s.world.db.row(s.leg.id).dca_executed)
  for (let i = 0; i < max; i++) {
    const mark = s.world.logs.length
    const at = fromSec + i * 60
    await cycleAt(s.world, s.t0, Math.floor((at - s.t0) / T), (at - s.t0) % T)
    lines[lines.length] = s.world.logs.slice(mark)
    const count = Number(s.world.db.row(s.leg.id).dca_executed)
    assert.ok(count >= last, `dca_executed went down at cycle ${i}: ${last} -> ${count}`)
    last = count
    if (until()) break
  }
  return lines
}

const rowsOf = (world, leg) =>
  executionsOf(world, leg)
    .map((e) => [e.execution_number, lower(e.tx_hash)])
    .sort((a, b) => a[0] - b[0])

/** The first tick after `fromTick` (at most 6 on) whose cycle at 100 s sends the leg; null when none does. */
async function nextSendingTick(s, fromTick) {
  for (let tick = fromTick + 1; tick <= fromTick + 6; tick++) {
    const before = sendsOf(s.world, s.leg).length
    await cycleAt(s.world, s.t0, tick, 100)
    if (sendsOf(s.world, s.leg).length > before) return tick
  }
  return null
}

/**
 * (a) The keeper sends the leg's fill #2 (the first tick after tick 0 that picks the leg); every write that would record
 * it fails (the leg's execution row, the leg's count), then the process dies. A new process 10 minutes later; 30 cycles;
 * then the ticks after, until the leg is sent again (at most 6).
 */
async function ownFillLost(source, { pruned }) {
  const s = await legOn(source, { pruned })
  s.world.db.fail = (req) => {
    if (req.method === "POST" && req.table === "order_executions" && req.body?.order_id === s.leg.id) return { status: 503 }
    if (req.method === "PATCH" && req.table === "orders" && req.params.get("id") === `eq.${s.leg.id}` && req.body && Object.hasOwn(req.body, "dca_executed")) return { status: 503 }
    return null
  }
  const lostTick = await nextSendingTick(s, 0)
  s.world.db.fail = () => null
  assert.notEqual(lostTick, null, "control: the leg was picked and sent again")
  const sent = sendsOf(s.world, s.leg).map((x) => lower(x.hash))
  assert.equal(sent.length, 2, "control: the keeper sent fill #2")
  assert.equal(chainCountOf(s.world, s.leg), 2, "control: the chain counts it")
  assert.equal(s.world.db.row(s.leg.id).dca_executed, 1, "control: nothing recorded it")
  assert.equal(s.world.db.row(s.leg.id).status, "executing", "control: the row left locked")
  const bootSec = s.t0 + lostTick * T + 100 + 600
  s.world.clock.now = bootSec * 1000
  s.world = await restartOn(s.world, source)
  const lines = await cyclesFrom(s, bootSec, { max: 30 })
  const before = { rows: rowsOf(s.world, s.leg), status: s.world.db.row(s.leg.id).status, dca: Number(s.world.db.row(s.leg.id).dca_executed) }
  const againTick = await nextSendingTick(s, lostTick)
  return {
    sent,
    lostTick,
    againTick,
    lines: lines.flat(),
    before,
    sends: sendsOf(s.world, s.leg).length,
    chain: chainCountOf(s.world, s.leg),
    rows: rowsOf(s.world, s.leg),
    dca: Number(s.world.db.row(s.leg.id).dca_executed),
    status: s.world.db.row(s.leg.id).status,
    pendingAlerts: opsAlertsOf(s.world, "reconcile-pending").length,
    reads: { ...s.reads },
  }
}

/**
 * (b) The keeper's fill #1; #2 made elsewhere; the row locked, then #3 made elsewhere (the previous process died before
 * recording either). A new process 10 minutes later; every range of the leg's logs refused; 150 cycles (2.5 hours).
 */
async function twoMissingGiveUp(source, { pruned, countReadFailsOnce = false, refuseSearch = true, max = 150 }) {
  const s = await legOn(source, { pruned })
  const first = lower(sendsOf(s.world, s.leg)[0].hash)
  s.world.clock.now = (s.t0 + T + 200) * 1000
  const second = lower(await fillElsewhere(s.world, s.leg))
  s.world.clock.now = (s.t0 + 2 * T + 250) * 1000
  Object.assign(s.world.db.row(s.leg.id), { status: "executing", updated_at: new Date(s.world.clock.now).toISOString() })
  s.world.clock.now = (s.t0 + 2 * T + 300) * 1000
  const third = lower(await fillElsewhere(s.world, s.leg))
  assert.equal(chainCountOf(s.world, s.leg), 3, "control: the chain counts 3, the database 1")
  const bootSec = s.t0 + 2 * T + 300 + 600
  s.world.clock.now = bootSec * 1000
  s.world = await restartOn(s.world, source)
  const search = refuseSearch ? failLegSearch(s.world) : { failed: 0 }
  if (countReadFailsOnce) {
    // the leg's count read (no block) fails once: the boot's decision (legBootFill), the first such read after the boot
    const pc = s.world.chain.publicClient
    const read = pc.readContract
    let left = 1
    pc.readContract = async (args) => {
      if (left > 0 && args?.functionName === "dcaExecutions" && args.blockNumber === undefined) {
        left--
        throw new Error("fixture: the count read did not answer")
      }
      return read(args)
    }
  }
  const lines = await cyclesFrom(s, bootSec, { max, until: () => max < 150 && s.world.db.row(s.leg.id).status !== "executing" })
  return {
    first,
    second,
    third,
    lines: lines.flat(),
    gaveUpAt: lines.findIndex((ls) => ls.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l))),
    rows: rowsOf(s.world, s.leg),
    dca: Number(s.world.db.row(s.leg.id).dca_executed),
    status: s.world.db.row(s.leg.id).status,
    alerts: opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length,
    pendingAlerts: opsAlertsOf(s.world, "reconcile-pending").length,
    searchFailed: search.failed,
    reads: { ...s.reads },
  }
}

/** This tree records every fill main records, under main's number, and counts at least as many. */
function assertNotBelowMain(head, main) {
  for (const [n, tx] of main.rows) assert.ok(head.rows.some(([hn, htx]) => htx === tx && hn === n), `main recorded ${tx.slice(0, 10)} as #${n}; this tree: ${JSON.stringify(head.rows)}`)
  assert.ok(head.dca >= main.dca, `this tree counts ${head.dca}, main ${main.dca}`)
}

describe("[168e R4-4] a node without archive state: the head records at least every fill origin/main records", () => {
  test("(a) the keeper's fill lost in a crash, a restart 10 minutes later: recorded as #2, the row released, the leg sent again at its next tick", async () => {
    const head = await ownFillLost(null, { pruned: true })
    const main = await ownFillLost(MAIN(), { pruned: true })
    assert.ok(head.reads.refused >= 1, `control: the node refused the read at the fill's block (${JSON.stringify(head.reads)})`)
    assert.deepEqual(main.before.rows, [[1, head.sent[0]], [2, head.sent[1]]], "control: origin/main records it as #2")
    assert.deepEqual(head.before.rows, [[1, head.sent[0]], [2, head.sent[1]]], "the lost fill recorded as #2, by the count now (one fill behind)")
    assert.notEqual(head.before.status, "executing", "the row released")
    assert.equal(head.before.dca, 2)
    assert.ok(head.lines.some((l) => /the chain's fill #2 is recorded \(status active; numbered by the executor's count now: the node cannot serve the state at its block\)/.test(l)), "the line says how it was numbered")
    assert.equal(head.pendingAlerts, 0, "no reconcile-pending alert")
    assert.notEqual(main.againTick, null, "control: origin/main sends the leg again")
    assert.equal(head.againTick, main.againTick, "the leg sent again at its next tick, as on origin/main")
    assert.equal(head.sends, 3)
    assert.equal(head.chain, 3)
    assert.equal(head.dca, 3)
    assert.equal(head.rows.length, 3)
    assertNotBelowMain(head, main)
  })

  test("(b) two fills missing, every leg search refused, past 2 hours: the give-up records #3 under the count now (main's), ONE alert, released", async () => {
    const head = await twoMissingGiveUp(null, { pruned: true })
    const main = await twoMissingGiveUp(MAIN(), { pruned: true })
    assert.ok(head.searchFailed >= 2, "control: the leg's search was refused")
    assert.ok(head.gaveUpAt >= 115 && head.gaveUpAt <= 125, `control: given up by the 2-hour bound (cycle ${head.gaveUpAt})`)
    assert.ok(head.reads.refused >= 1, `control: the node refused the read at the fill's block (${JSON.stringify(head.reads)})`)
    assert.deepEqual(main.rows, [[1, head.first], [3, head.third]], "control: origin/main records the boot's fill as #3")
    assert.deepEqual(head.rows, [[1, head.first], [3, head.third]], "the latest fill under the count now, #3")
    assert.equal(head.dca, 3)
    assert.equal(head.status, "active", "the row released")
    assert.equal(head.alerts, 1, "one give-up alert")
    assert.equal(head.pendingAlerts, 0, "no reconcile-pending alert")
    assert.ok(head.lines.some((l) => /the chain's fill #3 is recorded \(status active; numbered by the executor's count now: the node cannot serve the state at its block\)/.test(l)))
    assertNotBelowMain(head, main)
  })

  test("(d) two fills missing, the boot's count read failing once, the node without archive state: #2 and #3 recorded by a leg boot search", async () => {
    const head = await twoMissingGiveUp(null, { pruned: true, countReadFailsOnce: true, refuseSearch: false, max: 10 })
    const main = await twoMissingGiveUp(MAIN(), { pruned: true, countReadFailsOnce: true, refuseSearch: false, max: 10 })
    assert.ok(head.reads.refused >= 1, `control: the node refused the read at the fill's block (${JSON.stringify(head.reads)})`)
    assert.deepEqual(main.rows, [[1, head.first], [3, head.third]], "control: origin/main records #3 only")
    assert.ok(head.lines.some((l) => /the node cannot serve the state at its fill's block and the chain counts 3 fill\(s\), the database 1 -- every missing fill is recorded from the chain/.test(l)))
    assert.deepEqual(head.rows, [[1, head.first], [2, head.second], [3, head.third]], "every missing fill, each under its place")
    assert.equal(head.dca, 3)
    assert.equal(head.status, "active", "released")
    assert.equal(head.alerts, 0, "nothing missing: no alert")
    assertNotBelowMain(head, main)
  })

  test("(e) (d) with every range of the leg's logs refused: the 2-hour give-up records #3 under the count now, ONE alert, released", async () => {
    const head = await twoMissingGiveUp(null, { pruned: true, countReadFailsOnce: true })
    const main = await twoMissingGiveUp(MAIN(), { pruned: true, countReadFailsOnce: true })
    assert.ok(head.searchFailed >= 2, "control: the leg's search was refused")
    assert.ok(head.gaveUpAt >= 115 && head.gaveUpAt <= 125, `control: given up by the 2-hour bound (cycle ${head.gaveUpAt})`)
    assert.deepEqual(main.rows, [[1, head.first], [3, head.third]], "control: origin/main records #3")
    assert.deepEqual(head.rows, [[1, head.first], [3, head.third]])
    assert.equal(head.status, "active")
    assert.equal(head.alerts, 1)
    assertNotBelowMain(head, main)
  })

  test("(c) the same two on an archive node: unchanged from dc887eba, every number from the count at the fill's own block", async () => {
    const a = await ownFillLost(null, { pruned: false })
    assert.equal(a.reads.refused, 0)
    assert.ok(a.reads.served >= 1, "control: the count at the fill's block was read")
    assert.deepEqual(a.before.rows, [[1, a.sent[0]], [2, a.sent[1]]])
    assert.equal(a.before.status, "active")
    assert.ok(a.lines.some((l) => /Reconciled order .*: the chain's fill #2 is recorded \(status active\)$/.test(l)), "the line of dc887eba, word for word")
    assert.equal(a.lines.some((l) => /numbered by the executor's count now/.test(l)), false, "never the count now when the block's state answers")
    assert.notEqual(a.againTick, null)
    assert.equal(a.sends, 3)
    assert.equal(a.dca, 3)

    const b = await twoMissingGiveUp(null, { pruned: false })
    assert.equal(b.reads.refused, 0)
    assert.ok(b.reads.served >= 1, "control: the count at the fill's block was read")
    assert.ok(b.gaveUpAt >= 115 && b.gaveUpAt <= 125, `given up by the 2-hour bound (cycle ${b.gaveUpAt})`)
    assert.deepEqual(b.rows, [[1, b.first], [3, b.third]])
    assert.equal(b.dca, 3)
    assert.equal(b.status, "active")
    assert.equal(b.alerts, 1)
    assert.ok(b.lines.some((l) => /Reconciled order .*: the chain's fill #3 is recorded \(status active\)$/.test(l)))
    assert.equal(b.lines.some((l) => /numbered by the executor's count now/.test(l)), false)
  })
})
