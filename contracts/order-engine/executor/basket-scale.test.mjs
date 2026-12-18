// [goal 158 details F.2] Ordinary orders with 0 and with 100 Split DCA baskets.
//
// 0 baskets: the empty differential. origin/main's executor.js as this branch was cut from it (the frozen copy
// fixtures/executor.main-e3a45a74.js.txt, with this tree's other modules: the only ones this branch changed outside the
// basket files are scan-housekeeping.js, whose line is the same with no basket numbers; alert.js, which only adds; and
// price-sources.js, whose new `deviationBps` field only basket-prices.js reads) runs the same seeded ordinary table,
// cycle after cycle, beside this tree twice: with the basket tables present and no basket, and with the tables missing
// (a fake PGRST205). For every cycle, the three must agree on every request to `orders` (method, query, body, in
// order), every other database request but the basket tables', every eth_call, every transaction, the swap and price
// API requests, every Telegram message, every log line, and the ADR-028 numbers of the scan line (this tree's line
// [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
// [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
// with the tables present ends with ` baskets=0 decided=0 picks=0 blocked=0 held=0 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=0`; that tail is the
// only difference). The
// basket tables cost one time-limited read of `baskets` per cycle when present, and nothing when missing.
//
// 100 baskets (300 legs) beside the same ordinary rows: every bound holds every cycle. The basket reads: one `baskets`
// page of 500, the journal in chunks of 50 basket ids, the legs in chunks of 60 order hashes, each under a time limit,
// at most one journal insert per basket per tick. The ADR-028 bounds for the ordinary orders: pages of 500 under a time
// limit, chunks of 100, at most 25 untrusted asks, each alone at 300,000 gas and never in a batch, at most 15 rows read
// for the path and 5 executions. And a leg costs RPC only while it holds an unexecuted pick of the current tick: every
// other leg is never asked, never sent. RPC calls per cycle are reported for both.
//
// Run: node --test contracts/order-engine/executor/basket-scale.test.mjs

import { conditionedFillPatches, fillPatches, undoFillCondition } from "./fill-condition.fixture.mjs"
import { isBootMarkedRead, withoutBootMarkedReads } from "./boot-marked-read.fixture.mjs"
import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
import { BASKET_IDS_PER_REQUEST, BASKET_PAGE_SIZE, LEG_HASHES_PER_REQUEST } from "./basket-db.js"
import { basketTimeline } from "./basket-coordinator.js"
import { SCAN_PAGE_SIZE, TRUSTED_CHUNK } from "./order-scan.js"
import { UNTRUSTED_BUDGET, UNTRUSTED_GAS_LIMIT } from "./untrusted-scan.js"
import { isBasketReread, isPickRowRead } from "./status-condition.fixture.mjs"

const MAIN_COPY = new URL("./fixtures/executor.main-e3a45a74.js.txt", import.meta.url)
const START = Date.parse("2026-12-01T00:00:00.000Z")
const T = 86_400
const BASKET_TABLES = new Set(["baskets", "basket_ticks"])
const fillTime = new Map() // tx hash -> the fixture clock of the cycle that sent it (ms)

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * A seeded ordinary table (Limit orders on registered and unregistered tokens, DCA orders) and, per cycle, the rows
 * whose canExecute turns true before it. Rows are built fresh for each world.
 */
function ordinaryTable(seed, { size = 30, cycles = 8 } = {}) {
  const rnd = mulberry32(seed)
  const kinds = []
  for (let i = 0; i < size; i++) {
    const x = rnd()
    kinds.push(x < 0.2 ? "dca" : x < 0.4 ? "untrusted" : "limit")
  }
  const schedule = []
  for (let c = 0; c < cycles; c++) schedule.push(kinds.map((_k, i) => i).filter(() => rnd() < 0.3))
  const rows = () =>
    kinds.map((k, i) => {
      const n = i + 1
      if (k === "dca") return makeRow(n, { type: "dca" })
      if (k === "untrusted") return makeRow(n, { tokenIn: `0x${(0xbad000 + n).toString(16).padStart(40, "0")}` })
      return makeRow(n)
    })
  return { kinds, schedule, rows }
}

const big = (_k, v) => (typeof v === "bigint" ? `${v}n` : v)

