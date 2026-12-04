// [ADR-028 §4.5 / goal 150 details B.5] The SHIPPED cycle and the ready list: rows that did not fit keep their
// order, a read error never clears the list, rows that are ready but do not execute cannot hold the front.
//
// Run: node --test contracts/order-engine/executor/ready-queue-cycle.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { ABI_EXPORTS, DEFAULT_EXPORTS, createWorld, loadExecutor, makeRow, transportError } from "./executor-cycle.fixture.mjs"

const fakeToken = (n) => `0x${(0xbad0000 + n).toString(16).padStart(40, "0")}`
const untrustedRow = (n) => makeRow(n, { tokenIn: fakeToken(n) })
const nonceOf = (row) => String(row.order_data.nonce)
const pathAsks = (calls) => calls.filter((c) => c.kind === "path").map((c) => c.ids[0])

async function setup(rows) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS] })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  for (const row of rows) if (row.token_in !== makeRow(0).token_in) world.chain.markUntrusted(row)
  return world
}
/**
 * A limit row the scan finds executable whose path read fails every time (an RPC error, our own miss: no ladder, no
 * backoff), so it is ready and never executes. `stuckPathReads(world, rows)` makes their path reads fail.
 * [goal 150c R2-1(b)] CHANGED SETUP: THESE ROWS WERE "A STORED ROUTE THAT DOES NOT HASH TO THE SIGNED HASH" (routerData
 * 0xdeadbeef), WHICH THE SCAN NOW MARKS failed / route_not_committed AT FIRST CONTACT (own-refusals-cycle.test.mjs), SO
 * THEY NEVER REACH THE READY LIST. A path read that fails is the remaining way to be ready and not execute every cycle.
 */
function stuckReadyRow(n) {
  return makeRow(n)
}
function stuckPathReads(world, rows) {
  const stuck = new Set(rows.map(nonceOf))
  world.chain.fail = (info) => (info.kind === "path" && info.ids.some((id) => stuck.has(id)) ? transportError() : null)
}

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

describe("ready rows that did not fit are kept, in order", () => {
  test("30 untrusted rows all executable: asked once (25 + 5), then executed 5 per cycle in the order they became ready", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => untrustedRow(i + 1))
    const world = await setup(rows)
    for (const row of rows) world.chain.set(row, { ready: true })
    for (let c = 0; c < 6; c++) await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), rows.map(nonceOf))
    assert.deepEqual(world.chain.violations, [])
  })

  test("a ready row waits for the rows that were ready before it, not for the rotation", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => untrustedRow(i + 1))
    const world = await setup(rows)
    for (const row of rows.slice(0, 12)) world.chain.set(row, { ready: true })
    await world.cycle() // rows 1-25 asked; 12 ready; 5 executed
    assert.equal(world.chain.fills.length, 5)
    await world.cycle() // rows 26-50 asked; the 7 waiting rows are not asked again, yet 5 of them execute
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), rows.slice(0, 10).map(nonceOf))
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), rows.slice(0, 12).map(nonceOf))
  })
})

