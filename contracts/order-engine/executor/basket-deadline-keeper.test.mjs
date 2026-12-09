// [goal 158c §2, audit A118b R2-3] The basket work never holds the scan past the step's deadline, through the SHIPPED
// cycle (executeCycle under the cycle fixture) with its real timers faked (node:test mock.timers on setTimeout: the
// keeper's own time limits, the fake database's delays, the price sources' pacing, the step's deadline; Date stays the
// fixture's clock). Round 2 awaited the capability write twice a cycle and had a limit per call only: with the write
// hung and the basket reads answering after 8 s each, its scan started some 26 s into the cycle (A118b).
//   1. a hung capability write and basket reads answering after 8 s, 20 baskets, 12 cycles: the scan starts no later
//      than the deadline (15 s from the step's start) in every cycle, and the ordinary fills of every cycle are
//      origin/main's (executor.main-e3a45a74.js.txt, which has no basket code) on the same rows;
//   2. the deadline in the middle of the decisions (reads after 1 s, each journal insert after 2 s), 20 baskets, 12
//      cycles: every leg that runs, runs on a journal row stored before the deadline of the cycle that ran it. Legs run
//      here, and a leg takes one of the cycle's MAX_BATCH executions (executor.js, round 1: the picks join the ordinary
//      path), so this world's ordinary fills are not origin/main's by design; world 1 is the one compared with main.
//
// It imports no new name of the keeper (the details' numbers are literals here; runbook-basket-section.test.mjs and
// basket-step.test.mjs pin BASKET_STEP_DEADLINE_MS to them), so it runs unchanged against round 2's 40326008: the
// failing-first proof.
//
// Run: node --test contracts/order-engine/executor/basket-deadline-keeper.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_TABLES, ordinaryTable, runCycles, runMain, treeWorld } from "./basket-read-failing.fixture.mjs"

const DEADLINE_MS = 15_000 // details §2
const CYCLES = 12
const BASKETS = 20
const STEP_MS = 100

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/**
 * The world's cycles on mocked setTimeout, STEP_MS at a time (the microtasks of each step flushed first), one cycle
 * right after the other on the timers (the fixture's clock moves 30 s between them as before). Per cycle: `startAbs`
 * (virtual ms since the first cycle began), `scanAt` (ms into the cycle of the scan's first canExecute call: a multicall
 * or a single eth_call; the basket step's price reads are feed reads, never these) and `endAt`. `stores`: every journal
 * row stored, at `abs` virtual ms (a call still out when its cycle ended lands during a later one: by `abs`).
 */
function pumped(world) {
  const timing = []
  const stores = []
  let abs = 0
  let startAbs = 0
  let elapsed = 0
  let scanAt = null
  let cycleNo = -1
  const calls = world.chain.calls
  const push = calls.push.bind(calls)
  calls.push = (...xs) => {
    for (const x of xs) if (scanAt === null && (x.kind === "multicall" || x.kind === "single")) scanAt = elapsed
    return push(...xs)
  }
  const handle = world.db.handle
  world.db.handle = async (url, init = {}) => {
    const res = await handle(url, init)
    if ((init.method || "GET").toUpperCase() === "POST" && url.pathname.endsWith("/basket_ticks") && (res.status === 201 || res.status === 200)) {
      const body = JSON.parse(init.body)
      for (const row of Array.isArray(body) ? body : [body]) stores.push({ basketId: row.basket_id, tick: row.tick, abs })
    }
    return res
  }
  const cycle = world.cycle
  world.cycle = async (opts) => {
    cycleNo++
    elapsed = 0
    startAbs = abs
    scanAt = null
    let done = false
    const p = cycle.call(world, opts).finally(() => {
      done = true
    })
    while (!done) {
      for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve))
      if (done) break
      if (elapsed >= 600_000) throw new Error(`cycle ${cycleNo} did not end in 600 s`)
      mock.timers.tick(STEP_MS)
      elapsed += STEP_MS
      abs += STEP_MS
    }
    const out = await p
    timing.push({ cycle: cycleNo, startAbs, scanAt, endAt: elapsed })
    return out
  }
  return { timing, stores }
}

const ordinaryFills = (cycles, legNonces) => cycles.map((c) => c.fills.filter((f) => !legNonces.has(String(f.nonce))))

