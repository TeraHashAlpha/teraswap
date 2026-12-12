// [goal 167] The differential for ORDINARY orders: this tree against origin/main 8ebeac6e (main-copy.fixture.mjs: main's
// executor.js and main's copy of every keeper module this branch changes), on the same seeded tables, with no fault.
// 8 seeds x 40 random ordinary orders (Limit and DCA, ready or not, 2 to 6 chunks), 12 cycles 20 minutes apart, each keeper
// with its own copy of the same fake database, chain, swap API and Telegram. Everything must be identical: every
// database request (method, table, query, body), every RPC call, every transaction, every execution row, the final rows, every alert,
// every log line; with the basket tables present (0 baskets) the scan line differs only by this branch's new fields at 0.
//
// Run: node --test contracts/order-engine/executor/leg-send-ordinary-differential.test.mjs

import { test, describe, mock, before, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, cycleOnFakeTimers } from "./basket-cycle.fixture.mjs"
import { contractGate } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { MAIN_SHA, mainExecutorSource } from "./main-copy.fixture.mjs"
import { conditionedFillPatches, fillPatches, undoFillCondition } from "./fill-condition.fixture.mjs"

const START = Date.parse("2026-12-01T00:00:00.000Z")
const SEEDS = 8
const ORDERS = 40
const CYCLES = 12 // 20 minutes apart: the path takes at most MAX_BATCH orders a cycle, a DCA chunk comes every hour
/** This branch's new scan-line fields, at 0 (the only difference the line may show). */
export const NEW_SCAN_FIELDS_AT_0 = [" chain_ahead=0"]

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** The seed's table: { rows, ready } (ready: which rows the chain will execute; a DCA row not ready is short). */
function tableOf(seed) {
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

async function runKeeper(loaded, seed, baskets) {
  const { rows, notReady } = tableOf(seed)
  const world = createWorld({ loaded, rows: structuredClone(rows), abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI], baskets })
  const gate = contractGate(world)
  gate.world = world
  world.rpc = []
  world.chain.fail = (info) => {
    world.rpc.splice(world.rpc.length, 0, `${info.method}:${info.kind}:${info.ids.join(",")}`)
    return null
  }
  for (const row of rows) if (notReady.has(row.id)) gate.short.set(String(row.order_data.nonce), "balance")
  for (let k = 0; k < CYCLES; k++) {
    world.clock.now = START + k * 1_200_000
    gate.apply()
    for (const row of rows) if (row.order_type !== "dca") world.chain.set(row, notReady.has(row.id) || world.chain.fills.some((f) => f.nonce === String(row.order_data.nonce)) ? { ready: false, reason: "Price condition not met" } : { ready: true })
    await cycleOnFakeTimers(world, { advanceMs: 0 })
  }
  return world
}

describe(`[167] ordinary orders: this tree = origin/main ${MAIN_SHA}, no fault`, () => {
  let main
  let head
  before(async () => {
    main = await loadExecutor({ source: mainExecutorSource(), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
    head = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  })

  for (const baskets of ["absent", "present"]) {
    test(`${SEEDS} seeds x ${ORDERS} orders, basket tables ${baskets}: the same requests, transactions, rows, alerts and lines`, async () => {
      let fills = 0
      let writes = 0
      for (let seed = 1; seed <= SEEDS; seed++) {
        const a = await runKeeper(main, seed, baskets)
        const b = await runKeeper(head, seed, baskets)
        const req = (w) => w.db.requests.map((r) => `${r.method} ${r.table}${r.search} ${JSON.stringify(r.body)}`)
        // [goal 167 C] CHANGED EXPECTATION: A FILL'S ORDER PATCH CARRIES `&status=in.(active,executing)&select=id`
        // (fill-condition.fixture.mjs): taken off here, and counted against main's fill patches
        const headReq = (w) => w.db.requests.map(undoFillCondition).map((r) => `${r.method} ${r.table}${r.search} ${JSON.stringify(r.body)}`)
        assert.deepEqual(b.db.unexpected, [])
        assert.deepEqual(headReq(b), req(a), `seed ${seed}: the database requests differ`)
        assert.deepEqual([conditionedFillPatches(b.db.requests), conditionedFillPatches(a.db.requests)], [fillPatches(a.db.requests), 0], `seed ${seed}: every fill patch here carries the fill condition`)
        assert.deepEqual(b.chain.fills.map((f) => [f.nonce, f.hash]), a.chain.fills.map((f) => [f.nonce, f.hash]), `seed ${seed}: the transactions differ`)
        assert.deepEqual(b.rpc, a.rpc, `seed ${seed}: the RPC calls differ`)
        assert.deepEqual(b.db.tables.orders, a.db.tables.orders, `seed ${seed}: the rows differ`)
        assert.deepEqual(b.db.tables.order_executions, a.db.tables.order_executions, `seed ${seed}: the execution rows differ`)
        // alert.js stamps each alert with the real wall clock (`Time: <ISO>`), not the keeper's: that stamp is not compared
        const alerts = (w) => w.telegram.map((t) => t.replace(/Time: \d{4}-\d\d-\d\dT[\d:.]+Z/g, "Time: <wall clock>"))
        assert.deepEqual(alerts(b), alerts(a), `seed ${seed}: the alerts differ`)
        const strip = (l) => NEW_SCAN_FIELDS_AT_0.reduce((s, f) => (s.startsWith("log") && s.includes(" scan trusted=") ? s.replace(f, "") : s), l)
        assert.deepEqual(b.logs.map(strip), a.logs, `seed ${seed}: the log lines differ`)
        fills += a.chain.fills.length
        writes += a.db.requests.filter((r) => r.table === "orders" && r.method === "PATCH").length
      }
      // the run did something: orders filled, rows written
      assert.ok(fills >= 300 && writes >= 600, `fills ${fills}, writes ${writes}`)
    })
  }
})
