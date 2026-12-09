// [goal 158 details B.3 to B.6, E] The basket step of one cycle (basket-wiring.js createBasketStep), with the REAL
// coordinator and the REAL adapter over the fixture's fake PostgREST. Rows in production's shapes (basket.fixture.mjs).
//   B.3 one read per cycle (baskets, journals, leg rows), in pages; a failed page ends the basket work of the cycle
//   B.4 in flight = executing, held for reconcile, held by the boot reconcile, this cycle's batch; never [] by default
//   B.5 the clock never steps back (a clock that did would decide a tick an earlier poll found missed)
//   B.6 every injected call under CALL_TIME_LIMITS_MS (the real limits, on mocked timers)
//   E   R2-1: a pick on a leg the order row says is complete is never executable
//
// Run: node --test contracts/order-engine/executor/basket-step.test.mjs

import { test, describe, mock } from "node:test"
import assert from "node:assert/strict"

import { FAKE_SUPABASE_URL, createFakeDb } from "./executor-cycle.fixture.mjs"
import { BASE, makeBasket, v3OrderHash } from "./basket.fixture.mjs"
import { createBasketDb } from "./basket-db.js"
import { CALL_TIME_LIMITS_MS } from "./basket-coordinator.js"
import { BASKET_READ_FAILING_CYCLES, WIRING_REASONS, createBasketClock, createBasketStep, createBasketTables } from "./basket-wiring.js"

const T = 86_400
const NOW = 1_800_000_000
const PRICES = { [BASE.WETH]: 3000, [BASE.CBBTC]: 90_000, [BASE.USDT]: 1.0002 }

/** n baskets in 'now' mode created 100 s ago: tick 0 is current and still to be decided. */
function setup({ n = 3, makeOpts = {}, tablesState = "present" } = {}) {
  const made = Array.from({ length: n }, (_, i) => makeBasket(i + 1, { firstBuy: "now", t0: NOW - 100, cadence: T, ...makeOpts }))
  const db = createFakeDb(made.flatMap((m) => m.legs), { baskets: "present" })
  db.tables.baskets.push(...made.map((m) => structuredClone(m.basket)))
  const clockRef = { ms: NOW * 1000 }
  const lines = []
  const tables = createBasketTables({ log: (l) => lines.push(l), nowMs: () => clockRef.ms, chainId: 8453 })
  tables.boot({ state: tablesState === "present" ? "present" : "error", reason: "test" })
  const adapter = createBasketDb({ supabaseFetch: (p, o) => db.handle(new URL(`${FAKE_SUPABASE_URL}/rest/v1/${p}`), o), chainId: 8453 })
  const clock = createBasketClock(() => clockRef.ms)
  const priceAsks = []
  const priceResolverFor = () => async (token, { stable }) => {
    priceAsks.push(token)
    return stable ? { price: PRICES[token], source: "chainlink-own-feed", bandAdd: 0.003 } : { price: PRICES[token], source: "quorum:chainlink+defillama" }
  }
  const step = createBasketStep({ db: adapter, tables, chainId: 8453, clock, log: (l) => lines.push(l), orderHashOf: (row) => v3OrderHash(row.order_data) })
  const run = (extra = {}) => step.run({ nowMs: clockRef.ms, executingIds: [], reconcileIds: [], bootHeldIds: new Set(), priceResolverFor, canDecide: true, ...extra })
  return { made, db, lines, tables, clockRef, step, run, priceAsks }
}
const posts = (db) => db.requests.filter((r) => r.method === "POST" && r.table === "basket_ticks")
const reasons = (out) => out.outcomes.map((o) => o.reason)