describe("158c §2: the basket step's deadline, through the shipped cycle", () => {
  const table = ordinaryTable(41, { size: 30, cycles: CYCLES })

  test(`a hung capability write and basket reads answering after 8 s, ${BASKETS} baskets: the scan starts no later than ${DEADLINE_MS / 1000} s into every cycle; ordinary fills per cycle are origin/main's`, { timeout: 300_000 }, async (t) => {
    const main = await runMain(table)
    const { world, legNonces } = await treeWorld("slow", table, { baskets: BASKETS, failFrom: "none" })
    world.db.fail = (req) => {
      if (req.table === "keeper_runtime_config" && req.method === "PATCH") return 600_000 // never answers (its own limit ends it)
      if (req.method === "GET" && BASKET_TABLES.has(req.table)) return 8_000
      return null
    }
    mock.timers.enable({ apis: ["setTimeout"] })
    const { timing } = pumped(world)
    const tree = await runCycles(world, table, { legNonces })
    mock.timers.reset()
    for (const x of timing) t.diagnostic(`cycle ${x.cycle}: scan at ${x.scanAt} ms, cycle ended at ${x.endAt} ms; ${tree[x.cycle].scanLine}`)
    const late = timing.filter((x) => x.scanAt === null || x.scanAt > DEADLINE_MS)
    assert.deepEqual(late, [], `cycles whose scan started after ${DEADLINE_MS} ms`)
    assert.deepEqual(ordinaryFills(tree, legNonces), main.cycles.map((c) => c.fills), "ordinary fills per cycle differ from origin/main's")
    assert.ok(main.cycles.reduce((n, c) => n + c.fills.length, 0) > 0, "the table fills ordinary orders")
    const capPatches = world.db.requests.filter((r) => r.table === "keeper_runtime_config" && r.method === "PATCH")
    t.diagnostic(`capability PATCHes sent in ${CYCLES} cycles (each hung until its own 10 s limit): ${capPatches.length}`)
  })

  test(`the deadline in the middle of the decisions (reads after 1 s, each journal insert after 2 s), ${BASKETS} baskets: every leg runs on a journal row stored before its cycle's deadline`, { timeout: 300_000 }, async (t) => {
    const { world, legNonces, made } = await treeWorld("slow", table, { baskets: BASKETS, failFrom: "none" })
    world.db.fail = (req) => {
      if (req.method === "GET" && BASKET_TABLES.has(req.table)) return 1_000
      if (req.method === "POST" && req.table === "basket_ticks") return 2_000
      return null
    }
    const basketOf = new Map()
    for (const m of made) for (const leg of m.legs) basketOf.set(String(leg.order_data.nonce), m.basket.id)
    mock.timers.enable({ apis: ["setTimeout"] })
    const { timing, stores } = pumped(world)
    const tree = await runCycles(world, table, { legNonces })
    mock.timers.reset()
    const legRuns = []
    tree.forEach((c, i) => {
      for (const f of c.fills) if (legNonces.has(String(f.nonce))) legRuns.push({ cycle: i, basketId: basketOf.get(String(f.nonce)) })
    })
    const nameOf = new Map(made.map((m, i) => [m.basket.id, `b${i + 1}`]))
    for (const x of timing) {
      const during = stores.filter((s) => s.abs >= x.startAbs && s.abs < x.startAbs + x.endAt).map((s) => `${nameOf.get(s.basketId)}@${s.abs - x.startAbs}`)
      t.diagnostic(`cycle ${x.cycle}: scan at ${x.scanAt} ms (cycle ${x.endAt} ms); rows stored during it (ms into it) ${during.join(" ") || "-"}; legs run ${legRuns.filter((r) => r.cycle === x.cycle).map((r) => nameOf.get(r.basketId)).join(" ") || "-"}; ${tree[x.cycle].scanLine.replace(/^.*scan /, "scan ")}`)
    }
    assert.ok(legRuns.length > 0, "legs ran")
    assert.equal(stores.length, BASKETS, "every basket decided once")
    // the deadline came in the middle of cycle 0's decisions: some rows stored before it, the rest after it
    const deadline0 = timing[0].startAbs + DEADLINE_MS
    assert.ok(stores.some((s) => s.abs < deadline0) && stores.some((s) => s.abs > deadline0), "the deadline did not come in the middle of the decisions")
    assert.ok(tree[0].scanLine.endsWith(" basket_deadline=1"), tree[0].scanLine)
    // the invariant: a leg runs in cycle c only on a journal row stored before cycle c's deadline
    const bad = legRuns.filter((run) => {
      const row = stores.find((s) => s.basketId === run.basketId)
      return !row || row.abs >= timing[run.cycle].startAbs + DEADLINE_MS
    })
    assert.deepEqual(bad, [], "a leg ran on a journal row stored after its cycle's deadline")
    const late = timing.filter((x) => x.scanAt === null || x.scanAt > DEADLINE_MS)
    assert.deepEqual(late, [], `cycles whose scan started after ${DEADLINE_MS} ms`)
    // legs and ordinary orders share the cycle's MAX_BATCH (5) executions
    assert.deepEqual(tree.map((c) => c.fills.length).filter((n) => n > 5), [])
  })
})