describe("a read error never clears the ready list", () => {
  test("the active-orders read fails outright for 3 cycles: nothing runs, then the waiting rows execute in their order", async () => {
    const rows = Array.from({ length: 14 }, (_, i) => untrustedRow(i + 1))
    const world = await setup(rows)
    for (const row of rows) world.chain.set(row, { ready: true })
    await world.cycle() // all 14 asked, 5 executed, 9 waiting
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" ? { status: 503 } : null)
    for (let c = 0; c < 3; c++) await world.cycle()
    assert.equal(world.chain.fills.length, 5)
    world.db.fail = () => null
    // from here on no scan answer is available: only the list can know these rows are ready
    world.chain.fail = (info) => (info.kind === "single" || info.kind === "multicall" ? transportError() : null)
    await world.cycle()
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), rows.map(nonceOf), "the waiting rows were dropped by a read error")
  })

  test("a page error (an incomplete read): rows of the page that was not read stay listed and execute once they are read again", async () => {
    const stuck = Array.from({ length: 500 }, (_, i) => makeRow(i + 1)) // exactly the first page, before and after
    const ready = Array.from({ length: 8 }, (_, i) => makeRow(600 + i)) // all on the second page
    const world = await setup([...stuck, ...ready])
    for (const row of ready) world.chain.set(row, { ready: true })
    await world.cycle() // complete read: 8 ready, 5 executed, 3 waiting (still on the second page)
    assert.equal(world.chain.fills.length, 5)
    let pageReads = 0
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" && req.params.get("limit") === "500" && ++pageReads % 2 === 0 ? { status: 503 } : null)
    await world.cycle() // page 2 fails: the 3 waiting rows are not read, so not executed, and NOT removed
    assert.equal(world.chain.fills.length, 5)
    world.db.fail = () => null
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), ready.map(nonceOf))
  })

  // The two tests below were added after the mutation proof (adr028-mutants.mjs M3c, M3d): the tests above
  // passed with the fault planted, because a healthy scan in the next cycle put the dropped rows back.
  test("a page error, then a scan with no answers: the rows of the unread page execute from the LIST (nothing else knows they are ready)", async () => {
    const stuck = Array.from({ length: 500 }, (_, i) => makeRow(i + 1))
    const ready = Array.from({ length: 8 }, (_, i) => makeRow(600 + i))
    const world = await setup([...stuck, ...ready])
    for (const row of ready) world.chain.set(row, { ready: true })
    await world.cycle() // 8 ready, 5 executed, 3 waiting on the second page
    assert.equal(world.chain.fills.length, 5)
    let pageReads = 0
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" && req.params.get("limit") === "500" && ++pageReads % 2 === 0 ? { status: 503 } : null)
    await world.cycle() // page 2 fails: the 3 waiting rows are absent from an INCOMPLETE read
    assert.equal(world.chain.fills.length, 5)
    world.db.fail = () => null
    // the read is whole again, but no scan call answers: a row dropped by the incomplete read could not come back
    world.chain.fail = (info) => (info.kind === "single" || info.kind === "multicall" ? transportError() : null)
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), ready.map(nonceOf), "an incomplete read removed waiting rows from the ready list")
  })

  // [goal 150b R4.1] Added after the round-2 mutation run: since a row leaves the list only after TWO complete reads
  // without it, one incomplete read (the test above) cannot show an incomplete read being counted as complete
  // (adr028-mutants.mjs M3c survived). Two in a row can.
  test("TWO page errors in a row, then a scan with no answers: the rows of the unread page still execute from the LIST", async () => {
    const stuck = Array.from({ length: 500 }, (_, i) => makeRow(i + 1))
    const ready = Array.from({ length: 8 }, (_, i) => makeRow(600 + i))
    const world = await setup([...stuck, ...ready])
    for (const row of ready) world.chain.set(row, { ready: true })
    await world.cycle() // 8 ready, 5 executed, 3 waiting on the second page
    assert.equal(world.chain.fills.length, 5)
    let pageReads = 0
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" && req.params.get("limit") === "500" && ++pageReads % 2 === 0 ? { status: 503 } : null)
    await world.cycle() // page 2 fails: the 3 waiting rows are absent from an INCOMPLETE read
    await world.cycle() // and again: two incomplete reads in a row
    assert.equal(world.chain.fills.length, 5)
    assert.equal(pageReads, 4, "two cycles, each with page 1 read and page 2 refused")
    world.db.fail = () => null
    world.chain.fail = (info) => (info.kind === "single" || info.kind === "multicall" ? transportError() : null)
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), ready.map(nonceOf), "two incomplete reads removed waiting rows from the ready list")
  })

  test("trusted rows waiting on the list, then every scan call fails: they still execute, 5 per cycle, in their order", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    for (const row of rows) world.chain.set(row, { ready: true })
    await world.cycle() // 12 ready, 5 executed, 7 waiting
    assert.equal(world.chain.fills.length, 5)
    world.chain.fail = (info) => (info.kind === "single" || info.kind === "multicall" ? transportError() : null)
    await world.cycle() // no trusted row gets an answer: "no answer" is not "not executable"
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), rows.slice(0, 10).map(nonceOf), "rows whose scan call had no answer were dropped from the ready list")
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), rows.map(nonceOf))
    assert.deepEqual(world.chain.violations, [])
  })
})