describe("B.3: one read per cycle, then the decisions", () => {
  test("3 baskets: one page of baskets, one journal read, one leg read, then one journal row per basket; picks of this cycle", async () => {
    const w = setup()
    const out = await w.run()
    const reads = w.db.requests.filter((r) => r.method === "GET").map((r) => r.table)
    assert.deepEqual(reads, ["baskets", "basket_ticks", "orders"])
    assert.equal(posts(w.db).length, 3)
    assert.equal(out.stats.decided, 3)
    assert.equal(out.stats.picks, out.picks.size)
    assert.ok(out.picks.size >= 3, "tick 0 of a 'now' basket buys")
    for (const [orderId, pick] of out.picks) {
      assert.equal(pick.orderId, orderId)
      assert.equal(pick.tick, 0)
      assert.equal(pick.cycle, out.cycle)
      assert.ok(w.made.some((m) => m.legs.some((l) => l.id === orderId)))
    }
    assert.equal(out.legHashes.size, 9)
  })
  test("the next cycle, same tick: no second decision; the picks come from the stored row", async () => {
    const w = setup()
    const first = await w.run()
    const second = await w.run()
    assert.equal(posts(w.db).length, 3, "a (basket, tick) is decided at most once")
    assert.deepEqual([...second.picks.keys()].sort(), [...first.picks.keys()].sort())
    assert.equal(second.stats.decided, 0)
  })
  // [goal 158b §2] CHANGED EXPECTATION: THE COUNT IS NAMED `basketReadErrors` (THE LINE'S `basket_read_errors`), AND THE
  // LOG NAMES THE FAILURE BY ITS KIND AND HTTP STATUS ONLY: `(http, HTTP 500)`, NOT `(baskets read failed (HTTP 500))`.
  // A FAILED READ NOW CARRIES THE LAST GOOD COUNT (`fresh` false).
  test("a failed basket page: nothing decided, basket_read_errors 1, the last good leg hashes stay; never read: null", async () => {
    const w = setup()
    w.db.fail = () => ({ status: 503 })
    const never = await w.run()
    assert.deepEqual([never.stats.basketReadErrors, never.picks.size, never.legHashes, never.stats.baskets, never.stats.fresh], [1, 0, null, 0, false])
    w.db.fail = () => null
    const good = await w.run()
    assert.deepEqual([good.stats.baskets, good.stats.fresh, good.stats.basketReadErrors], [3, true, 0])
    w.db.fail = (req) => (req.table === "baskets" ? { status: 500 } : null)
    const bad = await w.run()
    assert.deepEqual([bad.stats.basketReadErrors, bad.picks.size, bad.stats.baskets, bad.stats.fresh], [1, 0, 3, false])
    assert.deepEqual([...bad.legHashes].sort(), [...good.legHashes].sort())
    assert.ok(w.lines.some((l) => /basket read FAILED \(http, HTTP 500\) -- no basket decision this cycle; ordinary orders go on/.test(l)), w.lines.join("\n"))
  })
  test("a failed journal or leg read: nothing decided, basket_read_errors 1, the fresh leg hashes kept", async () => {
    for (const table of ["basket_ticks", "orders"]) {
      const w = setup()
      w.db.fail = (req) => (req.table === table ? { status: 502 } : null)
      const out = await w.run()
      assert.deepEqual([out.stats.basketReadErrors, out.picks.size, posts(w.db).length, out.legHashes.size, out.stats.fresh], [1, 0, 0, 9, true], table)
    }
  })
  test("a read that answers PGRST205: the tables are missing from then on; no leg hash, no decision", async () => {
    const w = setup()
    w.db.baskets = "missing"
    const out = await w.run()
    assert.equal(w.tables.state, "missing")
    assert.deepEqual([out.picks.size, out.legHashes.size, out.stats.basketReadErrors], [0, 0, 0])
    const again = await w.run()
    assert.equal(w.db.requests.filter((r) => r.table === "baskets").length, 1, "no basket read once missing")
    assert.equal(again.picks.size, 0)
  })
  test("tables not confirmed at boot (unknown): the cycle's read answers and they are present", async () => {
    const w = setup({ tablesState: "unknown" })
    assert.equal(w.tables.state, "unknown")
    const out = await w.run()
    assert.equal(w.tables.state, "present")
    assert.equal(out.stats.decided, 3)
  })
  test("no V3 executor: the baskets are read (legs known) but none is decided: blocked, no_v3_executor", async () => {
    const w = setup()
    const out = await w.run({ canDecide: false })
    assert.deepEqual([posts(w.db).length, out.picks.size, out.stats.blocked, out.legHashes.size], [0, 0, 3, 9])
    assert.deepEqual(reasons(out), [WIRING_REASONS.NO_V3_EXECUTOR, WIRING_REASONS.NO_V3_EXECUTOR, WIRING_REASONS.NO_V3_EXECUTOR])
  })
  test("a leg row whose order_hash is not the hash of its signed fields: the basket is refused before any decision", async () => {
    const w = setup({ n: 2 })
    w.db.tables.orders.find((o) => o.id === w.made[0].legs[1].id).order_data.amountIn = "1"
    const out = await w.run()
    assert.equal(out.outcomes[0].reason, WIRING_REASONS.LEG_HASH_MISMATCH)
    assert.equal(posts(w.db).length, 1, "only the other basket was decided")
    assert.ok(![...out.picks.values()].some((p) => p.basketId === w.made[0].basket.id))
  })
})

