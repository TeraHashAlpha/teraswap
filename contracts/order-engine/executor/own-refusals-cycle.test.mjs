// [goal 150b R5 / audit A114 S-5] Orders the path refuses for their OWN reason, on the SHIPPED cycle.
//
// A114 S-5: a v2 Limit with a zero routerDataHash was accepted on Base, reached the path every time it answered
// "executable", and was refused there ("pinned route unusable") with no ladder and no backoff, an alert each time:
// 1,080 of them made an honest order wait 74 cycles, with 14.7 Telegram alerts per cycle.
//   R5.1  creation refuses such an order (orders-create.validation.test.ts); one already stored is marked `failed` /
//         route_not_committed by the scan on first contact: never asked, never locked; one write and one log line per
//         100 orders, no alert;
//   R5.2  "pinned route unusable" (and a built route that does not hash to the signed hash) goes through the retry
//         ladder: counted, backoff, `failed` at the cap;
//   R5.3  their alerts: at most one of a kind per 10 minutes.
//
// Run: node --test contracts/order-engine/executor/own-refusals-cycle.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { MAX_CYCLE_FAILURES } from "./retry-policy.js"

const ZERO_HASH = `0x${"00".repeat(32)}`
const nonceOf = (row) => String(row.order_data.nonce)
async function setup(rows) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS] })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/** A v2 Limit order signed with a zero routerDataHash and no stored route (what POST /api/orders accepted on Base). */
function uncommittedV2(n) {
  const row = makeRow(n, { v3: false })
  row.order_data.routerDataHash = ZERO_HASH
  delete row.order_data.routerData
  return row
}
const alertsOf = (world, kind) => world.telegram.filter((t) => t.includes(`Ops issue: ${kind}`))

describe("R5.1: a stored v2 non-DCA order with a zero routerDataHash is failed on first contact", () => {
  test("1,080 of them and an honest order: all failed in the first cycle (11 writes, 11 log lines, no alert), never asked or locked; the honest one executed in that cycle", async () => {
    const bad = Array.from({ length: 1_080 }, (_, i) => uncommittedV2(i + 1))
    const honest = makeRow(5_000)
    const world = await setup([...bad, honest])
    world.db.keepRequests = true
    for (const r of [...bad, honest]) world.chain.set(r, { ready: true })
    await world.cycle()
    for (const r of bad) {
      const stored = world.db.row(r.id)
      assert.equal(stored.status, "failed")
      assert.equal(stored.error, "route_not_committed")
    }
    const failWrites = world.db.writes().filter((w) => w.body?.error === "route_not_committed")
    assert.equal(failWrites.length, 11)
    for (const w of failWrites) assert.match(decodeURIComponent(w.search), /^\?id=in\.\([^)]+\)&status=eq\.active&chain_id=eq\.8453$/)
    assert.equal(world.logs.filter((l) => l.includes("FAILED -- reason=route_not_committed")).length, 11)
    assert.deepEqual(world.telegram.filter((t) => t.includes("route_not_committed") || t.includes("pinned-route-unusable")), [])
    const badNonces = new Set(bad.map(nonceOf))
    assert.equal(world.chain.calls.filter((c) => c.ids.some((id) => badNonces.has(id))).length, 0, "never asked")
    assert.equal(world.db.writes().filter((w) => w.body?.status === "executing").length, 1, "only the honest order was locked")
    assert.equal(world.chain.fills.length, 1)
    assert.equal(world.chain.fills[0].nonce, nonceOf(honest))
    assert.equal(world.mod.stats.failedRouteNotCommitted, 1_080)
  })

  test("not touched: a v2 DCA (it builds its route per chunk), a v2 Limit with a real hash, a v3 Limit (creation checks it)", async () => {
    const v2Dca = makeRow(1, { type: "dca", v3: false })
    const v2Real = makeRow(2, { v3: false })
    const v3Limit = makeRow(3)
    const world = await setup([v2Dca, v2Real, v3Limit])
    await world.cycle()
    for (const r of [v2Dca, v2Real, v3Limit]) assert.equal(world.db.row(r.id).status, "active")
    assert.equal(world.db.writes().filter((w) => w.body?.error === "route_not_committed").length, 0)
  })

  test("the write fails: nothing is forgotten, it is tried again next cycle", async () => {
    const row = uncommittedV2(1)
    const world = await setup([row])
    let refuse = true
    world.db.fail = (req) => (refuse && req.body?.error === "route_not_committed" ? { status: 500 } : null)
    await world.cycle()
    assert.equal(world.db.row(row.id).status, "active")
    assert.ok(world.logs.some((l) => l.includes("NOT marked route_not_committed (HTTP 500) -- tried again next cycle")))
    refuse = false
    await world.cycle()
    assert.equal(world.db.row(row.id).status, "failed")
  })
})