describe("rows that are ready but do not execute cannot hold the front of the line", () => {
  test("20 rows the path refuses every time, then an honest ready row: 15 rows tried per cycle, the honest one executes in cycle 2", async () => {
    const stuck = Array.from({ length: 20 }, (_, i) => stuckReadyRow(i + 1))
    const honest = makeRow(100)
    const world = await setup([...stuck, honest])
    for (const row of [...stuck, honest]) world.chain.set(row, { ready: true })
    stuckPathReads(world, stuck) // [goal 150c R2-1(b)] CHANGED SETUP (see stuckReadyRow)
    await world.cycle()
    assert.equal(pathAsks(world.chain.calls).length, 15, "the path takes MAX_BATCH * 3 rows per cycle, as it always did")
    assert.equal(world.chain.fills.length, 0)
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(honest)])
    // and it keeps working: over 10 more cycles every stuck row is tried again, in turn
    const from = world.chain.calls.length
    for (let c = 0; c < 4; c++) await world.cycle()
    assert.equal(new Set(pathAsks(world.callsSince(from))).size, 20)
  })

  test("rows inside a backoff window do not take one of the cycle's 15 places", async () => {
    const nowIso = new Date(Date.parse("2026-12-01T00:00:00.000Z") - 5_000).toISOString()
    const backing = Array.from({ length: 15 }, (_, i) => ({ ...makeRow(i + 1), consecutive_failures: 5, last_attempt_at: nowIso }))
    const honest = makeRow(100)
    const world = await setup([...backing, honest])
    for (const row of [...backing, honest]) world.chain.set(row, { ready: true })
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(honest)])
    assert.deepEqual(pathAsks(world.chain.calls), [nonceOf(honest)], "a row in backoff was locked or asked by the path")
  })

  test("the path's second canExecute says no: the row leaves the list and is not tried again until the scan says yes", async () => {
    const row = untrustedRow(1)
    const others = Array.from({ length: 40 }, (_, i) => untrustedRow(10 + i))
    const world = await setup([row, ...others])
    world.chain.set(row, { ready: true })
    // the scan's ask is answered true, the path's own ask (no gas field) false
    world.chain.fail = (info) => {
      if (info.kind === "path") world.chain.set(row, { ready: false })
      return null
    }
    await world.cycle()
    assert.deepEqual(pathAsks(world.chain.calls), [nonceOf(row)])
    world.chain.fail = () => null
    await world.cycle() // the rotation is elsewhere (rows 26-41 + wrap); the row is not on the list
    assert.equal(pathAsks(world.chain.calls).length, 1, "a row whose own check said no was tried again without a new answer")
    assert.equal(world.db.row(row.id).status, "active")
  })
})

// [goal 150c R2-2 / audit A114b] executor.js keeps the rows on the ready list out of the untrusted rotation's picks
// (`rotation.select(askable.filter((o) => !scanState.ready.has(o.id)))`). A114b reverted that filter (its mutant C4):
// the keeper suite stayed green, and an honest untrusted order waited 17 to 74 cycles, because a ready row keeps its
// place in the line (R4.2) and, asked again, it took a turn at the head every cycle. Here the rows that are ready but
// never executed are rows inside a retry backoff (the path skips them, they keep their place on the list); A114b's
// rows of that kind (no stored route) are failed at first contact since R2-1, so they cannot be used for it.
describe("a row waiting on the ready list never takes one of the rotation's turns", () => {
  test("full untrusted pool of 400: 10 rows ready but held back by a 30-min backoff, an honest order last in line: never a listed row among the picks; the honest one asked within ceil(399 / 25) = 16 cycles and executed", async (t) => {
    const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS, "scanState"] })
    const held = []
    const rows = []
    for (let n = 1; n <= 399; n++) {
      const row = makeRow(n, { tokenIn: fakeToken(900 + (n % 40)) })
      if (n <= 10) {
        // the 7th miss in a row was just counted: its backoff is 30 s * 2^6, capped at 30 min (60 cycles of 30 s)
        row.consecutive_failures = 7
        row.last_attempt_at = new Date(loaded.clock.now).toISOString()
        held.push(row)
      }
      rows.push(row)
    }
    const honest = makeRow(1_000, { tokenIn: fakeToken(1_000) }) // the newest row: last in the line (Math.random() = 0)
    rows.push(honest)
    const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
    world.db.cacheRows = true
    world.db.keepRequests = false
    for (const row of rows) world.chain.markUntrusted(row)
    for (const row of [...held, honest]) world.chain.set(row, { ready: true })
    const nonceToId = new Map(rows.map((r) => [nonceOf(r), r.id]))
    const { scanState } = loaded.mod

    let askedAt = null
    let filledAt = null
    for (let cycle = 1; cycle <= 20 && filledAt === null; cycle++) {
      const listed = new Set(scanState.ready.ids())
      const from = world.chain.calls.length
      await world.cycle()
      const picked = world.callsSince(from).filter((c) => c.kind === "single").map((c) => nonceToId.get(c.ids[0]))
      assert.deepEqual(picked.filter((id) => listed.has(id)), [], `cycle ${cycle}: rows waiting on the ready list were among the rotation's picks`)
      assert.ok(picked.length <= 25)
      if (askedAt === null && picked.includes(honest.id)) askedAt = cycle
      if (world.chain.fills.some((f) => f.nonce === nonceOf(honest))) filledAt = cycle
      if (cycle >= 2) for (const row of held) assert.ok(scanState.ready.has(row.id), `cycle ${cycle}: a held row left the ready list`)
    }
    t.diagnostic(`R2-2: the honest untrusted order was first asked in cycle ${askedAt}, executed in cycle ${filledAt}`)
    assert.ok(askedAt !== null && askedAt <= 16, `the honest untrusted order was first asked in cycle ${askedAt} (bound 16)`)
    assert.equal(filledAt, askedAt, "the honest order is executed in the cycle it answered `executable`")
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(honest)], "a held row was executed")
  })
})

