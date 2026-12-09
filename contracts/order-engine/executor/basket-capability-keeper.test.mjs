// [goal 158b §3, audit A118 S-2] keeper_runtime_config.basket_capable is a live statement: every row of the details'
// table, through the shipped keeper (executor.js under the cycle fixture: its boot step, its cycle, its shutdown object).
// This file imports nothing new in round 2 (the details' numbers are written here as the spec gives them; the module's
// constants are pinned to the same numbers in basket-capability.test.mjs), so it runs unchanged against round 1's
// e3b7a76b: that is the failing-first proof of S-2.
//
// Run: node --test contracts/order-engine/executor/basket-capability-keeper.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"

import { makeRow } from "./executor-cycle.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { buildRuntimeConfigRow, publishRuntimeConfig } from "./runtime-config.js"

// The details' numbers (158b §3 and §2), as the spec gives them.
const CAPABILITY_REFRESH_MS = 60_000
const CAPABLE_FRESH_MS = 5 * 60_000
const CAPABILITY_STOP_LIMIT_MS = 2_000
const BASKET_READ_FAILING_CYCLES = 10
// [goal 158c §1] the details' number for the clock rule (pinned to basket-wiring.js in basket-capability.test.mjs)
const BASKET_READ_FAILING_MS = 5 * 60_000

const T = 86_400
const EXPORTS = [...BASKET_EXPORTS, "shutdown"]
const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

const iso = (ms) => new Date(ms).toISOString()
const isBasketTable = (req) => req.table === "baskets" || req.table === "basket_ticks"
const http503 = (req) => (isBasketTable(req) ? { status: 503 } : null)
const drift = (req) =>
  req.method === "GET" && req.table === "baskets" && String(req.params.get("select") ?? "").includes("stable_leg")
    ? { status: 400, body: '{"code":"42703","message":"column baskets.stable_leg does not exist"}' }
    : null

const capabilityRequests = (world) => world.db.writes().filter((w) => w.table === "keeper_runtime_config" && w.body && "basket_capable" in w.body)
/** The capability writes so far, as [capable, stamp]. */
const capWrites = (world) => capabilityRequests(world).map((w) => [w.body.basket_capable, w.body.basket_capable_at])
/** Every capability write is the one writer's: a PATCH of exactly the two columns. */
function assertOneWriter(world) {
  for (const w of capabilityRequests(world)) {
    assert.equal(w.method, "PATCH")
    assert.deepEqual(Object.keys(w.body).sort(), ["basket_capable", "basket_capable_at"], "the one writer writes both columns and nothing else")
  }
}

async function worldWith({ extraVars = {}, tables = "present", seedConfig = true, bootFail = null, rows = [makeRow(1)] } = {}) {
  const { loaded, nowSec } = await loadedAt(EXPORTS, extraVars)
  const b = makeBasket(1, { firstBuy: "now", t0: nowSec - 100, cadence: T })
  const world = await basketWorld({ loaded, rows, baskets: [b], tables, boot: false })
  if (seedConfig) world.db.tables.keeper_runtime_config.push({ chain_id: 8453, no_price_fill_cap_usd: 250, updated_at: "2026-11-30T00:00:00.000Z" })
  if (bootFail) world.db.fail = bootFail
  const t0 = world.clock.now
  await world.run((mod) => mod.bootBaskets())
  return { world, t0, basket: b }
}

/** `n` shipped cycles (30 s apart); `before(k)` runs before cycle k. Returns the clock before each cycle. */
async function cycles(world, n, before = () => {}) {
  const at = []
  for (let k = 0; k < n; k++) {
    before(k)
    at[at.length] = world.clock.now
    await world.cycle()
  }
  return at
}

