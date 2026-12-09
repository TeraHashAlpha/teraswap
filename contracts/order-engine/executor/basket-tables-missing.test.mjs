// [goal 158 details C.3 / F.4] The basket tables are missing (production today: migration 20261116120000 not
// applied, PostgREST answers 404 PGRST205). The keeper logs ONE line at boot and then once an hour, publishes no
// basket_capable, runs no basket code, raises no alert, and every order is ordinary: the cycle does exactly what it
// does when the fixture has no basket tables at all (the state of origin/main). The part "a row with basket_id is
// never executed" is in basket-legs-cycle.test.mjs (the pre-lock check, B.2).
//
// Run: node --test contracts/order-engine/executor/basket-tables-missing.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { BASKET_TABLES_LINE_EVERY_MS, createBasketTables } from "./basket-wiring.js"
import { BASKET_COLUMNS } from "./basket-db.js"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

const BASKET_TABLES = new Set(["baskets", "basket_ticks"])
const basketRequests = (world) => world.db.requests.filter((r) => BASKET_TABLES.has(r.table))
const LINE = "baskets: tables missing on chain"

async function setup(rows, baskets) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS, "bootBaskets"] })
  return createWorld({ loaded, rows, baskets, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}

/** What a run did to the database, the chain and Telegram, with ids and times as they are. */
function outcome(world) {
  return {
    writes: world.db.requests.filter((r) => r.method !== "GET" && !BASKET_TABLES.has(r.table)).map((r) => [r.method, r.table, r.search, r.body && Object.keys(r.body).sort()]),
    fills: world.chain.fills.map((f) => f.nonce),
    sent: world.chain.calls.map((c) => [c.kind, c.ids]),
    final: world.db.tables.orders.map((o) => [o.id, o.status, o.dca_executed]),
    telegram: world.telegram.map((t) => t.replace(/^Time: .*$/gm, "Time: <wall clock>")),
  }
}

describe("createBasketTables (details C.3)", () => {
  test("before any probe it is off: nothing is logged, ever, and basket rows are refused", () => {
    const lines = []
    let now = 0
    const t = createBasketTables({ log: (l) => lines.push(l), nowMs: () => now, chainId: 8453 })
    assert.equal(t.state, "off")
    assert.equal(t.refusesBasketRows(), true)
    assert.equal(t.active(), false)
    for (now = 0; now < 5 * BASKET_TABLES_LINE_EVERY_MS; now += 60_000) t.hourly()
    assert.deepEqual(lines, [])
  })
  test("missing: one line at boot, then exactly one per hour; never active; basket rows refused", () => {
    const lines = []
    let now = 1_000
    const t = createBasketTables({ log: (l) => lines.push(l), nowMs: () => now, chainId: 8453 })
    t.boot({ state: "missing", table: "baskets", reason: "baskets is not there (HTTP 404)" })
    assert.equal(lines.length, 1)
    assert.match(lines[0], /tables missing on chain 8453 \(baskets is not there \(HTTP 404\); migration 20261116120000 not applied\)/)
    for (now = 1_000; now <= 1_000 + 3 * BASKET_TABLES_LINE_EVERY_MS; now += 30_000) t.hourly()
    assert.equal(lines.length, 4, "the boot line, then hours 1, 2 and 3")
    assert.equal(t.active(), false)
    assert.equal(t.refusesBasketRows(), true)
  })
  test("present: active, basket rows allowed; a read that later answers missing turns it missing, with the line once", () => {
    const lines = []
    const t = createBasketTables({ log: (l) => lines.push(l), nowMs: () => 0, chainId: 8453 })
    t.boot({ state: "present", reason: "both tables answered" })
    assert.deepEqual([t.state, t.active(), t.refusesBasketRows()], ["present", true, false])
    t.readAnswered(false, "baskets is not there (HTTP 404)")
    t.readAnswered(false, "baskets is not there (HTTP 404)")
    assert.equal(t.state, "missing")
    assert.equal(lines.filter((l) => l.includes(LINE)).length, 1)
  })
  test("unknown (the boot probe failed): active so the cycle reads again; basket rows refused until a read answers", () => {
    const lines = []
    const t = createBasketTables({ log: (l) => lines.push(l), nowMs: () => 0, chainId: 8453 })
    t.boot({ state: "error", reason: "the read failed (TimeoutError)" })
    assert.deepEqual([t.state, t.active(), t.refusesBasketRows()], ["unknown", true, true])
    t.readAnswered(true)
    assert.deepEqual([t.state, t.refusesBasketRows()], ["present", false])
    assert.ok(lines.every((l) => !/https?:|SECRET/.test(l)))
  })
})

describe("the shipped keeper with the basket tables missing (fake PGRST205)", () => {
  const rows = () => [makeRow(1), makeRow(2, { type: "dca" }), makeRow(3), makeRow(4, { type: "dca", v3: false })]

  async function run(baskets, { boot }) {
    const world = await setup(rows(), baskets)
    for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
    if (boot) await world.run((mod) => mod.bootBaskets())
    for (let c = 0; c < 130; c++) await world.cycle() // 130 x 30 s = 65 min
    return world
  }

  test("boot: one probe request, answered PGRST205; then not one basket request in 130 cycles", async () => {
    const world = await run("missing", { boot: true })
    const asked = basketRequests(world)
    assert.equal(asked.length, 1)
    // [goal 158b §2] CHANGED EXPECTATION: THE PROBE ASKS WITH THE CYCLE'S OWN COLUMN LIST (BASKET_COLUMNS), NOT `select=id`
    assert.deepEqual([asked[0].method, asked[0].table, asked[0].search], ["GET", "baskets", `?select=${BASKET_COLUMNS}&limit=1`])
    assert.deepEqual(world.db.unexpected, [])
  })

  test("the line: once at boot and once after an hour (65 minutes of cycles), naming no URL or secret", async () => {
    const world = await run("missing", { boot: true })
    const lines = world.logs.filter((l) => l.includes(LINE))
    assert.equal(lines.length, 2)
    for (const l of lines) assert.doesNotMatch(l, /https?:|supabase\.fake|key/i)
  })

  test("no basket_capable is written, no alert is sent", async () => {
    const world = await run("missing", { boot: true })
    assert.deepEqual(world.db.requests.filter((r) => r.table === "keeper_runtime_config"), [])
    assert.ok(world.telegram.every((t) => !/basket/i.test(t)), "no basket alert")
  })

  test("every order is ordinary: the run is the run with no basket tables at all, write for write", async () => {
    const missing = await run("missing", { boot: true })
    const absent = await run("absent", { boot: false })
    assert.deepEqual(outcome(missing), outcome(absent))
    // Not vacuous: the two limit orders filled; the two DCA rows did the same thing in both runs (the equality above).
    assert.deepEqual(missing.chain.fills.map((f) => f.nonce).sort(), ["1000001", "1000003"])
  })
})
