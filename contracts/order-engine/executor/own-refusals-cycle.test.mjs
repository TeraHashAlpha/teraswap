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
// [goal 150c R2-1 / audit A114b] Round 2 failed only the v2 zero-hash rows at first contact; A114b stored 1,080 v2 Limit
// rows with a real hash and NO stored route, which the scan let through to the path. Now every non-DCA order whose
// pinned route the path would refuse (pinned-route.js isRouteNotCommitted) is failed at first contact, v2 or v3; the
// path's own "pinned route unusable" branch is left as audited (owner, 2026-12-03) and no row the scan has seen reaches
// it. R5.2's ladder is still met by the path's other own refusal: a DCA order with a non-zero hash whose built route
// never hashes to it (router-data-mismatch).
//
// Run: node --test contracts/order-engine/executor/own-refusals-cycle.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { MAX_CYCLE_FAILURES } from "./retry-policy.js"

const ZERO_HASH = `0x${"00".repeat(32)}`
const nonceOf = (row) => String(row.order_data.nonce)
async function setup(rows, env) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], ...(env ? { env } : {}) })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/**
 * [goal 150c R2-1(b)] A DCA order that signed a NON-ZERO routerDataHash: the keeper builds its route per chunk (the fake
 * /api/swap answers 0xfeedface), and a built route never hashes to that hash, so the path refuses it every attempt
 * (router-data-mismatch, executor.js): the path's own refusal that still walks the R5.2 ladder.
 */
