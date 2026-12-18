// [goal 184 C1] The lock knows whether it took the row. executor.js lockOrder PATCHes an `active` row to `executing` and
// asks the database how many rows that changed (`Prefer: count=exact`, PostgREST's Content-Range: order-status.js). It goes
// on only for exactly one. Measurement 177 (§7, main 8057f21c): the lock returned true on `*/*`, PostgREST's answer for NO
// row when no count is asked, so a cancel written between the scan's read and the lock did not stop the send by that check.
//
// The reply shapes are the ones PostgREST gives (`0-0/1`, `*/0`; `0-0/*` and `*/*` without a count), a missing header and
// a 5xx. The test double (executor-cycle.fixture.mjs createFakeDb) now answers a PATCH as PostgREST does with
// `count=exact`; before, it answered `0-N/*` / `*/*` whatever the Prefer.
//
// Run: node --test contracts/order-engine/executor/lock-takes-the-row.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, cycleOnFakeTimers } from "./basket-cycle.fixture.mjs"
import { contractGate, executionsOf, sendsOf } from "./basket-leg-send.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { lockAnswer, rowsChanged, shownRange } from "./order-status.js"

const START = Date.parse("2026-12-01T00:00:00.000Z")

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** The lock's request: the PATCH of one `orders` row that sets `executing`. */
const isLock = (req) => req.method === "PATCH" && req.table === "orders" && req.body?.status === "executing"
/** The writes to `orders` that name this row by id, other than its lock (the cycle's stale unlock names no id). */
const rowWritesAfterLock = (world, row) => world.db.writes().filter((w) => w.table === "orders" && w.search.includes(`id=eq.${row.id}`) && !isLock(w))

/** A world of ordinary orders on the V3 executor (the chain's DCA gate installed), one shipped cycle at `sec`. */
async function ordinaryWorld(rows) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  contractGate(world)
  return world
}
async function cycleAtSec(world, sec) {
  world.clock.now = START + sec * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}

describe("[184 C1] order-status.js: the rows a PATCH changed, from its Content-Range", () => {
  test("PostgREST's shapes: one row, no row, with and without the count", () => {
    assert.equal(rowsChanged("0-0/1"), 1)
    assert.equal(rowsChanged("*/0"), 0)
    assert.equal(rowsChanged("0-0/*"), 1, "without the count the range alone says one row")
    assert.equal(rowsChanged("*/*"), 0, "without the count the range alone says no row")
    assert.equal(rowsChanged("0-1/2"), 2)
  })
  test("an answer that cannot be read is null: missing, another shape, a range not from row 0, parts that disagree", () => {
    for (const bad of [null, undefined, "", "abc", "0-0", "/1", "1-1/1", "2-1/*", "0-0/2", "*/1", "0-0/1/1", "0-0/-1"]) {
      assert.equal(rowsChanged(bad), null, JSON.stringify(bad))
    }
  })
  test("lockAnswer: locked only for exactly one row; otherwise the reason", () => {
    const res = (status, range) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(range === null ? {} : { "content-range": range }) })
    assert.deepEqual(lockAnswer(res(204, "0-0/1")), { locked: true, why: null })
    assert.deepEqual(lockAnswer(res(204, "0-0/*")), { locked: true, why: null })
    assert.match(lockAnswer(res(204, "*/0")).why, /^no row was locked/)
    assert.match(lockAnswer(res(204, "*/*")).why, /^no row was locked/)
    assert.equal(lockAnswer(res(204, null)).why, "the lock's answer cannot be read (no content-range)")
    assert.equal(lockAnswer(res(204, "0-0/2")).why, "the lock's answer cannot be read (content-range 0-0/2)")
    assert.equal(lockAnswer(res(204, "0-1/2")).why, "the lock changed 2 rows, not one")
    assert.equal(lockAnswer(res(503, null)).why, "the lock was refused (HTTP 503)")
    for (const r of [res(204, "*/0"), res(204, "*/*"), res(204, null), res(503, "0-0/1"), res(204, "0-1/2")]) assert.equal(lockAnswer(r).locked, false)
  })
  test("a header that is not a range is never repeated into a log line", () => {
    assert.equal(shownRange("0-0/1"), "content-range 0-0/1")
    assert.equal(shownRange("<script>"), "an unreadable content-range")
    assert.equal(shownRange("x".repeat(41)), "an unreadable content-range")
    assert.equal(shownRange(null), "no content-range")
  })
})