describe("158b §3: the capability table, row by row, through the shipped keeper", () => {
  test("boot, tables present, V3 configured, self-check passed: true, now (both columns, one PATCH)", async () => {
    const { world, t0 } = await worldWith()
    assertOneWriter(world)
    assert.deepEqual(capWrites(world), [[true, iso(t0)]])
    const row = world.db.tables.keeper_runtime_config[0]
    assert.deepEqual([row.basket_capable, row.basket_capable_at], [true, iso(t0)])
    assert.equal(row.updated_at, "2026-11-30T00:00:00.000Z", "the capability write leaves updated_at to the fill cap's upsert")
    assert.equal(row.no_price_fill_cap_usd, 250)
  })

  test("boot, tables present, a condition unmet (no V3 executor): false, now; false is never refreshed", async () => {
    const { world, t0 } = await worldWith({ extraVars: { ORDER_EXECUTOR_V3_ADDRESS: "" } })
    assert.deepEqual(capWrites(world), [[false, iso(t0)]])
    assert.ok(world.logs.some((l) => l.includes("baskets: basket_capable=false on chain 8453 (no V3 executor is configured)")))
    await cycles(world, 10)
    assert.deepEqual(capWrites(world), [[false, iso(t0)]])
  })

  test("boot, tables missing: nothing, at boot, in 10 cycles, or at shutdown", async () => {
    const { world } = await worldWith({ tables: "missing" })
    await cycles(world, 10)
    await shutDown(world)
    assert.deepEqual(capWrites(world), [])
    assert.deepEqual(world.db.tables.keeper_runtime_config[0].basket_capable, undefined)
  })

  test("boot, tables unknown: nothing at boot; the cycle whose read answers (state present) evaluates and writes then", async () => {
    const { world } = await worldWith({ bootFail: http503 })
    assert.ok(world.logs.some((l) => l.includes("baskets: basket_capable NOT published on chain 8453 (the basket tables are unknown) -- it is written when a basket read answers")))
    const at = await cycles(world, 5, (k) => {
      if (k === 3) world.db.fail = () => null
    })
    assert.deepEqual(capWrites(world), [[true, iso(at[3])]])
    // [goal 158b §4] CHANGED EXPECTATION: THE REASON ALSO SAYS `the chain is in BASKET_CHAINS`
    assert.ok(world.logs.some((l) => l.endsWith("baskets: basket_capable=true on chain 8453 (a V3 executor is configured, both basket tables answered, the coordinator's self-check passed, the chain is in BASKET_CHAINS)")))
    assert.deepEqual([world.mod.stats.baskets.capable, world.mod.stats.baskets.capableAt], [true, iso(at[3])])
  })

  test(`every cycle while capable, at most once per ${CAPABILITY_REFRESH_MS / 1000} s: true, now; the stamp is never ${CAPABLE_FRESH_MS / 60_000} minutes old (measured: one PATCH a minute)`, async () => {
    const { world, t0 } = await worldWith()
    const ages = []
    await cycles(world, 20, () => {
      const last = capWrites(world).at(-1)
      ages[ages.length] = world.clock.now - Date.parse(last[1])
    })
    const writes = capWrites(world)
    // 20 cycles, 30 s apart (10 minutes): the boot's write and one refresh every 60 s
    assert.deepEqual(writes, Array.from({ length: 10 }, (_v, i) => [true, iso(t0 + i * 60_000)]))
    assert.ok(Math.max(...ages) <= CAPABILITY_REFRESH_MS, `the stamp's age before a cycle: ${ages}`)
    // every keeper_runtime_config request of these 20 cycles is one of those writes, each the one writer's
    assert.equal(world.db.requests.filter((r) => r.table === "keeper_runtime_config").length, writes.length)
    assertOneWriter(world)
  })

  test("drift: false, now, at once (in the cycle that found it); nothing while it lasts; true again after the next good read", async () => {
    const { world, t0 } = await worldWith()
    // 7 cycles: the 8th (60 s after the recovery's write) would be a refresh
    const at = await cycles(world, 7, (k) => {
      if (k === 1) world.db.fail = drift
      if (k === 5) world.db.fail = () => null
    })
    assert.deepEqual(capWrites(world), [[true, iso(t0)], [false, iso(at[1])], [true, iso(at[5])]])
    assert.ok(world.logs.some((l) => l.endsWith("baskets: basket_capable=false on chain 8453 (a column the keeper reads on the basket tables is not there (drift))")))
  })

  // [goal 158c §1, audit A118b R2-1] CHANGED EXPECTATION: NO REFRESH AFTER THE FIRST FAILED READ (THE MOST RECENT READ
  // MUST HAVE ANSWERED), AND THE FALSE COMES 5 MINUTES AFTER THE FIRST FAILED READ BY THE CLOCK (cycle 10 here), NOT AT
  // THE 10TH FAILED CYCLE. Round 2 refreshed true four times while the reads failed and wrote false in cycle 9.
  test(`basket reads failing in every cycle: no refresh from the first failure; false, now, when the run is ${BASKET_READ_FAILING_MS / 60_000} minutes old; true again after the next good read`, async () => {
    const { world, t0 } = await worldWith()
    const at = await cycles(world, 18, (k) => {
      if (k === 0) world.db.fail = http503
      if (k === 15) world.db.fail = () => null
    })
    // the first failed read is cycle 0's (asked at t0); the run is 5 minutes old in cycle 10
    assert.equal(at[10] - at[0], BASKET_READ_FAILING_MS)
    assert.deepEqual(capWrites(world), [
      [true, iso(t0)],
      [false, iso(at[10])],
      [true, iso(at[15])],
      [true, iso(at[17])],
    ])
    assert.ok(world.logs.some((l) => l.endsWith("baskets: basket_capable=false on chain 8453 (no basket read has answered for 5 minute(s))")))
    // the alert still counts cycles: once, at the 10th failed cycle (cycle 9), before the 5 minutes
    assert.equal(world.telegram.filter((m) => m.includes("Ops issue: basket-read-failing")).length, 1)
    assert.ok(world.telegram.find((m) => m.includes("Ops issue: basket-read-failing")).includes(`has failed in ${BASKET_READ_FAILING_CYCLES} cycle(s) in a row (last: http, HTTP 503)`))
  })

  test("the write itself fails: logged (kind and HTTP status only), the keeper goes on, the next try a minute later", async () => {
    const capFails = (req) => (req.table === "keeper_runtime_config" && req.method === "PATCH" ? { status: 503, body: '{"message":"secret upstream text"}' } : null)
    const { world, t0 } = await worldWith({ bootFail: capFails })
    assert.ok(world.logs.some((l) => l.includes("baskets: basket_capable=true on chain 8453 (") && l.endsWith("-- NOT stored: http, HTTP 503")))
    for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
    const at = await cycles(world, 6, (k) => {
      if (k === 4) world.db.fail = () => null
    })
    const tries = world.db.requests.filter((r) => r.table === "keeper_runtime_config" && r.method === "PATCH").map((r) => r.body.basket_capable_at)
    assert.deepEqual(tries, [iso(t0), iso(t0 + 60_000), iso(at[4])])
    assert.deepEqual(capWrites(world).at(-1), [true, iso(at[4])])
    assert.equal(world.logs.filter((l) => l.endsWith("baskets: basket_capable=true NOT stored on chain 8453 (http, HTTP 503) -- the stamp expires by itself")).length, 1)
    assert.ok(!world.logs.join("\n").includes("secret upstream text"))
    // the cycles went on: a line each, and the ordinary order executed
    assert.equal(world.logs.filter((l) => l.includes(" scan trusted=")).length, 6)
    assert.ok(world.db.writes().some((w) => w.table === "order_executions"), "the ordinary order was executed and recorded")
  })
})

