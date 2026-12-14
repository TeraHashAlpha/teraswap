// [goal 162 D, audit A118c R3-1] A basket step that hits its 15 s deadline for 5 minutes, by the clock, without deciding
// any due basket: one `basket-step-slow` alert per run, and basket_capable is no longer refreshed (its stamp then ages
// out by the existing 5-minute rule). A cycle that decides a due basket, or has none due, ends the run.
//   1. the step (the real coordinator and adapter over the fixture's fake PostgREST, setTimeout faked)
//   2. basket-capability.js on the step's answer
//   3. the SHIPPED cycle, its timers faked: cycles 30 s and 75 s apart (the clock, never a count of cycles)
//
// The numbers are the details' own, as literals, so the file runs unchanged on origin/main (the failing-first proof).
//
// Run: node --test contracts/order-engine/executor/basket-step-slow.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { FAKE_SUPABASE_URL, createFakeDb } from "./executor-cycle.fixture.mjs"
import { BASE, makeBasket, v3OrderHash } from "./basket.fixture.mjs"
import { basketWorld, cycleOnFakeTimers, loadedAt } from "./basket-cycle.fixture.mjs"
import { createBasketDb } from "./basket-db.js"
import { createBasketCapability } from "./basket-capability.js"
import * as wiring from "./basket-wiring.js"

const { createBasketClock, createBasketStep, createBasketTables } = wiring
const SLOW_MS = 300_000 // details D: 5 minutes
const DEADLINE_MS = 15_000
const T = 86_400
const NOW = 1_800_000_000
const PRICES = { [BASE.WETH]: 3000, [BASE.CBBTC]: 90_000, [BASE.USDT]: 1.0002 }
const TABLES = new Set(["baskets", "basket_ticks"])

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

test("the constant is the details' number: 5 minutes", () => {
  assert.equal(wiring.BASKET_STEP_SLOW_MS, SLOW_MS)
})

/** The step alone, n baskets in `now` mode created 100 s ago (tick 0 current, its decision window open for T / 2). */
function setup({ n = 3 } = {}) {
  const made = Array.from({ length: n }, (_, i) => makeBasket(i + 1, { firstBuy: "now", t0: NOW - 100, cadence: T }))
  const db = createFakeDb(made.flatMap((m) => m.legs), { baskets: "present" })
  db.tables.baskets.push(...made.map((m) => structuredClone(m.basket)))
  const at = { ms: NOW * 1000 }
  const lines = []
  const tables = createBasketTables({ log: (l) => lines.push(l), nowMs: () => at.ms, chainId: 8453 })
  tables.boot({ state: "present", reason: "test" })
  const adapter = createBasketDb({ supabaseFetch: (p, o) => db.handle(new URL(`${FAKE_SUPABASE_URL}/rest/v1/${p}`), o), chainId: 8453 })
  const step = createBasketStep({ db: adapter, tables, chainId: 8453, clock: createBasketClock(() => at.ms), log: (l) => lines.push(l), orderHashOf: (row) => v3OrderHash(row.order_data) })
  const price = () => async (token, { stable }) => (stable ? { price: PRICES[token], source: "chainlink-own-feed", bandAdd: 0.003 } : { price: PRICES[token], source: "quorum:chainlink+defillama" })
  /** One cycle at `ms` after NOW, on faked timers. */
  async function cycleAt(ms, { priceResolverFor = price } = {}) {
    at.ms = NOW * 1000 + ms
    let done = false
    const p = step.run({ nowMs: at.ms, executingIds: [], reconcileIds: [], bootHeldIds: new Set(), priceResolverFor, canDecide: true }).finally(() => {
      done = true
    })
    for (let waited = 0; !done && waited < 120_000; waited += 100) {
      for (let i = 0; i < 30 && !done; i++) await new Promise((r) => setImmediate(r))
      if (!done) mock.timers.tick(100)
    }
    return p
  }
  const slow = (out) => out.events.filter((e) => e.kind === "basket-step-slow")
  return { made, db, step, tables, lines, at, cycleAt, slow }
}
/** Basket reads answering after 8 s each: the journal is never read before the deadline (A118c's measurement). */
const slowReads = (req) => (req.method === "GET" && TABLES.has(req.table) ? 8_000 : null)
/** Every journal insert takes longer than the step: the reads are fast, each cycle hits the deadline on its first decision. */
const hangingPrice = () => async () => new Promise(() => {})

