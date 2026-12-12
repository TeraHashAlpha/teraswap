// [goal 158 details D] Capability at boot (D.1), the scan line and /health (D.2), the alerts (D.3). The shipped cycle
// (executor.js under the cycle fixture) wherever the keeper's own wiring is what is proved; the modules alone for the
// self-check's refusals and the journal read again.
//
// Run: node --test contracts/order-engine/executor/basket-visibility.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { FAKE_API_URL, FAKE_SUPABASE_URL, createFakeDb, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { BASE, makeBasket, v3OrderHash } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { coordinateBasket } from "./basket-coordinator.js"
import { SELF_CHECK_KNOWN_PICKS, basketSelfCheck } from "./basket-selfcheck.js"
import { createBasketDb } from "./basket-db.js"
import { BLOCKED_TICKS_TO_ALERT, createBasketClock, createBasketStep, createBasketTables } from "./basket-wiring.js"
import { formatScanLine, emptyScanStats } from "./scan-housekeeping.js"

const T = 86_400
const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

const EXPORTS = BASKET_EXPORTS
const capabilityWrites = (world) => world.db.writes().filter((w) => w.table === "keeper_runtime_config" && w.body && "basket_capable" in w.body)
const opsAlerts = (world, kind) => world.telegram.filter((t) => t.includes(`Ops issue: ${kind}`))

async function worldWith({ tables = "present", extraVars = {}, basketOpts = {}, rows = [], seedConfig = true } = {}) {
  const { loaded, nowSec } = await loadedAt(EXPORTS, extraVars)
  const b = makeBasket(1, { firstBuy: "now", t0: nowSec - 100, cadence: T, ...basketOpts })
  const world = await basketWorld({ loaded, rows, baskets: [b], tables, boot: false })
  if (seedConfig) world.db.tables.keeper_runtime_config.push({ chain_id: 8453, updated_at: null })
  await world.run((mod) => mod.bootBaskets())
  return { world, ...b }
}

