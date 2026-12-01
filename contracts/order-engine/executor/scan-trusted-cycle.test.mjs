// [ADR-028 §4.2 / goal 150 details B.2, B.3] The SHIPPED cycle: every active row is read, and the trusted
// rows are asked all together, without a lock. executor.js is loaded from a temp copy and run against a fake
// PostgREST and a fake chain (executor-cycle.fixture.mjs).
//
// Run: node --test contracts/order-engine/executor/scan-trusted-cycle.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, USDC, WETH, createWorld, loadExecutor, makeRow, transportError } from "./executor-cycle.fixture.mjs"

async function setup(rows, { env } = {}) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], env })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
const nonceOf = (row) => String(row.order_data.nonce)
const pageReads = (world) => world.db.requests.filter((r) => r.method === "GET" && r.table === "orders" && r.params.get("limit") === "500")
const lockWrites = (world) => world.db.writes().filter((w) => w.table === "orders" && w.body?.status === "executing")

describe("SEC-4: rows that never become executable no longer hide a newer order", () => {
  test("15 old rows that are not executable, one newer row that is: it is executed in the first cycle", async () => {
    const stuck = Array.from({ length: 15 }, (_, i) => makeRow(i + 1))
    const newer = makeRow(16)
    const world = await setup([...stuck, newer])
    world.chain.set(newer, { ready: true })
    assert.equal(await world.cycle(), 16)
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(newer)])
    assert.equal(world.db.row(newer.id).status, "executed")
    for (const row of stuck) assert.equal(world.db.row(row.id).status, "active")
    assert.deepEqual(world.db.unexpected, [])
  })

  test("300 old rows that are not executable, 3 newer rows that are: all 3 executed in the first cycle", async () => {
    const stuck = Array.from({ length: 300 }, (_, i) => makeRow(i + 1))
    const newer = [makeRow(301), makeRow(302), makeRow(303)]
    const world = await setup([...stuck, ...newer])
    for (const row of newer) world.chain.set(row, { ready: true })
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), newer.map(nonceOf))
  })
})

describe("the read: every active row of this chain, in pages of 500", () => {
  test("1,234 rows: 3 page reads, each after the last row of the one before; the count is returned", async () => {
    const rows = Array.from({ length: 1_234 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    assert.equal(await world.cycle(), 1_234)
    const reads = pageReads(world)
    assert.equal(reads.length, 3)
    assert.equal(reads[0].params.get("or"), null)
    assert.equal(reads[0].params.get("order"), "created_at.asc,id.asc")
    // [goal 150b R4.1] CHANGED EXPECTATION: IN.(ACTIVE,EXECUTING), WAS EQ.ACTIVE (a locked row counts as present)
    assert.equal(reads[0].params.get("status"), "in.(active,executing)")
    assert.equal(reads[0].params.get("chain_id"), "eq.8453")
    assert.equal(reads[1].params.get("or"), `(created_at.gt."${rows[499].created_at}",and(created_at.eq."${rows[499].created_at}",id.gt.${rows[499].id}))`)
    assert.equal(reads[2].params.get("or"), `(created_at.gt."${rows[999].created_at}",and(created_at.eq."${rows[999].created_at}",id.gt.${rows[999].id}))`)
    assert.deepEqual(world.db.unexpected, [])
  })

  test("rows of another chain and rows that are not active are never read or asked", async () => {
    const mine = makeRow(1)
    const other = makeRow(2, { chainId: 42161 })
    const done = makeRow(3, { status: "executed" })
    const world = await setup([mine, other, done])
    for (const row of [mine, other, done]) world.chain.set(row, { ready: true })
    assert.equal(await world.cycle(), 1)
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(mine)])
    const asked = new Set(world.chain.calls.flatMap((c) => c.ids))
    assert.deepEqual([...asked], [nonceOf(mine)])
  })

  test("a page error: the rows already read are examined, the cycle goes on, the count is what was read", async () => {
    const rows = Array.from({ length: 700 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.chain.set(rows[3], { ready: true })
    world.chain.set(rows[650], { ready: true })
    let n = 0
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" && req.params.get("limit") === "500" && ++n === 2 ? { status: 503 } : null)
    assert.equal(await world.cycle(), 500)
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(rows[3])])
    assert.ok(world.logs.some((l) => l.includes("Active-orders read FAILED after 1 page(s)") && l.includes("the 500 row(s) read are examined")))
    // next cycle the read is whole again and the row on the second page is executed
    world.db.fail = () => null
    assert.equal(await world.cycle(), 699)
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(rows[3]), nonceOf(rows[650])])
  })

  test("the first page fails: nothing is asked, nothing is written, and the keeper does NOT go idle", async () => {
    const rows = [makeRow(1), makeRow(2)]
    const world = await setup(rows)
    world.chain.set(rows[0], { ready: true })
    await world.cycle()
    const callsBefore = world.chain.calls.length
    const writesBefore = world.db.writes().length
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" ? "throw" : null)
    const returned = await world.cycle()
    assert.ok(returned >= 1, `a failed read must not read as "no active orders" (returned ${returned})`)
    assert.equal(world.chain.calls.length, callsBefore, "the chain was asked although no row was read")
    // the only write of that cycle is the stale-lock release every cycle starts with
    const writes = world.db.writes().slice(writesBefore)
    assert.deepEqual(writes.map((w) => /status=eq\.executing/.test(w.search)), [true])
    assert.equal(world.logs.some((l) => l.includes("No active orders")), false)
  })

  test("no active rows: `No active orders`, 0 returned, the chain is not asked", async () => {
    const world = await setup([])
    assert.equal(await world.cycle(), 0)
    assert.equal(world.chain.calls.length, 0)
    assert.ok(world.logs.some((l) => l.includes("No active orders")))
  })

  test("the error body of a failed read is never logged", async () => {
    const world = await setup([makeRow(1)])
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" ? { status: 500, body: '{"message":"SECRET-BODY-TEXT https://db.example/rest?apikey=k"}' } : null)
    await world.cycle()
    assert.equal(world.logs.some((l) => l.includes("SECRET-BODY-TEXT") || l.includes("apikey")), false)
    assert.ok(world.logs.some((l) => l.includes("Active-orders read FAILED") && l.includes("HTTP 500")))
  })
})