describe("[162 D] the run of slow steps, by the clock", () => {
  for (const [everyMs, hits] of [[30_000, 11], [10_000, 31], [60_000, 6], [75_000, 5], [299_999, 3]]) {
    test(`cycles ${everyMs} ms apart, each at its deadline with nothing decided: one event, in the first cycle at least 5 minutes after the first (cycle ${hits}), and no other`, async () => {
      const w = setup()
      w.db.fail = slowReads
      const events = []
      for (let k = 0; k < hits + 6; k++) {
        const out = await w.cycleAt(k * everyMs)
        assert.deepEqual([out.stats.deadline, out.stats.decided], [1, 0])
        for (const e of w.slow(out)) events.push([k + 1, e])
        assert.equal(w.step.stepSlow, k + 1 >= hits, `cycle ${k + 1}`)
      }
      assert.deepEqual(events, [[hits, { kind: "basket-step-slow", forMs: (hits - 1) * everyMs }]])
    })
  }

  test("4:59.999 after the first hit: not yet; one millisecond more: the event", async () => {
    const w = setup()
    w.db.fail = slowReads
    await w.cycleAt(0)
    assert.deepEqual(w.slow(await w.cycleAt(SLOW_MS - 1)), [])
    assert.equal(w.slow(await w.cycleAt(SLOW_MS)).length, 1)
  })

  test("the journal read and a price that never answers: the same (the due basket is known, not assumed)", async () => {
    const w = setup({ n: 1 })
    for (let k = 0; k < 5; k++) assert.deepEqual(w.slow(await w.cycleAt(k * 60_000, { priceResolverFor: hangingPrice })), [])
    const out = await w.cycleAt(SLOW_MS, { priceResolverFor: hangingPrice })
    assert.deepEqual([out.stats.deadline, w.slow(out).length], [1, 1])
  })

  test("no basket read answered before the deadline: what is due is not known, and it counts", async () => {
    const w = setup()
    for (let k = 0; k <= 5; k++) {
      w.tables.boot({ state: "error", reason: "test" }) // the probe is asked first: 8 s + 8 s
      w.db.fail = slowReads
      const out = await w.cycleAt(k * 60_000)
      assert.deepEqual([out.stats.deadline, out.stats.fresh], [1, false])
      assert.equal(w.slow(out).length, k === 5 ? 1 : 0, `cycle ${k + 1}`)
    }
  })
})

