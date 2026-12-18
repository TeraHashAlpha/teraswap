// [ADR-028 §4.5 / goal 150 hard rule] "The execution path (lock, second canExecute, router constraint, deviation
// guard, oracle floor, freeze, retry ladder, ADR-024 quorum, ADR-026) is not weakened: a differential over seeded
// ready orders gives the same decisions as main."
//
// The BEHAVIOUR half of the proof (the text half is execution-path-unchanged.test.mjs). The same seeded table is
// put before two keepers: origin/main's executor.js as it was when this branch was cut (the frozen copy
// fixtures/executor.main-03308a89.js.txt) and the executor.js of this tree. Each runs ONE cycle against its own
// copy of the same fake database, chain, swap API and price sources. For every order that is READY (canExecute
// answers true), everything the keeper decided about it must be identical:
//   - the writes to its row, in order, body for body (the lock, a status, the retry ladder's count, the infra-miss
//     trail, the fill's patch);
//   - the path's own canExecute asks, the transaction it sent (executor, struct, signature, calldata), the
//     order_executions row it stored;
//   - the row as it stands afterwards, the log lines that name the order, and the ops alerts that name it.
// The cases, drawn per order from the seed: a pinned Limit that fills; one whose stored route does not hash to
// the signed hash; one whose transaction reverts on-chain; one whose receipt cannot be read; one inside a retry
// backoff; a DCA that fills through the price quorum, the oracle floor and the deviation guard; a DCA whose
// built output breaks the floor; one with no price quorum; one whose swap API answers 503 (ours) or NO_ROUTE
// (the order's); one whose committed route has drifted from the best quote; a frozen cycle; gas in the ELEVATED
// band (only urgent orders go) and above the ceiling (the cycle stops); more ready orders than MAX_BATCH.
// Orders that are NOT ready are in every table too: main locks, asks and unlocks them, this tree does not touch
// them, and both leave them exactly as they were.
//
// What is NOT compared, because it is this change: the scan's own eth_calls, the `First order:` debug line of
// main's 15-row read (it names whichever row came first; that read is what this change replaces), the one log
// line this tree adds when a sent transaction's outcome could not be read (the order is then held for
// reconcile), and the order in
// which the two keepers take ready rows when the table mixes trusted and untrusted rows (main: created_at; here:
// the ready list). Tables that test MAX_BATCH and the gas stop are all-trusted, where the two orders coincide,
// and there the sequence of fills is compared too.
//
// Run: node --test contracts/order-engine/executor/execution-path-differential.test.mjs

import { conditionedFillPatches, fillPatches, undoFillCondition } from "./fill-condition.fixture.mjs"
import { conditionedMoves, statusMoves, undoStatusCondition } from "./status-condition.fixture.mjs"
import { test, describe, before } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, ROUTER, USDC, WETH, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { computeNetChunkAmount } from "./swap-route.js"

const MAIN_COPY = new URL("./fixtures/executor.main-03308a89.js.txt", import.meta.url)
const UNPRICED = "0x00000000000000000000000000000000000dead1" // a token no price source knows
const START = Date.parse("2026-12-01T00:00:00.000Z")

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

