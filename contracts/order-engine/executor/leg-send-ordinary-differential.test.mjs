// [goal 167] The differential for ORDINARY orders: this tree against origin/main 8ebeac6e (main-copy.fixture.mjs: main's
// executor.js and main's copy of every keeper module this branch changes), on the same seeded tables, with no fault.
// 8 seeds x 40 random ordinary orders (Limit and DCA, ready or not, 2 to 6 chunks), 12 cycles 20 minutes apart, each keeper
// with its own copy of the same fake database, chain, swap API and Telegram. Everything must be identical: every
// database request (method, table, query, body), every RPC call, every transaction, every execution row, the final rows, every alert,
// every log line; with the basket tables present (0 baskets) the scan line differs only by this branch's new fields at 0.
// [goal 167 B] The same with ERRORS at the send (164-details.md: "≥ 300 random ordinary orders AND error texts"): 12 seeds
// x 40 orders, about half of the sends refused at the gas estimate, drawn per order and cycle from the seed: the
// executor's InsufficientBalance() / InsufficientAllowance() (viem's own error, selector only), a node's text for a
// shortfall of balance or allowance, a nonce text, a router revert, the keeper's own gas, a provider's error page.
// Every status write, alert and log line identical (B's rule is for a Split DCA leg only).
//
// Run: node --test contracts/order-engine/executor/leg-send-ordinary-differential.test.mjs

import { test, describe, mock, before, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, cycleOnFakeTimers } from "./basket-cycle.fixture.mjs"
import { RACE_TEXTS, contractGate, simulationRevert } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { MAIN_SHA, mainExecutorSource } from "./main-copy.fixture.mjs"
import { conditionedFillPatches, fillPatches, undoFillCondition } from "./fill-condition.fixture.mjs"
import { conditionedMoves, statusMoves, undoStatusCondition } from "./status-condition.fixture.mjs"
import { isBootMarkedRead, withoutBootMarkedReads } from "./boot-marked-read.fixture.mjs"

const START = Date.parse("2026-12-01T00:00:00.000Z")
const SEEDS = 8
const ORDERS = 40
const CYCLES = 12 // 20 minutes apart: the path takes at most MAX_BATCH orders a cycle, a DCA chunk comes every hour
/** This branch's new scan-line fields, at 0 (the only difference the line may show). */
export const NEW_SCAN_FIELDS_AT_0 = [" chain_ahead=0", " unfunded=0"] // [goal 167 B] CHANGED EXPECTATION: AND `unfunded=0`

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

/** [goal 167 B] The errors a send may meet, by name (`errorAt` draws one per order and cycle). */
async function sendErrors(abi) {
  const reverted = (text) => Object.assign(new Error(text), { name: "ContractFunctionExecutionError" })
  return {
    balance: await simulationRevert(abi, "InsufficientBalance()"),
    allowance: await simulationRevert(abi, "InsufficientAllowance()"),
    "text-balance": reverted(RACE_TEXTS["text-balance"]),
    "text-allowance": reverted(RACE_TEXTS["text-allowance"]),
    "text-nonce": reverted(RACE_TEXTS["text-nonce"]),
    router: reverted(RACE_TEXTS.router),
    "keeper-gas": Object.assign(new Error("insufficient funds for gas * price + value"), { name: "InsufficientFundsError" }),
    "provider-page": Object.assign(new Error("HTTP request failed. Status: 502. execution reverted: transfer amount exceeds balance"), { name: "HttpRequestError", status: 502 }),
  }
}
const ERROR_NAMES = ["balance", "allowance", "text-balance", "text-allowance", "text-nonce", "router", "keeper-gas", "provider-page"]
/** The error (or null) the send of `nonce` meets in cycle `k` of `seed`: the same draw in both trees. */
function errorAt(seed, nonce, k) {
  let h = seed * 1_000_003 + k * 7_919
  for (const ch of nonce) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0
  const rng = mulberry32(h)
  return rng() < 0.5 ? ERROR_NAMES[Math.floor(rng() * ERROR_NAMES.length)] : null
}

