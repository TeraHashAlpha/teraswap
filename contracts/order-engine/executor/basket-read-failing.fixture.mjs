// basket-read-failing.fixture.mjs — TEST-ONLY helpers (not a test: `node --test` does not pick it up) for goal 158b
// (audit A118 S-1 and S-3): the auditor's failure paths through the SHIPPED cycle.
//
// A keeper process has just started (a restart: a fresh load of executor.js, no basket read has answered in it) with the
// basket tables there, and from its boot on every basket read fails in one of three ways, for 40 cycles:
//   503      the database answers 503 to every request on `baskets` and `basket_ticks`
//   timeout  those requests never answer: the keeper's own time limit ends each one (see `loadTree` below)
//   42703    a column the keeper reads on `baskets` is gone (column drift): PostgREST answers 400 with code 42703 to any
//            select that names it; `select=id` still answers (round 1's boot probe read only `id`, so it saw nothing)
// beside the same seeded ordinary rows (Limit orders, untrusted Limit orders and V3 DCA orders) run by origin/main's
// executor.js (the frozen copy fixtures/executor.main-e3a45a74.js.txt, byte-identical to origin/main f146e639's), which
// knows nothing of baskets. With 0 baskets, and with 100 baskets (300 legs, basket_id set) in the same database.
//
// The time limit: every basket request runs under BASKET_READ_TIMEOUT_MS (10 s). 40 cycles of it would take 400 s of
// real time per world, so the `timeout` worlds load a copy of executor.js whose ONE import of basket-db.js names a
// double: the same module (every export re-exported), with only the two functions executor.js calls given a 100 ms limit
// (createBasketDb's readTimeoutMs, probeBasketTables' timeoutMs). The fake database holds the request open until the
// keeper's own AbortSignal ends it: the shipped withTimeLimit, the shipped reads and the shipped wiring end it.

import { conditionedFillPatches, fillPatches, undoFillCondition } from "./fill-condition.fixture.mjs"
import { isBootMarkedRead, withoutBootMarkedReads } from "./boot-marked-read.fixture.mjs"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
// [goal 158b §2] the alert after 10 cycles in a row: the details' number (pinned to basket-wiring.js in basket-capability.test.mjs),
// not an import, so this suite loads unchanged against an older tree (the failing-first proofs)
const BASKET_READ_FAILING_CYCLES = 10
// [goal 158c §1] basket_capable false after 5 minutes of failed reads (the clock): the details' number, as above
const BASKET_READ_FAILING_MS = 5 * 60_000

export const MAIN_COPY = new URL("./fixtures/executor.main-e3a45a74.js.txt", import.meta.url)
export const START = Date.parse("2026-12-01T00:00:00.000Z")
export const CYCLES = 40
export const BASKET_TABLES = new Set(["baskets", "basket_ticks"])
/** The column the `42703` worlds take away from `baskets` (any column the keeper's basket read names would do). */
export const DRIFTED_COLUMN = "stable_leg"
/** The `timeout` worlds' time limit on a basket request (the shipped one is BASKET_READ_TIMEOUT_MS, 10 s). */
export const SHORT_LIMIT_MS = 100

const selectNames = (req, column) => (req.params.get("select") ?? "").split(",").includes(column)

/** The three ways a basket read fails: `fail(req)` for the fake database (executor-cycle.fixture.mjs createFakeDb). */
export const FAILURES = Object.freeze({
  503: {
    says: "answers 503",
    fail: (req) => (BASKET_TABLES.has(req.table) ? { status: 503, body: '{"message":"upstream connect error"}' } : null),
  },
  timeout: {
    says: "never answers (each request ended by the keeper's time limit)",
    fail: (req) => (BASKET_TABLES.has(req.table) ? 600_000 : null),
  },
  42703: {
    says: `answers 400/42703 (column baskets.${DRIFTED_COLUMN} is gone)`,
    fail: (req) =>
      req.table === "baskets" && req.method === "GET" && selectNames(req, DRIFTED_COLUMN)
        ? { status: 400, body: JSON.stringify({ code: "42703", details: null, hint: null, message: `column baskets.${DRIFTED_COLUMN} does not exist` }) }
        : null,
  },
})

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
 * A seeded ordinary table: 30 rows, 40% V3 DCA orders (the orders S-1 held), 20% untrusted Limit orders, the rest Limit
 * orders; per cycle, the rows whose canExecute turns true before it. Rows are built fresh for each world.
 */
