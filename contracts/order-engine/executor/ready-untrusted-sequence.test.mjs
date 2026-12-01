// [goal 150b R4.3 / audit A114 S-4] The exact sequence the audit measured, on the SHIPPED cycle:
//   a ready UNTRUSTED order, at the back of a full pool of 400 (399 well-behaved fake-token orders ahead of it), is
//   taken by the execution path; the path's own canExecute read fails once (an infra miss, ADR-026: not counted); and
//   the patch that hands the row back to `active` is refused once (503), so the row stays `executing` until the 60 s
//   stale-lock rule releases it.
// A114 measured, at 91ff35cb: the control (same miss, patch accepted) executed 1 cycle after the miss; with the refused
// patch, 18 cycles after it: the complete read did not hold the `executing` row, the ready list dropped it after ONE
// such read, and its next turn came a whole rotation later.
// Expected now (R4.1, R4.2): executed within 2 cycles of the control. A row in `executing` counts as present, a row
// leaves the ready list only after two complete reads without it, and a ready untrusted row keeps its place.
//
// Run: node --test contracts/order-engine/executor/ready-untrusted-sequence.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, createWorld, loadExecutor, makeRow, transportError } from "./executor-cycle.fixture.mjs"

const fakeToken = (n) => `0x${(0xbad00000 + n).toString(16).padStart(40, "0")}`

async function run({ refuse }) {
  const realRandom = Math.random
  Math.random = () => 0 // the line starts at the oldest row: the honest order is the last of 400
  try {
    const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS, "scanState"] })
    const rows = []
    for (let n = 1; n <= 399; n++) rows.push(makeRow(n, { tokenIn: fakeToken(900_000 + (n % 40)) }))
    const honest = makeRow(1_000, { tokenIn: fakeToken(1_000) })
    rows.push(honest)
    const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
    world.db.cacheRows = true
    world.db.keepRequests = false
    for (const r of rows) world.chain.markUntrusted(r)
    world.chain.set(honest, { ready: true })
    const nonce = String(honest.order_data.nonce)
    let cycle = 0
    let missAt = null
    let refused = 0
    world.chain.fail = (info) => {
      if (info.kind === "path" && info.ids[0] === nonce && missAt === null) {
        missAt = cycle
        return transportError() // the path's own canExecute read: an infra miss
      }
      return null
    }
    world.db.fail = (req) => {
      // the patch that records the infra miss and hands the row back to `active`: refused once
      if (refuse && refused === 0 && req.method === "PATCH" && req.search.includes(honest.id) && req.body && "last_infra_miss_at" in req.body) {
        refused++
        return { status: 503 }
      }
      return null
    }
    let executedAt = null
    let leftTheReadyList = false
    for (cycle = 0; cycle < 60 && executedAt === null; cycle++) {
      await world.cycle()
      if (world.chain.fills.some((f) => f.nonce === nonce)) executedAt = cycle
      else if (missAt !== null && !world.mod.scanState.ready.has(honest.id)) leftTheReadyList = true
    }
    return { missAt, executedAt, refused, leftTheReadyList, status: world.db.row(honest.id).status, failures: world.db.row(honest.id).consecutive_failures }
  } finally {
    Math.random = realRandom
  }
}

describe("a ready untrusted order, an infra miss, and the patch back to active refused once", () => {
  test("executed within 2 cycles of the control; it never leaves the ready list; nothing is counted against it", { timeout: 120_000 }, async (t) => {
    const control = await run({ refuse: false })
    const refused = await run({ refuse: true })
    t.diagnostic(`SEQUENCE ${JSON.stringify({ control, refused })}`)
    assert.equal(refused.refused, 1, "the patch was refused once")
    assert.notEqual(control.executedAt, null)
    assert.notEqual(refused.executedAt, null, "the order was executed")
    assert.equal(refused.missAt, control.missAt, "the same turn reached it")
    assert.ok(refused.executedAt - control.executedAt <= 2, `executed at cycle ${refused.executedAt}, the control at ${control.executedAt}`)
    assert.equal(refused.leftTheReadyList, false, "it kept its place on the ready list while it was `executing`")
    for (const r of [control, refused]) {
      assert.equal(r.status, "executed")
      assert.equal(r.failures, 0, "an infra miss is never counted (ADR-026)")
    }
  })
})