describe("trusted rows: asked all together through Multicall3, without a lock", () => {
  test("250 trusted rows: 3 batched calls and no other canExecute call; a row that is not ready is never locked", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    await world.cycle()
    const scanCalls = world.chain.calls.filter((c) => c.kind !== "registry")
    assert.deepEqual(scanCalls.map((c) => [c.kind, c.ids.length, c.gas]), [["multicall", 100, undefined], ["multicall", 100, undefined], ["multicall", 50, undefined]])
    assert.deepEqual(scanCalls.flatMap((c) => c.ids), rows.map(nonceOf))
    assert.equal(lockWrites(world).length, 0, "a row that answered `not executable` was locked")
    assert.equal(world.chain.fills.length, 0)
    assert.deepEqual(world.chain.violations, [])
  })

  test("every trusted row is asked EVERY cycle", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    for (let c = 0; c < 4; c++) {
      const from = world.chain.calls.length
      await world.cycle()
      const asked = world.callsSince(from).filter((x) => x.kind === "multicall").flatMap((x) => x.ids)
      assert.deepEqual(asked, rows.map(nonceOf), `cycle ${c + 1}`)
    }
  })

  test("a ready row: asked by the scan first (no lock), then locked, asked again by the path, executed, recorded", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    await world.cycle()
    const kinds = world.chain.calls.filter((c) => c.kind !== "registry").map((c) => c.kind)
    assert.deepEqual(kinds, ["multicall", "path"])
    const orderWrites = world.db.writes().filter((w) => w.table === "orders" && w.search.includes(`id=eq.${row.id}`))
    assert.equal(orderWrites[0].body.status, "executing", "the path's lock is the first write to the row")
    assert.equal(orderWrites[orderWrites.length - 1].body.status, "executed")
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.equal(world.db.tables.order_executions[0].tx_hash, world.chain.fills[0].hash)
  })

  test("at most MAX_BATCH (5) executions per cycle; the rest are executed in the next cycles", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    for (const row of rows) world.chain.set(row, { ready: true })
    await world.cycle()
    assert.equal(world.chain.fills.length, 5)
    await world.cycle()
    assert.equal(world.chain.fills.length, 10)
    await world.cycle()
    assert.equal(world.chain.fills.length, 12)
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), rows.map(nonceOf))
  })

  test("one row whose own call reverts inside the batch loses only its answer; the rows beside it are answered", async () => {
    const rows = Array.from({ length: 5 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.chain.set(rows[1], { revert: true })
    world.chain.set(rows[3], { ready: true })
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(rows[3])])
    assert.equal(world.db.row(rows[1].id).status, "active", "a trusted row is never failed by the scan")
  })

  test("a batch that fails as a whole is asked again in the SAME cycle, one row per call; nothing is lost", async () => {
    const rows = Array.from({ length: 150 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.chain.set(rows[120], { ready: true })
    let multicalls = 0
    world.chain.fail = (info) => (info.kind === "multicall" && ++multicalls === 2 ? transportError() : null)
    await world.cycle()
    const scan = world.chain.calls.filter((c) => c.kind === "multicall" || c.kind === "single")
    assert.equal(scan.filter((c) => c.kind === "multicall").length, 2)
    assert.deepEqual(scan.filter((c) => c.kind === "single").flatMap((c) => c.ids), rows.slice(100).map(nonceOf))
    assert.ok(scan.filter((c) => c.kind === "single").every((c) => c.gas === undefined), "a trusted single call carries no gas limit")
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(rows[120])])
  })

  test("the RPC is down for every scan call: no row has an answer, none is locked, failed or struck; next cycle works", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.chain.set(rows[7], { ready: true })
    world.chain.fail = (info) => (info.kind === "multicall" || info.kind === "single" ? transportError() : null)
    await world.cycle()
    assert.equal(world.chain.fills.length, 0)
    assert.equal(lockWrites(world).length, 0)
    assert.ok(world.db.tables.orders.every((r) => r.status === "active" && r.error === null))
    world.chain.fail = () => null
    await world.cycle()
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(rows[7])])
  })

  test("more than 2,000 trusted rows: 2,000 asked per cycle, the rows left out are asked first in the next one", async () => {
    const rows = Array.from({ length: 2_300 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.chain.set(rows[2_250], { ready: true })
    await world.cycle()
    const first = world.chain.calls.filter((c) => c.kind === "multicall")
    assert.equal(first.length, 20)
    assert.deepEqual(first.flatMap((c) => c.ids), rows.slice(0, 2_000).map(nonceOf))
    assert.equal(world.chain.fills.length, 0)
    const from = world.chain.calls.length
    await world.cycle()
    const second = world.callsSince(from).filter((c) => c.kind === "multicall").flatMap((c) => c.ids)
    assert.equal(second.length, 2_000)
    assert.deepEqual(second.slice(0, 300), rows.slice(2_000).map(nonceOf), "the rows examined longest ago (never) go first")
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(rows[2_250])])
  })
})