export function ordinaryTable(seed, { size = 30, cycles = CYCLES } = {}) {
  const rnd = mulberry32(seed)
  const kinds = []
  for (let i = 0; i < size; i++) {
    const x = rnd()
    kinds.push(x < 0.4 ? "dca" : x < 0.6 ? "untrusted" : "limit")
  }
  const schedule = []
  for (let c = 0; c < cycles; c++) schedule.push(kinds.map((_k, i) => i).filter(() => rnd() < 0.15))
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

/**
 * Run the table's cycles on a world (its readiness schedule applied before each); what each cycle did. `legNonces`: the
 * signed nonces of the basket legs in the world (never to be asked or sent).
 */
export async function runCycles(world, table, { legNonces = new Set(), onCycle = null } = {}) {
  const out = []
  const byIndex = (i) => world.db.tables.orders.find((o) => o.order_data.nonce === String(1_000_000 + i + 1))
  table.kinds.forEach((k, i) => {
    if (k === "untrusted") world.chain.markUntrusted(byIndex(i))
  })
  for (let c = 0; c < table.schedule.length; c++) {
    for (const i of table.schedule[c]) world.chain.set(byIndex(i), { ready: true })
    const mark = { req: world.db.requests.length, calls: world.chain.calls.length, fills: world.chain.fills.length, logs: world.logs.length, tg: world.telegram.length }
    await world.cycle()
    const reqs = world.db.requests.slice(mark.req)
    const calls = world.chain.calls.slice(mark.calls)
    const fills = world.chain.fills.slice(mark.fills)
    const cycle = {
      // [goal 167 C] CHANGED EXPECTATION: A FILL'S ORDER PATCH CARRIES `&status=in.(active,executing)&select=id` (fill-condition.fixture.mjs):
      // taken off here and counted (`fillConditioned`, `fillPatches`); the test compares the count with main's fill patches
      // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): THE BOOT RECONCILE'S ONE READ OF THE MARKED ROWS PER PROCESS
      // (boot-marked-read.fixture.mjs) TAKEN OFF HERE TOO, counted in `bootMarkedReads` (main's: none)
      orders: withoutBootMarkedReads(reqs).filter((r) => r.table === "orders").map(undoFillCondition).map((r) => ({ method: r.method, search: r.search, body: r.body })),
      bootMarkedReads: reqs.filter(isBootMarkedRead).length,
      fillConditioned: conditionedFillPatches(reqs),
      fillPatches: fillPatches(reqs),
      calls: calls.map((x) => ({ kind: x.kind, ids: x.ids, gas: x.gas === undefined ? undefined : String(x.gas) })),
      fills: fills.map((f) => JSON.parse(JSON.stringify({ nonce: f.nonce, to: f.to, args: f.args }, big))),
      dcaFills: fills.filter((f) => table.kinds[Number(f.nonce) - 1_000_001] === "dca").length,
      legCalls: calls.flatMap((x) => (x.kind === "registry" ? [] : x.ids)).filter((n) => legNonces.has(String(n))),
      legFills: fills.filter((f) => legNonces.has(String(f.nonce))).length,
      // alert.js stamps a message with the test process's own wall clock (not the fixture's): that line is not a decision
      telegram: world.telegram.slice(mark.tg).map((m) => m.replace(/^Time: .*$/m, "Time: (wall clock)")),
      logs: world.logs.slice(mark.logs),
      scanLine: world.logs.slice(mark.logs).find((l) => l.includes("  scan trusted=")) ?? null,
      basketRequests: reqs.filter((r) => BASKET_TABLES.has(r.table)).length,
    }
    if (onCycle) cycle.extra = await onCycle(world, c)
    out.push(cycle)
  }
  return out
}

/** origin/main's executor.js (no basket code) on the table's ordinary rows. */
export async function runMain(table) {
  const loaded = await loadExecutor({ source: MAIN_COPY, exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  const world = createWorld({ loaded, rows: table.rows(), abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  return { cycles: await runCycles(world, table), world }
}

/**
 * This tree's executor.js, freshly loaded (a restart). For `timeout`, the copy whose one basket-db.js import names the
 * short-limit double (header). `exports`: what the test needs besides the defaults.
 */
export async function loadTree(kind, { exports = BASKET_EXPORTS } = {}) {
  const env = { TERASWAP_API_URL: FAKE_API_URL }
  if (kind !== "timeout") return loadExecutor({ exports, env, startAt: START })
  const dir = mkdtempSync(join(tmpdir(), "basket-db-short-limit-"))
  try {
    const real = new URL("./basket-db.js", import.meta.url).href
    const double = join(dir, "basket-db-short-limit.mjs")
    writeFileSync(
      double,
      [
        `import * as real from ${JSON.stringify(real)}`,
        `export * from ${JSON.stringify(real)}`,
        `export function createBasketDb(p) { return real.createBasketDb({ ...p, readTimeoutMs: ${SHORT_LIMIT_MS} }) }`,
        `export function probeBasketTables(p) { return real.probeBasketTables({ ...p, timeoutMs: ${SHORT_LIMIT_MS} }) }`,
        "",
      ].join("\n"),
    )
    const src = readFileSync(new URL("./executor.js", import.meta.url), "utf8")
    const imports = src.match(/^import \{[^}\n]*\} from "\.\/basket-db\.js"$/gm) ?? []
    assert.equal(imports.length, 1, "executor.js imports basket-db.js exactly once")
    const copy = join(dir, "executor.js")
    writeFileSync(copy, src.replace(imports[0], imports[0].replace('"./basket-db.js"', JSON.stringify(pathToFileURL(double).href))))
    return await loadExecutor({ source: copy, exports, env, startAt: START })
  } finally {
    // the copy was imported: the module stays loaded; the files are not needed any more
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * The tree's world: the tables there, `baskets` baskets (each with its three legs, basket_id set) in the database, the
 * failure in place from the boot probe on, the boot run (the probe, the capability). Returns the world and the legs'
 * signed nonces.
 */
export async function treeWorld(kind, table, { baskets = 0, exports = BASKET_EXPORTS, seedConfig = true, failFrom = "boot" } = {}) {
  const loaded = await loadTree(kind, { exports })
  const nowSec = Math.floor(loaded.clock.now / 1000)
  const made = []
  for (let seq = 1; seq <= baskets; seq++) made.push(makeBasket(seq, { firstBuy: "now", t0: nowSec - 100, cadence: 86_400, cycles: 6, weights: seq % 2 ? [2, 2, 1] : [1, 1, 1] }))
  const world = await basketWorld({ loaded, rows: table.rows(), baskets: made, boot: false })
  if (seedConfig) world.db.tables.keeper_runtime_config.push({ chain_id: 8453, updated_at: null })
  // every leg would execute if it were asked: only a pick may run it, and no read answers, so none may
  for (const m of made) for (const leg of m.legs) world.chain.set(leg, { ready: true })
  // `boot`: the failure is there from the boot probe on; `after-boot`: the probe answered, every later read fails
  if (failFrom === "boot") world.db.fail = FAILURES[kind].fail
  const bootAt = world.clock.now
  await world.run((mod) => mod.bootBaskets())
  if (failFrom === "after-boot") world.db.fail = FAILURES[kind].fail
  const legNonces = new Set(made.flatMap((m) => m.legs.map((l) => String(l.order_data.nonce))))
  return { world, legNonces, made, bootAt }
}

/** The worlds of one failure kind: 0 and 100 baskets with the failure from the boot probe on, and 100 baskets with it
 *  starting right after a good boot (the probe answered: the cycle's own read is what fails). */
export const WORLDS = Object.freeze([
  { baskets: 0, failFrom: "boot" },
  { baskets: 100, failFrom: "boot" },
  { baskets: 100, failFrom: "after-boot" },
])

/** What one failure kind looks like to the keeper: the reason its lines name, its table state, the cycle it alerts in. */
export function expectedOf(kind, failFrom) {
  const why = { 503: "http, HTTP 503", timeout: "timeout, HTTP -", 42703: "column-drift, HTTP 400" }[kind]
  // a column drift is its own state at once (and alerts at once); any other failure alerts after 10 cycles in a row
  const state = kind === "42703" ? "drift" : failFrom === "boot" ? "unknown" : "present"
  const alertAt = kind === "42703" ? 0 : BASKET_READ_FAILING_CYCLES - 1
  return { why, state, alertAt }
}

const ALERT = "Ops issue: basket-read-failing"

/**
 * The suite of one failure kind (one test file each: four worlds of 40 cycles stay under the mutation tool's 120 s per
 * file). origin/main runs the ordinary table once; this tree runs it in each of WORLDS.
 * @param {"503"|"timeout"|"42703"} kind
 * @param {{ describe: Function, test: Function, before: Function, beforeEach: Function, afterEach: Function }} t node:test
 */
export function failingReadSuite(kind, { describe, test, before, beforeEach, afterEach }, { seed = 5 } = {}) {
  const realRandom = Math.random
  beforeEach(() => {
    Math.random = () => 0
  })
  afterEach(() => {
    Math.random = realRandom
  })
  describe(`a restarted keeper whose every basket read ${FAILURES[kind].says}, ${CYCLES} cycles, against origin/main`, () => {
    const table = ordinaryTable(seed)
    let main = null
    before(async () => {
      const saved = Math.random
      Math.random = () => 0
      try {
        main = await runMain(table)
      } finally {
        Math.random = saved
      }
      // not vacuous: origin/main fills ordinary V3 DCA orders in this table, early and late
      const dca = main.cycles.map((c) => c.dcaFills)
      assert.ok(dca.slice(0, 2).reduce((a, b) => a + b, 0) >= 1, `origin/main filled no DCA order in its first 2 cycles: ${dca}`)
      assert.ok(dca.reduce((a, b) => a + b, 0) >= 10, `origin/main filled only ${dca.reduce((a, b) => a + b, 0)} DCA orders`)
    })

    for (const { baskets, failFrom } of WORLDS) {
      test(`${baskets} baskets, failing from ${failFrom === "boot" ? "the boot probe" : "the first cycle (the boot probe answered)"}: ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once`, { timeout: 120_000 }, async (t) => {
        const { world, legNonces, bootAt } = await treeWorld(kind, table, { baskets, failFrom })
        const { why, state, alertAt } = expectedOf(kind, failFrom)
        const health = []
        const tree = await runCycles(world, table, { legNonces, onCycle: (w) => ({ ...w.mod.stats.baskets }) })
        assert.equal(tree.length, main.cycles.length)
        for (let c = 0; c < tree.length; c++) {
          const m = main.cycles[c]
          const x = tree[c]
          // S-1: ordinary orders exactly as on origin/main; no leg asked or sent
          assert.deepEqual(x.legCalls, [], `cycle ${c}: a leg was asked with no read answered`)
          assert.equal(x.legFills, 0, `cycle ${c}: a leg was sent with no read answered`)
          assert.deepEqual(x.fills, m.fills, `cycle ${c}: the fills differ from origin/main's (DCA: ${x.dcaFills} here, ${m.dcaFills} on main)`)
          assert.deepEqual(x.calls, m.calls, `cycle ${c}: the eth_calls differ from origin/main's`)
          assert.deepEqual(x.orders, m.orders, `cycle ${c}: the orders requests differ from origin/main's`)
          assert.equal(m.bootMarkedReads, 0, `cycle ${c}: main read marked rows`) // [goal 184b §2] the one taken off above is this tree's
          assert.deepEqual([x.fillConditioned, m.fillConditioned], [m.fillPatches, 0], `cycle ${c}: every fill patch here carries the fill condition`)
          // S-3: the line is origin/main's line (the ADR-028 numbers unchanged) with the failure in its tail
          // [goal 162 C] CHANGED EXPECTATION: THE TAIL HAS ONE MORE NUMBER, `stopped=N` (LEGS OF THE ACTIVE BASKETS WHOSE ORDER IS
          // CANCELLED, EXPIRED OR FAILED WITH CHUNKS LEFT): 0 HERE, THE LEG ROWS ARE NOT READ
          // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
          // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
          assert.equal(x.scanLine, `${m.scanLine} baskets=0? decided=0 picks=0 blocked=0 held=${3 * baskets} stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=1`, `cycle ${c}: the scan line`)
          // /health says the same
          const h = x.extra
          assert.deepEqual(
            { tables: h.tables, baskets: h.baskets, fresh: h.fresh, decided: h.decided, picks: h.picks, blocked: h.blocked, held: h.held, basketReadErrors: h.basketReadErrors, failingCycles: h.failingCycles },
            { tables: state, baskets: 0, fresh: false, decided: 0, picks: 0, blocked: 0, held: 3 * baskets, basketReadErrors: 1, failingCycles: c + 1 },
            `cycle ${c}: /health stats.baskets`,
          )
          health.push(h.failingCycles)
          // the log names the failure by its kind and HTTP status only, and says what is true: ordinary orders go on
          const said = x.logs.filter((l) => / FAILED \(/.test(l) && l.includes("baskets: "))
          assert.equal(said.length, 1, `cycle ${c}: one failure line: ${said.join(" | ")}`)
          // compared as text, never as a pattern built from it (CodeQL js/incomplete-sanitization): the same check as the
          // match it replaces (that line's end, after either source of the read)
          const failure = `FAILED (${why}) -- no basket decision this cycle; ordinary orders go on`
          assert.ok([`baskets: basket read ${failure}`, `baskets: the tables' probe ${failure}`].some((t) => said[0].endsWith(t)), `cycle ${c}: the failure line: ${said[0]}`)
          // the alert: once, in its cycle; every other Telegram message is origin/main's
          const alerts = x.telegram.filter((m2) => m2.includes(ALERT))
          assert.equal(alerts.length, c === alertAt ? 1 : 0, `cycle ${c}: basket-read-failing alerts`)
          if (alerts.length) {
            assert.ok(alerts[0].includes(`has failed in ${c + 1} cycle(s) in a row (last: ${why})`), `cycle ${c}: the alert's text: ${alerts[0]}`)
            assert.ok(alerts[0].includes("ordinary orders go on"))
          }
          assert.deepEqual(x.telegram.filter((m2) => !m2.includes(ALERT)), m.telegram, `cycle ${c}: the other Telegram messages`)
        }
        assert.deepEqual(world.db.tables.basket_ticks, [], "nothing was decided")
        // [goal 158b §3] S-2 on the same paths: tables unknown, nothing is stored; otherwise exactly one false, and nothing
        // true after it (cycle c starts 30 s x c after the boot).
        // [goal 158c §1, A118b R2-1] CHANGED EXPECTATION (S-2's assertion only; S-1 and S-3 above are unchanged): THE FALSE
        // IS WRITTEN WHEN THE RUN OF FAILED READS IS 5 MINUTES OLD (CYCLE 10, THE FIRST FAILED READ BEING CYCLE 0's), NOT
        // IN THE CYCLE OF THE ALERT (which still counts 10 cycles: cycle 9); column drift is still false at once (cycle 0)
        const writes = world.db.writes().filter((w) => w.table === "keeper_runtime_config" && w.body && "basket_capable" in w.body).map((w) => [w.body.basket_capable, w.body.basket_capable_at])
        if (state === "unknown") assert.deepEqual(writes, [], "tables unknown: basket_capable is not written")
        else {
          const falseAt = new Date(bootAt + (kind === "42703" ? 0 : BASKET_READ_FAILING_MS)).toISOString()
          assert.deepEqual(writes.filter((w) => w[0] === false), [[false, falseAt]], `basket_capable writes: ${JSON.stringify(writes)}`)
          assert.deepEqual(writes.at(-1), [false, falseAt])
        }
        const lines = world.logs.join("\n")
        assert.ok(!lines.includes("does not exist") && !lines.includes("upstream connect error"), "no database text in a log line")
        if (kind === "42703") assert.ok(world.logs.some((l) => l.includes("baskets: COLUMN DRIFT on chain 8453 (")))
        t.diagnostic(`${kind}, ${baskets} baskets, from ${failFrom}: DCA fills per cycle (both) ${JSON.stringify(main.cycles.map((c) => c.dcaFills))}; all fills ${JSON.stringify(main.cycles.map((c) => c.fills.length))}; alert in cycle ${alertAt}`)
      })
    }
  })
}
