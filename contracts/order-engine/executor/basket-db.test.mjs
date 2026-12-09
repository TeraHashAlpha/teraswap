// [goal 158 details C] basket-db.js against the fixture's fake PostgREST (executor-cycle.fixture.mjs), rows in
// production's shapes (basket.fixture.mjs: real leg order hashes, ids that never collide).
//
// Run: node --test contracts/order-engine/executor/basket-db.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { FAKE_SUPABASE_URL, createFakeDb } from "./executor-cycle.fixture.mjs"
import { BASE, basketIdOf, makeBasket } from "./basket.fixture.mjs"
import {
  BASKET_PAGE_SIZE,
  BASKET_READ_TIMEOUT_MS,
  BasketDbError,
  LEG_HASH_WINDOW_DAYS,
  createBasketDb,
  probeBasketTables,
  withTimeLimit,
  BASKET_COLUMNS,
  JOURNAL_COLUMNS,
  failureOf,
} from "./basket-db.js"
import { CALL_TIME_LIMITS_MS, coordinateBasket } from "./basket-coordinator.js"

const NOW_MS = Date.parse("2027-01-10T00:00:00.000Z")
const fetchOf = (db) => (path, options = {}) => db.handle(new URL(`${FAKE_SUPABASE_URL}/rest/v1/${path}`), options)

function world({ baskets = [], legs = [], mode = "present", pageSize } = {}) {
  const db = createFakeDb(legs, { baskets: mode })
  db.tables.baskets.push(...baskets.map((b) => structuredClone(b)))
  const adapter = createBasketDb({ supabaseFetch: fetchOf(db), chainId: 8453, ...(pageSize ? { pageSize } : {}) })
  return { db, adapter }
}

/** A coordinator journal row, as coordinateBasket writes it (tick 0 of a 'now' basket, decided in memory). */
async function coordinatorRow() {
  const t0 = 1_800_000_000
  const { basket, legs } = makeBasket(90, { firstBuy: "now", t0 })
  let written = null
  const out = await coordinateBasket(
    { basket, orders: legs, inFlight: [] },
    {
      chainId: 8453,
      now: () => t0 + 10,
      resolvePrice: async (token, { stable }) => (stable ? { price: 1.0001, source: "chainlink-feed", bandAdd: 0.003 } : { price: token === BASE.WETH ? 3000 : 90_000, source: "quorum:chainlink+defillama" }),
      db: { readTicks: async () => [], insertTick: async (row) => (written = row), setBasketStatus: async () => true },
    },
  )
  assert.equal(out.reason, null, out.detail)
  return { basket, legs, row: written }
}