/** The shipped shutdown object's first SIGTERM, with process.exit recorded instead of run. */
async function shutDown(world, { attach = null, signal = "SIGTERM" } = {}) {
  const exits = []
  const realExit = process.exit
  process.exit = (code) => {
    exits[exits.length] = code
  }
  try {
    if (attach) world.mod.shutdown.attach(attach)
    await world.run((mod) => mod.shutdown.onSignal(signal))
  } finally {
    process.exit = realExit
  }
  return exits
}

describe("158b §3: shutdown (SIGTERM, SIGINT) writes false, now, before the process exits, never in the way of the running cycle", () => {
  test("no cycle running: false, now, then `Shut down cleanly`, then exit 0", async () => {
    const { world } = await worldWith()
    await cycles(world, 1)
    const exits = await shutDown(world, { signal: "SIGINT" })
    assert.deepEqual(exits, [0])
    assert.deepEqual(capWrites(world).at(-1), [false, iso(world.clock.now)])
    assert.deepEqual(capWrites(world).length, 2)
    const tail = world.logs.slice(-3).map((l) => l.replace(/^log \[\d\d:\d\d:\d\d\] /, ""))
    assert.match(tail[0], /^SIGINT: shutting down -- no cycle has started; exiting$/)
    assert.equal(tail[1], "  baskets: basket_capable=false on chain 8453 (the keeper is shutting down)")
    assert.equal(tail[2], "Shut down cleanly")
  })

  test("a cycle running: the false is written while it runs (not after it), the exit waits for the cycle as before", async () => {
    const { world } = await worldWith()
    const order = []
    let release = null
    const ended = new Promise((resolve) => {
      release = resolve
    })
    const loop = {
      state: () => ({ running: true }),
      stop: () => order.push("loop stopped"),
      idle: async () => {
        await ended
        order.push("cycle ended")
      },
    }
    const watch = world.db.fail
    world.db.fail = (req) => {
      if (req.table === "keeper_runtime_config" && req.method === "PATCH") order.push(`write ${req.body.basket_capable}`)
      return watch(req)
    }
    const exitsP = shutDown(world, { attach: loop })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // the loop is stopped as without the hook, and the write is out while the cycle still runs
    assert.deepEqual([...order].sort(), ["loop stopped", "write false"])
    release()
    assert.deepEqual(await exitsP, [0])
    assert.equal(order.at(-1), "cycle ended")
    assert.equal(world.db.tables.keeper_runtime_config[0].basket_capable, false)
  })

  test(`a write that does not answer: the exit comes at its limit (${CAPABILITY_STOP_LIMIT_MS / 1000} s), the line says NOT stored (timeout)`, async () => {
    const { world } = await worldWith()
    world.db.fail = (req) => (req.table === "keeper_runtime_config" && req.method === "PATCH" ? 600_000 : null)
    const t = performance.now()
    const exits = await shutDown(world)
    const took = performance.now() - t
    assert.deepEqual(exits, [0])
    assert.ok(took >= CAPABILITY_STOP_LIMIT_MS - 100 && took < CAPABILITY_STOP_LIMIT_MS + 1500, `took ${Math.round(took)} ms`)
    assert.ok(world.logs.some((l) => l.endsWith("baskets: basket_capable=false on chain 8453 (the keeper is shutting down) -- NOT stored: timeout, HTTP -")))
    assert.equal(world.db.tables.keeper_runtime_config[0].basket_capable, true, "the stored true stays, and ages out by itself")
  })

  test("after the shutdown's false, nothing writes true again (a cycle that still runs refreshes nothing)", async () => {
    const { world } = await worldWith()
    await shutDown(world)
    await cycles(world, 4)
    assert.deepEqual(capWrites(world).map((w) => w[0]), [true, false])
  })
})

