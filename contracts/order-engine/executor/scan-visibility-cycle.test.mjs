// [ADR-028 §4.7, §4.8 / goal 150 details B.7 to B.9] The SHIPPED cycle: the freeze read fails closed, only the
// scan's reads carry a time limit, ADR-026 streaks survive one absence, and each cycle says what it did in one
// line, in /health and (when it must) in an ops alert, with nothing secret in any of them.
//
// Run: node --test contracts/order-engine/executor/scan-visibility-cycle.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, FAKE_RPC_URL, createWorld, loadExecutor, makeRow, transportError } from "./executor-cycle.fixture.mjs"

const fakeToken = (n) => `0x${(0xbad0000 + n).toString(16).padStart(40, "0")}`
const untrustedRow = (n) => makeRow(n, { tokenIn: fakeToken(n) })
const nonceOf = (row) => String(row.order_data.nonce)
const LINE = /scan trusted=(\d+) asked=(\d+) untrusted=(\d+) asked=(\d+) pool=(\d+)\/400 ready=(\d+) executed=(\d+) failed_unexecutable=(\d+) read_errors=(\d+)$/

async function setup(rows, { env, extra = [] } = {}) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS, ...extra], env })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  for (const row of rows) if (row.token_in !== makeRow(0).token_in) world.chain.markUntrusted(row)
  return world
}
const scanLines = (world) => world.logs.filter((l) => l.includes(" scan trusted="))
const alertsOf = (world, kind) => world.telegram.filter((t) => t.includes(`Ops issue: ${kind}`))

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

describe("the DCA freeze read fails CLOSED", () => {
  const dcaEnv = { env: { TERASWAP_API_URL: FAKE_API_URL } }
  const freezeAnswers = {
    "HTTP 500": (req) => (req.table === "circuit_breaker" ? { status: 500 } : null),
    "the read throws": (req) => (req.table === "circuit_breaker" ? "throw" : null),
    "malformed (frozen is a string)": (req) => (req.table === "circuit_breaker" ? { status: 200, body: '[{"frozen":"false"}]' } : null),
    "not a list": (req) => (req.table === "circuit_breaker" ? { status: 200, body: '{"frozen":false}' } : null),
  }

  for (const [name, fail] of Object.entries(freezeAnswers)) {
    test(`${name}: the DCA order is NOT filled this cycle, the limit order is; next cycle, readable and false, the DCA fills`, async () => {
      const dca = makeRow(1, { type: "dca" })
      const limit = makeRow(2)
      const world = await setup([dca, limit], dcaEnv)
      world.chain.set(dca, { ready: true })
      world.chain.set(limit, { ready: true })
      world.db.fail = fail
      await world.cycle()
      assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(limit)], "a DCA order was filled although the freeze flag could not be read")
      assert.ok(world.logs.some((l) => l.includes("DCA execution FROZEN -- delaying")))
      assert.ok(world.logs.some((l) => l.includes("freeze read failed") && l.includes("treating DCA as FROZEN this cycle")))
      assert.equal(world.db.row(dca.id).status, "active", "a frozen DCA order is delayed, never failed")
      // [goal 150c R2-1(c)] CHANGED EXPECTATION: THE FREEZE ALERT'S KIND IS "dca-frozen" (NEVER HELD BACK), NO LONGER
      // "failed-exec" (WHICH NOW FOLLOWS THE COOLDOWN); still exactly one, and no failed-exec for a freeze.
      assert.equal(alertsOf(world, "dca-frozen").length, 1)
      assert.equal(alertsOf(world, "failed-exec").length, 0)
      world.db.fail = () => null
      await world.cycle()
      assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(limit), nonceOf(dca)])
    })
  }

  test("the row is missing: frozen", async () => {
    const dca = makeRow(1, { type: "dca" })
    const world = await setup([dca], dcaEnv)
    world.chain.set(dca, { ready: true })
    world.db.tables.circuit_breaker.length = 0
    await world.cycle()
    assert.equal(world.chain.fills.length, 0)
    assert.ok(world.logs.some((l) => l.includes("freeze read failed (the row is missing)")))
  })

  test("readable and true: frozen with the operator's reason; readable and false: not frozen (unchanged)", async () => {
    const dca = makeRow(1, { type: "dca" })
    const world = await setup([dca], dcaEnv)
    world.chain.set(dca, { ready: true })
    world.db.tables.circuit_breaker[0] = { id: "dca", frozen: true, reason: "incident 42" }
    await world.cycle()
    assert.equal(world.chain.fills.length, 0)
    // [goal 150c R2-1(c)] CHANGED EXPECTATION: THE FREEZE ALERT'S KIND IS "dca-frozen", NO LONGER "failed-exec".
    assert.ok(alertsOf(world, "dca-frozen")[0].includes("incident 42"))
    assert.equal(world.logs.some((l) => l.includes("freeze read failed")), false)
    world.db.tables.circuit_breaker[0] = { id: "dca", frozen: false, reason: null }
    await world.cycle()
    assert.equal(world.chain.fills.length, 1)
  })

  test("the freeze read carries a time limit", async () => {
    const world = await setup([makeRow(1)])
    await world.cycle()
    const reads = world.db.requests.filter((r) => r.table === "circuit_breaker")
    assert.equal(reads.length, 1)
    assert.equal(reads[0].limited, true)
  })
})