describe("gas above the ceiling stops the cycle and moves nobody", () => {
  test("8 ready rows, gas above the chain's ceiling for one cycle: one row is tried, none executes, and the order is intact afterwards", async () => {
    const rows = Array.from({ length: 8 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    for (const row of rows) world.chain.set(row, { ready: true })
    world.chain.gasPrice = 5_000_000_000n // 5 gwei on Base: above the URGENT threshold => SKIP
    await world.cycle()
    assert.equal(world.chain.fills.length, 0)
    assert.deepEqual(pathAsks(world.chain.calls), [nonceOf(rows[0])])
    assert.ok(world.logs.some((l) => l.includes("skipped by gas tier (SKIP")))
    world.chain.gasPrice = 1_000_000n
    await world.cycle()
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), rows.map(nonceOf), "the gas stop reordered the ready rows")
  })
})

describe("a row that left the active set leaves the list", () => {
  test("a waiting row cancelled between two cycles is not tried", async () => {
    const rows = Array.from({ length: 8 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    for (const row of rows) world.chain.set(row, { ready: true })
    await world.cycle() // 5 executed, rows 6-8 waiting
    world.db.row(rows[6].id).status = "cancelled"
    const from = world.chain.calls.length
    await world.cycle()
    assert.deepEqual(world.chain.fills.slice(5).map((f) => f.nonce), [nonceOf(rows[5]), nonceOf(rows[7])])
    assert.equal(world.callsSince(from).some((c) => c.ids.includes(nonceOf(rows[6]))), false)
    assert.equal(world.db.row(rows[6].id).status, "cancelled")
  })
})

describe("inRetryBackoff is the path's own two checks", () => {
  const SRC = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")
  const squeeze = (text) => text.replace(/\/\/[^\n]*/g, "").replace(/\s+/g, " ").trim()
  const helper = squeeze(SRC.slice(SRC.indexOf("function inRetryBackoff(dbOrder, nowMs) {"), SRC.indexOf("\n}\n", SRC.indexOf("function inRetryBackoff(dbOrder, nowMs) {"))))
  const loopAt = SRC.indexOf("for (const dbOrder of readyBatch) {")
  const path = squeeze(SRC.slice(SRC.indexOf("const retryState = orderRetries.get(dbOrder.id)", loopAt), SRC.indexOf("// Atomic lock", loopAt)))

  test("the same expressions, in the same order", () => {
    assert.ok(path.includes("const retryState = orderRetries.get(dbOrder.id) || readPersistedRetryState(dbOrder)"))
    assert.ok(helper.includes("const retryState = orderRetries.get(dbOrder.id) || readPersistedRetryState(dbOrder)"))
    const pathWindow = "isInBackoffWindow({ count: retryState.count, lastAttempt: retryState.lastAttempt, nowMs: Date.now() })"
    const pathInfra = "isInBackoffWindow({ count: infraState.streak, lastAttempt: infraState.lastAttempt, nowMs: Date.now() })"
    assert.ok(path.includes(pathWindow) && path.includes(pathInfra), "the path's backoff checks changed: update inRetryBackoff with them")
    assert.ok(helper.includes(pathWindow.replace("nowMs: Date.now()", "nowMs")))
    assert.ok(helper.includes(pathInfra.replace("nowMs: Date.now()", "nowMs")))
    assert.ok(path.includes("const infraState = orderInfraMisses.get(dbOrder.id)") && helper.includes("const infraState = orderInfraMisses.get(dbOrder.id)"))
    assert.equal(path.split("isInBackoffWindow(").length - 1, 2, "the path has a backoff check the helper does not know")
    assert.equal(helper.split("isInBackoffWindow(").length - 1, 2)
  })
})
