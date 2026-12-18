// [goal 184b §5, audit A127 L-2] The one-shot failed-exec alert at the retry cap is sent AFTER the status move, and only when
// the row moved to the keeper's FAILED ("flagged FAILED"). When the row kept a status another party wrote meanwhile, or the
// database refused the move, no alert is sent and the line says whose status the row has. On 943e2bac the alert said
// "flagging FAILED" BEFORE the move, whatever the move then found (executor.js :2837-2852 there).
//
// Run: node --test contracts/order-engine/executor/failed-exec-after-move.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { MAX_CYCLE_FAILURES } from "./retry-policy.js"

async function setup(rows) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], env: { TERASWAP_API_URL: FAKE_API_URL } })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/** A DCA order the path refuses every attempt (its signed routerDataHash never matches a built route): it walks the ladder. */
function refusedEveryAttempt(n) {
  const row = makeRow(n, { type: "dca" })
  row.order_data.routerDataHash = `0x${"5a".repeat(32)}`
  return row
}
const alertsOf = (world) => world.telegram.filter((t) => t.includes("Ops issue: failed-exec"))
const isCapMove = (req, row) => req.method === "PATCH" && req.table === "orders" && req.search.includes(`id=eq.${row.id}`) && req.body?.status === "failed"

/** Cycles until the cap's move has been asked (at most 400). `atCap(req)`: the fake database's answer to that move. */
async function toTheCap(world, row, atCap = () => null) {
  let asked = false
  world.db.fail = (req) => {
    if (!isCapMove(req, row)) return null
    asked = true
    return atCap(req)
  }
  for (let c = 0; c < 400 && !asked; c++) await world.cycle()
  assert.ok(asked, "the order reached the retry cap")
}

describe("[184b L-2] the failed-exec alert comes after the move, only when the row is the keeper's FAILED", () => {
  test("CONTROL: the move lands: one alert (both trees)", async () => {
    const row = refusedEveryAttempt(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    await toTheCap(world, row)
    assert.equal(world.db.row(row.id).status, "failed")
    assert.equal(alertsOf(world).length, 1)
  })

  test("the move lands: the alert is sent after it, the row already failed, and says \"flagged FAILED\" (on 943e2bac: before it, \"flagging\")", async () => {
    const row = refusedEveryAttempt(2)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    const statusAtSend = []
    world.telegram.fault = (text) => {
      if (text.includes("failed-exec")) statusAtSend.push(world.db.row(row.id).status)
      return null
    }
    await toTheCap(world, row)
    assert.deepEqual(statusAtSend, ["failed"], "the row was failed when the alert went")
    assert.equal(alertsOf(world).length, 1)
    assert.match(alertsOf(world)[0], new RegExp(`hit ${MAX_CYCLE_FAILURES} consecutive transient failures — flagged FAILED \\(no_route_after_retries\\)`))
    assert.equal(world.logs.filter((l) => l.includes(`Order ${row.id.slice(0, 8)}... FAILED — reason=no_route_after_retries`)).length, 1, "the FAILED line, as before")
  })

  test("another party cancels the row while it is executing at the cap: no alert, the row stays cancelled, the line says so (on 943e2bac: \"flagging FAILED\" sent)", async () => {
    const row = refusedEveryAttempt(3)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    await toTheCap(world, row, () => {
      world.db.row(row.id).status = "cancelled" // the owner's cancel, written just before the keeper's move lands
      return null
    })
    assert.equal(world.db.row(row.id).status, "cancelled")
    assert.equal(alertsOf(world).length, 0)
    const id8 = row.id.slice(0, 8)
    assert.ok(world.logs.some((l) => l.includes(`Order ${id8}... not moved to failed (reason=no_route_after_retries `) && l.endsWith(`, no failed-exec alert -- the row keeps cancelled, a status another party wrote`)), world.logs.join("\n"))
    assert.equal(world.logs.filter((l) => l.includes(`Order ${id8}... FAILED`)).length, 0, "no line says FAILED")
  })

  test("the database refuses the move (500): no alert, the line says so (on 943e2bac: \"flagging FAILED\" sent)", async () => {
    const row = refusedEveryAttempt(4)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    await toTheCap(world, row, () => ({ status: 500 }))
    assert.equal(alertsOf(world).length, 0)
    const id8 = row.id.slice(0, 8)
    assert.ok(world.logs.some((l) => l.includes(`Order ${id8}... not moved to failed (reason=no_route_after_retries `) && l.endsWith(`, no failed-exec alert -- the move was refused (HTTP 500), the row is not flagged`)), world.logs.join("\n"))
    assert.equal(world.logs.filter((l) => l.includes(`Order ${id8}... FAILED`)).length, 0, "no line says FAILED")
  })
})
