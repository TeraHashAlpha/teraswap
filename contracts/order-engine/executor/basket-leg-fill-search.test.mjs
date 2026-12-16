// [goal 168 S-2, audit A122] The search for a Split DCA leg's missing fills ends with the database equal to the chain.
// Two defects on origin/main 08c697db, each with its own test here (both fail there):
//   W  the range started at the row's dca_last_exec, the time its last fill was RECORDED: a fill recorded from the chain
//      carries the time of the search that found it, hours after it was mined, so a later search could not reach the
//      fills after it (nor the row's own transaction) and found them "incomplete" every time;
//   R  a found fill whose record could not be written yet was held for reconcile and the fills found AFTER it were
//      dropped.
// The chain's blocks follow the clock here (basket-leg-search.fixture.mjs: 2 s blocks, as on Base), so a range's start
// matters; on the cycle fixture's own chain every range reaches back past every fill.
// The basket: 12 daily cycles, "buy now", so leg 0 has 5 chunks; the keeper buys its first at tick 0, two more are made
// elsewhere (the contract's interval apart) while the keeper is away, and the keeper is back at tick 2, where every pick
// of leg 0 it meets is one the contract allows (so its gate, just before the send, is what finds them).
//
// Run: node --test contracts/order-engine/executor/basket-leg-fill-search.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, contractGate, cycleAt, executionsOf, fillElsewhere, legWorld, opsAlertsOf, restart, sendsOf } from "./basket-leg-send.fixture.mjs"
import { blockAtSec, blocksFollowTime, minedBlockOf } from "./basket-leg-search.fixture.mjs"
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

/** Leg 0 (5 chunks) bought by the keeper at tick 0, then two fills made elsewhere at T/2 + 200 and T + 300. */
async function ownThenTwoElsewhere() {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
  const world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  const timed = blocksFollowTime(world)
  const leg0 = made[0].legs[0]
  assert.equal(Number(leg0.dca_total), 5, "control: leg 0 has 5 chunks")
  await cycleAt(world, t0, 0, 100)
  const own = sendsOf(world, leg0).map((s) => s.hash)
  assert.equal(own.length, 1, "control: the keeper bought leg 0's first chunk at tick 0")
  world.clock.now = (t0 + T / 2 + 200) * 1000
  const second = await fillElsewhere(world, leg0)
  world.clock.now = (t0 + T + 300) * 1000
  const third = await fillElsewhere(world, leg0)
  assert.equal(chainCountOf(world, leg0), 3)
  assert.equal(world.db.row(leg0.id).dca_executed, 1)
  // controls: the chain's blocks follow the clock (2 s blocks)
  assert.equal(minedBlockOf(world, second), blockAtSec(t0 + T / 2 + 200))
  assert.equal(minedBlockOf(world, third) - minedBlockOf(world, second), BigInt((T / 2 + 100) / 2))
  return { world, made, t0, leg0, first: own[0], second, third, timed }
}

/** Cycles from tick 2 on (100 s and 130 s into each tick) until `until(world)` or tick 11; `before(world, tick, offset)` runs first. */
async function drive(state, { from = [2, 100], until, before = () => {} }) {
  const offsets = [100, 130]
  for (let tick = from[0]; tick <= 11; tick++) {
    for (const offset of offsets) {
      if (tick === from[0] && offset < from[1]) continue
      await before(state.world, tick, offset)
      await cycleAt(state.world, state.t0, tick, offset)
      if (until(state.world, tick, offset)) return { tick, offset }
    }
  }
  return null
}

const rowsOf = (world, leg) => executionsOf(world, leg).map((e) => [e.execution_number, e.tx_hash])
const sameHash = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()
const isRowOf = (req, hash) => req.method === "POST" && req.table === "order_executions" && sameHash(req.body?.tx_hash, hash)