async function runKeeper(loaded, seed, baskets, errors = null) {
  const { rows, notReady } = tableOf(seed)
  const world = createWorld({ loaded, rows: structuredClone(rows), abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI], baskets })
  const gate = contractGate(world)
  gate.world = world
  world.rpc = []
  world.errorsMet = 0
  let cycle = 0
  world.chain.fail = (info) => {
    world.rpc.splice(world.rpc.length, 0, `${info.method}:${info.kind}:${info.ids.join(",")}`)
    if (errors !== null && info.method === "writeContract") {
      const name = errorAt(seed, String(info.ids[0]), cycle)
      if (name !== null) {
        world.errorsMet++
        return errors[name]
      }
    }
    return null
  }
  for (const row of rows) if (notReady.has(row.id)) gate.short.set(String(row.order_data.nonce), "balance")
  for (let k = 0; k < CYCLES; k++) {
    cycle = k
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
        // [goal 184 C2] CHANGED EXPECTATION: A KEEPER STATUS MOVE CARRIES THE STATUS IT REPLACES (status-condition.fixture.mjs):
        // taken off here too, and counted against main's moves
        // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): AND THE BOOT RECONCILE'S ONE READ OF THE MARKED ROWS PER PROCESS
        // (boot-marked-read.fixture.mjs): taken off here, main makes none
        // (one loaded keeper runs every seed of the block: its boot, and that read, is in the first world it ran)
        assert.ok(b.db.requests.filter(isBootMarkedRead).length <= 1, `seed ${seed}: more than one marked-row read`)
        assert.equal(a.db.requests.filter(isBootMarkedRead).length, 0, `seed ${seed}: main read marked rows`)
        const headReq = (w) => withoutBootMarkedReads(w.db.requests).map(undoFillCondition).map(undoStatusCondition).map((r) => `${r.method} ${r.table}${r.search} ${JSON.stringify(r.body)}`)
        assert.deepEqual(b.db.unexpected, [])
        assert.deepEqual(headReq(b), req(a), `seed ${seed}: the database requests differ`)
        assert.deepEqual([conditionedFillPatches(b.db.requests), conditionedFillPatches(a.db.requests)], [fillPatches(a.db.requests), 0], `seed ${seed}: every fill patch here carries the fill condition`)
        assert.deepEqual([conditionedMoves(b.db.requests), conditionedMoves(a.db.requests)], [statusMoves(a.db.requests), 0], `seed ${seed}: every status move here carries the status it replaces`)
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

describe(`[167 B] ordinary orders, errors at the send: this tree = origin/main ${MAIN_SHA}`, () => {
  const ERROR_SEEDS = 12
  let main
  let head
  let errors
  before(async () => {
    main = await loadExecutor({ source: mainExecutorSource(), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
    head = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
    errors = await sendErrors(head.mod.ORDER_EXECUTOR_V3_ABI)
  })

  for (const baskets of ["absent", "present"]) {
    test(`${ERROR_SEEDS} seeds x ${ORDERS} orders, basket tables ${baskets}: the same status writes, alerts and lines`, async () => {
      let met = 0
      let failed = 0
      let counted = 0
      // [goal 184 C2] CHANGED EXPECTATION: A KEEPER STATUS MOVE CARRIES THE STATUS IT REPLACES (status-condition.fixture.mjs): taken
      // off here and below, and counted against main's moves
      const statusWrites = (w) => w.db.requests.filter((r) => r.method === "PATCH" && r.table === "orders" && r.body && typeof r.body === "object" && "status" in r.body).map(undoFillCondition).map(undoStatusCondition).map((r) => `${r.search} ${JSON.stringify(r.body)}`)
      for (let seed = 101; seed < 101 + ERROR_SEEDS; seed++) {
        const a = await runKeeper(main, seed, baskets, errors)
        const b = await runKeeper(head, seed, baskets, errors)
        assert.deepEqual(b.db.unexpected, [])
        assert.equal(b.errorsMet, a.errorsMet, `seed ${seed}: the sends that met an error differ`)
        assert.deepEqual(statusWrites(b), statusWrites(a), `seed ${seed}: the status writes differ`)
        // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): AND THE BOOT RECONCILE'S ONE READ OF THE MARKED ROWS PER PROCESS
        // (boot-marked-read.fixture.mjs): taken off here, main makes none
        // (one loaded keeper runs every seed of the block: its boot, and that read, is in the first world it ran)
        assert.ok(b.db.requests.filter(isBootMarkedRead).length <= 1, `seed ${seed}: more than one marked-row read`)
        assert.equal(a.db.requests.filter(isBootMarkedRead).length, 0, `seed ${seed}: main read marked rows`)
        const req = (w) => withoutBootMarkedReads(w.db.requests).map(undoFillCondition).map(undoStatusCondition).map((r) => `${r.method} ${r.table}${r.search} ${JSON.stringify(r.body)}`)
        assert.deepEqual(req(b), req(a), `seed ${seed}: the database requests differ`)
        assert.deepEqual([conditionedMoves(b.db.requests), conditionedMoves(a.db.requests)], [statusMoves(a.db.requests), 0], `seed ${seed}: every status move here carries the status it replaces`)
        assert.deepEqual(b.rpc, a.rpc, `seed ${seed}: the RPC calls differ`)
        assert.deepEqual(b.db.tables.orders, a.db.tables.orders, `seed ${seed}: the rows differ`)
        const alerts = (w) => w.telegram.map((t) => t.replace(/Time: \d{4}-\d\d-\d\dT[\d:.]+Z/g, "Time: <wall clock>"))
        assert.deepEqual(alerts(b), alerts(a), `seed ${seed}: the alerts differ`)
        const strip = (l) => NEW_SCAN_FIELDS_AT_0.reduce((s, f) => (s.startsWith("log") && s.includes(" scan trusted=") ? s.replace(f, "") : s), l)
        assert.deepEqual(b.logs.map(strip), a.logs, `seed ${seed}: the log lines differ`)
        met += a.errorsMet
        failed += a.db.tables.orders.filter((r) => r.status === "failed").length
        counted += a.db.requests.filter((r) => r.method === "PATCH" && r.table === "orders" && r.body && Number(r.body.consecutive_failures ?? 0) > 0 && r.body.status !== "failed").length
      }
      // the errors did happen and did what they do on main: orders failed at once, misses counted
      console.log(`[167 B] differential with errors, tables ${baskets}: ${ERROR_SEEDS * ORDERS} orders, ${met} sends met an error, ${failed} orders failed, ${counted} misses counted on the ladder (identical on both trees)`)
      assert.ok(met >= 300 && failed >= 30 && counted >= 30, `met ${met}, failed ${failed}, counted ${counted}`)
    })
  }
})