describe("probeBasketTables", () => {
  // [goal 158b §2] CHANGED EXPECTATION: THE ANSWER ALSO CARRIES `kind` AND `status` (null when present), AND THE PROBE
  // READS EACH TABLE WITH THE CYCLE'S OWN COLUMN LIST (round 1 read `select=id` only, so a column drift passed it).
  test("both tables answer: present", async () => {
    const { db } = world()
    assert.deepEqual(await probeBasketTables({ supabaseFetch: fetchOf(db) }), { state: "present", table: null, reason: "both tables answered", kind: null, status: null })
  })
  test("[158b §2] the probe reads the SAME column lists as the cycle's reads: one constant per table, used by both", async () => {
    const { db, adapter } = world()
    await probeBasketTables({ supabaseFetch: fetchOf(db) })
    const probe = db.requests.map((r) => [r.table, r.params.get("select"), r.params.get("limit")])
    assert.deepEqual(probe, [["baskets", BASKET_COLUMNS, "1"], ["basket_ticks", JOURNAL_COLUMNS, "1"]])
    db.requests.length = 0
    const { basket } = makeBasket(91, { firstBuy: "now", t0: 1_800_000_000 })
    db.tables.baskets.push(structuredClone(basket))
    await adapter.readBaskets({ nowMs: NOW_MS })
    await adapter.readJournals([basket.id])
    assert.deepEqual(db.requests.map((r) => [r.table, r.params.get("select")]), [["baskets", BASKET_COLUMNS], ["basket_ticks", JOURNAL_COLUMNS]])
    // the adapter's own probe is the same question under its own time limit
    db.requests.length = 0
    assert.equal((await adapter.probe()).state, "present")
    assert.deepEqual(db.requests.map((r) => [r.table, r.params.get("select"), r.limited]), [["baskets", BASKET_COLUMNS, true], ["basket_ticks", JOURNAL_COLUMNS, true]])
  })
  test("[158b §2] a column the keeper reads is not there (42703 or PGRST204, on either table): drift, naming the table", async () => {
    for (const [table, code] of [["baskets", "42703"], ["basket_ticks", "42703"], ["baskets", "PGRST204"], ["basket_ticks", "PGRST204"]]) {
      const { db } = world()
      db.fail = (req) => (req.table === table ? { status: 400, body: JSON.stringify({ code, message: `column ${table}.secret_text does not exist` }) } : null)
      const got = await probeBasketTables({ supabaseFetch: fetchOf(db) })
      assert.deepEqual(got, { state: "drift", table, reason: `a column the keeper reads on ${table} is not there (HTTP 400)`, kind: "column-drift", status: 400 }, `${table} ${code}`)
      assert.ok(!JSON.stringify(got).includes("secret_text"), "the database's message is never echoed")
    }
  })
  test("PGRST205 (production today) or 42P01 on either table: missing, naming the table", async () => {
    const { db } = world({ mode: "missing" })
    const got = await probeBasketTables({ supabaseFetch: fetchOf(db) })
    assert.equal(got.state, "missing")
    assert.equal(got.table, "baskets")
    const ticksOnly = world()
    ticksOnly.db.fail = (req) => (req.table === "basket_ticks" ? { status: 404, body: '{"code":"42P01","message":"relation \\"public.basket_ticks\\" does not exist"}' } : null)
    assert.deepEqual((await probeBasketTables({ supabaseFetch: fetchOf(ticksOnly.db) })).table, "basket_ticks")
  })
  test("any other answer is an error, never `missing` and never `present`; a body is never echoed", async () => {
    const { db } = world()
    db.fail = () => ({ status: 503, body: '{"message":"see https://rpc.example/v2/SECRETKEY123"}' })
    const got = await probeBasketTables({ supabaseFetch: fetchOf(db) })
    assert.equal(got.state, "error")
    assert.ok(!got.reason.includes("SECRETKEY"), got.reason)
    db.fail = () => "throw"
    assert.equal((await probeBasketTables({ supabaseFetch: fetchOf(db) })).state, "error")
    db.fail = () => 60_000
    const slow = await probeBasketTables({ supabaseFetch: fetchOf(db), timeoutMs: 20 })
    assert.deepEqual([slow.state, slow.reason], ["error", "the read failed (TimeoutError)"])
  })
})