describe("[168 S-2] the search for a leg's missing fills ends with the database equal to the chain", () => {
  test("W: a fill recorded from the chain, the next one's record lost to a restart: the next search starts at the recorded fill's block and records it", async () => {
    const s = await ownThenTwoElsewhere()
    const { leg0, first, second, third, t0, timed } = s
    // the gate finds both, records the second and cannot write the third's row: held
    s.world.db.fail = (req) => (isRowOf(req, third) ? { status: 503 } : null)
    const held = await drive(s, { until: (w) => w.logs.some((l) => /fill #3 is not recorded yet/.test(l)) })
    assert.ok(held, "control: the third fill was held")
    s.world.db.fail = () => null
    assert.deepEqual(rowsOf(s.world, leg0), [[1, first], [2, second]])
    const row = s.world.db.row(leg0.id)
    assert.equal(row.tx_hash, second)
    const recordedSec = Date.parse(row.dca_last_exec) / 1000
    assert.equal(recordedSec, t0 + held.tick * T + held.offset, "dca_last_exec: the time of the search that found it")
    assert.ok(recordedSec - 600 > t0 + T + 300, "control: recorded more than the margin after the third fill was mined")
    // a restart before the next cycle: the reconcile list (in memory) is gone
    s.world = await restart(s.world)
    const ranges = timed.ranges.length
    const done = await drive(s, { from: [held.tick, held.offset + 30], until: (w) => w.db.row(leg0.id).dca_executed === 3 })
    assert.ok(done, "the database reached the chain's count")
    assert.deepEqual(rowsOf(s.world, leg0).slice(0, 3), [[1, first], [2, second], [3, third]], "the third fill recorded, as #3")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0, "never found incomplete")
    assert.equal(sendsOf(s.world, leg0).length, 3, "nothing sent by the keeper meanwhile")
    // the search after the restart started at the block the recorded fill was mined in
    // [goal 168c R2-1] CHANGED EXPECTATION: THE ROW IS `executing` AT THE RESTART (THE HELD FILL KEEPS IT SO), SO THE BOOT
    // RECONCILE'S OWN WINDOW IS THE FIRST RANGE AFTER IT, AND THE LEG'S SEARCH THE SECOND
    const search = timed.ranges.slice(ranges).filter((r) => r.to > r.from)
    assert.ok(search.length >= 2, "control: the boot reconcile's window, then the leg's search")
    assert.ok(search[0].from > minedBlockOf(s.world, third), "control: the boot reconcile's window does not reach the third fill")
    assert.equal(search[1].from, minedBlockOf(s.world, second), "the range starts at the second fill's block")
    assert.ok(search[1].from < blockAtSec(recordedSec - 600), "control: before the time it was recorded less the margin, where origin/main started")
  })

  test("R: the first found fill's record fails once: the next cycle records it AND the fill found after it", async () => {
    const s = await ownThenTwoElsewhere()
    const { leg0, first, second, third } = s
    s.world.db.fail = (req) => (isRowOf(req, second) ? { status: 503 } : null)
    const held = await drive(s, { until: (w) => w.logs.some((l) => /fill #2 is not recorded yet/.test(l)) })
    assert.ok(held, "control: the second fill was held")
    s.world.db.fail = () => null
    assert.deepEqual(rowsOf(s.world, leg0), [[1, first]], "the second held: nothing more recorded yet")
    await cycleAt(s.world, s.t0, held.tick, held.offset + 30)
    // the database equals the chain at the end of the cycle the write lands in
    assert.deepEqual(rowsOf(s.world, leg0), [[1, first], [2, second], [3, third]])
    assert.ok(s.world.logs.some((l) => /fill #2 is not recorded yet \(write-failed\).* and the 1 found after it/.test(l)), "held with the fill after it")
    assert.equal(s.world.db.row(leg0.id).dca_executed, 3)
    assert.equal(s.world.db.row(leg0.id).tx_hash, third)
    assert.equal(s.world.db.row(leg0.id).status, "active")
    assert.equal(sendsOf(s.world, leg0).length, 3, "nothing sent by the keeper")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0)
  })

  test("R2: the held fill lands, the one after it fails for two cycles: each recorded once, in order, the order held meanwhile", async () => {
    const s = await ownThenTwoElsewhere()
    const { leg0, first, second, third } = s
    let failSecond = true
    let thirdFails = 0
    s.world.db.fail = (req) => {
      if (failSecond && isRowOf(req, second)) return { status: 503 }
      if (isRowOf(req, third) && thirdFails < 2) {
        thirdFails++
        return { status: 503 }
      }
      return null
    }
    const held = await drive(s, { until: (w) => w.logs.some((l) => /fill #2 is not recorded yet/.test(l)) })
    assert.ok(held)
    failSecond = false
    const sends = sendsOf(s.world, leg0).length
    let offset = held.offset
    const step = async () => {
      offset += 10
      await cycleAt(s.world, s.t0, held.tick, offset)
    }
    await step() // the second lands, the third fails (1)
    assert.deepEqual(rowsOf(s.world, leg0), [[1, first], [2, second]])
    await step() // the third fails (2)
    assert.deepEqual(rowsOf(s.world, leg0), [[1, first], [2, second]])
    await step() // the third lands
    assert.equal(thirdFails, 2, "control: the third's write failed twice")
    assert.deepEqual(rowsOf(s.world, leg0), [[1, first], [2, second], [3, third]])
    assert.equal(s.world.db.row(leg0.id).dca_executed, 3)
    assert.equal(sendsOf(s.world, leg0).length, sends, "nothing sent by the keeper while it was held")
  })

  // The property's restarts found this one (seed 171): the held fill's order patch failed, so the row was left
  // `executing`; a restart lost the hold, and the boot reconcile, which records the LATEST fill it finds since the lock
  // as the executor's count, recorded the newest fill as #4 and the row then equalled the chain: #3 never recorded.
  test("B: a leg left executing with three fills missing, the newest mined after its lock, then a restart: every fill recorded, in order", async () => {
    const s = await ownThenTwoElsewhere()
    const { leg0, first, second, third } = s
    const isPatchOf = (req, hash) => req.method === "PATCH" && req.table === "orders" && req.body && "dca_executed" in req.body && sameHash(req.body.tx_hash, hash)
    s.world.db.fail = (req) => (isPatchOf(req, second) ? { status: 503 } : null)
    const held = await drive(s, { until: (w) => w.logs.some((l) => /fill #2 is not recorded yet/.test(l)) })
    assert.ok(held, "control: the second fill was held")
    s.world.db.fail = () => null
    assert.equal(s.world.db.row(leg0.id).status, "executing", "control: its order patch failed, the row is left locked")
    assert.equal(s.world.db.row(leg0.id).dca_executed, 1)
    // a fourth fill made elsewhere 10 s after the lock (the contract's interval since the third has passed), then a restart
    s.world.clock.now = (s.t0 + held.tick * T + held.offset + 10) * 1000
    const fourth = await fillElsewhere(s.world, leg0)
    assert.equal(chainCountOf(s.world, leg0), 4)
    s.world = await restart(s.world)
    await cycleAt(s.world, s.t0, held.tick, held.offset + 30)
    assert.deepEqual(rowsOf(s.world, leg0), [[1, first], [2, second], [3, third], [4, fourth]], "every fill, in chain order")
    assert.ok(s.world.logs.some((l) => /Boot reconcile: order .* chain counts 4 fill\(s\), the database 1/.test(l)), "control: the boot reconcile found the leg")
    assert.equal(s.world.db.row(leg0.id).dca_executed, 4)
    assert.equal(s.world.db.row(leg0.id).tx_hash, fourth)
    assert.equal(sendsOf(s.world, leg0).length, 4, "nothing sent by the keeper")
  })

  test("the bounds are kept: 10 000 blocks a call, 20 calls a cycle, the receipt of the row's transaction read once per search", async () => {
    // a range of about 26 chunks: the row's fill recorded by the keeper, then the next fill made elsewhere, and the
    // leg's next check 6 days later (blocks follow the clock: 2 s each)
    const { world, made, t0 } = await legWorld()
    const timed = blocksFollowTime(world)
    const leg0 = made[0].legs[0]
    await cycleAt(world, t0, 0, 100)
    const own = sendsOf(world, leg0)[0].hash
    assert.equal(world.db.row(leg0.id).tx_hash, own)
    world.clock.now = (t0 + T + 200) * 1000
    const elsewhere = await fillElsewhere(world, leg0)
    const receipts = []
    const getReceipt = world.chain.publicClient.getTransactionReceipt
    world.chain.publicClient.getTransactionReceipt = async (a) => {
      receipts.push({ hash: a.hash, at: timed.cycle })
      return getReceipt(a)
    }
    // leg 0 is picked at ticks 3 and 6 (and on): no cycle runs until tick 6 (the keeper was away)
    const mark = timed.ranges.length
    for (const offset of [100, 130, 160, 190]) {
      timed.cycle++
      await cycleAt(world, t0, 6, offset)
    }
    const search = timed.ranges.slice(mark).filter((r) => r.to > r.from)
    const span = search.reduce((n, r) => n + Number(r.to - r.from + 1n), 0)
    assert.ok(span > 20 * 10_000, `control: the range is longer than one cycle's 20 calls (${span} blocks)`)
    for (const r of search) assert.ok(r.to - r.from + 1n <= 10_000n, `a call of ${r.to - r.from + 1n} blocks`)
    const perCycle = new Map()
    for (const r of search) perCycle.set(r.at, (perCycle.get(r.at) ?? 0) + 1)
    for (const [at, n] of perCycle) assert.ok(n <= 20, `cycle ${at}: ${n} calls`)
    assert.ok(perCycle.size >= 2, "control: the search went on in a second cycle")
    assert.equal(search[0].from, minedBlockOf(world, own), "from the row's fill's block")
    assert.equal(receipts.filter((r) => sameHash(r.hash, own)).length, 1, "the row's transaction's receipt read once for the search")
    assert.deepEqual(rowsOf(world, leg0), [[1, own], [2, elsewhere]])
    assert.equal(world.db.row(leg0.id).dca_executed, 2)
  })

  test("a row whose transaction has no receipt: the range starts before the row's creation (wider, never narrower)", async () => {
    const s = await ownThenTwoElsewhere()
    const { leg0, first, second, third, timed } = s
    s.world.db.fail = (req) => (isRowOf(req, third) ? { status: 503 } : null)
    const held = await drive(s, { until: (w) => w.logs.some((l) => /fill #3 is not recorded yet/.test(l)) })
    assert.ok(held)
    s.world.db.fail = () => null
    s.world = await restart(s.world)
    // the node has no receipt for the row's transaction (a pruned node): the search must still reach the third fill
    const getReceipt = s.world.chain.publicClient.getTransactionReceipt
    let refused = 0
    s.world.chain.publicClient.getTransactionReceipt = async (a) => {
      if (sameHash(a.hash, second)) {
        refused++
        return getReceipt({ hash: `0x${"ab".repeat(32)}` }) // TransactionReceiptNotFoundError
      }
      return getReceipt(a)
    }
    const ranges = timed.ranges.length
    const done = await drive(s, { from: [held.tick, held.offset + 30], until: (w) => w.db.row(leg0.id).dca_executed === 3 })
    assert.ok(done, "the database reached the chain's count")
    assert.ok(refused >= 1, "control: the row's receipt was refused")
    const search = timed.ranges.slice(ranges).filter((r) => r.to > r.from)
    // [goal 168c R2-1] CHANGED EXPECTATION: THE BOOT RECONCILE'S WINDOW FIRST (THE ROW IS `executing` AT THE RESTART), THE LEG'S SEARCH SECOND
    assert.ok(search.length >= 2 && search[0].from > minedBlockOf(s.world, third), "control: the boot reconcile's window, which does not reach the third fill")
    assert.ok(search[1].from <= blockAtSec(s.t0 - 600), "from before the row's creation, less the margin")
    assert.deepEqual(rowsOf(s.world, leg0).slice(0, 3), [[1, first], [2, second], [3, third]])
  })
})