describe("[162 D] what ends the run, and what does not", () => {
  test("a cycle that decides a due basket ends it, its own deadline hit or not: 5 minutes are counted again from the next hit", async () => {
    const w = setup({ n: 4 })
    w.db.fail = slowReads
    for (const ms of [0, 120_000, 240_000]) await w.cycleAt(ms)
    // inserts of 9 s: one basket decided, the next one cut by the deadline
    w.db.fail = (req) => (req.method === "POST" && req.table === "basket_ticks" ? 9_000 : null)
    const partial = await w.cycleAt(270_000)
    assert.deepEqual([partial.stats.deadline, partial.stats.decided], [1, 1])
    w.db.fail = slowReads
    for (const ms of [300_000, 420_000, 540_000, 599_999]) assert.deepEqual(w.slow(await w.cycleAt(ms)), [], `${ms}`)
    assert.equal(w.slow(await w.cycleAt(600_000)).length, 1)
  })

  test("a cycle with no basket due ends it: every basket's tick decided, read in time", async () => {
    const w = setup()
    await w.cycleAt(0) // decides the three
    w.db.fail = slowReads // the journal is not read: what is due is not known, the hits count
    for (const ms of [60_000, 180_000, 300_000]) await w.cycleAt(ms)
    w.db.fail = () => null
    const quiet = await w.cycleAt(330_000)
    assert.deepEqual([quiet.stats.deadline, quiet.stats.decided], [undefined, 0])
    w.db.fail = slowReads
    for (const ms of [345_000, 500_000, 644_999]) assert.deepEqual(w.slow(await w.cycleAt(ms)), [], `${ms}`)
    assert.equal(w.slow(await w.cycleAt(645_000)).length, 1)
  })

  test("no tick can be decided (the second half of the tick): a deadline hit is not a slow step, and it ends a run", async () => {
    const w = setup()
    w.db.fail = slowReads
    const window = (T / 2 - 100) * 1000 // tick 0's decision deadline, in ms after NOW
    for (const ms of [window - 290_000, window - 100_000]) await w.cycleAt(ms)
    for (const ms of [0, 300_000, 600_000, 900_000]) {
      const out = await w.cycleAt(window + ms)
      assert.deepEqual([out.stats.deadline, w.slow(out).length, w.step.stepSlow], [1, 0, false])
    }
  })

  test("a due basket not decided for another reason (a price error), inside the deadline: the run neither ends nor grows", async () => {
    const w = setup({ n: 1 })
    const noPrice = () => async () => {
      throw new Error("no price")
    }
    w.db.fail = slowReads
    for (const ms of [0, 120_000, 240_000]) await w.cycleAt(ms)
    w.db.fail = () => null
    for (const ms of [300_000, 360_000]) {
      const out = await w.cycleAt(ms, { priceResolverFor: noPrice })
      assert.deepEqual([out.stats.deadline, out.outcomes[0].reason, w.slow(out).length], [undefined, "price_error", 0])
    }
    w.db.fail = slowReads
    assert.equal(w.slow(await w.cycleAt(390_000)).length, 1)
  })

  test("a failed basket read: the same, the run stands as it was (basket-read-failing has its own clock)", async () => {
    const w = setup()
    w.db.fail = slowReads
    for (const ms of [0, 240_000]) await w.cycleAt(ms)
    w.db.fail = (req) => (TABLES.has(req.table) ? { status: 503 } : null)
    assert.deepEqual(w.slow(await w.cycleAt(310_000)), [])
    w.db.fail = slowReads
    assert.equal(w.slow(await w.cycleAt(330_000)).length, 1)
  })

  test("a basket refused for its own rows is not due (no speed decides it): once the database answers again it does not keep the step slow", async () => {
    const w = setup({ n: 2 })
    await w.cycleAt(0) // both decided
    const bad = w.made[1]
    w.db.tables.basket_ticks.splice(w.db.tables.basket_ticks.findIndex((r) => r.basket_id === bad.basket.id), 1)
    w.db.tables.orders.find((o) => o.id === bad.legs[0].id).order_data.amountIn = "1" // its stored hash is not its fields' hash
    w.db.fail = slowReads
    for (const ms of [60_000, 200_000, 360_000]) await w.cycleAt(ms)
    assert.equal(w.step.stepSlow, true)
    w.db.fail = () => null
    const out = await w.cycleAt(390_000)
    assert.deepEqual(out.outcomes.map((o) => o.reason === "leg_hash_mismatch"), [false, true])
    assert.equal(w.step.stepSlow, false)
  })

  test("the end of a slow run is one line; a new run alerts again", async () => {
    const w = setup()
    w.db.fail = slowReads
    for (const ms of [0, 300_000, 330_000]) await w.cycleAt(ms)
    w.db.fail = () => null
    await w.cycleAt(360_000)
    const said = w.lines.filter((l) => l.includes("the basket step is no longer slow"))
    assert.deepEqual(said, ["  baskets: the basket step is no longer slow on chain 8453 (it had hit its 15 s deadline for 5 minute(s) with no due basket decided)"])
    await w.cycleAt(390_000)
    assert.equal(w.lines.filter((l) => l.includes("no longer slow")).length, 1)
    w.db.fail = slowReads
    await w.cycleAt(400_000)
    assert.equal(w.slow(await w.cycleAt(700_000)).length, 1)
  })
})

describe("[162 D] basket_capable while the step is slow", () => {
  function rig(evidence) {
    const at = { ms: Date.parse("2027-01-01T00:00:00.000Z") }
    const sent = []
    const db = { publishBasketCapable: async (capable) => (sent.push(capable), { ok: true, rows: 1, reason: "published" }) }
    const cap = createBasketCapability({ db, tables: { state: "present" }, reads: () => evidence(at.ms), chainId: 8453, log: () => {}, nowMs: () => at.ms })
    const up = async (ms) => {
      at.ms += ms
      const said = cap.update()
      await cap.settled()
      return said
    }
    return { cap, sent, up }
  }

  test("good reads, a slow step: `true` is not refreshed; no `false` is written (the stamp ages out); refreshed again once it is over", async () => {
    let stepSlow = false
    const r = rig((ms) => ({ lastRead: { at: ms, ok: true }, failingSince: null, stepSlow }))
    await r.cap.boot([])
    assert.equal(await r.up(60_000), true)
    stepSlow = true
    for (let k = 0; k < 10; k++) assert.equal(await r.up(60_000), false, `minute ${k + 1}`)
    assert.deepEqual(r.sent, [true, true])
    stepSlow = false
    assert.equal(await r.up(1_000), true)
    assert.deepEqual(r.sent, [true, true, true])
  })

  test("the reads fail for 5 minutes while the step is slow: `false` is written as before", async () => {
    const failing = { since: null }
    const r = rig((ms) => ({ lastRead: { at: ms, ok: failing.since === null }, failingSince: failing.since, stepSlow: true }))
    await r.cap.boot([])
    failing.since = Date.parse("2027-01-01T00:00:00.000Z")
    assert.equal(await r.up(SLOW_MS), true)
    assert.deepEqual(r.sent, [true, false])
  })
})