describe("B.4: in flight", () => {
  test("the boot reconcile has not read its rows (bootHeldIds null): every basket refused in_flight_unreadable, nothing written", async () => {
    const w = setup()
    const out = await w.run({ bootHeldIds: null })
    assert.deepEqual(reasons(out), ["in_flight_unreadable", "in_flight_unreadable", "in_flight_unreadable"])
    assert.deepEqual([posts(w.db).length, out.picks.size, out.stats.blocked], [0, 0, 3])
  })
  for (const [name, key] of [["executing", "executingIds"], ["held for reconcile", "reconcileIds"], ["held by the boot reconcile", "bootHeldIds"], ["in this cycle's batch", "batchIds"]]) {
    test(`a leg ${name}: no decision for that basket while it is in flight; the others go on`, async () => {
      const w = setup()
      const ids = [w.made[1].legs[0].id]
      const out = await w.run({ [key]: key === "bootHeldIds" ? new Set(ids) : ids })
      assert.equal(out.outcomes[1].reason, "in_flight")
      assert.equal(posts(w.db).length, 2)
    })
  }
})

describe("B.5: the clock never steps back", () => {
  test("createBasketClock: a wall clock that goes back gives the last reading again", () => {
    let ms = 5_000_000
    const clock = createBasketClock(() => ms)
    assert.equal(clock(), 5_000)
    ms = 1_000_000
    assert.equal(clock(), 5_000)
    ms = 6_000_999
    assert.equal(clock(), 6_000)
  })
  test("a tick found missed is never decided later because the wall clock stepped back across its deadline", async () => {
    const w = setup({ n: 1 })
    w.clockRef.ms = (NOW - 100 + T / 2 + 5) * 1000 // past tick 0's decision deadline
    const missed = await w.run()
    assert.equal(missed.outcomes[0].reason, "tick_missed")
    w.clockRef.ms = NOW * 1000 // the wall clock steps back before the deadline
    const later = await w.run()
    assert.equal(later.outcomes[0].reason, "tick_missed")
    assert.equal(posts(w.db).length, 0)
  })
})

describe("one basket row that does not parse", () => {
  test("is refused alone (basket_unreadable); the other baskets of the cycle are decided and picked", async () => {
    const w = setup({ n: 2 })
    w.db.tables.baskets[0].cadence_s = 3 // odd: the coordinator refuses it, and basketTimeline throws on it
    const out = await w.run()
    assert.deepEqual(out.outcomes.map((o) => [o.basketId, o.reason, o.failClosed]), [
      [w.made[0].basket.id, "basket_unreadable", true],
      [w.made[1].basket.id, null, false],
    ])
    assert.ok(out.picks.size >= 1)
    assert.ok([...out.picks.values()].every((p) => p.basketId === w.made[1].basket.id))
    assert.equal(out.stats.blocked, 1)
  })
})