let rowSeq = 0
/** A row with an id whose first 8 characters are its own (the keeper's log lines name an order by them). */
function row(options = {}) {
  const n = ++rowSeq
  const r = makeRow(n, options)
  r.id = `${(0xd1f00000 + n).toString(16)}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
  return r
}

const LIMIT_CASES = ["fills", "bad-route", "tx-reverts", "receipt-unreadable", "in-backoff", "not-ready"]
const DCA_CASES = ["fills", "floor-breach", "no-quorum", "api-503", "api-no-route", "drifted", "not-ready"]

/**
 * A seeded table. Returns the rows and `apply(world)`, which puts a world in the state the cases need (the same
 * call is made on main's world and on this tree's).
 */
function buildScenario({ seed, size, mixed = false, dca = false, dcaShare = 0.5, frozen = false, gasPrice = null, limitCases = LIMIT_CASES, readyBias = 0.75 }) {
  const rnd = mulberry32(seed)
  const pick = (list) => list[Math.floor(rnd() * list.length)]
  const specs = []
  for (let i = 0; i < size; i++) {
    const isDca = dca && rnd() < dcaShare
    const untrusted = mixed && rnd() < 0.4
    let kase = isDca ? pick(DCA_CASES) : pick(limitCases)
    if (kase === "not-ready" && rnd() < readyBias) kase = "fills"
    const tokenIn = untrusted ? `0x${(0xbad000 + i).toString(16).padStart(40, "0")}` : USDC
    const options = isDca ? { type: "dca", tokenIn, tokenOut: kase === "no-quorum" ? UNPRICED : WETH } : { tokenIn }
    // one order close to its expiry: URGENT for the gas tiers
    if (!isDca && rnd() < 0.15) options.expiry = Math.floor(START / 1000) + 3_000
    const r = row(options)
    if (isDca) {
      const amount = String(4_000_000 + 4 * (i + 1) * 1_000) // a distinct chunk per DCA row: the fake API tells them apart by it
      r.amount_in = amount
      r.order_data.amountIn = amount
    }
    if (kase === "bad-route") r.order_data.routerData = "0xdeadbeef"
    if (kase === "in-backoff") {
      r.consecutive_failures = 3
      r.last_attempt_at = new Date(START - 5_000).toISOString()
    }
    specs.push({ row: r, kase, isDca, untrusted })
  }
  const apply = (world) => {
    world.api.prices.delete(UNPRICED)
    const swapCase = new Map()
    for (const { row: r, kase, isDca, untrusted } of specs) {
      if (untrusted) world.chain.markUntrusted(r)
      world.chain.set(r, { ready: kase !== "not-ready", txReverts: kase === "tx-reverts" })
      if (isDca) swapCase.set(computeNetChunkAmount({ amountIn: r.order_data.amountIn, dcaTotal: 4, execCount: 0, isDca: true }), kase)
    }
    const fair = world.api.swap
    world.api.swap = (body) => {
      const kase = swapCase.get(String(body.amount))
      if (kase === "api-503") return { status: 503, json: { error: "upstream unavailable" } }
      if (kase === "api-no-route") return { status: 422, json: { error: "No route found", code: "NO_ROUTE" } }
      const r = fair(body)
      if (kase === "floor-breach" && r.status === 200) r.json.toAmount = (BigInt(r.json.toAmount) / 2n).toString()
      if (kase === "drifted" && r.status === 200) r.json.toAmount = ((BigInt(r.json.toAmount) * 985n) / 1000n).toString()
      return r
    }
    const unreadable = new Set(specs.filter((s) => s.kase === "receipt-unreadable").map((s) => String(s.row.order_data.nonce)))
    const sent = new Map() // tx hash -> nonce, learnt when the transaction is sent
    world.chain.fail = (info) => {
      if (info.method === "waitForTransactionReceipt") {
        const fill = world.chain.fills.find((f) => f.hash === info.ids[0])
        if (fill && unreadable.has(fill.nonce)) return Object.assign(new Error("The request took too long to respond."), { name: "TimeoutError" })
      }
      void sent
      return null
    }
    if (frozen) world.db.tables.circuit_breaker[0] = { id: "dca", frozen: true, reason: "differential" }
    if (gasPrice !== null) world.chain.gasPrice = gasPrice
  }
  return { rows: specs.map((s) => s.row), specs, apply }
}

const big = (_k, v) => (typeof v === "bigint" ? `${v}n` : v)

/** Everything the keeper decided about one order in the cycle just run. */
function decisionsFor(world, spec) {
  const r = spec.row
  const nonce = String(r.order_data.nonce)
  const tag = r.id.slice(0, 8)
  const fill = world.chain.fills.find((f) => f.nonce === nonce)
  return {
    // [goal 167 C] CHANGED EXPECTATION: A FILL'S ORDER PATCH CARRIES `&status=in.(active,executing)&select=id` (fill-condition.fixture.mjs):
    // taken off here; the table's run counts it against main's fill patches
    // [goal 184 C2] CHANGED EXPECTATION: A KEEPER STATUS MOVE CARRIES THE STATUS IT REPLACES (status-condition.fixture.mjs): taken
    // off here too; counted against main's moves below
    writes: world.db.writes().map(undoFillCondition).map(undoStatusCondition).filter((w) => w.table === "orders" && w.search.includes(`id=eq.${r.id}`)).map((w) => ({ search: w.search, body: w.body })),
    // [goal 150c R2-1(b)] the scan's first-contact write names its rows in one `id=in.(...)` list (one write per 100 rows)
    firstContact: world.db.writes().filter((w) => w.table === "orders" && w.search.includes("id=in.(") && decodeURIComponent(w.search).includes(r.id)).map((w) => ({ search: decodeURIComponent(w.search), body: w.body })),
    pathAsks: world.chain.calls.filter((c) => c.kind === "path" && c.ids[0] === nonce).map((c) => c.to),
    sent: fill ? JSON.parse(JSON.stringify({ to: fill.to, args: fill.args }, big)) : null,
    executions: world.db.tables.order_executions.filter((e) => e.order_id === r.id).map(({ id: _id, ...rest }) => rest),
    final: world.db.row(r.id),
    logs: world.logs.filter((l) => l.includes(tag) && !l.includes("the next cycle records what the chain says") && !l.includes("First order: id=")),
    alerts: world.telegram.filter((t) => t.includes(r.id)).map((t) => t.split("\n").filter((line) => line.startsWith("🛠️") || line.startsWith("Detail:")).join("\n")),
  }
}

describe("the same ready orders, origin/main's keeper and this one: the same decisions", () => {
  let main
  let now
  before(async () => {
    const exports = [...DEFAULT_EXPORTS, ...ABI_EXPORTS]
    main = await loadExecutor({ source: MAIN_COPY, exports, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
    // [goal 150b R5.3] This tree with its ops-alert cooldown OFF (OPS_ALERT_COOLDOWN_MS=0, every alert sends, as on
    // main): the cooldown changes which alerts are DELIVERED, not what the path decides, and it is proven in its own
    // test (ops-alert-cooldown.test.mjs). With it on, the second alert of a kind in a table would be held back here.
    now = await loadExecutor({ exports, env: { TERASWAP_API_URL: FAKE_API_URL, OPS_ALERT_COOLDOWN_MS: "0" }, startAt: START })
  })

  // [goal 150b R5.2] THE ONE CHANGED DECISION OF THE PATH, UNDER ITS OWN HEADING: an order whose own stored route can
  // never be used ("pinned route unusable"; the case `bad-route`) walks the retry ladder (an `order` miss: counted,
  // backoff, failed at the cap) instead of going straight back to `active`. `r52` counts those rows; nothing else may
  // differ.
  // [goal 150c R2-1(b)] CHANGED HEADING: THE CASE `bad-route` NOW SITS UNDER R5.1 (`r51`): the scan fails such an order at
  // first contact (failed / route_not_committed: one write per 100 rows, no lock, no path ask, no alert), so it never
  // reaches the path and its R5.2 ladder. `r52` is gone: no row of these tables reaches R5.2's ladder (it is met on the
  // cycle by own-refusals-cycle.test.mjs, router-data-mismatch). Nothing else may differ.
  const totals = { scenarios: 0, ready: 0, byCase: {}, fills: 0, r51: {} }

  /** Run one cycle of each keeper on the scenario and compare every ready order's decisions. */
  async function compare(scenario, { compareFillOrder = false } = {}) {
    const realRandom = Math.random
    Math.random = () => 0
    try {
      const worlds = []
      for (const loaded of [main, now]) {
        loaded.clock.now = START
        loaded.logs.length = 0
        const world = createWorld({ loaded, rows: scenario.rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
        scenario.apply(world)
        await world.cycle()
        worlds.push(world)
      }
      const [onMain, onNow] = worlds
      assert.deepEqual(onNow.db.unexpected, [], "this tree sent the fake database a request it does not model")
      totals.scenarios++
      for (const spec of scenario.specs) {
        const a = decisionsFor(onMain, spec)
        const b = decisionsFor(onNow, spec)
        if (spec.kase === "not-ready") {
          // main locked, asked and unlocked it; this tree never touched it; both leave the row as it was
          assert.deepEqual({ ...b.final, updated_at: 0 }, { ...a.final, updated_at: 0 }, `a row that is not ready ended differently (${spec.row.id})`)
          assert.equal(b.final.status, "active")
          assert.deepEqual(b.writes, [], "this tree wrote to a row that is not ready")
          assert.equal(b.sent, null)
          continue
        }
        totals.ready++
        const name = `${spec.isDca ? "dca" : "limit"}:${spec.kase}${spec.untrusted ? " (untrusted)" : ""}`
        if (spec.kase === "bad-route") {
          // [goal 150c R2-1(b)] CHANGED EXPECTATION, UNDER R5.1: main locks it, asks the path, refuses the pinned route,
          // alerts and puts it straight back to `active` (round 2: the same, through the ladder). Here the scan fails it
          // at first contact: one `id=in.(...)` write, `failed` / route_not_committed; no lock, no path ask, no
          // transaction, no execution row, no alert; at most the chunk's one log line names it (it names 3 rows).
          totals.r51[name] = (totals.r51[name] ?? 0) + 1
          assert.equal(a.writes.length, 2, "main: the lock and the unlock")
          assert.equal(a.pathAsks.length, 1, "main: the path asked")
          assert.ok(a.alerts.some((t) => t.includes("pinned-route-unusable")), "main: the alert")
          assert.deepEqual([b.writes, b.pathAsks, b.sent, b.executions, b.alerts], [[], [], null, a.executions, []], `R5.1 ${name} ${spec.row.id}`)
          assert.deepEqual(a.executions, [])
          assert.equal(b.firstContact.length, 1, "one first-contact write names it")
          assert.match(b.firstContact[0].search, /^\?id=in\.\([^)]+\)&status=eq\.active&chain_id=eq\.8453$/)
          assert.deepEqual({ ...b.firstContact[0].body, updated_at: 0 }, { status: "failed", error: "route_not_committed", updated_at: 0 })
          assert.deepEqual({ ...b.final, status: a.final.status, error: a.final.error, updated_at: 0 }, { ...a.final, updated_at: 0 })
          assert.deepEqual([b.final.status, b.final.error], ["failed", "route_not_committed"])
          assert.ok(b.logs.length <= 1 && b.logs.every((l) => l.includes("FAILED -- reason=route_not_committed")), b.logs.join("\n"))
          continue
        }
        assert.deepEqual(b.firstContact, [], `${name} ${spec.row.id}: failed at first contact`)
        totals.byCase[name] = (totals.byCase[name] ?? 0) + 1
        for (const part of ["writes", "pathAsks", "sent", "executions", "final", "logs", "alerts"]) {
          assert.deepEqual(b[part], a[part], `${name} ${spec.row.id}: ${part} differ from origin/main's`)
        }
      }
      assert.deepEqual([conditionedFillPatches(onNow.db.requests), conditionedFillPatches(onMain.db.requests)], [fillPatches(onMain.db.requests), 0], "every fill patch here carries the fill condition")
      // [goal 184 C2] every status move here carries the status it replaces (the per-order `writes` above compare each one with
      // main's, the condition taken off). Counted on this keeper's own moves: main 03308a89's path also unlocked rows this
      // tree's scan never hands it (the not-ready case), which the per-order comparison already allows for.
      assert.deepEqual([conditionedMoves(onNow.db.requests), conditionedMoves(onMain.db.requests)], [statusMoves(onNow.db.requests), 0], "[goal 184 C2] every status move here carries the status it replaces")
      assert.equal(onNow.chain.fills.length, onMain.chain.fills.length, "the two keepers executed a different number of orders")
      assert.deepEqual([...onNow.chain.fills.map((f) => f.nonce)].sort(), [...onMain.chain.fills.map((f) => f.nonce)].sort())
      if (compareFillOrder) assert.deepEqual(onNow.chain.fills.map((f) => f.nonce), onMain.chain.fills.map((f) => f.nonce), "the fills came in a different order")
      assert.deepEqual([...onNow.api.requests].sort(), [...onMain.api.requests].sort(), "the two keepers sent the swap API different requests")
      totals.fills += onNow.chain.fills.length
      return { onMain, onNow }
    } finally {
      Math.random = realRandom
    }
  }

  test("12 all-trusted Limit tables (6 to 12 orders): every case, and the fills in the same order", async () => {
    for (let i = 0; i < 12; i++) {
      const scenario = buildScenario({ seed: 0xa000 + i, size: 6 + (i % 7), readyBias: 0.6 })
      const { onNow } = await compare(scenario, { compareFillOrder: true })
      // at most 5 EXECUTIONS per cycle; a transaction that reverted or whose receipt was not read is sent too
      assert.ok(onNow.db.tables.order_executions.length <= 5)
    }
  })

  test("more ready orders than MAX_BATCH: both stop at 5, the same 5", async () => {
    for (let i = 0; i < 3; i++) {
      const scenario = buildScenario({ seed: 0xb000 + i, size: 13, limitCases: ["fills"], readyBias: 1 })
      const { onMain, onNow } = await compare(scenario, { compareFillOrder: true })
      assert.equal(onMain.chain.fills.length, 5)
      assert.equal(onNow.chain.fills.length, 5)
    }
  })

  // At most 5 orders per table: with more, MAX_BATCH could stop the two keepers at different orders, because they
  // take a mixed table in a different sequence (the header says why); the cap itself is compared in the test above.
  test("16 tables mixing trusted and untrusted orders (3 to 5 orders each): the same decisions per order", async () => {
    for (let i = 0; i < 16; i++) {
      const scenario = buildScenario({ seed: 0xc000 + i, size: 3 + (i % 3), mixed: true, limitCases: ["fills", "bad-route", "tx-reverts", "receipt-unreadable", "in-backoff", "not-ready"], readyBias: 0.5 })
      await compare(scenario)
    }
  })

  test("8 tables with DCA orders: quorum, floor, deviation, the swap API's two kinds of miss", async () => {
    for (let i = 0; i < 8; i++) {
      await compare(buildScenario({ seed: 0xd000 + i, size: 5, dca: true, limitCases: ["fills", "bad-route", "not-ready"], readyBias: 0.4 }))
    }
  })

  test("a frozen cycle: every DCA order is delayed, Limit orders go on", async () => {
    for (let i = 0; i < 3; i++) {
      const { onMain, onNow } = await compare(buildScenario({ seed: 0xe000 + i, size: 6, dca: true, dcaShare: 0.7, frozen: true, limitCases: ["fills"], readyBias: 1 }))
      for (const world of [onMain, onNow]) assert.ok(world.logs.some((l) => l.includes("DCA execution FROZEN -- delaying")), world.logs.join("\n"))
    }
  })

  test("gas in the ELEVATED band (only urgent orders go) and above the ceiling (the cycle stops at the first order)", async () => {
    for (let i = 0; i < 3; i++) {
      const elevated = await compare(buildScenario({ seed: 0xf000 + i, size: 8, limitCases: ["fills"], readyBias: 1, gasPrice: 100_000_000n }), { compareFillOrder: true })
      assert.ok(elevated.onNow.logs.some((l) => l.includes("skipped by gas tier")))
      const above = await compare(buildScenario({ seed: 0xf100 + i, size: 8, limitCases: ["fills"], readyBias: 1, gasPrice: 5_000_000_000n }), { compareFillOrder: true })
      assert.equal(above.onNow.chain.fills.length, 0)
      assert.equal(above.onNow.chain.calls.filter((c) => c.kind === "path").length, 1, "above the gas ceiling exactly one order is tried, as on main")
    }
  })

  test("the comparison was not empty: every case was met among the ready orders", (t) => {
    t.diagnostic(`DIFFERENTIAL ${JSON.stringify(totals)}`)
    assert.ok(totals.scenarios >= 48, `${totals.scenarios} tables`)
    assert.ok(totals.ready >= 200, `${totals.ready} ready orders compared`)
    assert.ok(totals.fills >= 100, `${totals.fills} transactions sent`)
    // [goal 150b R5.2] CHANGED EXPECTATION: "limit:bad-route" MOVED FROM THE LIST OF IDENTICAL CASES TO ITS OWN HEADING
    // (r52), where its one changed decision is asserted row by row.
    // [goal 150c R2-1(b)] CHANGED EXPECTATION: THAT HEADING IS NOW R5.1 (r51), THE FIRST-CONTACT FAILURE.
    for (const name of [
      "limit:fills", "limit:tx-reverts", "limit:receipt-unreadable", "limit:in-backoff",
      "limit:fills (untrusted)", "limit:tx-reverts (untrusted)",
      "dca:fills", "dca:floor-breach", "dca:no-quorum", "dca:api-503", "dca:api-no-route", "dca:drifted",
    ]) {
      assert.ok((totals.byCase[name] ?? 0) >= 1, `no ready order of the case ${name} was compared`)
    }
    assert.ok((totals.r51["limit:bad-route"] ?? 0) >= 1, "no R5.1 row (no usable stored route, failed at first contact) was compared")
    assert.deepEqual(Object.keys(totals).sort(), ["byCase", "fills", "r51", "ready", "scenarios"], "a heading other than R5.1")
  })
})