describe("158b §3: the boot's no_price_fill_cap_usd upsert never touches the two columns", () => {
  test("its body is exactly the four columns it owns (merge-duplicates sets only those)", async () => {
    const built = buildRuntimeConfigRow({ chainId: 8453, noPriceFillCapUsd: 250, keeperVersion: "v", nowIso: "2026-12-01T00:00:00.000Z" })
    const sent = []
    await publishRuntimeConfig({
      supabaseFetch: async (path, init) => {
        sent[sent.length] = { path, init }
        return new Response(null, { status: 201 })
      },
      row: built.row,
    })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].path, "keeper_runtime_config?on_conflict=chain_id")
    assert.match(sent[0].init.headers.Prefer, /resolution=merge-duplicates/)
    assert.deepEqual(Object.keys(JSON.parse(sent[0].init.body)).sort(), ["chain_id", "keeper_version", "no_price_fill_cap_usd", "updated_at"])
  })
})

// [goal 158b §4, audit A118 S-2] The chain list: capable only on a chain in BASKET_CHAINS (default 8453). Elsewhere, with
// the tables present: false, no basket decided, the legs held; ordinary orders as always.
describe("158b §4: BASKET_CHAINS, through the shipped keeper on Base (8453)", () => {
  test("this chain not in the list: false at boot with the reason; the basket is read and blocked chain_not_listed, nothing decided, no leg runs; the ordinary order runs; false is not refreshed", async () => {
    const { world, t0, basket } = await worldWith({ extraVars: { BASKET_CHAINS: "1, 42161" } })
    assert.deepEqual(capWrites(world), [[false, iso(t0)]])
    assert.ok(world.logs.some((l) => l.endsWith("baskets: basket_capable=false on chain 8453 (chain 8453 is not in BASKET_CHAINS (1,42161))")), world.logs.join("\n"))
    for (const row of world.db.tables.orders) world.chain.set(row, { ready: true })
    await cycles(world, 6)
    const legNonces = new Set(basket.legs.map((l) => String(l.order_data.nonce)))
    const filled = world.chain.fills.map((f) => String(f.nonce))
    assert.deepEqual(filled.filter((n) => legNonces.has(n)), [], "no leg ran")
    assert.ok(filled.length >= 1, "the ordinary order ran")
    assert.deepEqual(world.db.tables.basket_ticks, [], "nothing decided")
    const b = world.mod.stats.baskets
    assert.deepEqual([b.tables, b.capable, b.baskets, b.decided, b.blocked], ["present", false, 1, 0, 1])
    assert.deepEqual(b.lastBlocked.map((e) => e.reason), ["chain_not_listed"])
    assert.deepEqual(capWrites(world), [[false, iso(t0)]])
  })

  test("the default (unset) and a list that names it: true", async () => {
    for (const extraVars of [{}, { BASKET_CHAINS: "8453" }, { BASKET_CHAINS: " 42161 , 8453 " }]) {
      const { world, t0 } = await worldWith({ extraVars })
      assert.deepEqual(capWrites(world), [[true, iso(t0)]], JSON.stringify(extraVars))
      assert.ok(!world.logs.some((l) => l.includes("WARNING BASKET_CHAINS")))
    }
  })

  test("a value that is not a list of chain ids: the default applies (Base: true), and the boot says so without echoing it", async () => {
    for (const raw of ["", "base", "8453,", "8453;1", "0", "-8453", "8453,abc"]) {
      const { world, t0 } = await worldWith({ extraVars: { BASKET_CHAINS: raw } })
      assert.deepEqual(capWrites(world), [[true, iso(t0)]], JSON.stringify(raw))
      const warn = world.logs.filter((l) => l.includes("baskets: WARNING BASKET_CHAINS is not a comma-separated list of chain ids: the default (8453) applies"))
      assert.equal(warn.length, 1, JSON.stringify(raw))
      if (raw.length > 1) assert.ok(!warn[0].includes(raw), "the value is not echoed")
    }
  })
})