describe("B.6: every injected call under its limit (the real CALL_TIME_LIMITS_MS, mocked timers)", () => {
  test("insertTick never answers: it rejects at 10 s (journal_write_failed); the other baskets wait for the next cycle; the cycle goes on", async () => {
    mock.timers.enable({ apis: ["setTimeout"] })
    try {
      const w = setup()
      w.db.fail = (req) => (req.method === "POST" ? 3_600_000 : null)
      let done = false
      const p = w.run().finally(() => (done = true))
      let elapsed = 0
      while (!done && elapsed < 120_000) {
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
        if (done) break
        mock.timers.tick(1_000)
        elapsed += 1_000
      }
      const out = await p
      assert.ok(elapsed <= CALL_TIME_LIMITS_MS.insertTick + 1_000, `the cycle waited ${elapsed} ms`)
      assert.deepEqual(reasons(out), ["journal_write_failed", WIRING_REASONS.DB_TROUBLE, WIRING_REASONS.DB_TROUBLE])
      assert.deepEqual([out.picks.size, out.stats.blocked], [0, 3])
      assert.ok(w.lines.some((l) => /a database call failed \(insertTick: TimeoutError\) -- 2 basket\(s\) wait for the next cycle/.test(l)))
    } finally {
      mock.timers.reset()
    }
  })
  test("a price that never answers: price_error at 30 s for that basket (prices are not the database: the loop goes on)", async () => {
    mock.timers.enable({ apis: ["setTimeout"] })
    try {
      const w = setup({ n: 2 })
      let calls = 0
      const hang = () => async () => (++calls <= 3 ? new Promise(() => {}) : { price: 3000, source: "quorum:chainlink+defillama", bandAdd: 0.003 })
      let done = false
      const p = w.run({ priceResolverFor: hang }).finally(() => (done = true))
      let elapsed = 0
      while (!done && elapsed < 120_000) {
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
        if (done) break
        mock.timers.tick(1_000)
        elapsed += 1_000
      }
      const out = await p
      assert.ok(elapsed <= CALL_TIME_LIMITS_MS.resolvePrice + 1_000, `the cycle waited ${elapsed} ms`)
      assert.equal(out.outcomes[0].reason, "price_error")
      assert.equal(out.outcomes.length, 2, "the second basket was still looked at")
    } finally {
      mock.timers.reset()
    }
  })
})

describe("E / R2-1: a pick on a complete leg is never executable", () => {
  test("a forged journal row picking leg 0, which its order row says is complete: no pick, pick_leg_complete, blocked", async () => {
    const w = setup({ n: 1, makeOpts: { cycles: 6, weights: [1, 4, 1] } })
    const { basket, legs } = w.made[0]
    const legRow = w.db.tables.orders.find((o) => o.id === legs[0].id)
    legRow.dca_executed = legRow.dca_total // leg 0 complete
    w.db.tables.basket_ticks.push({
      basket_id: basket.id,
      tick: 0,
      decided_at: new Date((NOW - 50) * 1000).toISOString(),
      leg0_price: 3000,
      leg0_price_source: "quorum:chainlink+defillama",
      leg1_price: 90_000,
      leg1_price_source: "quorum:chainlink+defillama",
      leg2_price: 1.0002,
      leg2_price_source: "chainlink-own-feed",
      band_add: 0.003,
      per_leg: [],
      picks: [{ leg: 0, kind: "select", slot: 1 }],
      next_state: { cooldown: 0, legs: [{ done: legRow.dca_total }, { done: 0 }, { done: 0 }] },
      idle_reason: null,
    })
    const out = await w.run()
    assert.equal(out.picks.size, 0)
    assert.deepEqual([out.outcomes[0].reason, out.stats.blocked], [WIRING_REASONS.PICK_LEG_COMPLETE, 1])
    assert.ok(w.lines.some((l) => /leg 0: the pick names a complete leg \(pick_leg_complete\) -- not executable/.test(l)))
  })
})