describe("R5.2: the order's own refusal in the path walks the retry ladder", () => {
  test("a pinned route that does not hash to the signed hash: counted, backed off, failed at the cap; never sent", async () => {
    const row = makeRow(1)
    row.order_data.routerData = "0xdeadbeef" // the stored route is not the one the order signed
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    const attempts = []
    for (let c = 0; c < 400 && world.db.row(row.id).status !== "failed"; c++) {
      const before = world.chain.calls.filter((x) => x.kind === "path").length
      await world.cycle()
      if (world.chain.calls.filter((x) => x.kind === "path").length > before) attempts.push(c)
    }
    const stored = world.db.row(row.id)
    assert.equal(stored.status, "failed")
    assert.equal(stored.error, "no_route_after_retries")
    assert.equal(attempts.length, MAX_CYCLE_FAILURES, "one path attempt per counted miss")
    for (let i = 1; i < attempts.length; i++) assert.ok(attempts[i] - attempts[i - 1] >= 1)
    assert.ok(attempts.at(-1) - attempts[0] > MAX_CYCLE_FAILURES, `attempts spaced by the backoff: ${attempts.join(",")}`)
    assert.equal(world.chain.fills.length, 0)
    assert.ok(world.logs.some((l) => l.includes("transient miss 1/8 cause=order:pinned-route-unusable")))
    assert.equal(alertsOf(world, "failed-exec").length, 1, "the ladder's own alert at the cap")
  })

  test("before (the frozen main copy's behaviour, here by the numbers): every cycle the order is tried, it never fails", async () => {
    // documented by the differential (execution-path-differential.test.mjs, heading R5.2); here only the new count:
    const row = makeRow(2)
    row.order_data.routerData = "0xdeadbeef"
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    for (let c = 0; c < 10; c++) await world.cycle()
    assert.ok(world.chain.calls.filter((x) => x.kind === "path").length < 10, "the backoff spaces the attempts")
    assert.ok(world.db.row(row.id).consecutive_failures >= 2)
  })
})

describe("[goal 150c R2-1(c) / A114b] the DCA freeze has its own alert kind, never held back; failed-exec at the ladder's cap follows the cooldown", () => {
  test("3 DCA orders reach the cap in one cycle: ONE failed-exec; freeze, unfreeze, freeze within 2 minutes: TWO dca-frozen; a 4th order at the cap 10 minutes later names the 2 held back", async () => {
    const long = new Date(Date.parse("2026-11-30T00:00:00.000Z")).toISOString() // its backoff window is long over
    const atTheCap = (n) => ({ ...makeRow(n, { type: "dca" }), consecutive_failures: MAX_CYCLE_FAILURES - 1, last_attempt_at: long })
    const first = [atTheCap(1), atTheCap(2), atTheCap(3)]
    const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], env: { TERASWAP_API_URL: FAKE_API_URL } })
    const world = createWorld({ loaded, rows: [...first, makeRow(50)], abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
    for (const r of first) world.chain.set(r, { ready: true })
    world.api.swap = () => ({ status: 422, json: { error: "No route found", code: "NO_ROUTE" } }) // the order's own miss
    const freeze = (frozen, reason = null) => (world.db.tables.circuit_breaker[0] = { id: "dca", frozen, reason })

    await world.cycle() // 00:00:00 UTC
    for (const r of first) assert.deepEqual([world.db.row(r.id).status, world.db.row(r.id).error], ["failed", "no_route_after_retries"])
    assert.equal(alertsOf(world, "failed-exec").length, 1, "three orders at the cap in one cycle: one alert, two held back")
    freeze(true, "incident 7")
    await world.cycle()
    freeze(false)
    await world.cycle()
    freeze(true, "incident 8")
    await world.cycle()
    const frozen = alertsOf(world, "dca-frozen")
    assert.equal(frozen.length, 2, "a freeze alert was held back by the cooldown")
    assert.ok(frozen[0].includes("incident 7") && frozen[1].includes("incident 8"))
    assert.equal(alertsOf(world, "failed-exec").length, 1, "a freeze was sent as failed-exec")

    freeze(false)
    world.clock.now += 600_000 // 10 minutes after the first failed-exec
    const fourth = atTheCap(4)
    world.db.tables.orders.push(structuredClone(fourth))
    world.chain.set(fourth, { ready: true })
    await world.cycle()
    assert.equal(world.db.row(fourth.id).status, "failed")
    const failedExec = alertsOf(world, "failed-exec")
    assert.equal(failedExec.length, 2)
    assert.match(failedExec[1], /\(2 more alert\(s\) of this kind were suppressed since 00:00 UTC: one per 10 min\)/)
  })
})

describe("R5.3: their alerts, at most one of a kind per 10 minutes", () => {
  test("30 orders with an unusable pinned route: one `pinned-route-unusable` alert in the first 10 minutes, then one naming the suppressed count", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => {
      const r = makeRow(i + 1)
      r.order_data.routerData = "0xdeadbeef"
      return r
    })
    const world = await setup(rows)
    for (const r of rows) world.chain.set(r, { ready: true })
    const sentAt = []
    for (let c = 0; c < 60; c++) {
      const before = alertsOf(world, "pinned-route-unusable").length
      await world.cycle() // 30 minutes of 30 s cycles
      if (alertsOf(world, "pinned-route-unusable").length > before) sentAt.push(c)
    }
    const attempts = world.chain.calls.filter((x) => x.kind === "path").length
    const sent = alertsOf(world, "pinned-route-unusable")
    assert.ok(attempts >= 60, `${attempts} refusals raised an alert each`)
    assert.ok(sent.length >= 2 && sent.length <= 3, `${sent.length} alerts sent in 30 minutes`)
    for (let i = 1; i < sentAt.length; i++) assert.ok(sentAt[i] - sentAt[i - 1] >= 20, `10 minutes apart: cycles ${sentAt.join(",")}`)
    assert.match(sent[1], /\(\d+ more alert\(s\) of this kind were suppressed since 00:00 UTC: one per 10 min\)/)
  })
})
