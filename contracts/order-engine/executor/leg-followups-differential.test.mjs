// [goal 168] The differentials of goal 168: this tree against origin/main 08c697db (PR #773; main-copy.fixture.mjs: main's
// executor.js and main's copy of every keeper module goal 168 changes), with NO fault, each keeper with its own copy of the
// same fake database, chain, swap API and Telegram.
//   ordinary orders  8 seeds x 40 random ordinary orders (Limit and DCA, ready or not, 2 to 6 chunks), 12 cycles 20 minutes
//                    apart, with the basket tables absent and present: 320 orders each way.
//   baskets          100 seeds x 3 random baskets (300 baskets: weights, cycles, "buy now" or "reference", capital) and the
//                    market moving tick by tick, cycles at five points of every tick.
// Everything must be identical: every database request (method, table, query, body), every RPC call, every transaction,
// every row of every table (a journal row without its created_at, which the fake database stamps with the real clock),
// every alert (without alert.js's wall-clock `Time:`), every log line.
// [commit 4] The one request goal 168 adds without a fault, the count read of a leg the journal picked and the scan did
// not find ready, is asked by neither run here: with no fault a pick is sent the first time it is examined (its leg is
// ready: the calendar spaces a leg's picks by more than its interval), and a pick that was sent is no longer a pick. So
// the RPC calls are compared whole; the counts of both sides are printed (requests before and after).
//
// Run: node --test contracts/order-engine/executor/leg-followups-differential.test.mjs

import { test, describe, mock, before, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, basketWorld, cycleOnFakeTimers, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, contractGate, cycleAt } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"
import { BASE, BASE_FEEDS, makeBasket } from "./basket.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { MAIN_SHA_168, mainExecutorSource } from "./main-copy.fixture.mjs"
import { isBasketReread, takeBasketRereads } from "./status-condition.fixture.mjs"
import { isBootMarkedRead, withoutBootMarkedReads } from "./boot-marked-read.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

const alertsOf = (w) => w.telegram.map((t) => t.replace(/Time: \d{4}-\d\d-\d\dT[\d:.]+Z/g, "Time: <wall clock>"))
const requestText = (r) => `${r.method} ${r.table}${r.search} ${JSON.stringify(r.body)}`
const requestsOf = (w) => w.db.requests.map(requestText)
const journalOf = (w) => w.db.tables.basket_ticks.map(({ created_at, ...rest }) => rest)

/** Every RPC call of a world, as `method:kind:ids`, from now on. */
function tapRpc(world) {
  world.rpc = []
  world.chain.fail = (info) => {
    world.rpc.splice(world.rpc.length, 0, `${info.method}:${info.kind}:${info.ids.join(",")}`)
    return null
  }
}

/** Two worlds' every observable, compared. `rpcEqual(head, main)` compares the RPC calls (commit 4 widens it). */
function assertSame(head, main, what, rpcEqual = (b, a) => assert.deepEqual(b, a, `${what}: the RPC calls differ`)) {
  assert.deepEqual(head.db.unexpected, [], `${what}: unexpected requests`)
  // [goal 184 C4] CHANGED EXPECTATION: ONE READ OF ITS BASKET AFTER EACH PICK'S ROW READ, TAKEN OFF AND COUNTED
  // (status-condition.fixture.mjs takeBasketRereads); main makes none.
  // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): AND THE BOOT RECONCILE'S ONE READ OF THE MARKED ROWS PER PROCESS
  // (boot-marked-read.fixture.mjs), TAKEN OFF AND COUNTED; main makes none.
  assert.equal(main.db.requests.filter(isBootMarkedRead).length, 0, `${what}: main read marked rows`)
  head.bootMarkedReads = head.db.requests.filter(isBootMarkedRead).length
  const { kept, rereads, pickRowReads } = takeBasketRereads(withoutBootMarkedReads(head.db.requests))
  assert.equal(main.db.requests.filter(isBasketReread).length, 0, `${what}: main read a basket again`)
  assert.equal(rereads, pickRowReads, `${what}: one basket read per pick row read`)
  head.basketRereads = rereads
  assert.deepEqual(kept.map(requestText), requestsOf(main), `${what}: the database requests differ`)
  rpcEqual(head.rpc, main.rpc)
  assert.deepEqual(head.chain.fills.map((f) => [f.nonce, f.hash]), main.chain.fills.map((f) => [f.nonce, f.hash]), `${what}: the transactions differ`)
  assert.deepEqual(head.db.tables.orders, main.db.tables.orders, `${what}: the order rows differ`)
  assert.deepEqual(head.db.tables.order_executions, main.db.tables.order_executions, `${what}: the execution rows differ`)
  assert.deepEqual(head.db.tables.baskets, main.db.tables.baskets, `${what}: the baskets differ`)
  assert.deepEqual(journalOf(head), journalOf(main), `${what}: the journals differ`)
  assert.deepEqual(alertsOf(head), alertsOf(main), `${what}: the alerts differ`)
  assert.deepEqual(head.logs, main.logs, `${what}: the log lines differ`)
}

