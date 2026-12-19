// [goal 187 §2, audit A127b R2-1] The receipt-unavailable mark is cleared in the same write that records its fill
// (reconcile.js). On 465e46c8 it was kept: the failed path writes it a few milliseconds AFTER the hold's time, which the fill
// write records as dca_last_exec, so the mark stayed "later than the last fill" (executor.js fillLostToReceipt). A restart
// within 48 h then looked the row up again, wrote dca_last_exec again and said "is recorded now", and every such row took
// one of the boot read's 100 places. The fixture's clock does not move inside a cycle, which hid it: these tests give the
// keeper a clock that moves 5 ms at every read (the Auditor's gap).
//
// Run: node --test contracts/order-engine/executor/receipt-mark-cleared.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, renameSync } from "node:fs"
import { join } from "node:path"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, TEST_CHAIN_ID, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const EXPORTS = [...DEFAULT_EXPORTS, ...ABI_EXPORTS]
const MARK = "receipt-unavailable"

/** The keeper's clock moves `stepMs` at every read (Date.now(), new Date()): time passes inside a cycle. */
function steppingClock(loaded, stepMs = 5) {
  let t = loaded.clock.now
  Object.defineProperty(loaded.clock, "now", {
    get() {
      t += stepMs
      return t
    },
    set(v) {
      t = v
    },
    configurable: true,
  })
}
async function setup(rows, { atMs } = {}) {
  const loaded = await loadExecutor({ exports: EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, ...(atMs !== undefined ? { startAt: atMs } : {}) }) // a DCA fill builds its route at the swap API
  steppingClock(loaded)
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/** The same machine, database and chain; a new keeper process `laterMs` after the last cycle, its clock moving too. */
async function restart(world, laterMs) {
  const loaded = await loadExecutor({ exports: EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: world.clock.now + laterMs })
  steppingClock(loaded)
  return createWorld({ loaded, from: world })
}
const heldFile = (world) => join(world.machine.home, ".teraswap-keeper", `held-fills-${TEST_CHAIN_ID}.json`)
const executionsOf = (world, row) => world.db.tables.order_executions.filter((e) => e.order_id === row.id)
const fillPatches = (world, row, from = 0) => world.db.requests.slice(from).filter((r) => r.method === "PATCH" && r.table === "orders" && r.search.includes(`id=eq.${row.id}`) && r.body?.tx_hash !== undefined)
const RECORDED_AGAIN = /Boot reconcile: order .* the chain holds the fill its lost receipt left unrecorded .*: it is recorded now/

/** A DCA chunk sent with its receipt unread (the mark written after the hold), recorded the next cycle. */
async function lostThenRecorded() {
  const row = makeRow(1, { type: "dca", dcaTotal: 4 })
  const world = await setup([row])
  world.chain.set(row, { ready: true })
  world.chain.receiptUnavailable = true
  await world.cycle()
  world.chain.receiptUnavailable = false
  world.chain.set(row, { ready: false, reason: "Interval not elapsed" })
  const marked = { ...world.db.row(row.id) }
  const holdAt = JSON.parse(readFileSync(heldFile(world), "utf8")).holds[0].atIso
  assert.equal(marked.last_infra_miss_reason, MARK)
  assert.ok(Date.parse(marked.last_infra_miss_at) > Date.parse(holdAt), `control: the clock moved inside the cycle (mark ${marked.last_infra_miss_at}, hold ${holdAt})`)
  await world.cycle()
  return { world, row, marked, holdAt }
}

describe("[187 §2] R2-1: the mark is cleared when its fill is recorded", () => {
  test("the fill write carries the clearing; dca_last_exec is the hold's time", async () => {
    const { world, row, holdAt } = await lostThenRecorded()
    const rec = world.db.row(row.id)
    assert.equal(rec.dca_executed, 1)
    assert.equal(rec.dca_last_exec, holdAt)
    assert.equal(rec.last_infra_miss_reason, null)
    assert.equal(rec.last_infra_miss_at, null)
    const patches = fillPatches(world, row)
    assert.equal(patches.length, 1, "one fill write")
    assert.equal(patches[0].body.last_infra_miss_reason, null)
    assert.equal(patches[0].body.last_infra_miss_at, null)
  })

  test("another party's status, then a restart an hour later: not looked up again, dca_last_exec not written again, no 'is recorded now'", async () => {
    const { world, row, holdAt } = await lostThenRecorded()
    world.db.row(row.id).status = "cancelled"
    const from = world.db.requests.length
    const next = await restart(world, 3_600_000)
    for (let c = 0; c < 3; c++) await next.cycle()
    assert.equal(next.logs.some((l) => RECORDED_AGAIN.test(l)), false, next.logs.filter((l) => l.includes("Boot reconcile")).join("\n"))
    assert.equal(next.db.row(row.id).dca_last_exec, holdAt, "dca_last_exec written again")
    assert.equal(fillPatches(next, row, from).length, 0, "a fill write after the restart")
    assert.equal(executionsOf(next, row).length, 1)
    assert.equal(next.db.row(row.id).status, "cancelled")
  })

  test("CONTROL: the same row with its mark put back (as 465e46c8 leaves it): the restart looks it up and writes dca_last_exec again", async () => {
    const { world, row, marked, holdAt } = await lostThenRecorded()
    Object.assign(world.db.row(row.id), { status: "cancelled", last_infra_miss_reason: MARK, last_infra_miss_at: marked.last_infra_miss_at })
    const next = await restart(world, 3_600_000)
    for (let c = 0; c < 3; c++) await next.cycle()
    assert.ok(next.logs.some((l) => RECORDED_AGAIN.test(l)), "the R2-1 shape did not show: this test would not see it")
    assert.notEqual(next.db.row(row.id).dca_last_exec, holdAt)
  })

  test("a mark of another kind is not cleared by a fill write", async () => {
    const row = makeRow(2, { type: "dca", dcaTotal: 4 })
    const world = await setup([row])
    Object.assign(world.db.row(row.id), { last_infra_miss_reason: "rpc-transport", last_infra_miss_at: new Date(world.clock.now - 3_600_000).toISOString() })
    world.chain.set(row, { ready: true })
    let failing = true
    world.db.fail = (r) => (failing && r.method === "PATCH" && r.body?.tx_hash !== undefined ? { status: 503 } : null)
    await world.cycle()
    failing = false
    world.chain.set(row, { ready: false, reason: "Interval not elapsed" })
    await world.cycle()
    assert.equal(world.db.row(row.id).dca_executed, 1)
    assert.equal(world.db.row(row.id).last_infra_miss_reason, "rpc-transport")
    const last = fillPatches(world, row).at(-1)
    assert.equal("last_infra_miss_reason" in last.body, false)
  })
})

describe("[187 §2] the boot records it: the same write clears the mark", () => {
  /** Sent, its receipt unread, cancelled by someone else while it waited; the process dies; the hold's file is moved aside. */
  async function lostUnderCancel() {
    const row = makeRow(3, { type: "dca", dcaTotal: 4 })
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    world.chain.fail = (info) => {
      if (info.method === "waitForTransactionReceipt") {
        world.db.row(row.id).status = "cancelled"
        world.chain.receiptUnavailable = true
      }
      return null
    }
    await world.cycle()
    world.chain.fail = () => null
    world.chain.receiptUnavailable = false
    assert.equal(world.db.row(row.id).last_infra_miss_reason, MARK, "control: marked")
    assert.equal(executionsOf(world, row).length, 0, "control: not recorded by its process")
    renameSync(heldFile(world), `${heldFile(world)}.aside`) // only the boot's marked read can find it now
    return { world, row }
  }

  test("recorded by the next process through the marked read, the mark cleared; a second restart an hour later does not look it up again", async () => {
    const { world, row } = await lostUnderCancel()
    const first = await restart(world, 3_600_000)
    for (let c = 0; c < 3; c++) await first.cycle()
    assert.equal(first.logs.filter((l) => RECORDED_AGAIN.test(l)).length, 1, "control: the boot's marked read recorded it")
    const rec = { ...first.db.row(row.id) }
    assert.equal(executionsOf(first, row).length, 1)
    assert.equal(rec.status, "cancelled")
    assert.equal(rec.last_infra_miss_reason, null)
    assert.equal(rec.last_infra_miss_at, null)
    const from = first.db.requests.length
    const second = await restart(first, 3_600_000)
    for (let c = 0; c < 3; c++) await second.cycle()
    assert.equal(second.logs.some((l) => RECORDED_AGAIN.test(l)), false)
    assert.equal(fillPatches(second, row, from).length, 0, "a fill write after the second restart")
    assert.equal(second.db.row(row.id).dca_last_exec, rec.dca_last_exec)
    assert.equal(executionsOf(second, row).length, 1)
  })
})

describe("[187 §2] cleared rows do not use up the boot read's 100 places", () => {
  /**
   * One row's fill is lost under someone else's status (its receipt unread, the row cancelled meanwhile, its record
   * never made by that process: its row read fails); then 100 Limit orders, each with its receipt unread, recorded the
   * next cycle. A new process starts without the held-fills file (§1 would record the lost one on its own): only the
   * boot's marked read can find it, and its mark is the oldest of the 101.
   */
  async function hundredThenRestart({ putMarksBack }) {
    const lost = makeRow(1000, { type: "limit" })
    const rows = Array.from({ length: 100 }, (_, i) => makeRow(i + 1, { type: "limit" }))
    const world = await setup([lost, ...rows])
    for (const r of rows) world.chain.set(r, { ready: false, reason: "Price condition not met" })
    world.chain.set(lost, { ready: true })
    let cancelled = false
    world.chain.fail = (info) => {
      if (info.method === "waitForTransactionReceipt" && !cancelled) {
        cancelled = true
        world.db.row(lost.id).status = "cancelled"
      }
      return null
    }
    world.chain.receiptUnavailable = true
    await world.cycle()
    world.chain.fail = () => null
    assert.equal(world.db.row(lost.id).last_infra_miss_reason, MARK, "control: the lost row is marked")
    world.db.fail = (r) => (r.method === "GET" && r.table === "orders" && r.search.startsWith(`?id=eq.${lost.id}&chain_id=`) ? { status: 503 } : null)
    for (const r of rows) world.chain.set(r, { ready: true })
    for (let c = 0; c < 22; c++) await world.cycle()
    const done = rows.filter((r) => world.db.row(r.id).status === "executed")
    assert.equal(done.length, 100, "control: the 100 were filled and recorded")
    assert.equal(executionsOf(world, lost).length, 0, "control: the lost one is not recorded by its process")
    if (putMarksBack) for (const r of rows) Object.assign(world.db.row(r.id), { last_infra_miss_reason: MARK, last_infra_miss_at: world.db.row(r.id).executed_at })
    world.db.fail = () => null
    renameSync(heldFile(world), `${heldFile(world)}.aside`)
    const next = await restart(world, 3_600_000)
    for (let c = 0; c < 3; c++) await next.cycle()
    return { next, lost, rows }
  }

  test("100 rows recorded after an unread receipt: their marks are cleared, and the boot read finds the lost one", async () => {
    const { next, lost, rows } = await hundredThenRestart({ putMarksBack: false })
    assert.equal(rows.filter((r) => next.db.row(r.id).last_infra_miss_reason !== null).length, 0)
    assert.equal(executionsOf(next, lost).length, 1)
    assert.equal(next.db.row(lost.id).status, "cancelled")
  })

  test("CONTROL: the 100 marks put back (as 465e46c8 leaves them): the lost one is pushed out of the read", async () => {
    const { next, lost } = await hundredThenRestart({ putMarksBack: true })
    assert.equal(executionsOf(next, lost).length, 0)
  })
})