/** Run the schedule's cycles on a world; what each cycle did, in order. */
async function runCycles(world, table) {
  const out = []
  const byIndex = (i) => world.db.tables.orders.find((o) => o.order_data.nonce === String(1_000_000 + i + 1))
  table.kinds.forEach((k, i) => {
    if (k === "untrusted") world.chain.markUntrusted(byIndex(i))
  })
  for (const ready of table.schedule) {
    for (const i of ready) world.chain.set(byIndex(i), { ready: true })
    const mark = { req: world.db.requests.length, calls: world.chain.calls.length, fills: world.chain.fills.length, logs: world.logs.length, tg: world.telegram.length, api: world.api.requests.length }
    await world.cycle()
    const reqs = world.db.requests.slice(mark.req)
    const scan = world.logs.slice(mark.logs).filter((l) => l.includes("  scan trusted="))
    out.push({
      // [goal 167 C] CHANGED EXPECTATION: A FILL'S ORDER PATCH CARRIES `&status=in.(active,executing)&select=id` (fill-condition.fixture.mjs):
      // taken off here and counted (`fillConditioned`, `fillPatches`); compared with main's fill patches below
      // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): THE BOOT RECONCILE'S ONE READ OF THE MARKED ROWS PER PROCESS
      // (boot-marked-read.fixture.mjs) TAKEN OFF HERE TOO, counted in `bootMarkedReads` (main's: none, checked below)
      orders: withoutBootMarkedReads(reqs).filter((r) => r.table === "orders").map(undoFillCondition).map((r) => ({ method: r.method, search: r.search, body: r.body })),
      bootMarkedReads: reqs.filter(isBootMarkedRead).length,
      fillConditioned: conditionedFillPatches(reqs),
      fillPatches: fillPatches(reqs),
      other: reqs.filter((r) => r.table !== "orders" && !BASKET_TABLES.has(r.table)).map((r) => ({ method: r.method, table: r.table, search: r.search, body: r.body })),
      basket: reqs.filter((r) => BASKET_TABLES.has(r.table)).map((r) => ({ method: r.method, table: r.table, limited: r.limited })),
      calls: world.chain.calls.slice(mark.calls),
      fills: world.chain.fills.slice(mark.fills).map((f) => JSON.parse(JSON.stringify({ nonce: f.nonce, to: f.to, args: f.args }, big))),
      api: world.api.requests.slice(mark.api),
      // alert.js stamps a message with the test process's own wall clock (not the fixture's): that line is not a decision
      telegram: world.telegram.slice(mark.tg).map((m) => m.replace(/^Time: .*$/m, "Time: (wall clock)")),
      // the ADR-028 numbers: the scan line up to its basket tail
      // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
      // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
      adr028: scan.map((l) => l.replace(/ baskets=\d+\?? decided=\d+ picks=\d+ blocked=\d+ held=\d+ stopped=\d+ chain_ahead=\d+ unfunded=\d+ basket_read_errors=\d+$/, "")),
      tail: scan.map((l) => (l.match(/ baskets=\d+\?? decided=\d+ picks=\d+ blocked=\d+ held=\d+ stopped=\d+ chain_ahead=\d+ unfunded=\d+ basket_read_errors=\d+$/) ?? [""])[0]),
      logs: world.logs.slice(mark.logs).map((l) => l.replace(/ baskets=\d+\?? decided=\d+ picks=\d+ blocked=\d+ held=\d+ stopped=\d+ chain_ahead=\d+ unfunded=\d+ basket_read_errors=\d+$/, "")),
    })
  }
  return out
}

const rpcOf = (cycle) => ({ ethCalls: cycle.calls.length, sends: cycle.fills.length })