describe("readBaskets: this chain, active or created within the window, keyset pages of 500", () => {
  test("the page size and the window are the stated ones", () => {
    assert.equal(BASKET_PAGE_SIZE, 500)
    assert.equal(BASKET_READ_TIMEOUT_MS, 10_000)
    assert.equal(LEG_HASH_WINDOW_DAYS, 91)
  })
  test("active baskets of any age and recent baskets of any status; not another chain's, not an old closed one", async () => {
    const at = (days) => new Date(NOW_MS - days * 86_400_000).toISOString().slice(0, 19) + "+00:00"
    const rows = [
      makeBasket(1, { createdAt: at(200) }).basket, // active, old: in
      makeBasket(2, { createdAt: at(10), status: "expired" }).basket, // recent, closed: in (its legs can be live)
      makeBasket(3, { createdAt: at(92), status: "completed" }).basket, // old, closed: out
      makeBasket(4, { createdAt: at(1), chainId: 42161 }).basket, // another chain: out
      makeBasket(5, { createdAt: at(90), status: "cancelled" }).basket, // inside the window: in
    ]
    const { adapter } = world({ baskets: rows })
    const got = await adapter.readBaskets({ nowMs: NOW_MS })
    assert.deepEqual(got.map((b) => b.id).sort(), [basketIdOf(1), basketIdOf(2), basketIdOf(5)].sort())
  })
  test("pages: every row once, in (created_at, id) order, across page boundaries with equal created_at", async () => {
    const rows = Array.from({ length: 23 }, (_, i) => makeBasket(100 + i, { createdAt: "2027-01-01T00:00:0" + (i % 3) + "+00:00" }).basket)
    const { db, adapter } = world({ baskets: rows, pageSize: 5 })
    const got = await adapter.readBaskets({ nowMs: NOW_MS })
    assert.equal(got.length, 23)
    assert.equal(new Set(got.map((b) => b.id)).size, 23)
    assert.equal(db.requests.filter((r) => r.table === "baskets").length, 5)
    assert.ok(db.requests.every((r) => r.limited), "every page carries a time limit")
  })
  test("a failed page rejects (nothing partial); a missing table rejects as missing-table; a slow page as TimeoutError", async () => {
    const rows = Array.from({ length: 7 }, (_, i) => makeBasket(200 + i).basket)
    const { db, adapter } = world({ baskets: rows, pageSize: 5 })
    let n = 0
    db.fail = () => (++n === 2 ? { status: 500 } : null)
    await assert.rejects(adapter.readBaskets({ nowMs: NOW_MS }), (e) => e instanceof BasketDbError && e.status === 500)
    db.fail = () => null
    db.baskets = "missing"
    await assert.rejects(adapter.readBaskets({ nowMs: NOW_MS }), (e) => e.kind === "missing-table")
    db.baskets = "present"
    const slow = createBasketDb({ supabaseFetch: fetchOf(db), chainId: 8453, readTimeoutMs: 20 })
    db.fail = () => 5_000
    await assert.rejects(slow.readBaskets({ nowMs: NOW_MS }), (e) => e.name === "TimeoutError")
  })
})