describe("[184 C1] through the shipped keeper: the lock goes on only for exactly one row", () => {
  test("the lock asks for the count; the double answers the lock 0-0/1 and the order fills", async () => {
    const dca = makeRow(1, { type: "dca", dcaTotal: 4 })
    const world = await ordinaryWorld([dca])
    const answers = []
    world.db.fail = (req) => {
      if (isLock(req)) answers.push(req.prefer)
      return null
    }
    await cycleAtSec(world, 60)
    assert.deepEqual(answers, ["return=headers-only,count=exact"], "one lock, with the count asked")
    assert.equal(sendsOf(world, dca).length, 1)
    assert.equal(world.db.row(dca.id).dca_executed, 1)
  })

  test("a cancel written between the scan's read and the lock: no row is locked, nothing is sent, the row stays cancelled", async () => {
    const dca = makeRow(2, { type: "dca", dcaTotal: 4 })
    const limit = makeRow(3, { type: "limit" })
    const world = await ordinaryWorld([dca, limit])
    world.chain.set(limit, { ready: true })
    let cancels = 0
    world.db.fail = (req) => {
      // the API's cancel (only a row still `active`) lands just before the lock's PATCH reaches the database
      if (isLock(req)) {
        const row = world.db.tables.orders.find((r) => req.search.includes(`id=eq.${r.id}&`))
        if (row.status === "active") {
          row.status = "cancelled"
          cancels++
        }
      }
      return null
    }
    await cycleAtSec(world, 60)
    assert.equal(cancels, 2, "control: both locks met a cancelled row")
    for (const row of [dca, limit]) {
      assert.equal(sendsOf(world, row).length, 0, `${row.order_type}: nothing sent`)
      assert.equal(world.db.row(row.id).status, "cancelled", `${row.order_type}: still cancelled`)
      assert.equal(executionsOf(world, row).length, 0)
      assert.ok(
        world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... not locked: no row was locked: it is no longer active`)),
        `${row.order_type}: the reason is in the cycle's log`,
      )
    }
    // nothing after the lock touched the rows: no unlock, no ladder, no infra trail
    for (const row of [dca, limit]) assert.deepEqual(rowWritesAfterLock(world, row), [], "no write follows a lock that took no row")
  })

  // Each shape answered for the lock's PATCH (the row itself is left as it is, `active`): one row goes on, nothing else does.
  const SHAPES = [
    { name: "0-0/1 (one row, counted)", answer: { status: 204, headers: { "content-range": "0-0/1" } }, sends: 1 },
    { name: "*/0 (no row, counted)", answer: { status: 204, headers: { "content-range": "*/0" } }, sends: 0, why: "no row was locked: it is no longer active (another process holds it, or its status changed)" },
    { name: "*/* (no row, no count)", answer: { status: 204, headers: { "content-range": "*/*" } }, sends: 0, why: "no row was locked: it is no longer active (another process holds it, or its status changed)" },
    { name: "a missing content-range", answer: { status: 204 }, sends: 0, why: "the lock's answer cannot be read (no content-range)" },
    { name: "a 503", answer: { status: 503 }, sends: 0, why: "the lock was refused (HTTP 503)" },
  ]
  for (const shape of SHAPES) {
    test(`the lock answered ${shape.name}: ${shape.sends === 1 ? "the order is sent" : "nothing is sent, the reason is logged"}`, async () => {
      const dca = makeRow(10, { type: "dca", dcaTotal: 4 })
      const world = await ordinaryWorld([dca])
      let answered = 0
      world.db.fail = (req) => {
        if (!isLock(req)) return null
        answered++
        return shape.answer
      }
      await cycleAtSec(world, 60)
      assert.equal(answered, 1, "control: the lock's PATCH was answered with the shape")
      assert.equal(sendsOf(world, dca).length, shape.sends)
      if (shape.sends === 0) {
        assert.ok(world.logs.some((l) => l.includes(`Order ${dca.id.slice(0, 8)}... not locked: ${shape.why}`)), world.logs.filter((l) => l.includes("locked")).join("\n"))
        assert.equal(world.db.row(dca.id).status, "active", "the row is as it was")
        assert.deepEqual(rowWritesAfterLock(world, dca), [], "no write follows")
      }
    })
  }
})