async function loadMain() {
  return loadExecutor({ source: MAIN_COPY, exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
}
async function loadTree() {
  return loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
}

describe("F.2: 0 baskets, the empty differential against origin/main", () => {
  for (const seed of [1, 2, 3]) {
    test(`seed ${seed}: origin/main, tables present with no basket, tables missing: the same cycles, request for request`, { timeout: 300_000 }, async (t) => {
      const realRandom = Math.random
      Math.random = () => 0
      try {
        const table = ordinaryTable(seed)
        const runs = {}
        for (const [name, load, tables] of [["main", loadMain, null], ["present", loadTree, "present"], ["missing", loadTree, "missing"]]) {
          const loaded = await load()
          const world = createWorld({ loaded, rows: table.rows(), abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI], ...(tables ? { baskets: tables } : {}) })
          // [goal 158b §3] the chain's keeper_runtime_config row, as production's boot upsert leaves it (all three worlds)
          world.db.tables.keeper_runtime_config.push({ chain_id: 8453, updated_at: null })
          if (tables) {
            await world.run((mod) => mod.bootBaskets())
            assert.ok(world.logs.some((l) => l.includes(tables === "present" ? "baskets: tables present" : "baskets: tables missing")), world.logs.join("\n"))
          }
          runs[name] = { cycles: await runCycles(world, table), world }
        }
        const { main, present, missing } = runs
        let fills = 0
        for (let c = 0; c < main.cycles.length; c++) {
          const m = main.cycles[c]
          for (const [name, run] of [["present", present], ["missing", missing]]) {
            const x = run.cycles[c]
            assert.deepEqual([x.fillConditioned, m.fillConditioned], [m.fillPatches, 0], `cycle ${c}, tables ${name}: every fill patch here carries the fill condition`)
            assert.equal(m.bootMarkedReads, 0, `cycle ${c}: main read marked rows`) // [goal 184b §2] the one taken off is this tree's
            for (const part of ["orders", "calls", "fills", "api", "telegram", "adr028", "logs"]) {
              assert.deepEqual(x[part], m[part], `cycle ${c}, tables ${name}: ${part} differ from origin/main's`)
            }
            // [goal 158b §3 / A118 S-2] CHANGED EXPECTATION: WITH THE TABLES PRESENT (AND THE KEEPER CAPABLE) THE OTHER
            // REQUESTS ARE origin/main's PLUS THE CAPABILITY'S REFRESH: ONE PATCH OF basket_capable=true WITH THE CYCLE'S
            // STAMP, ONCE A MINUTE (every second cycle from cycle 2; the boot wrote at the first). Tables missing: none.
            const refresh = (r) => r.method === "PATCH" && r.table === "keeper_runtime_config" && r.body && "basket_capable" in r.body
            assert.deepEqual(x.other.filter((r) => !refresh(r)), m.other, `cycle ${c}, tables ${name}: other differ from origin/main's`)
            const due = name === "present" && c >= 2 && c % 2 === 0
            assert.deepEqual(
              x.other.filter(refresh).map((r) => r.body),
              due ? [{ basket_capable: true, basket_capable_at: new Date(START + c * 30_000).toISOString() }] : [],
              `cycle ${c}, tables ${name}: the capability's refresh`,
            )
          }
          assert.deepEqual(m.basket, [])
          assert.deepEqual(missing.cycles[c].basket, [], "tables missing: no basket request")
          assert.deepEqual(present.cycles[c].basket, [{ method: "GET", table: "baskets", limited: true }], "tables present, no basket: one time-limited read of baskets")
          // [goal 158b §2] CHANGED EXPECTATION: THE TAIL HAS TWO MORE NUMBERS, `held=0 basket_read_errors=0` (the legs kept
          // out of the scan, the failed basket reads); with no basket and a good read they are 0, and nothing else changed
          // [goal 162 C] CHANGED EXPECTATION: THE TAIL HAS ONE MORE NUMBER, `stopped=N` (LEGS OF THE ACTIVE BASKETS WHOSE ORDER IS
          // CANCELLED, EXPIRED OR FAILED WITH CHUNKS LEFT): 0 WITH NO BASKET
          // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
          // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
          assert.deepEqual(present.cycles[c].tail, [" baskets=0 decided=0 picks=0 blocked=0 held=0 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=0"])
          assert.deepEqual(missing.cycles[c].tail, [""])
          fills += m.fills.length
        }
        assert.deepEqual(present.world.db.unexpected, [])
        assert.deepEqual(missing.world.db.unexpected, [])
        // the comparison was not empty
        assert.ok(fills >= 5, `only ${fills} fill(s) in the table`)
        assert.ok(main.cycles.some((c) => c.adr028.some((l) => !/untrusted=0 /.test(l))), "no untrusted row was scanned")
        t.diagnostic(`seed ${seed}: ${main.cycles.length} cycles, ${fills} fills; ADR-028 lines: ${JSON.stringify(main.cycles.map((c) => c.adr028[0]?.replace(/^.*scan /, "")))}`)
        t.diagnostic(`seed ${seed}: RPC per cycle (all three): ${JSON.stringify(main.cycles.map(rpcOf))}`)
      } finally {
        Math.random = realRandom
      }
    })
  }
})

describe("F.2: 100 baskets (300 legs) beside the ordinary rows", () => {
  test("every bound holds every cycle; a leg costs RPC only while it holds an unexecuted pick of the current tick", { timeout: 600_000 }, async (t) => {
    const realRandom = Math.random
    Math.random = () => 0
    try {
      const loaded = await loadTree()
      const nowSec = Math.floor(loaded.clock.now / 1000)
      const made = []
      for (let seq = 1; seq <= 100; seq++) made.push(makeBasket(seq, { firstBuy: "now", t0: nowSec + 60, cadence: T, cycles: 6, weights: seq % 2 ? [2, 2, 1] : [1, 1, 1] }))
      const table = ordinaryTable(4, { cycles: 1 })
      const world = await basketWorld({ loaded, rows: table.rows(), baskets: made })
      table.kinds.forEach((k, i) => {
        if (k === "untrusted") world.chain.markUntrusted(world.db.tables.orders.find((o) => o.order_data.nonce === String(1_000_000 + i + 1)))
      })
      assert.ok(world.logs.some((l) => l.includes("baskets: tables present")))
      const legs = new Map() // nonce -> { basket, leg, hash }
      for (const m of made) m.legs.forEach((leg, i) => legs.set(String(leg.order_data.nonce), { basket: m.basket, leg: i, hash: leg.order_hash.toLowerCase(), id: leg.id }))
      const timelines = new Map(made.map((m) => [m.basket.id, basketTimeline(m.basket)]))
      for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })

      const report = []
      let legAsks = 0
      let picksSeen = 0
      let pickBasketReads = 0
      // tick 0 (first slot), then past + T / 2 (the second slot), then tick 1
      const at = []
      for (let k = 0; k < 12; k++) at.push((nowSec + 120) * 1000 + k * 30_000)
      for (let k = 0; k < 6; k++) at.push((nowSec + 60 + T / 2 + 60) * 1000 + k * 30_000)
      for (let k = 0; k < 6; k++) at.push((nowSec + 60 + T + 60) * 1000 + k * 30_000)
      for (const when of at) {
        world.clock.now = Math.max(world.clock.now, when)
        const nowS = Math.floor(world.clock.now / 1000)
        const before = { req: world.db.requests.length, calls: world.chain.calls.length, fills: world.chain.fills.length, logs: world.logs.length }
        await world.cycle()
        const reqs = world.db.requests.slice(before.req)
        const get = (table, pred = () => true) => reqs.filter((r) => r.table === table && r.method === "GET" && pred(r))
        // the bounds
        // [goal 184 C4] CHANGED EXPECTATION: A PICK'S BASKET IS READ AGAIN BY ID BESIDE ITS ROW, JUST BEFORE ITS LOCK. THE
        // SCAN'S PAGES ARE THE OTHER READS OF `baskets`; THE BASKET READS ARE ONE PER PICK ROW READ, EACH TIME-LIMITED.
        const basketReads = get("baskets", (r) => !isBasketReread(r))
        const basketRereads = get("baskets", isBasketReread)
        assert.equal(basketRereads.length, reqs.filter(isPickRowRead).length, "one basket read per pick row read")
        for (const r of basketRereads) assert.ok(r.limited, "a basket read without a time limit")
        pickBasketReads += basketRereads.length
        const journalReads = get("basket_ticks")
        const legReads = get("orders", (r) => r.params.has("order_hash"))
        const inserts = reqs.filter((r) => r.table === "basket_ticks" && r.method === "POST")
        assert.equal(basketReads.length, Math.ceil(100 / BASKET_PAGE_SIZE), "one page of baskets")
        assert.equal(journalReads.length, Math.ceil(100 / BASKET_IDS_PER_REQUEST), "the journal in chunks of 50 basket ids")
        assert.equal(legReads.length, Math.ceil(300 / LEG_HASHES_PER_REQUEST), "the legs in chunks of 60 order hashes")
        for (const r of journalReads) assert.ok(decodeURIComponent(r.search).match(/basket_id=in\.\(([^)]*)\)/)[1].split(",").length <= BASKET_IDS_PER_REQUEST)
        for (const r of legReads) assert.ok(decodeURIComponent(r.search).match(/order_hash=in\.\(([^)]*)\)/)[1].split(",").length <= LEG_HASHES_PER_REQUEST)
        for (const r of [...basketReads, ...journalReads, ...legReads, ...inserts]) assert.ok(r.limited, `${r.method} ${r.table} without a time limit`)
        assert.ok(inserts.length <= 100)
        // the ADR-028 bounds, ordinary orders beside 300 legs: pages of 500, chunks of 100, 25 untrusted asks alone at
        // 300,000 gas (the fake chain records any other), 15 rows read for the path, 5 executions
        for (const r of get("orders", (q) => q.params.get("status") === "in.(active,executing)")) {
          assert.ok(Number(r.params.get("limit")) <= SCAN_PAGE_SIZE && r.limited, "a page of active orders over 500 or without a time limit")
        }
        const cycleCalls = world.chain.calls.slice(before.calls)
        for (const c of cycleCalls.filter((x) => x.kind === "multicall")) assert.ok(c.ids.length <= TRUSTED_CHUNK, `a batch of ${c.ids.length}`)
        const alone = cycleCalls.filter((x) => x.kind === "single")
        assert.ok(alone.length <= UNTRUSTED_BUDGET, `${alone.length} untrusted asks in one cycle`)
        for (const c of alone) assert.equal(BigInt(c.gas), UNTRUSTED_GAS_LIMIT)
        assert.deepEqual(world.chain.violations, [])
        for (const r of get("orders", (q) => (q.params.get("id") ?? "").startsWith("in."))) {
          assert.ok(decodeURIComponent(r.search).match(/id=in\.\(([^)]*)\)/)[1].split(",").length <= 15, "more than 15 rows read for the path")
        }
        assert.ok(world.chain.fills.length - before.fills <= 5, "more than 5 executions in one cycle")
        // one journal row per (basket, tick), ever
        const keys = world.db.tables.basket_ticks.map((r) => `${r.basket_id}:${r.tick}`)
        assert.equal(new Set(keys).size, keys.length, "a (basket, tick) stored twice")
        // a leg's RPC: only with an unexecuted pick of the current tick
        const calls = world.chain.calls.slice(before.calls)
        const sent = world.chain.fills.slice(before.fills)
        for (const nonce of new Set([...calls.flatMap((c) => (c.kind === "registry" ? [] : c.ids)), ...sent.map((f) => f.nonce)])) {
          const leg = legs.get(String(nonce))
          if (!leg) continue
          legAsks++
          const tick = timelines.get(leg.basket.id).tickAt(nowS)
          const row = world.db.tables.basket_ticks.find((r) => r.basket_id === leg.basket.id && r.tick === tick)
          const picks = row ? row.picks.filter((p) => p.leg === leg.leg).length : 0
          // a leg with no pick in this tick, or whose picks of this tick have all executed, is never asked or sent
          assert.ok(picks > 0, `leg ${leg.leg} of basket ${leg.basket.id} cost RPC with no pick in tick ${tick}`)
          const filledThisTickBefore = world.chain.fills.slice(0, before.fills).filter((f) => f.nonce === String(nonce) && timelines.get(leg.basket.id).tickAt(Math.floor(fillTime.get(f.hash) / 1000)) === tick).length
          assert.ok(filledThisTickBefore < picks, `leg ${leg.leg} of basket ${leg.basket.id} cost RPC after its ${picks} pick(s) of tick ${tick} executed`)
        }
        for (const f of sent) fillTime.set(f.hash, world.clock.now - 30_000)
        const scan = world.logs.slice(before.logs).find((l) => l.includes("  scan trusted="))
        const picks = Number(scan.match(/ picks=(\d+)/)[1])
        picksSeen += picks
        report.push({ at: new Date(nowS * 1000).toISOString().slice(5, 16), ethCalls: calls.length, sends: sent.length, legSends: sent.filter((f) => legs.has(f.nonce)).length, scan: scan.replace(/^.*scan /, "") })
      }
      assert.ok(picksSeen > 0 && report.some((r) => r.legSends > 0), "no pick was executed")
      assert.ok(legAsks > 0)
      assert.ok(pickBasketReads > 0, "[goal 184 C4] no pick's basket was read again")
      assert.deepEqual(world.db.unexpected, [])
      t.diagnostic(`100 baskets: per cycle ${JSON.stringify(report)}`)
    } finally {
      Math.random = realRandom
    }
  })
})