describe("readJournals: every row of every given basket, never a truncated journal", () => {
  const tickRow = (basketId, tick) => ({ basket_id: basketId, tick, leg0_price: 1, leg1_price: 2, leg2_price: 1, picks: [], next_state: null, idle_reason: "calendar" })
  test("one read for all baskets, pages of the given size, grouped by basket; a basket with no row gets []", async () => {
    const ids = [basketIdOf(1), basketIdOf(2), basketIdOf(3)]
    const { db, adapter } = world({ baskets: ids.map((_, i) => makeBasket(i + 1).basket), pageSize: 4 })
    for (let t = -1; t < 9; t++) db.tables.basket_ticks.push(tickRow(ids[0], t))
    for (let t = -1; t < 3; t++) db.tables.basket_ticks.push(tickRow(ids[2], t))
    db.tables.basket_ticks.push(tickRow(basketIdOf(99), 0)) // another basket: not asked
    const got = await adapter.readJournals(ids)
    assert.deepEqual(got.get(ids[0]).map((r) => r.tick), [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8])
    assert.deepEqual(got.get(ids[1]), [])
    assert.deepEqual(got.get(ids[2]).map((r) => r.tick), [-1, 0, 1, 2])
    assert.equal(db.requests.filter((r) => r.table === "basket_ticks").length, 4)
  })
  test("rows read that do not add up to the count reject: a row stored behind the count but ahead of the cursor", async () => {
    const id = basketIdOf(1)
    const { db, adapter } = world({ baskets: [makeBasket(1).basket], pageSize: 3 })
    for (let t = 0; t < 5; t++) db.tables.basket_ticks.push(tickRow(id, t))
    let n = 0
    db.fail = (req) => {
      if (req.table === "basket_ticks" && ++n === 2) db.tables.basket_ticks.push(tickRow(id, 5)) // after the count, ahead of the cursor
      return null
    }
    await assert.rejects(adapter.readJournals([id]), (e) => e.kind === "journal read is partial")
  })
  test("a row stored after the count BEHIND the cursor is not seen: the read is the journal as counted (another keeper's current tick; C.1's read-back serves it)", async () => {
    // Only the current tick is ever written (a missed tick is never replayed), so a row a second keeper stores
    // during this read is the current tick: this keeper's own insert of it meets the unique key, and the stored
    // row is read back and used (insertTick test below). The read never returns MORE than it counted.
    const [a, b] = [basketIdOf(1), basketIdOf(2)]
    const { db, adapter } = world({ baskets: [makeBasket(1).basket, makeBasket(2).basket], pageSize: 3 })
    // Page 1 = (a,0) (a,1) (b,0): the cursor is in basket b when (a,2) is stored.
    db.tables.basket_ticks.push(tickRow(a, 0), tickRow(a, 1), tickRow(b, 0), tickRow(b, 1), tickRow(b, 2))
    let n = 0
    db.fail = (req) => {
      if (req.table === "basket_ticks" && ++n === 2) db.tables.basket_ticks.push(tickRow(a, 2))
      return null
    }
    const got = await adapter.readJournals([a, b])
    assert.deepEqual(got.get(a).map((r) => r.tick), [0, 1])
    assert.deepEqual(got.get(b).map((r) => r.tick), [0, 1, 2])
  })
  test("no count in the answer, a failed page, a row of another basket: each rejects", async () => {
    const id = basketIdOf(1)
    const { db, adapter } = world({ baskets: [makeBasket(1).basket] })
    db.tables.basket_ticks.push(tickRow(id, 0))
    db.fail = () => ({ status: 200, body: "[]" })
    await assert.rejects(adapter.readJournals([id]), (e) => e.kind === "journal read: no count")
    db.fail = () => ({ status: 502 })
    await assert.rejects(adapter.readJournals([id]), (e) => e.status === 502)
    db.fail = () => null
    await assert.rejects(adapter.readJournals(["not an id!"]), BasketDbError)
  })
})

describe("readLegRows: by order hash, whatever the status, this chain only", () => {
  test("every row carrying the hashes, completed legs included; chunks of 60 hashes", async () => {
    const baskets = Array.from({ length: 45 }, (_, i) => makeBasket(300 + i))
    const legs = baskets.flatMap((b) => b.legs)
    legs[0].status = "executed"
    legs[1].status = "cancelled"
    const other = makeBasket(400, { chainId: 42161 })
    const { db, adapter } = world({ legs: [...legs, ...other.legs] })
    const got = await adapter.readLegRows([...legs, ...other.legs].map((l) => l.order_hash))
    assert.deepEqual(got.map((r) => r.id).sort(), legs.map((l) => l.id).sort())
    assert.equal(db.requests.filter((r) => r.table === "orders").length, 3) // 138 hashes / 60
    assert.ok(db.requests.every((r) => r.params.get("select") === "*"), "select=*: basket_id comes with the row, never named")
    await assert.rejects(adapter.readLegRows(["0xNOTAHASH"]), BasketDbError)
  })
})