// ── ordinary orders ─────────────────────────────────────────────────────────────────────────────

const START = Date.parse("2026-12-01T00:00:00.000Z")
const ORD_SEEDS = 8
const ORDERS = 40
const ORD_CYCLES = 12

function ordinaryTable(seed) {
  const rng = mulberry32(seed)
  const rows = []
  const notReady = new Set()
  for (let i = 0; i < ORDERS; i++) {
    const dca = rng() < 0.6
    const row = makeRow(seed * 1000 + i + 1, { type: dca ? "dca" : "limit", dcaTotal: 2 + Math.floor(rng() * 5) })
    if (rng() < 0.25) notReady.add(row.id)
    rows.splice(rows.length, 0, row)
  }
  return { rows, notReady }
}

async function runOrdinary(loaded, seed, baskets) {
  const { rows, notReady } = ordinaryTable(seed)
  const world = createWorld({ loaded, rows: structuredClone(rows), abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI], baskets })
  const gate = contractGate(world)
  gate.world = world
  tapRpc(world)
  for (const row of rows) if (notReady.has(row.id)) gate.short.set(String(row.order_data.nonce), "balance")
  for (let k = 0; k < ORD_CYCLES; k++) {
    world.clock.now = START + k * 1_200_000
    gate.apply()
    for (const row of rows) if (row.order_type !== "dca") world.chain.set(row, notReady.has(row.id) || world.chain.fills.some((f) => f.nonce === String(row.order_data.nonce)) ? { ready: false, reason: "Price condition not met" } : { ready: true })
    await cycleOnFakeTimers(world, { advanceMs: 0 })
  }
  return world
}