// [goal 158b §2, audit A118 S-1 / S-3] A failed basket read is never silent, and a column drift is its own state.
describe("158b §2: the run of failed reads, column drift, the probe while not present", () => {
  const drift = (table) => (req) => (req.table === table && req.method === "GET" ? { status: 400, body: '{"code":"42703","message":"column x does not exist"}' } : null)
  const events = (outs) => outs.flatMap((o) => o.events.filter((e) => e.kind === "basket-read-failing"))
  const runs = async (w, n) => {
    const outs = []
    for (let c = 0; c < n; c++) outs[outs.length] = await w.run()
    return outs
  }

  test(`${BASKET_READ_FAILING_CYCLES} cycles in a row with a failed read: ONE event, at the ${BASKET_READ_FAILING_CYCLES}th; none after in the same run`, async () => {
    const w = setup()
    w.db.fail = (req) => (req.table === "baskets" ? { status: 503 } : null)
    const outs = await runs(w, 3 * BASKET_READ_FAILING_CYCLES)
    assert.deepEqual(outs.map((o) => o.stats.failingCycles), outs.map((_o, i) => i + 1))
    assert.deepEqual(outs.map((o) => o.events.length), outs.map((_o, i) => (i === BASKET_READ_FAILING_CYCLES - 1 ? 1 : 0)))
    assert.deepEqual(events(outs), [{ kind: "basket-read-failing", cycles: BASKET_READ_FAILING_CYCLES, reason: "http, HTTP 503", drift: false }])
  })
  test("a good read ends the run (a log line, no event); the next run of 10 is one event again", async () => {
    const w = setup()
    w.db.fail = (req) => (req.table === "baskets" ? { status: 503 } : null)
    const first = await runs(w, BASKET_READ_FAILING_CYCLES - 1)
    w.db.fail = () => null
    const good = await w.run()
    assert.deepEqual([good.stats.failingCycles, good.events.filter((e) => e.kind === "basket-read-failing").length], [0, 0])
    assert.ok(w.lines.some((l) => l.includes(`baskets: the basket read answers again on chain 8453 after ${BASKET_READ_FAILING_CYCLES - 1} cycle(s) in a row that failed`)))
    w.db.fail = (req) => (req.table === "basket_ticks" ? "throw" : null)
    const second = await runs(w, BASKET_READ_FAILING_CYCLES)
    assert.deepEqual(events([...first, ...second]), [{ kind: "basket-read-failing", cycles: BASKET_READ_FAILING_CYCLES, reason: "transport, HTTP -", drift: false }])
  })
  test("a cycle's read answering 42703: the tables are `drift` at once, ONE event at once; the probe is asked until it answers", async () => {
    const w = setup()
    await w.run()
    w.db.fail = drift("baskets")
    const first = await w.run()
    assert.equal(w.tables.state, "drift")
    assert.deepEqual(events([first]), [{ kind: "basket-read-failing", cycles: 1, reason: "column-drift, HTTP 400", drift: true }])
    assert.equal(w.tables.refusesBasketRows(), true, "a leg never runs in drift")
    assert.ok(w.lines.some((l) => /baskets: COLUMN DRIFT on chain 8453 \(basket read: a column the keeper reads is not there \(HTTP 400\)\)/.test(l)), w.lines.join("\n"))
    const before = w.db.requests.length
    const outs = await runs(w, 5)
    assert.deepEqual(events(outs), [], "one event per run")
    // in drift each cycle asks the probe (the cycle's own column list), and nothing else
    assert.deepEqual([...new Set(w.db.requests.slice(before).map((r) => `${r.table} ${r.params.get("limit")}`))], ["baskets 1"])
    assert.ok(outs.every((o) => o.picks.size === 0 && o.stats.decided === 0 && o.stats.basketReadErrors === 1 && o.stats.fresh === false && o.stats.baskets === 3))
    // the column is back: the probe answers, the tables are present, the cycle reads
    w.db.fail = () => null
    const back = await w.run()
    assert.equal(w.tables.state, "present")
    assert.deepEqual([back.stats.failingCycles, back.stats.fresh, back.stats.basketReadErrors], [0, true, 0])
  })
  test("a drift on basket_ticks only is found by the probe even with no active basket (the journal's column list)", async () => {
    const w = setup({ n: 0, tablesState: "unknown" })
    w.db.fail = drift("basket_ticks")
    const out = await w.run()
    assert.equal(w.tables.state, "drift")
    assert.deepEqual(events([out]).map((e) => e.drift), [true])
  })
  test("unknown at boot: the probe is asked each cycle; a 503 counts as a failed read and the run alerts at 10", async () => {
    const w = setup({ tablesState: "unknown" })
    w.db.fail = (req) => (req.table === "baskets" ? { status: 503 } : null)
    const outs = await runs(w, BASKET_READ_FAILING_CYCLES)
    assert.equal(w.tables.state, "unknown")
    assert.deepEqual(outs.map((o) => [o.stats.baskets, o.stats.fresh, o.stats.basketReadErrors]), outs.map(() => [0, false, 1]))
    assert.deepEqual(events(outs).map((e) => e.cycles), [BASKET_READ_FAILING_CYCLES])
    assert.ok(w.lines.some((l) => l.includes("baskets: the tables' probe FAILED (http, HTTP 503) -- no basket decision this cycle; ordinary orders go on")))
  })
})