describe("insertTick: a plain INSERT returning the row as stored (details C.1)", () => {
  test("the body is the coordinator's row, every column of it and nothing else; the answer is the stored row", async () => {
    const { basket, row } = await coordinatorRow()
    const { db, adapter } = world({ baskets: [basket] })
    const stored = await adapter.insertTick(row)
    const post = db.requests.find((r) => r.method === "POST")
    assert.deepEqual(Object.keys(post.body).sort(), Object.keys(row).sort())
    assert.deepEqual(post.body, JSON.parse(JSON.stringify(row)))
    assert.match(post.prefer, /return=representation/)
    assert.doesNotMatch(post.prefer, /resolution=/, "never an upsert")
    assert.equal(stored.tick, row.tick)
    assert.deepEqual(stored.picks, row.picks)
  })
  test("a unique violation on (basket_id, tick) reads the stored row back and returns THAT one, not the one sent", async () => {
    const { basket, row } = await coordinatorRow()
    const { db, adapter } = world({ baskets: [basket] })
    const first = await adapter.insertTick(row)
    const other = { ...row, picks: [], idle_reason: "calendar", next_state: { ...row.next_state, cooldown: null } }
    const second = await adapter.insertTick(other)
    assert.deepEqual(second.picks, first.picks)
    assert.equal(db.tables.basket_ticks.length, 1)
    const readBack = db.requests.filter((r) => r.method === "GET" && r.table === "basket_ticks")
    assert.equal(readBack.length, 1)
    assert.equal(readBack[0].params.get("tick"), `eq.${row.tick}`)
  })
  test("any other non-2xx rejects: a foreign-key 409 (23503), a 500, a 201 with no row, a read-back that fails", async () => {
    const { basket, row } = await coordinatorRow()
    const { db, adapter } = world({ baskets: [] }) // no basket: the foreign key refuses
    await assert.rejects(adapter.insertTick(row), (e) => e.kind === "insertTick refused" && e.status === 409)
    db.tables.baskets.push(structuredClone(basket))
    db.fail = (req) => (req.method === "POST" ? { status: 500, body: '{"message":"https://x.test/SECRETKEY"}' } : null)
    await assert.rejects(adapter.insertTick(row), (e) => e.status === 500 && !e.message.includes("SECRETKEY"))
    db.fail = (req) => (req.method === "POST" ? { status: 201, body: "[]" } : null)
    await assert.rejects(adapter.insertTick(row), (e) => /did not return the stored row/.test(e.message))
    db.fail = () => null
    await adapter.insertTick(row)
    db.fail = (req) => (req.method === "GET" ? { status: 503 } : null)
    await assert.rejects(adapter.insertTick(row), (e) => e.status === 503)
  })
})

describe("setBasketStatus: only an active basket of this chain, true only if one row changed", () => {
  test("active → completed: true; already closed, another chain, a missing basket: false; a status the keeper never writes: rejects", async () => {
    const a = makeBasket(1).basket
    const b = makeBasket(2, { status: "cancelled" }).basket
    const c = makeBasket(3, { chainId: 42161 }).basket
    const { db, adapter } = world({ baskets: [a, b, c] })
    assert.equal(await adapter.setBasketStatus(a.id, "completed"), true)
    assert.equal(db.tables.baskets[0].status, "completed")
    assert.equal(await adapter.setBasketStatus(a.id, "expired"), false, "not active any more")
    assert.equal(await adapter.setBasketStatus(b.id, "expired"), false, "an API cancel is never overwritten")
    assert.equal(db.tables.baskets[1].status, "cancelled")
    assert.equal(await adapter.setBasketStatus(c.id, "expired"), false)
    assert.equal(await adapter.setBasketStatus(basketIdOf(77), "expired"), false)
    await assert.rejects(adapter.setBasketStatus(a.id, "cancelled"), BasketDbError)
    db.fail = () => ({ status: 500 })
    await assert.rejects(adapter.setBasketStatus(a.id, "expired"), (e) => e.status === 500)
  })
})

describe("publishBasketCapable", () => {
  test("writes basket_capable on this chain's row; no row is reported, never thrown", async () => {
    const { db, adapter } = world()
    assert.deepEqual(await adapter.publishBasketCapable(true, "2027-01-10T00:00:00.000Z"), { ok: false, rows: 0, reason: "no keeper_runtime_config row for this chain" })
    db.tables.keeper_runtime_config.push({ chain_id: 8453, no_price_fill_cap_usd: 250 })
    assert.deepEqual(await adapter.publishBasketCapable(true, "2027-01-10T00:00:00.000Z"), { ok: true, rows: 1, reason: "published" })
    assert.equal(db.tables.keeper_runtime_config[0].basket_capable, true)
    await adapter.publishBasketCapable(false, "2027-01-10T00:00:01.000Z")
    assert.equal(db.tables.keeper_runtime_config[0].basket_capable, false)
    db.fail = () => "throw"
    assert.equal((await adapter.publishBasketCapable(true, "x")).ok, false)
  })
})