describe("[162 D] through the shipped cycle, its timers faked", () => {
  const ALERT = "Ops issue: basket-step-slow"

  async function slowWorld(count) {
    const { loaded, nowSec } = await loadedAt()
    const made = Array.from({ length: count }, (_, i) => makeBasket(i + 1, { firstBuy: "now", t0: nowSec - 100, cadence: T }))
    const world = await basketWorld({ loaded, baskets: made, boot: false })
    world.db.tables.keeper_runtime_config.push({ chain_id: 8453, updated_at: null })
    await world.run((mod) => mod.bootBaskets())
    const stamps = () => world.db.requests.filter((r) => r.method === "PATCH" && r.table === "keeper_runtime_config" && r.body && "basket_capable" in r.body).map((r) => [r.body.basket_capable, Date.parse(r.body.basket_capable_at)])
    return { world, stamps, t0: world.clock.now }
  }

  for (const everyMs of [30_000, 75_000]) {
    test(`20 baskets, basket reads answering after 8 s each, cycles ${everyMs / 1000} s apart: one alert, at 5 minutes; no refresh from then on, so the stamp ages out 5 minutes later; the first decision restores it`, async () => {
      const { world, stamps, t0 } = await slowWorld(20)
      world.db.fail = slowReads
      const alertAt = []
      const ageAt = []
      for (let at = 0; at <= 12 * 60_000; at += everyMs) {
        world.clock.now = t0 + at
        const before = world.telegram.length
        await cycleOnFakeTimers(world, { advanceMs: 0 })
        assert.match(world.lastLine("scan "), / decided=0 .* basket_deadline=1$/, `${at}`)
        for (const text of world.telegram.slice(before).filter((m) => m.includes(ALERT))) alertAt.push([at, text])
        ageAt.push([at, t0 + at - Math.max(...stamps().map(([, ms]) => ms))])
      }
      const first = Math.ceil(SLOW_MS / everyMs) * everyMs
      assert.deepEqual(alertAt.map(([at]) => at), [first])
      assert.ok(
        alertAt[0][1].includes(
          `Detail: The Split DCA basket step on chain 8453 has hit its 15 s deadline for ${Math.floor(first / 60_000)} minute(s) with no due basket decided. basket_capable is not refreshed until a due basket is decided (or none is due): it expires by itself. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11.`,
        ),
        alertAt[0][1],
      )
      // the cycle in which the step becomes slow refreshes at its START, before its step: that stamp is the last one
      assert.deepEqual([stamps().every(([capable]) => capable === true), Math.max(...stamps().map(([, ms]) => ms)) - t0], [true, first], "the last refresh")
      assert.ok(stamps().some(([, ms]) => ms > t0), "the control: it was refreshed before")
      // readers take `true` only with a stamp under 5 minutes old: the age passes that right after 5 minutes more
      assert.deepEqual(ageAt.find(([, age]) => age > 300_000), [first + 300_000 + everyMs, 300_000 + everyMs], "the cycle that first sees the stamp aged out")
      // the database answers again: decided, and `true` in that cycle
      world.db.fail = () => null
      const sent = stamps().length
      await cycleOnFakeTimers(world)
      assert.match(world.lastLine("scan "), / decided=20 /)
      assert.deepEqual(stamps().slice(sent).map(([capable]) => capable), [true])
      assert.equal(world.telegram.filter((m) => m.includes(ALERT)).length, 1)
    })
  }

  test("the control: 60 baskets, inserts of 6 s, every cycle at its deadline but two baskets decided in each: no alert over 10 minutes, the refresh goes on", async () => {
    const { world, stamps, t0 } = await slowWorld(60)
    world.db.fail = (req) => (req.method === "POST" && req.table === "basket_ticks" ? 6_000 : null)
    for (let at = 0; at <= 10 * 60_000; at += 30_000) {
      world.clock.now = t0 + at
      await cycleOnFakeTimers(world, { advanceMs: 0 })
      assert.match(world.lastLine("scan "), / decided=2 .* basket_deadline=1$/, `${at}`)
    }
    assert.deepEqual(world.telegram.filter((m) => m.includes(ALERT)), [])
    assert.ok(Math.max(...stamps().map(([, ms]) => ms)) - t0 >= 9 * 60_000)
  })
})