describe("only the scan's reads carry the 10 s limit", () => {
  // CHANGED EXPECTATION [goal 187 §5]: THE WRITES (LOCKS, STATUS WRITES, THE STALE-LOCK RELEASE, THE FILL'S RECORD) AND THE
  // READS MADE WHILE A FILL IS RECORDED NOW CARRY A TIME LIMIT, supabaseFetch's 15 s (DB_REQUEST_TIMEOUT_MS). Before, this
  // test asserted they carried none. The scan's page reads keep their own 10 s; that they are the only requests limited
  // at 10 s, and every other one at 15 s, is db-write-timeout.test.mjs's first test (it spies AbortSignal.timeout).
  test("page reads are limited; locks, status writes, the stale-lock release and the fill's record are limited too (15 s, goal 187 §5)", async () => {
    const rows = Array.from({ length: 3 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.chain.set(rows[0], { ready: true })
    await world.cycle()
    const pages = world.db.requests.filter((r) => r.method === "GET" && r.table === "orders")
    assert.ok(pages.length >= 1 && pages.every((r) => r.limited), "a scan read has no time limit")
    const writes = world.db.writes()
    assert.ok(writes.length >= 4)
    assert.deepEqual(writes.filter((w) => !w.limited).map((w) => `${w.method} ${w.table}${w.search}`), [], "a write without a time limit")
    const executionReads = world.db.requests.filter((r) => r.method === "GET" && r.table === "order_executions")
    assert.ok(executionReads.length >= 1 && executionReads.every((r) => r.limited), "a read made while a fill is recorded without a time limit")
  })

  test("a page that does not answer in time ends the read like any page error (the limit is 10 s; shortened here)", async () => {
    const realTimeout = AbortSignal.timeout
    AbortSignal.timeout = (ms) => realTimeout.call(AbortSignal, ms === 10_000 ? 40 : ms)
    try {
      const rows = Array.from({ length: 3 }, (_, i) => makeRow(i + 1))
      const world = await setup(rows)
      world.chain.set(rows[0], { ready: true })
      world.db.fail = (req) => (req.method === "GET" && req.table === "orders" ? 2_000 : null) // would answer after 2 s
      const started = Date.now()
      const returned = await world.cycle()
      assert.ok(Date.now() - started < 1_500, "the cycle waited for a read that should have been cut")
      assert.ok(returned >= 1)
      assert.equal(world.chain.fills.length, 0)
      assert.ok(world.logs.some((l) => l.includes("Active-orders read FAILED after 0 page(s)")))
      world.db.fail = () => null
      await world.cycle()
      assert.equal(world.chain.fills.length, 1)
    } finally {
      AbortSignal.timeout = realTimeout
    }
  })
})

describe("ADR-026 infra-miss streaks: dropped only after TWO complete reads without the order", () => {
  const streak = () => ({ streak: 4, lastAttempt: 0, reason: "rpc-transport", backoffMs: 30_000 })

  test("an order absent from one complete read (it was `executing`) keeps its streak; absent from two, it loses it", async () => {
    const rows = [makeRow(1), makeRow(2)]
    const world = await setup(rows, { extra: ["orderInfraMisses"] })
    const streaks = world.mod.orderInfraMisses
    streaks.set(rows[0].id, streak())
    streaks.set(rows[1].id, streak())
    await world.cycle()
    assert.equal(streaks.size, 2)
    world.db.row(rows[0].id).status = "executing"
    world.db.row(rows[0].id).updated_at = new Date(world.clock.now).toISOString() // a fresh lock: not released as stale
    await world.cycle()
    assert.equal(streaks.has(rows[0].id), true, "one absence deleted the streak of an order that is still live")
    world.db.row(rows[0].id).status = "active"
    await world.cycle()
    assert.equal(streaks.has(rows[0].id), true)
    // now it really leaves: cancelled, absent from two complete reads
    world.db.row(rows[0].id).status = "cancelled"
    await world.cycle()
    assert.equal(streaks.has(rows[0].id), true, "dropped at the FIRST read without it")
    await world.cycle()
    assert.equal(streaks.has(rows[0].id), false, "kept after TWO complete reads without it")
    assert.equal(streaks.has(rows[1].id), true)
  })

  test("a read that fails part-way is not a read: it neither drops a streak nor counts as an absence", async () => {
    const rows = Array.from({ length: 501 }, (_, i) => makeRow(i + 1))
    const last = rows[500] // alone on the second page
    const world = await setup(rows, { extra: ["orderInfraMisses"] })
    world.mod.orderInfraMisses.set(last.id, streak())
    await world.cycle()
    let page = 0
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" && ++page % 2 === 0 ? { status: 503 } : null) // every second page fails
    for (let c = 0; c < 6; c++) await world.cycle()
    assert.equal(world.mod.orderInfraMisses.has(last.id), true, "six incomplete reads without the row deleted its streak")
    world.db.fail = () => null
    world.db.row(last.id).status = "cancelled"
    await world.cycle()
    assert.equal(world.mod.orderInfraMisses.has(last.id), true, "the incomplete reads were counted as the first absence")
    await world.cycle()
    assert.equal(world.mod.orderInfraMisses.has(last.id), false)
  })
})

describe("one `scan` line per cycle, and the same numbers in /health", () => {
  test("a mixed table: the line's numbers are the cycle's", async () => {
    const trusted = Array.from({ length: 130 }, (_, i) => makeRow(i + 1))
    const untrusted = Array.from({ length: 60 }, (_, i) => untrustedRow(200 + i))
    const burner = untrusted[2]
    const world = await setup([...trusted, ...untrusted])
    for (const row of trusted.slice(0, 7)) world.chain.set(row, { ready: true })
    world.chain.set(untrusted[5], { ready: true })
    world.chain.set(burner, { burn: true })
    await world.cycle()
    assert.equal(scanLines(world).length, 1)
    let m = LINE.exec(scanLines(world)[0])
    assert.ok(m, scanLines(world)[0])
    assert.deepEqual(m.slice(1).map(Number), [130, 130, 60, 25, 60, 3, 5, 0, 0])
    assert.deepEqual(
      { ...world.mod.stats.scan, at: undefined },
      { trusted: 130, trustedAsked: 130, untrusted: 60, untrustedAsked: 25, pool: 60, poolMax: 400, ready: 3, executed: 5, failedUnexecutable: 0, readErrors: 0, at: undefined },
    )
    assert.match(world.mod.stats.scan.at, /^2026-12-01T/)
    // the burner is failed at its third turn: 60 rows, so cycles 1, 4 and 7 (the rotation wraps every 60 / 25)
    for (let c = 0; c < 6; c++) await world.cycle()
    const failedLines = scanLines(world).filter((l) => / failed_unexecutable=1 /.test(l))
    assert.equal(failedLines.length, 1)
    assert.equal(world.mod.stats.failedUnexecutable, 1)
    m = LINE.exec(scanLines(world).at(-1))
    assert.equal(Number(m[5]), 58, "the pool is the 60 untrusted rows less the one that was executed and the one that was failed")
    assert.equal(scanLines(world).length, 7)
  })

  test("every way a cycle can end logs the line once: no orders, a failed read, a failed batch", async () => {
    const empty = await setup([])
    await empty.cycle()
    assert.deepEqual(scanLines(empty).map((l) => l.slice(l.indexOf("scan "))), ["scan trusted=0 asked=0 untrusted=0 asked=0 pool=0/400 ready=0 executed=0 failed_unexecutable=0 read_errors=0"])

    const rows = Array.from({ length: 120 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" ? { status: 503 } : null)
    await world.cycle()
    assert.equal(scanLines(world).length, 1)
    // [goal 150b R3.5] CHANGED EXPECTATION: READ_ERRORS=2, WAS 1. Every orders read fails here, and the FIRST cycle of a
    // process now makes two: the boot reconcile's read of the rows left `executing`, and the active-orders page.
    assert.match(scanLines(world)[0], / read_errors=2$/)
    world.db.fail = () => null
    let n = 0
    world.chain.fail = (info) => (info.kind === "multicall" && ++n === 1 ? transportError() : null) // the first batch fails, its 100 single calls answer
    await world.cycle()
    assert.equal(scanLines(world).length, 2)
    assert.match(scanLines(world)[1], /scan trusted=120 asked=120 .* read_errors=1$/)
    assert.equal(world.mod.stats.scanReadErrors, 3) // CHANGED EXPECTATION: 3, WAS 2 (the boot read above)
  })

  test("the /health handler serves the scan numbers and the totals", () => {
    const SRC = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")
    const handler = SRC.slice(SRC.indexOf('if (req.url === "/health"'), SRC.indexOf('} else if (req.url === "/") {'))
    for (const field of ["scan: stats.scan,", "scanReadErrors: stats.scanReadErrors,", "failedUnexecutable: stats.failedUnexecutable,", "reconciled: stats.reconciled,", "reconcileUnresolved: stats.reconcileUnresolved,", "reconcileHeld: scanState.reconcile.size,", "longCycles: stats.longCycles,"]) {
      assert.ok(handler.includes(field), `/health does not serve ${field}`)
    }
  })
})

describe("ops alerts: the untrusted pool, a read that failed, the trusted ceiling; one of a kind per hour", () => {
  // [goal 150b R1.4] The threshold moved from 320 to 200 (half the ceiling of 400).
  test("the untrusted pool above 200: one alert, not repeated inside the hour, repeated after it", async () => {
    const rows = Array.from({ length: 201 }, (_, i) => untrustedRow(i + 1))
    const world = await setup(rows)
    for (let c = 0; c < 5; c++) await world.cycle()
    assert.equal(alertsOf(world, "untrusted-pool").length, 1)
    assert.match(alertsOf(world, "untrusted-pool")[0], /holds 201 active untrusted orders \(alert above 200; new ones are refused at 400\)/)
    world.clock.now += 3_600_000
    await world.cycle()
    assert.equal(alertsOf(world, "untrusted-pool").length, 2)
  })

  test("exactly 200 untrusted orders: no alert", async () => {
    const world = await setup(Array.from({ length: 200 }, (_, i) => untrustedRow(i + 1)))
    await world.cycle()
    assert.equal(alertsOf(world, "untrusted-pool").length, 0)
  })

  test("[goal 150b R1.4] the trusted pool above 1,000: one alert inside the hour; exactly 1,000: none", async () => {
    const over = await setup(Array.from({ length: 1_001 }, (_, i) => makeRow(i + 1)))
    for (let c = 0; c < 3; c++) await over.cycle()
    assert.equal(alertsOf(over, "trusted-pool").length, 1)
    assert.match(alertsOf(over, "trusted-pool")[0], /holds 1001 active trusted orders \(alert above 1000; new ones are refused at 2000\)/)
    assert.equal(alertsOf(over, "trusted-ceiling").length, 0, "1,001 trusted orders are all asked every cycle")
    const at = await setup(Array.from({ length: 1_000 }, (_, i) => makeRow(i + 1)))
    await at.cycle()
    assert.equal(alertsOf(at, "trusted-pool").length, 0)
  })

  test("the active-orders read failed: one alert that says what was and was not examined", async () => {
    const world = await setup([makeRow(1)])
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" ? { status: 503 } : null)
    for (let c = 0; c < 4; c++) await world.cycle()
    assert.equal(alertsOf(world, "scan-read-failed").length, 1)
    assert.match(alertsOf(world, "scan-read-failed")[0], /could not read its active orders/)
  })

  test("no trusted order got an answer from the RPC: one alert", async () => {
    const world = await setup(Array.from({ length: 5 }, (_, i) => makeRow(i + 1)))
    world.chain.fail = (info) => (info.kind === "multicall" || info.kind === "single" ? transportError() : null)
    for (let c = 0; c < 3; c++) await world.cycle()
    assert.equal(alertsOf(world, "trusted-read-failed").length, 1)
    assert.match(alertsOf(world, "trusted-read-failed")[0], /none of the 5 trusted orders asked this cycle got an answer/)
  })

  test("more than 2,000 trusted orders: one alert naming the new cadence", async () => {
    const world = await setup(Array.from({ length: 2_001 }, (_, i) => makeRow(i + 1)))
    await world.cycle()
    await world.cycle()
    assert.equal(alertsOf(world, "trusted-ceiling").length, 1)
    assert.match(alertsOf(world, "trusted-ceiling")[0], /holds 2001 active trusted orders; 2000 are asked per cycle/)
  })

  test("a healthy cycle sends none of them", async () => {
    const world = await setup([makeRow(1), untrustedRow(2)])
    await world.cycle()
    assert.deepEqual(world.telegram, [])
  })
})

describe("nothing secret in a log line or an alert", () => {
  test("a noisy run (failed reads with bodies, RPC errors whose URL holds the key, strikes, reconcile, alerts): no URL, key, signature or provider body anywhere", async () => {
    const trusted = Array.from({ length: 120 }, (_, i) => makeRow(i + 1))
    const untrusted = Array.from({ length: 330 }, (_, i) => untrustedRow(500 + i))
    const world = await setup([...trusted, ...untrusted])
    world.chain.set(trusted[0], { ready: true })
    world.chain.set(untrusted[0], { burn: true })
    world.chain.set(untrusted[1], { ready: true })
    const SECRET_BODY = '{"message":"SECRET-PROVIDER-BODY upstream https://db.internal.example/rest/v1/orders?apikey=sb_secret_abc123"}'
    for (let c = 0; c < 30; c++) {
      world.db.fail = (req) => {
        if (c % 5 === 1 && req.method === "GET" && req.table === "orders") return { status: 500, body: SECRET_BODY }
        if (c % 7 === 2 && req.method === "PATCH" && req.body?.tx_hash) return { status: 500, body: SECRET_BODY }
        if (c % 6 === 3 && req.table === "circuit_breaker") return { status: 500, body: SECRET_BODY }
        return null
      }
      world.chain.fail = (info) => (c % 4 === 2 && (info.kind === "multicall" || info.kind === "single" || info.kind === "receipt") ? transportError() : null)
      if (c === 9) world.chain.receiptUnavailable = true
      if (c === 10) world.chain.receiptUnavailable = false
      if (c === 8) world.chain.set(trusted[1], { ready: true })
      await world.cycle()
    }
    const text = [...world.logs, ...world.telegram].join("\n")
    assert.ok(world.telegram.length >= 3, "the run was meant to raise alerts")
    assert.ok(world.logs.some((l) => l.includes("Active-orders read FAILED")) && world.logs.some((l) => l.includes("freeze read failed")))
    const key = new URL(FAKE_RPC_URL).pathname.split("/").pop()
    for (const [what, needle] of [
      ["the RPC key", key],
      ["the RPC URL path", "/v2/"],
      ["the Supabase key", "fixture-service-role-key"],
      ["the Telegram token", "fixture-telegram-token"],
      ["a provider body", "SECRET-PROVIDER-BODY"],
      ["a URL from a provider body", "db.internal.example"],
      ["an API key from a provider body", "sb_secret_abc123"],
      ["an order signature", "11".repeat(40)],
    ]) {
      assert.equal(text.includes(needle), false, `${what} is in a log line or an alert`)
    }
  })
})