describe(`[168] ordinary orders: this tree = origin/main ${MAIN_SHA_168}, no fault`, () => {
  let main
  let head
  before(async () => {
    main = await loadExecutor({ source: mainExecutorSource(MAIN_SHA_168), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
    head = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  })

  for (const baskets of ["absent", "present"]) {
    test(`${ORD_SEEDS} seeds x ${ORDERS} orders, basket tables ${baskets}: the same requests, calls, transactions, rows, alerts and lines`, async () => {
      let fills = 0
      let writes = 0
      const requests = { rpcMain: 0, rpcHead: 0, dbMain: 0, dbHead: 0 }
      for (let seed = 1; seed <= ORD_SEEDS; seed++) {
        const a = await runOrdinary(main, seed, baskets)
        const b = await runOrdinary(head, seed, baskets)
        assertSame(b, a, `seed ${seed}`)
        fills += a.chain.fills.length
        writes += a.db.requests.filter((r) => r.table === "orders" && r.method === "PATCH").length
        requests.rpcMain += a.rpc.length
        requests.rpcHead += b.rpc.length
        requests.dbMain += a.db.requests.length
        requests.dbHead += b.db.requests.length
      }
      console.log(`[168] ordinary differential, tables ${baskets}: ${ORD_SEEDS * ORDERS} orders, ${fills} transactions, ${writes} order writes, requests ${JSON.stringify(requests)}, identical`)
      assert.ok(fills >= 300 && writes >= 600, `fills ${fills}, writes ${writes}`)
    })
  }
})

// ── baskets, no fault ───────────────────────────────────────────────────────────────────────────

const BASKET_SEEDS = 100
const PER_SEED = 3
const OFFSETS = [100, 130, T / 2 + 50, T / 2 + 100, T - 100]
const WEIGHTS = [[2, 2, 1], [1, 1, 1], [3, 1, 1], [1, 2, 2]]

/** The seed's baskets and its market (one price per tick for WETH and cbBTC). */
function basketPlan(seed, t0) {
  const rng = mulberry32(10_000 + seed)
  const made = []
  for (let b = 0; b < PER_SEED; b++) {
    made.push(
      makeBasket(seed * 10 + b + 1, {
        t0,
        cadence: T,
        firstBuy: rng() < 0.5 ? "now" : "reference",
        cycles: 3 + Math.floor(rng() * 4),
        weights: WEIGHTS[Math.floor(rng() * WEIGHTS.length)],
        capital: BigInt(1_000 + Math.floor(rng() * 4_000)) * 1_000_000n,
      }),
    )
  }
  const lastTick = Math.max(...made.map((m) => Number(m.basket.cycles ?? 6))) + 3
  const market = []
  let weth = 3000
  let btc = 90_000
  for (let tick = 0; tick <= lastTick; tick++) {
    weth *= 1 + (rng() - 0.5) * 0.06
    btc *= 1 + (rng() - 0.5) * 0.06
    market.push({ weth, btc })
  }
  return { made, lastTick, market }
}

async function runBaskets(loaded, seed, t0) {
  const { made, lastTick, market } = basketPlan(seed, t0)
  const world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  tapRpc(world)
  for (let tick = 0; tick <= lastTick; tick++) {
    const { weth, btc } = market[tick]
    for (const [token, usd] of [[BASE.WETH, weth], [BASE.CBBTC, btc]]) {
      world.chain.feedPrices.set(BASE_FEEDS[token], usd)
      world.api.prices.set(token, usd)
    }
    for (const offset of OFFSETS) await cycleAt(world, t0, tick, offset)
  }
  return { world, made }
}

describe(`[168] baskets with no fault: this tree = origin/main ${MAIN_SHA_168}`, () => {
  test(`${BASKET_SEEDS} seeds x ${PER_SEED} baskets: the same requests, calls, transactions, rows, journal, alerts and lines`, async () => {
    const { loaded, nowSec } = await loadedAt()
    const t0 = nowSec - 100
    const mainLoaded = await loadExecutor({ source: mainExecutorSource(MAIN_SHA_168), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: loaded.clock.now })
    const totals = { baskets: 0, fills: 0, completed: 0, picks: 0, rpcMain: 0, rpcHead: 0, dcaExecutionsMain: 0, dcaExecutionsHead: 0, dbMain: 0, dbHead: 0, basketRereadsHead: 0 }
    for (let seed = 1; seed <= BASKET_SEEDS; seed++) {
      // a fresh keeper process per seed and tree, both from the same clock
      const headLoaded = seed === 1 ? loaded : await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: loaded.clock.now })
      const mainNow = seed === 1 ? mainLoaded : await loadExecutor({ source: mainExecutorSource(MAIN_SHA_168), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: loaded.clock.now })
      headLoaded.clock.now = loaded.clock.now
      mainNow.clock.now = loaded.clock.now
      const a = await runBaskets(mainNow, seed, t0)
      const b = await runBaskets(headLoaded, seed, t0)
      assertSame(b.world, a.world, `seed ${seed}`)
      totals.baskets += a.made.length
      totals.fills += a.world.chain.fills.length
      totals.completed += a.world.db.tables.baskets.filter((x) => x.status === "completed").length
      totals.picks += a.world.db.tables.basket_ticks.flatMap((r) => (Array.isArray(r.picks) ? r.picks : [])).length
      totals.rpcMain += a.world.rpc.length
      totals.rpcHead += b.world.rpc.length
      totals.dcaExecutionsMain += a.world.rpc.filter((c) => c.startsWith("readContract:dcaExecutions:")).length
      totals.dcaExecutionsHead += b.world.rpc.filter((c) => c.startsWith("readContract:dcaExecutions:")).length
      totals.dbMain += a.world.db.requests.length
      totals.dbHead += b.world.db.requests.length
      totals.basketRereadsHead += b.world.basketRereads
    }
    console.log(`[168] basket differential: ${JSON.stringify(totals)}, identical`)
    // the run did something: baskets bought and completed
    assert.ok(totals.baskets >= 300 && totals.fills >= 1_000 && totals.completed >= 100, JSON.stringify(totals))
    // [goal 184 C4] the basket reads were made (one per pick row read, checked per seed above)
    assert.ok(totals.basketRereadsHead >= totals.fills / 2, JSON.stringify(totals))
  })
})