describe("withTimeLimit (B.6): a call that does not answer in time rejects, and its request is aborted", () => {
  test("rejects with a TimeoutError at the limit; the signal it handed out is aborted", async () => {
    let seen = null
    const t = Date.now()
    await assert.rejects(
      withTimeLimit(30, (signal) => {
        seen = signal
        return new Promise(() => {})
      }),
      (e) => e.name === "TimeoutError",
    )
    assert.ok(Date.now() - t >= 25)
    assert.equal(seen.aborted, true)
  })
  test("a call that answers in time resolves with its value; a call that throws rejects with its own error", async () => {
    assert.equal(await withTimeLimit(1_000, async () => 7), 7)
    await assert.rejects(withTimeLimit(1_000, () => Promise.reject(new RangeError("x"))), RangeError)
  })
  test("the limits are the coordinator's (S-4)", () => {
    assert.deepEqual(CALL_TIME_LIMITS_MS, { readTicks: 10_000, insertTick: 10_000, setBasketStatus: 10_000, resolvePrice: 30_000 })
  })
})

describe("[158b §2] failureOf: a failure as a log line may name it (kind and HTTP status only)", () => {
  test("every kind", () => {
    const named = (name) => Object.assign(new Error("https://key.example/secret"), { name })
    assert.deepEqual(failureOf(new BasketDbError("missing-table", 404)), { kind: "missing-table", status: 404 })
    assert.deepEqual(failureOf(new BasketDbError("column-drift", 400)), { kind: "column-drift", status: 400 })
    assert.deepEqual(failureOf(new BasketDbError("baskets read failed", 503)), { kind: "http", status: 503 })
    assert.deepEqual(failureOf(new BasketDbError("journal read is partial")), { kind: "bad-answer", status: null })
    assert.deepEqual(failureOf(new BasketDbError("baskets read failed: not a list", 200)), { kind: "bad-answer", status: 200 })
    assert.deepEqual(failureOf(named("TimeoutError")), { kind: "timeout", status: null })
    assert.deepEqual(failureOf(named("AbortError")), { kind: "transport", status: null })
    assert.deepEqual(failureOf(new TypeError("fetch failed https://key.example/secret")), { kind: "transport", status: null })
    assert.deepEqual(failureOf(named("RangeError")), { kind: "error", status: null })
    assert.deepEqual(failureOf("not an error"), { kind: "error", status: null })
  })
  test("a read answering 42703 or PGRST204 rejects as column-drift, 503 as http, a time-out as timeout", async () => {
    for (const [code, kind] of [["42703", "column-drift"], ["PGRST204", "column-drift"], ["XX000", "http"]]) {
      const { db, adapter } = world()
      db.fail = (req) => (req.table === "baskets" ? { status: 400, body: JSON.stringify({ code, message: "x" }) } : null)
      await assert.rejects(adapter.readBaskets({ nowMs: NOW_MS }), (err) => failureOf(err).kind === kind && failureOf(err).status === 400)
    }
    const { db, adapter } = world({ pageSize: 500 })
    const short = createBasketDb({ supabaseFetch: fetchOf(db), chainId: 8453, readTimeoutMs: 20 })
    db.fail = (req) => (req.table === "baskets" ? 60_000 : null)
    await assert.rejects(short.readBaskets({ nowMs: NOW_MS }), (err) => failureOf(err).kind === "timeout")
    assert.ok(adapter)
  })
})