describe("the class decides who is batched", () => {
  test("a row whose tokenIn has no registered feed, or whose priceFeed is not that feed, is never in a batch", async () => {
    const trusted = makeRow(1)
    const fakeToken = makeRow(2, { tokenIn: "0x00000000000000000000000000000000000bad01" })
    const foreignFeed = makeRow(3, { tokenIn: USDC, priceFeed: "0x000000000000000000000000000000000000feed" })
    const wethOwnFeed = makeRow(4, { tokenIn: WETH })
    const world = await setup([trusted, fakeToken, foreignFeed, wethOwnFeed])
    world.chain.markUntrusted(fakeToken)
    world.chain.markUntrusted(foreignFeed)
    await world.cycle()
    const batched = world.chain.calls.filter((c) => c.kind === "multicall").flatMap((c) => c.ids)
    assert.deepEqual(batched, [nonceOf(trusted), nonceOf(wethOwnFeed)])
    assert.deepEqual(world.chain.violations.filter((v) => v.includes("inside a batch")), [])
  })

  test("the registry is asked once for the tokens in play (one batched read of the executor), then not again within the hour", async () => {
    const rows = [makeRow(1), makeRow(2, { tokenIn: WETH }), makeRow(3, { tokenIn: "0x00000000000000000000000000000000000bad01" })]
    const world = await setup(rows)
    await world.cycle()
    await world.cycle()
    await world.cycle()
    assert.equal(world.chain.calls.filter((c) => c.kind === "registry").length, 1)
    world.clock.now += 3_600_000
    await world.cycle()
    assert.equal(world.chain.calls.filter((c) => c.kind === "registry").length, 2)
  })

  test("while the registry cannot be read every row is UNTRUSTED: nothing is batched", async () => {
    const rows = Array.from({ length: 6 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.chain.fail = (info) => (info.kind === "registry" ? transportError() : null)
    await world.cycle()
    assert.equal(world.chain.calls.filter((c) => c.kind === "multicall").length, 0)
    world.chain.fail = () => null
    await world.cycle()
    assert.equal(world.chain.calls.filter((c) => c.kind === "multicall").length, 1)
  })
})

describe("rows whose expiry has passed", () => {
  test("marked expired by ONE write, never asked; rows not yet expired are untouched", async () => {
    const past = Math.floor(Date.parse("2026-11-30T00:00:00.000Z") / 1000)
    const overdue = Array.from({ length: 40 }, (_, i) => makeRow(i + 1, { expiry: past }))
    const live = makeRow(41)
    const world = await setup([...overdue, live])
    world.chain.set(live, { ready: true })
    await world.cycle()
    const expireWrites = world.db.writes().filter((w) => w.body?.status === "expired")
    assert.equal(expireWrites.length, 1)
    assert.match(expireWrites[0].search, /status=eq\.active&chain_id=eq\.8453&expiry=lt\.\d+$/)
    for (const row of overdue) assert.equal(world.db.row(row.id).status, "expired")
    const asked = new Set(world.chain.calls.flatMap((c) => c.ids))
    assert.deepEqual([...asked], [nonceOf(live)])
    assert.equal(world.db.row(live.id).status, "executed")
  })

  test("the write fails: the rows stay active, are still not asked, and are expired by the next cycle", async () => {
    const past = Math.floor(Date.parse("2026-11-30T00:00:00.000Z") / 1000)
    const overdue = [makeRow(1, { expiry: past }), makeRow(2, { expiry: past })]
    const world = await setup(overdue)
    world.db.fail = (req) => (req.method === "PATCH" && req.body?.status === "expired" ? { status: 503 } : null)
    await world.cycle()
    assert.ok(world.db.tables.orders.every((r) => r.status === "active"))
    assert.equal(world.chain.calls.filter((c) => c.kind !== "registry").length, 0)
    world.db.fail = () => null
    await world.cycle()
    assert.ok(world.db.tables.orders.every((r) => r.status === "expired"))
  })
})