// [goal 162 round 2, audit A121 S-1 and S-5] Every test above builds its baskets in `now` mode; a basket's default, and
// makeBasket's, is `reference`. Before its first tick such a basket is due only through isDue's reference branch
// (basket-wiring.js:330); at its ticks through the branch `now` uses. A cycle that ends inside the deadline with its due
// baskets refused for a reason in STILL_DUE (basket-wiring.js:179-185) leaves the run of slow steps as it is: without
// that, an outage that mixes slow reads with refused writes never alerts. Each test runs the shipped cycle, its timers
// faked, and holds the limits the `now` test above holds for its cadence: the alert in the first cycle at least 5 minutes
// after the first hit and no other, the last refresh of basket_capable in that cycle, its stamp past 5 minutes old one
// cycle after 5 minutes more, and `true` again in the cycle that decides.
// Run alone: node --test --test-name-pattern="A121" contracts/order-engine/executor/basket-step-slow.test.mjs
describe("[162 D, A121] the default `reference` mode, and outages that mix slow reads with refused writes, through the shipped cycle", () => {
  const ALERT = "Ops issue: basket-step-slow"
  const COUNT = 20
  const RUN_MS = 12 * 60_000
  // The pattern of a mixed outage, one letter per cycle: S = basket reads of 8 s (the step at its deadline), R = the other
  // fault (inside the deadline). The cycle 5 minutes in is an S (only a cycle at its deadline can alert), and no stretch
  // of S cycles without an R spans 5 minutes: a run that any R reset could never reach the alert.
  const MIXED = { 30_000: "SRSRRSRRSRSRRSRRSRSRRSRRS", 75_000: "SRRSSRRSRS" }
  /** PostgREST's answer when it has no database connection to give a request. */
  const NO_CONNECTION = { status: 503, body: '{"code":"PGRST001","details":null,"hint":null,"message":"Database client error. Retrying the connection."}' }

  const insideDeadline = (scan, blocked, msg) => {
    assert.match(scan, new RegExp(` decided=0 picks=0 blocked=${blocked} `), msg)
    assert.doesNotMatch(scan, /basket_deadline/, msg)
  }
  // What the database does in one cycle (`fail`), and what that cycle must then show (`check`).
  const SLOW = {
    name: "basket reads of 8 s",
    fail: slowReads,
    check: ({ scan }, msg) => assert.match(scan, / decided=0 .* basket_deadline=1$/, msg),
  }
  /** T3: the reads answer at once; PostgREST refuses every journal insert. Each due basket: journal_write_failed. */
  const REFUSED_INSERTS = {
    name: "every journal insert refused",
    fail: (req) => (req.method === "POST" && req.table === "basket_ticks" ? NO_CONNECTION : null),
    check: ({ scan, logs, requests }, msg) => {
      insideDeadline(scan, COUNT, msg)
      assert.equal(requests.filter((r) => r.method === "POST" && r.table === "basket_ticks").length, COUNT, `${msg}: every due basket asked to store its row`)
      assert.equal(logs.filter((l) => l.includes(" BLOCKED journal_write_failed ")).length, COUNT, msg)
    },
  }
  /** T4: the reads answer at once; the coordinator cannot read a journal row of every basket. Each: journal_unreadable. */
  const UNREADABLE_ROWS = {
    name: "every basket's journal unreadable",
    fail: () => null,
    check: ({ scan, logs }, msg) => {
      insideDeadline(scan, COUNT, msg)
      assert.equal(logs.filter((l) => l.includes(" BLOCKED journal_unreadable (journal row: tick 0: next_state.legs[0].done)")).length, COUNT, msg)
    },
  }
  /**
   * S-5 :181: the reads answer at once; every write to the basket tables takes 12 s (its limit is 10 s). The first basket
   * of the read (the oldest: created_at ascending) has every leg complete, so its call is the status write: it times out
   * (status_write_failed, not a reason that leaves a basket due), and every due basket after it waits (db_trouble).
   */
  const WRITES_TIME_OUT = {
    name: "every write to the basket tables times out",
    fail: (req) => ((req.method === "POST" && req.table === "basket_ticks") || (req.method === "PATCH" && req.table === "baskets") ? 12_000 : null),
    check: ({ scan, logs, requests }, msg) => {
      insideDeadline(scan, COUNT + 1, msg)
      assert.deepEqual(requests.filter((r) => r.method !== "GET" && (r.table === "baskets" || r.table === "basket_ticks")).map((r) => `${r.method} ${r.table} ${JSON.stringify(r.body)}`), ['PATCH baskets {"status":"completed"}'], msg)
      assert.equal(logs.filter((l) => l.includes(" BLOCKED status_write_failed ")).length, 1, msg)
      assert.equal(logs.filter((l) => l.includes(`a database call failed (setBasketStatus: TimeoutError) -- ${COUNT} basket(s) wait for the next cycle`)).length, 1, msg)
    },
  }

  /** COUNT baskets in the default mode, t0 `ageS` seconds before the fixture's clock, with `extraAt(nowSec)` ones; booted. */
  async function referenceWorld(ageS, extraAt = () => []) {
    const { loaded, nowSec } = await loadedAt()
    const made = Array.from({ length: COUNT }, (_, i) => makeBasket(i + 1, { t0: nowSec - ageS, cadence: T }))
    assert.deepEqual([...new Set(made.map((m) => m.basket.first_buy))], ["reference"], "the default mode")
    const extra = extraAt(nowSec)
    const world = await basketWorld({ loaded, baskets: [...made, ...extra], boot: false })
    world.db.tables.keeper_runtime_config.push({ chain_id: 8453, updated_at: null })
    await world.run((mod) => mod.bootBaskets())
    const stamps = () => world.db.requests.filter((r) => r.method === "PATCH" && r.table === "keeper_runtime_config" && r.body && "basket_capable" in r.body).map((r) => [r.body.basket_capable, Date.parse(r.body.basket_capable_at)])
    /** The journal rows of the COUNT baskets for `tick`. */
    const rowsAt = (tick) => world.db.tables.basket_ticks.filter((r) => r.tick === tick && made.some((m) => m.basket.id === r.basket_id)).length
    return { world, loaded, made, extra, stamps, rowsAt, t0: nowSec - ageS, startMs: world.clock.now }
  }

  /**
   * The same baskets at an ordinary tick, with the reference rows the keeper itself stored: a cycle 100 s after t0 (inside
   * the reference window) stores them; the clock then moves to one cycle before the run, still before tick 0 (t0 + T),
   * for a cycle with nothing due (before the first tick, its reference stored): the run's first refresh then has a read
   * under 2 minutes old behind it, as on a keeper that ran through the day. That cycle is a whole refresh period (60 s,
   * CAPABILITY_REFRESH_MS) before the run, at least, as the boot's write is in the `now` test: the refreshes (at most one
   * per 60 s) then fall on the same cycles. The run starts 10 s into tick 0.
   */
  async function referenceAtTickZero(everyMs) {
    const w = await referenceWorld(100)
    await cycleOnFakeTimers(w.world)
    assert.match(w.world.lastLine("scan "), new RegExp(` decided=${COUNT} `), "the reference rows stored")
    assert.deepEqual([w.rowsAt(-1), w.rowsAt(0)], [COUNT, 0])
    const tick0 = (w.t0 + T) * 1000
    const startMs = tick0 + 10_000
    w.world.clock.now = startMs - Math.max(everyMs, 60_000)
    assert.ok(w.world.clock.now < tick0, "before the first tick")
    await cycleOnFakeTimers(w.world, { advanceMs: 0 })
    assert.match(w.world.lastLine("scan "), / decided=0 /, "nothing due before the first tick, the reference stored")
    assert.doesNotMatch(w.world.lastLine("scan "), /basket_deadline/)
    return { ...w, startMs }
  }

  /**
   * Cycles `everyMs` apart for 12 minutes from `w.startMs`, cycle k with the database of `pattern[k]` (S: SLOW, R:
   * `other`), each cycle checked; then the limits of the `now` test above; then (after `beforeRecovery`) a cycle with the
   * database answering: every due basket decided, `true` written in that cycle, still one alert.
   */
  async function slowRun(w, { everyMs, pattern, other = null, beforeRecovery = () => {} }) {
    const { world, loaded, stamps, startMs } = w
    const cycles = Math.floor(RUN_MS / everyMs) + 1
    assert.equal(pattern.length, cycles, "one letter per cycle")
    const alertAt = []
    const ageAt = []
    for (let k = 0; k < cycles; k++) {
      const at = k * everyMs
      const fault = pattern[k] === "S" ? SLOW : other
      world.clock.now = startMs + at
      world.db.fail = fault.fail
      const [told, said, asked] = [world.telegram.length, loaded.logs.length, world.db.requests.length]
      await cycleOnFakeTimers(world, { advanceMs: 0 })
      fault.check({ scan: world.lastLine("scan "), logs: loaded.logs.slice(said), requests: world.db.requests.slice(asked) }, `${fault.name}, ${at} ms`)
      for (const text of world.telegram.slice(told).filter((m) => m.includes(ALERT))) alertAt.push([at, text])
      ageAt.push([at, startMs + at - Math.max(...stamps().map(([, ms]) => ms))])
    }
    const first = Math.ceil(SLOW_MS / everyMs) * everyMs
    assert.equal(pattern[first / everyMs], "S", "the cycle 5 minutes in reads slowly")
    assert.deepEqual(alertAt.map(([at]) => at), [first])
    assert.ok(
      alertAt[0][1].includes(
        `Detail: The Split DCA basket step on chain 8453 has hit its 15 s deadline for ${Math.floor(first / 60_000)} minute(s) with no due basket decided. basket_capable is not refreshed until a due basket is decided (or none is due): it expires by itself. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11.`,
      ),
      alertAt[0][1],
    )
    assert.deepEqual([stamps().every(([capable]) => capable === true), Math.max(...stamps().map(([, ms]) => ms)) - startMs], [true, first], "the last refresh")
    assert.ok(stamps().some(([, ms]) => ms > startMs), "the control: it was refreshed during the run")
    assert.deepEqual(ageAt.find(([, age]) => age > 300_000), [first + 300_000 + everyMs, 300_000 + everyMs], "the cycle that first sees the stamp aged out")
    beforeRecovery()
    world.db.fail = () => null
    const sent = stamps().length
    await cycleOnFakeTimers(world)
    assert.match(world.lastLine("scan "), new RegExp(` decided=${COUNT} `))
    assert.deepEqual(stamps().slice(sent).map(([capable]) => capable), [true])
    assert.equal(world.telegram.filter((m) => m.includes(ALERT)).length, 1)
  }

  for (const everyMs of [30_000, 75_000]) {
    test(`A121 T1: ${COUNT} baskets in the default mode first seen 100 s after t0 (before the reference deadline t0 + T / 2), basket reads of 8 s, cycles ${everyMs / 1000} s apart: the limits of the \`now\` test; the first decision stores the reference rows`, async () => {
      const w = await referenceWorld(100)
      assert.ok(w.startMs + RUN_MS < (w.t0 + T / 2) * 1000, "every cycle is before the reference deadline")
      await slowRun(w, { everyMs, pattern: "S".repeat(Math.floor(RUN_MS / everyMs) + 1) })
      assert.deepEqual([w.rowsAt(-1), w.rowsAt(0)], [COUNT, 0])
    })

    test(`A121 T2: ${COUNT} baskets in the default mode at an ordinary tick (tick 0, the reference rows stored), basket reads of 8 s, cycles ${everyMs / 1000} s apart: the limits of the \`now\` test; the first decision stores tick 0`, async () => {
      const w = await referenceAtTickZero(everyMs)
      await slowRun(w, { everyMs, pattern: "S".repeat(Math.floor(RUN_MS / everyMs) + 1) })
      assert.deepEqual([w.rowsAt(-1), w.rowsAt(0)], [COUNT, COUNT])
    })

    test(`A121 T3: the same baskets at tick 0, cycles ${everyMs / 1000} s apart, basket reads of 8 s in some and every journal insert refused (503) in others, mixed: the refusals do not reset the run; the limits of the \`now\` test`, async () => {
      const w = await referenceAtTickZero(everyMs)
      await slowRun(w, { everyMs, pattern: MIXED[everyMs], other: REFUSED_INSERTS })
      assert.deepEqual([w.rowsAt(-1), w.rowsAt(0)], [COUNT, COUNT])
    })
  }

  // T4. Through the wiring, journal_unreadable comes only from a stored row the coordinator refuses: readTicks answers from
  // the cycle's own journal read (basket-wiring.js:563), and a failed journal read ends the step before any decision
  // (:495-498). The realistic source of such rows: a keeper version that writes another shape, then a rollback. The rows
  // here are admitted by basket_ticks' constraints (a tick row: per_leg, picks and next_state present, next_state an
  // object); this version refuses them (next_state.legs[i].done).
  test(`A121 T4: the same baskets at tick 1, each tick 0 row written in a shape this version cannot read (a rollback), cycles 30 s apart, basket reads of 8 s in some and the journal read at once in others (journal_unreadable), mixed: the refusals do not reset the run; the limits of the \`now\` test`, async () => {
    const everyMs = 30_000
    const w = await referenceAtTickZero(everyMs)
    w.world.clock.now = w.startMs
    await cycleOnFakeTimers(w.world, { advanceMs: 0 })
    assert.match(w.world.lastLine("scan "), new RegExp(` decided=${COUNT} `), "tick 0 decided")
    const rows = w.world.db.tables.basket_ticks.filter((r) => r.tick === 0)
    assert.equal(rows.length, COUNT)
    const readable = rows.map((r) => structuredClone(r.next_state))
    // the other version calls a leg's fill count `executed`
    for (const r of rows) r.next_state = { ...r.next_state, legs: r.next_state.legs.map(({ done, ...leg }) => ({ ...leg, executed: done })) }
    // one cycle before tick 1 (tick 0's decision window closed: nothing due), a refresh period before the run
    const startMs = (w.t0 + 2 * T) * 1000 + 10_000
    w.world.clock.now = startMs - 60_000
    await cycleOnFakeTimers(w.world, { advanceMs: 0 })
    assert.match(w.world.lastLine("scan "), new RegExp(` decided=0 picks=0 blocked=${COUNT} `), "before tick 1: every basket refused (journal_unreadable), none due")
    assert.doesNotMatch(w.world.lastLine("scan "), /basket_deadline/)
    await slowRun({ ...w, startMs }, {
      everyMs,
      pattern: MIXED[everyMs],
      other: UNREADABLE_ROWS,
      beforeRecovery: () => rows.forEach((r, i) => (r.next_state = readable[i])), // the version that reads them is back
    })
    assert.equal(w.rowsAt(1), COUNT)
  })

  test(`A121 S-5 :181: the oldest basket complete (its status write first in the cycle), ${COUNT} new ones in the default mode, cycles 30 s apart, basket reads of 8 s in some and every write to the basket tables timing out in others, mixed: the cycles whose due baskets all wait on db_trouble do not reset the run; the limits of the \`now\` test`, async () => {
    // a week old; its last chunk filled an hour ago and recorded; the basket row is still `active` (the keeper writes that)
    const w = await referenceWorld(100, (nowSec) => {
      const old = makeBasket(COUNT + 1, { t0: nowSec - 7 * T, cadence: T })
      const lastExec = new Date((nowSec - 3_600) * 1000).toISOString().slice(0, 19) + "+00:00"
      for (const leg of old.legs) Object.assign(leg, { status: "completed", dca_executed: leg.dca_total, dca_last_exec: lastExec })
      return [old]
    })
    const [done] = w.extra
    assert.ok(done.basket.created_at < w.made[0].basket.created_at, "the oldest basket comes first in the read (created_at ascending)")
    await slowRun(w, { everyMs: 30_000, pattern: MIXED[30_000], other: WRITES_TIME_OUT })
    assert.equal(w.world.db.tables.baskets.find((b) => b.id === done.basket.id).status, "completed", "its status written once the database answers")
  })

  test("A121 S-5 :493: every basket decided at its tick, the basket, journal and leg reads answering after 6 s each, cycles 30 s apart for 12 minutes: the journal is read before the deadline and no basket is due, so no alert and basket_capable refreshed every 60 s throughout", async () => {
    const everyMs = 30_000
    const w = await referenceAtTickZero(everyMs)
    const { world, loaded, stamps, startMs } = w
    world.clock.now = startMs
    await cycleOnFakeTimers(world, { advanceMs: 0 })
    assert.match(world.lastLine("scan "), new RegExp(` decided=${COUNT} `), "tick 0 decided")
    assert.equal(w.rowsAt(0), COUNT)
    // 6 s each: the baskets at 6 s, the journal at 12 s, the leg rows (asked only once the journal answered) past 15 s
    world.db.fail = (req) => (req.method === "GET" && (TABLES.has(req.table) || (req.table === "orders" && req.params.has("order_hash"))) ? 6_000 : null)
    const ages = []
    for (let at = everyMs; at <= RUN_MS; at += everyMs) {
      world.clock.now = startMs + at
      const [said, asked] = [loaded.logs.length, world.db.requests.length]
      await cycleOnFakeTimers(world, { advanceMs: 0 })
      assert.match(world.lastLine("scan "), / decided=0 .* basket_deadline=1$/, `${at}`)
      assert.equal(loaded.logs.slice(said).filter((l) => l.includes(`deadline -- ${COUNT} basket(s) wait for the next cycle`)).length, 1, `${at}: the baskets were read`)
      assert.equal(world.db.requests.slice(asked).filter((r) => r.method === "GET" && r.table === "orders" && r.params.has("order_hash")).length, 1, `${at}: the leg read was asked, so the journal had answered`)
      ages.push(startMs + at - Math.max(...stamps().map(([, ms]) => ms)))
    }
    assert.deepEqual(world.telegram.filter((m) => m.includes(ALERT)), [])
    // `true` refreshed at most once per 60 s (CAPABILITY_REFRESH_MS), so in every other cycle: the stamp is never older
    // than one cycle, as on a keeper whose step is not slow
    assert.equal(stamps().every(([capable]) => capable === true), true)
    assert.deepEqual(ages, Array.from({ length: RUN_MS / everyMs }, (_, i) => (i % 2 === 0 ? everyMs : 0)), "the stamp's age after each cycle")
  })
})