function dcaWithSignedHash(n) {
  const row = makeRow(n, { type: "dca" })
  row.order_data.routerDataHash = `0x${"5a".repeat(32)}`
  return row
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

describe("[goal 150c R2-1(b) / A114b] every non-DCA order without a usable stored route is failed on first contact, v2 or v3", () => {
  /** The three kinds A114b's flood is made of, one in three each: no stored route, a stored route the order did not sign, v3 without its route. */
  function neverExecutable(n) {
    const row = makeRow(n, { v3: n % 3 === 2 })
    if (n % 3 === 1) row.order_data.routerData = "0xdeadbeef00" // stored, but not the route the order signed
    else delete row.order_data.routerData // a real signed hash and no stored route (A114b's rows)
    return row
  }

  test("1,080 of them and 3 honest orders, over 40 cycles (20 minutes): every honest order executed by cycle 1 + the honest rows ahead of it; the 1,080 failed in cycle 1 (11 writes, 11 log lines), never asked, never locked; at most one alert per 10-minute window", async (t) => {
    const bad = Array.from({ length: 1_080 }, (_, i) => neverExecutable(i + 1))
    const honest = [makeRow(5_000), makeRow(5_001, { v3: false }), makeRow(5_002)]
    const world = await setup([...bad, ...honest])
    world.db.keepRequests = true
    for (const r of [...bad, ...honest]) world.chain.set(r, { ready: true })
    const filledAt = new Map()
    const alertsPerWindow = []
    for (let c = 1; c <= 40; c++) {
      const before = world.telegram.length
      await world.cycle()
      for (const f of world.chain.fills) if (!filledAt.has(f.nonce)) filledAt.set(f.nonce, c)
      const w = Math.floor((c - 1) / 20) // 20 cycles of 30 s = one 10-minute cooldown window
      alertsPerWindow[w] = (alertsPerWindow[w] ?? 0) + (world.telegram.length - before)
      if (c === 1) assert.equal(bad.filter((r) => world.db.row(r.id).error === "route_not_committed").length, 1_080, "all failed in cycle 1")
    }
    t.diagnostic(`honest orders executed in cycles ${honest.map((r) => filledAt.get(nonceOf(r))).join(", ")}; alerts per 10-minute window ${alertsPerWindow.join(", ")}`)
    honest.forEach((r, ahead) => {
      const at = filledAt.get(nonceOf(r))
      assert.ok(at !== undefined && at <= 1 + ahead, `honest order ${ahead + 1} executed in cycle ${at} (bound ${1 + ahead})`)
    })
    assert.equal(world.chain.fills.length, honest.length, "only the honest orders were sent")
    for (const r of bad) assert.deepEqual([world.db.row(r.id).status, world.db.row(r.id).error], ["failed", "route_not_committed"], r.id)
    const failWrites = world.db.writes().filter((w) => w.body?.error === "route_not_committed")
    assert.equal(failWrites.length, 11, "one write per 100 orders")
    assert.equal(world.logs.filter((l) => l.includes("FAILED -- reason=route_not_committed")).length, 11, "one log line per 100 orders")
    const badNonces = new Set(bad.map(nonceOf))
    assert.equal(world.chain.calls.filter((c) => c.ids.some((id) => badNonces.has(id))).length, 0, "never asked, by the scan or the path")
    assert.equal(world.db.writes().filter((w) => w.body?.status === "executing").length, honest.length, "only the honest orders were locked")
    for (const n of alertsPerWindow) assert.ok(n <= 1, `alerts per 10-minute window: ${alertsPerWindow.join(", ")}`)
    assert.deepEqual(world.telegram.filter((t) => /route_not_committed|pinned-route-unusable|failed-exec/.test(t)), [])
    assert.equal(world.mod.stats.failedRouteNotCommitted, 1_080)
  })

  test("not touched: a v2 and a v3 Limit and take-profit with the route they signed, a v2 and a v3 DCA with none", async () => {
    const rows = [makeRow(1, { v3: false }), makeRow(2), makeRow(3, { type: "stop_loss", v3: false }), makeRow(4, { type: "stop_loss" }), makeRow(5, { type: "dca", v3: false }), makeRow(6, { type: "dca" })]
    const world = await setup(rows)
    await world.cycle()
    for (const r of rows) assert.equal(world.db.row(r.id).status, "active", r.id)
    assert.equal(world.db.writes().filter((w) => w.body?.error === "route_not_committed").length, 0)
  })
})

describe("R5.2: the order's own refusal in the path walks the retry ladder", () => {
  // [goal 150c R2-1(b)] CHANGED SETUP: THE ROW IS NOW A DCA ORDER THAT SIGNED A NON-ZERO HASH (ITS BUILT ROUTE NEVER HASHES TO
  // IT: router-data-mismatch). IT WAS A LIMIT ORDER WHOSE STORED ROUTE DOES NOT HASH TO THE SIGNED HASH, WHICH THE SCAN NOW
  // FAILS AT FIRST CONTACT (route_not_committed, above): it never reaches the path's ladder. The assertions are unchanged
  // except the logged cause, which names this refusal.
  test("a built route that does not hash to the signed hash: counted, backed off, failed at the cap; never sent", async () => {
    const row = dcaWithSignedHash(1)
    const world = await setup([row], { TERASWAP_API_URL: FAKE_API_URL })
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
    // [goal 150c R2-1(b)] CHANGED EXPECTATION: THE CAUSE IS router-data-mismatch (WAS pinned-route-unusable), the setup's refusal
    assert.ok(world.logs.some((l) => l.includes("transient miss 1/8 cause=order:router-data-mismatch")))
    assert.equal(alertsOf(world, "failed-exec").length, 1, "the ladder's own alert at the cap")
  })

  test("before (the frozen main copy's behaviour, here by the numbers): every cycle the order is tried, it never fails", async () => {
    // documented by the differential (execution-path-differential.test.mjs, heading R5.2); here only the new count:
    // [goal 150c R2-1(b)] CHANGED SETUP: A DCA ORDER THAT SIGNED A NON-ZERO HASH (WAS A LIMIT ORDER WITH routerData 0xdeadbeef)
    const row = dcaWithSignedHash(2)
    const world = await setup([row], { TERASWAP_API_URL: FAKE_API_URL })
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
  // [goal 150c R2-1(b)] CHANGED EXPECTATION: 30 ORDERS WITH AN UNUSABLE PINNED ROUTE NOW RAISE NO ALERT AT ALL AND THE PATH
  // NEVER ASKS FOR THEM: THE SCAN FAILS THEM IN CYCLE 1 (route_not_committed, one write and one log line). Round 2 expected
  // 2 or 3 `pinned-route-unusable` alerts in 30 minutes, 10 minutes apart, over 60 or more path refusals. The cooldown
  // itself is met by ops-alert-cooldown.test.mjs and, on the cycle, by the R2-1(c) test above (failed-exec).
  test("30 orders with an unusable pinned route: failed in cycle 1, no `pinned-route-unusable` alert and no path ask in 30 minutes", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => {
      const r = makeRow(i + 1)
      r.order_data.routerData = "0xdeadbeef"
      return r
    })
    const world = await setup(rows)
    for (const r of rows) world.chain.set(r, { ready: true })
    for (let c = 0; c < 60; c++) await world.cycle() // 30 minutes of 30 s cycles
    for (const r of rows) assert.equal(world.db.row(r.id).error, "route_not_committed", r.id)
    assert.equal(world.chain.calls.filter((x) => x.kind === "path").length, 0)
    assert.deepEqual(alertsOf(world, "pinned-route-unusable"), [])
    assert.equal(world.logs.filter((l) => l.includes("FAILED -- reason=route_not_committed")).length, 1)
  })
})