describe("D.1: basket_capable at boot", () => {
  test("the self-check passes on every chain the keeper serves, with the known answer", async () => {
    for (const chainId of [1, 8453, 42161]) assert.deepEqual(await basketSelfCheck({ chainId }), { ok: true, reason: "a fixture basket decided in memory as known: one row, the same picks again, none while in flight" })
    assert.deepEqual(SELF_CHECK_KNOWN_PICKS.map((p) => `${p.leg}/${p.slot}/${p.kind}`), ["0/1/select", "1/1/catchup", "2/1/catchup"])
  })

  test("a coordinator that answers otherwise fails the self-check, with the reason", async () => {
    const wrap = (change) => async (input, deps) => change(await coordinateBasket(input, deps), input, deps)
    const cases = [
      [wrap((r) => ({ ...r, picks: r.picks.slice(1) })), /differ from the known answer/],
      [wrap((r) => ({ ...r, failClosed: true, reason: "price_error", picks: [] })), /refused \(price_error\)/],
      [async () => { throw new TypeError("boom") }, /the self-check failed \(TypeError\)/],
      [wrap(async (r, input, deps) => (input.inFlight.length > 0 ? { ...r, picks: [{ orderId: input.orders[0].id, leg: 0, tick: 0, slot: 1, kind: "select" }] } : r)), /offered while its leg is in flight/],
      [wrap(async (r, input, deps) => { if (r.wrote.length === 0) await deps.db.insertTick({ tick: 1 }); return r }), /decided twice/],
    ]
    for (const [coordinate, reason] of cases) {
      const got = await basketSelfCheck({ chainId: 8453, coordinate })
      assert.equal(got.ok, false)
      assert.match(got.reason, reason)
    }
  })

  test("V3 executor configured, both tables answered, self-check passed: basket_capable=true is published, with the reason", async () => {
    const { world } = await worldWith()
    assert.deepEqual(capabilityWrites(world).map((w) => [w.search.replace(/^\?/, "").split("&")[0], w.body.basket_capable]), [["chain_id=eq.8453", true]])
    assert.equal(world.db.tables.keeper_runtime_config[0].basket_capable, true)
    // [goal 158b §4] CHANGED EXPECTATION: THE REASON ALSO SAYS `the chain is in BASKET_CHAINS` (a condition since round 2)
    assert.ok(world.logs.some((l) => l.includes("baskets: basket_capable=true on chain 8453 (a V3 executor is configured, both basket tables answered, the coordinator's self-check passed, the chain is in BASKET_CHAINS)")))
  })

  test("the self-check fails (executor.js loaded with a double of its one self-check import): basket_capable=false is published, with the reason", async () => {
    // [goal 158 commit 6] No hook in shipped code: a copy of THIS executor.js whose one import of basket-selfcheck.js
    // names a double that refuses. The boot must publish false and say why (the mutant: the publish ignores the check).
    const dir = mkdtempSync(join(tmpdir(), "basket-selfcheck-double-"))
    try {
      const double = join(dir, "selfcheck-double.mjs")
      writeFileSync(double, 'export async function basketSelfCheck() { return { ok: false, reason: "the test double refuses" } }\n')
      const src = readFileSync(new URL("./executor.js", import.meta.url), "utf8")
      const from = 'import { basketSelfCheck } from "./basket-selfcheck.js"'
      assert.equal(src.split(from).length, 2, "executor.js imports the self-check exactly once")
      const copy = join(dir, "executor.js")
      writeFileSync(copy, src.replace(from, `import { basketSelfCheck } from "${pathToFileURL(double).href}"`))
      const loaded = await loadExecutor({ source: copy, exports: EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL } })
      const nowSec = Math.floor(loaded.clock.now / 1000)
      const b = makeBasket(1, { firstBuy: "now", t0: nowSec - 100, cadence: T })
      const world = await basketWorld({ loaded, baskets: [b], boot: false })
      world.db.tables.keeper_runtime_config.push({ chain_id: 8453, updated_at: null })
      await world.run((mod) => mod.bootBaskets())
      assert.deepEqual(capabilityWrites(world).map((w) => w.body.basket_capable), [false])
      assert.equal(world.db.tables.keeper_runtime_config[0].basket_capable, false)
      assert.ok(world.logs.some((l) => l.includes("baskets: basket_capable=false on chain 8453 (the coordinator's self-check failed: the test double refuses)")), world.logs.join("\n"))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("no V3 executor configured: basket_capable=false is published, with the reason", async () => {
    const { world } = await worldWith({ extraVars: { ORDER_EXECUTOR_V3_ADDRESS: "" } })
    assert.deepEqual(capabilityWrites(world).map((w) => w.body.basket_capable), [false])
    assert.ok(world.logs.some((l) => l.includes("baskets: basket_capable=false on chain 8453 (no V3 executor is configured)")))
  })

  // [goal 158b §5 / A118 S-5] CHANGED EXPECTATION: WITH THE TABLES MISSING THE BOOT SAYS EXACTLY ONE BASKET LINE (THE
  // TABLES' OWN, C.3); THE SECOND LINE `basket_capable NOT published ... (the basket tables are missing)` IS GONE.
  test("tables missing: nothing is published (the column is the same migration's); the boot says ONE basket line", async () => {
    const { world } = await worldWith({ tables: "missing" })
    assert.deepEqual(capabilityWrites(world), [])
    const lines = world.logs.filter((l) => l.includes("baskets:"))
    assert.equal(lines.length, 1, lines.join("\n"))
    assert.match(lines[0], /baskets: tables missing on chain 8453 \(.*migration 20261116120000 not applied\) -- Split DCA is off: /)
  })

  test("no keeper_runtime_config row: the boot log says it was NOT stored", async () => {
    const { world } = await worldWith({ seedConfig: false })
    assert.ok(world.logs.some((l) => l.includes("basket_capable=true on chain 8453") && l.includes("-- NOT stored: no keeper_runtime_config row for this chain")))
  })
})

describe("D.2: the scan line and /health", () => {
  // [goal 158b §2, A118 S-3] CHANGED EXPECTATION: SIX FIELDS AT THE END, NOT FOUR (`held`, `basket_read_errors`), AND
  // `baskets=N?` WHEN THE COUNT IS THE LAST GOOD ONE (this cycle's basket read failed or did not run).
  // [goal 162 C] CHANGED EXPECTATION: SEVEN FIELDS, `stopped=N` (LEGS WHOSE ORDER IS CANCELLED, EXPIRED OR FAILED WITH CHUNKS
  // LEFT) BETWEEN `held` AND `basket_read_errors`.
  test("formatScanLine: no basket numbers = the line before, exactly; with them, seven fields at the end; `?` when not fresh", () => {
    const s = { ...emptyScanStats(400), trusted: 3, trustedAsked: 3, ready: 1, executed: 1 }
    const before = "scan trusted=3 asked=3 untrusted=0 asked=0 pool=0/400 ready=1 executed=1 failed_unexecutable=0 read_errors=0"
    assert.equal(formatScanLine(s), before)
    assert.equal(formatScanLine(s, null), before)
    // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
    // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
    assert.equal(formatScanLine(s, { baskets: 2, fresh: true, decided: 1, picks: 3, blocked: 1, held: 4, stopped: 2, chainAhead: 3, basketReadErrors: 0 }).includes(" stopped=2 chain_ahead=3 unfunded=0 basket_read_errors=0"), true)
    assert.equal(formatScanLine(s, { baskets: 2, fresh: true, decided: 1, picks: 3, blocked: 1, held: 4, stopped: 2, chainAhead: 0, unfunded: 2, basketReadErrors: 0 }).includes(" chain_ahead=0 unfunded=2 basket_read_errors=0"), true)
    assert.equal(formatScanLine(s, { baskets: 2, fresh: true, decided: 1, picks: 3, blocked: 1, held: 4, stopped: 2, basketReadErrors: 0 }), `${before} baskets=2 decided=1 picks=3 blocked=1 held=4 stopped=2 chain_ahead=0 unfunded=0 basket_read_errors=0`)
    assert.equal(formatScanLine(s, { baskets: 12, fresh: false, decided: 0, picks: 0, blocked: 0, held: 36, basketReadErrors: 1 }), `${before} baskets=12? decided=0 picks=0 blocked=0 held=36 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=1`)
    assert.equal(formatScanLine(s, { baskets: 0, fresh: false, basketReadErrors: 1 }), `${before} baskets=0? decided=0 picks=0 blocked=0 held=0 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=1`)
    // [goal 158c §2] the step reached its deadline: ` basket_deadline=1` last; absent otherwise (0 or no field)
    // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
    // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
    assert.equal(formatScanLine(s, { baskets: 20, fresh: true, decided: 2, picks: 3, blocked: 18, held: 57, basketReadErrors: 0, deadline: 1 }), `${before} baskets=20 decided=2 picks=3 blocked=18 held=57 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=0 basket_deadline=1`)
    assert.equal(formatScanLine(s, { baskets: 2, fresh: true, decided: 1, picks: 3, blocked: 1, held: 4, basketReadErrors: 0, deadline: 0 }), `${before} baskets=2 decided=1 picks=3 blocked=1 held=4 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=0`)
  })

  test("tables present: the cycle's line ends with the basket numbers; /health stats.baskets has them and the capability", async () => {
    const { world } = await worldWith({ rows: [makeRow(1)] })
    for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
    await world.cycle()
    const picks = world.db.tables.basket_ticks[0].picks.length
    assert.ok(picks >= 1)
    const line = world.lastLine("scan ")
    // [goal 158b §2] CHANGED EXPECTATION: THE TAIL ENDS `held=N basket_read_errors=0`; /health HAS `fresh`, `held`,
    // `basketReadErrors` (WAS `readErrors`) AND `failingCycles`. The three legs: the picks go to the scan, the rest held.
    // [goal 162 C] CHANGED EXPECTATION: `stopped=0` ON THE LINE AND `stopped: 0` IN /health
    // [goal 167 A.6] CHANGED EXPECTATION: `chain_ahead=N` BETWEEN `stopped` AND `basket_read_errors` (LEGS FOUND, JUST BEFORE THEIR SEND, WITH THE EXECUTOR COUNTING MORE FILLS THAN THE DATABASE).
    // [goal 167 B] CHANGED EXPECTATION: `unfunded=N` AFTER `chain_ahead` (LEGS WHOSE OWNER WAS SHORT OF BALANCE OR ALLOWANCE AT THE SEND'S GAS ESTIMATE THIS CYCLE).
    assert.ok(line.endsWith(` baskets=1 decided=1 picks=${picks} blocked=0 held=${3 - picks} stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=0`), line)
    const b = world.mod.stats.baskets
    // [goal 158b §3] CHANGED EXPECTATION: /health ALSO HAS `capableAt`, the stamp of what this process last stored
    assert.match(b.capableAt, /^2026-12-01T/)
    // [goal 158c §2] CHANGED EXPECTATION: /health ALSO HAS `basketDeadline` (0: the step did not reach its deadline)
    // [goal 167 A.6] CHANGED EXPECTATION: /health ALSO HAS `chainAhead` (0: no leg found with the chain ahead this cycle)
    // [goal 167 B] CHANGED EXPECTATION: /health ALSO HAS `unfunded` (0: no leg's owner short at its send this cycle)
    assert.deepEqual({ ...b, at: undefined, capableAt: undefined }, { tables: "present", capable: true, capableAt: undefined, baskets: 1, fresh: true, decided: 1, picks, blocked: 0, held: 3 - picks, stopped: 0, chainAhead: 0, unfunded: 0, basketReadErrors: 0, failingCycles: 0, basketDeadline: 0, blockedTotal: 0, lastBlocked: [], at: undefined })
  })

  test("tables missing: the line is exactly the one before (no basket field); /health says only the tables' state", async () => {
    const { world } = await worldWith({ tables: "missing", rows: [makeRow(1)] })
    world.chain.set(world.db.tables.orders.find((r) => r.basket_id === undefined || r.basket_id === null), { ready: true })
    await world.cycle()
    assert.doesNotMatch(world.lastLine("scan "), /baskets=/)
    // [goal 158b §3] CHANGED EXPECTATION: `capableAt` IS THERE, null (nothing stored)
    assert.deepEqual({ ...world.mod.stats.baskets, at: undefined }, { tables: "missing", capable: null, capableAt: null, blockedTotal: 0, lastBlocked: [], at: undefined })
  })

  test("a blocked basket: /health lists it (id prefix, reason, since, ticks in a row); unblocked, it leaves the list", async () => {
    const { world, basket, legs } = await worldWith()
    // [goal 162 C] CHANGED EXPECTATION, HERE AND IN THE TWO ALERT TESTS BELOW: `cancelled` NO LONGER BLOCKS A BASKET (THE LEG IS
    // STOPPED); `executed` WITH CHUNKS LEFT STILL DOES, SO THESE TESTS BLOCK WITH IT.
    world.db.row(legs[1].id).status = "executed" // a leg with chunks left that cannot execute: leg_not_executable
    await world.cycle()
    const { lastBlocked, blockedTotal, blocked } = world.mod.stats.baskets
    assert.equal(blocked, 1)
    assert.equal(blockedTotal, 1)
    assert.deepEqual(lastBlocked.map((e) => [e.basket, e.reason, e.ticks]), [[basket.id.slice(0, 8), "leg_not_executable", 1]])
    assert.match(lastBlocked[0].since, /^2026-12-01T/)
    world.db.row(legs[1].id).status = "active"
    await world.cycle()
    assert.deepEqual(world.mod.stats.baskets.lastBlocked, [])
  })
})

describe("D.3: alerts", () => {
  test(`a basket blocked in ${BLOCKED_TICKS_TO_ALERT} ticks in a row: ONE basket-blocked alert (not before the third tick, not again in the same run)`, async () => {
    const { world, legs } = await worldWith()
    world.db.row(legs[1].id).status = "executed" // [goal 162 C] CHANGED EXPECTATION: WAS `cancelled` (see above)
    const seen = []
    for (let tick = 0; tick < 5; tick++) {
      for (let c = 0; c < 3; c++) await world.cycle()
      seen.push(opsAlerts(world, "basket-blocked").length)
      world.clock.now += T * 1000 - 3 * 30_000
    }
    assert.deepEqual(seen, [0, 0, 1, 1, 1])
    assert.match(opsAlerts(world, "basket-blocked")[0], /blocked in 3 ticks in a row \(last reason: leg_not_executable\)/)
  })

  test("blocked in tick 0 and 1, decided in tick 2, blocked in 3 and 4: no alert (a run is broken by a tick it was not blocked in)", async () => {
    const { world, legs } = await worldWith()
    const plan = [true, true, false, true, true]
    for (const blockedNow of plan) {
      world.db.row(legs[1].id).status = blockedNow ? "executed" : "active" // [goal 162 C] CHANGED EXPECTATION: WAS `cancelled`
      for (let c = 0; c < 2; c++) await world.cycle()
      world.clock.now += T * 1000 - 2 * 30_000
    }
    assert.deepEqual(opsAlerts(world, "basket-blocked"), [])
  })

  test("a leg found with more fills than stored picks: one basket-leg-without-pick alert per fill count, never held back", async () => {
    const { loaded, nowSec } = await loadedAt(EXPORTS)
    const b = makeBasket(1, { firstBuy: "now", t0: nowSec + 3600, cadence: T }) // before its first tick: nothing is decided
    b.legs[0].dca_executed = 1
    const world = await basketWorld({ loaded, baskets: [b] })
    for (let c = 0; c < 3; c++) await world.cycle()
    assert.equal(opsAlerts(world, "basket-leg-without-pick").length, 1)
    assert.match(opsAlerts(world, "basket-leg-without-pick")[0], /leg 0 has 1 fill\(s\) and 0 stored pick\(s\)/)
    world.db.row(b.legs[0].id).dca_executed = 2
    await world.cycle()
    assert.equal(opsAlerts(world, "basket-leg-without-pick").length, 2, "a new fill count alerts again, inside the cooldown")
    assert.ok(world.logs.some((l) => l.includes("a leg executed with no stored pick")))
    // a basket first seen with a leg already executed is not new: no "new basket" alert (as a DCA with chunks done)
    assert.deepEqual(world.telegram.filter((t) => t.includes("New Split DCA basket")), [])
  })

  test("a basket's legs executed on their picks: no basket-leg-without-pick alert over 3 ticks", async () => {
    const { world } = await worldWith()
    for (let tick = 0; tick < 3; tick++) {
      for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
      for (let c = 0; c < 3; c++) await world.cycle()
      world.clock.now += T * 1000 - 3 * 30_000
    }
    assert.ok(world.chain.fills.length >= 3)
    assert.deepEqual(opsAlerts(world, "basket-leg-without-pick"), [])
  })

  test("a new basket: ONE Telegram alert for the basket, none of its legs announced as a DCA position; an ordinary DCA still is", async () => {
    const dca = makeRow(2, { type: "dca" })
    // three ticks: each leg is picked in one of them, so each leg reaches the execution path (where a DCA is announced)
    const { world, legs } = await worldWith({ rows: [dca] })
    for (let tick = 0; tick < 3; tick++) {
      for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
      for (let c = 0; c < 3; c++) await world.cycle()
      world.clock.now += T * 1000 - 3 * 30_000
    }
    const filled = world.chain.fills.map((f) => f.nonce)
    for (const row of [dca, ...legs]) assert.ok(filled.includes(String(row.order_data.nonce)), "the three legs and the ordinary DCA executed")
    const basketAlerts = world.telegram.filter((t) => t.includes("New Split DCA basket"))
    assert.equal(basketAlerts.length, 1)
    assert.match(basketAlerts[0], /Buys: WETH \(\d+ parts\), cbBTC \(\d+ parts\), USDT \(\d+ parts\)/)
    assert.equal(world.telegram.filter((t) => t.includes("New DCA position")).length, 1, "only the ordinary DCA order")
  })
})

describe("D.3: the journal read again before a no-pick alert", () => {
  test("a pick stored (and executed) by another process after this one read the journal: no event", async () => {
    const NOW = 1_800_000_000
    const made = makeBasket(1, { firstBuy: "now", t0: NOW - 100, cadence: T })
    const db = createFakeDb(made.legs, { baskets: "present" })
    db.tables.baskets.push(structuredClone(made.basket))
    const tables = createBasketTables({ log: () => {}, nowMs: () => NOW * 1000, chainId: 8453 })
    tables.boot({ state: "present", reason: "test" })
    const adapter = createBasketDb({ supabaseFetch: (p, o) => db.handle(new URL(`${FAKE_SUPABASE_URL}/rest/v1/${p}`), o), chainId: 8453 })
    // another keeper decided tick 0 and filled leg 0 between this keeper's journal read and its leg read
    let journalReads = 0
    const realReadJournals = adapter.readJournals
    adapter.readJournals = async (ids) => {
      journalReads++
      const got = await realReadJournals(ids)
      if (journalReads === 1) {
        db.tables.basket_ticks.push({ id: "other-1", basket_id: made.basket.id, tick: 0, leg0_price: 1, leg1_price: 1, leg2_price: 1, picks: [{ leg: 0, kind: "select", slot: 1 }], next_state: { legs: [{ done: 0, last: 1, paused: false }, { done: 0, last: 1, paused: false }, { done: 0, last: 1, paused: false }] }, idle_reason: null })
        db.row(made.legs[0].id).dca_executed = 1
      }
      return got
    }
    const lines = []
    const step = createBasketStep({ db: adapter, tables, chainId: 8453, clock: createBasketClock(() => (NOW + 7200) * 1000), log: (l) => lines.push(l), orderHashOf: (row) => v3OrderHash(row.order_data) })
    const out = await step.run({ nowMs: NOW * 1000, executingIds: [], reconcileIds: [], bootHeldIds: new Set(), priceResolverFor: () => async () => ({ price: 1, source: "x" }), canDecide: false === true || true })
    assert.equal(journalReads >= 2, true, "the journal was read again")
    assert.deepEqual(out.events.filter((e) => e.kind === "basket-leg-without-pick"), [])
  })
})
