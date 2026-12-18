// [goal 187 §5] Every keeper database request has a time limit (executor.js supabaseFetch: a caller's own signal, else
// DB_REQUEST_TIMEOUT_MS, 15 s; before, no write had one). A write that runs out of it has an UNKNOWN outcome: it may have
// landed. For each status-moving caller, the write is made to time out twice: once before it lands ("timeout": nothing
// written) and once after ("landed-timeout": written, its answer lost). Either way the keeper must end where the order
// belongs: never a second send, never a fill counted twice, never a miss counted against the order for our database,
// never a second alert, and no log line that says the write was not made when it may have been.
//
// The fake database throws the DOMException AbortSignal.timeout gives (TimeoutError) without waiting 15 s: the fault is
// the limit having run out, which is what the keeper sees.
//
// Run: node --test contracts/order-engine/executor/db-write-timeout.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { BASKET_EXPORTS } from "./basket-cycle.fixture.mjs"
import { T, cancelOnChain, chainCountOf, cycleAt, executionsOf as legExecutionsOf, fillElsewhere, legWorld, sendsOf as legSendsOf } from "./basket-leg-send.fixture.mjs"

const EXPORTS = [...new Set([...DEFAULT_EXPORTS, ...ABI_EXPORTS, ...BASKET_EXPORTS])]
const START = Date.parse("2026-12-01T00:00:00.000Z")
const OUTCOMES = ["timeout", "landed-timeout"]

async function setup(rows) {
  const loaded = await loadExecutor({ exports: EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/** The first request `pick` accepts gets `outcome`; every other request is answered. */
function faultOnce(world, pick, outcome) {
  let done = false
  world.db.fail = (req) => {
    if (done || !pick(req)) return null
    done = true
    return outcome
  }
  return () => done
}
const forRow = (row) => (req) => req.table === "orders" && new RegExp(`[?&]id=eq\\.${row.id}(&|$)`).test(req.search)
const isPatch = (req) => req.method === "PATCH"
const sendsOf = (world, row) => world.chain.fills.filter((f) => f.nonce === String(row.order_data.nonce)).length
const executionsOf = (world, row) => world.db.tables.order_executions.filter((e) => e.order_id === row.id)
/** Cycles `minutes` apart from the fixture's clock. */
async function cyclesAfter(world, n, minutes = 2) {
  for (let i = 0; i < n; i++) {
    world.clock.now += minutes * 60_000
    await world.cycle()
  }
}
/** No line says a write was not made after it timed out (its outcome is unknown). */
function noNotWrittenClaim(world) {
  const claims = world.logs.filter((l) => /TimeoutError/.test(l) && /\bNOT (marked|released|written|recorded)\b/.test(l))
  assert.deepEqual(claims, [], "a timed-out write logged as not made")
}

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

describe("[187 §5] every database request carries a time limit", () => {
  test("a cycle that locks, sends and records: every request limited; the writes with 15 s, the scan's reads with their own 10 s", async () => {
    const row = makeRow(1, { type: "dca", dcaTotal: 4 })
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    const real = AbortSignal.timeout
    const seen = []
    AbortSignal.timeout = (ms) => {
      seen[seen.length] = ms
      return real.call(AbortSignal, ms)
    }
    try {
      await world.cycle()
    } finally {
      AbortSignal.timeout = real
    }
    assert.equal(sendsOf(world, row), 1, "control: sent and recorded")
    assert.equal(executionsOf(world, row).length, 1)
    const unlimited = world.db.requests.filter((r) => !r.limited)
    assert.deepEqual(unlimited.map((r) => `${r.method} ${r.table}${r.search}`), [], "a request without a time limit")
    const writes = world.db.requests.filter((r) => r.method !== "GET")
    assert.ok(writes.length >= 3, `control: the lock, the execution row and the fill write (${writes.length})`)
    assert.ok(seen.filter((ms) => ms === 15_000).length >= writes.length, `15 s limits ${seen.filter((ms) => ms === 15_000).length}, writes ${writes.length}`)
    assert.ok(seen.includes(10_000), "control: the scan's reads keep their 10 s")
    assert.deepEqual(seen.filter((ms) => ms > 15_000), [], "no limit above 15 s")
  })
})

describe("[187 §5] each status-moving write, timed out before and after it lands", () => {
  for (const outcome of OUTCOMES) {
    test(`lockOrder (${outcome}): nothing sent that cycle; later sent once, recorded, no miss counted`, async () => {
      const row = makeRow(2)
      const world = await setup([row])
      world.chain.set(row, { ready: true })
      const fired = faultOnce(world, (r) => forRow(row)(r) && isPatch(r) && r.body?.status === "executing", outcome)
      await world.cycle()
      assert.ok(fired(), "control: the lock timed out")
      assert.equal(sendsOf(world, row), 0, "sent without a known lock")
      await cyclesAfter(world, 3)
      assert.equal(sendsOf(world, row), 1)
      assert.equal(world.db.row(row.id).status, "executed")
      assert.equal(executionsOf(world, row).length, 1)
      assert.equal(world.db.row(row.id).consecutive_failures, 0, "our database's timeout counted against the order")
      noNotWrittenClaim(world)
    })

    test(`the fill write (${outcome}): recorded once, counted once, never sent again`, async () => {
      const row = makeRow(3, { type: "dca", dcaTotal: 4 })
      const world = await setup([row])
      world.chain.set(row, { ready: true })
      const fired = faultOnce(world, (r) => forRow(row)(r) && isPatch(r) && r.body?.tx_hash !== undefined, outcome)
      await world.cycle()
      assert.ok(fired(), "control: the fill write timed out")
      world.chain.set(row, { ready: false, reason: "Interval not elapsed" })
      await cyclesAfter(world, 3)
      assert.equal(sendsOf(world, row), 1)
      assert.equal(executionsOf(world, row).length, 1)
      assert.equal(world.db.row(row.id).dca_executed, 1, "the fill counted twice (or not at all)")
      assert.equal(world.db.row(row.id).status, "active")
      assert.equal(world.db.row(row.id).consecutive_failures, 0)
      noNotWrittenClaim(world)
    })

    test(`an unlock, the freeze's (${outcome}): nothing sent while frozen, no miss counted; sent once after`, async () => {
      const row = makeRow(4, { type: "dca", dcaTotal: 4 })
      const world = await setup([row])
      world.chain.set(row, { ready: true })
      world.db.tables.circuit_breaker[0].frozen = true
      const fired = faultOnce(world, (r) => forRow(row)(r) && isPatch(r) && r.body?.status === "active" && r.search.includes("status=eq.executing"), outcome)
      await world.cycle()
      assert.ok(fired(), "control: the unlock timed out")
      assert.equal(sendsOf(world, row), 0)
      await cyclesAfter(world, 2)
      assert.equal(sendsOf(world, row), 0, "sent while frozen")
      assert.equal(world.db.row(row.id).consecutive_failures, 0, "our database's timeout counted against the order")
      assert.notEqual(world.db.row(row.id).status, "failed")
      world.db.tables.circuit_breaker[0].frozen = false
      await cyclesAfter(world, 3)
      assert.equal(sendsOf(world, row), 1)
      assert.equal(executionsOf(world, row).length, 1)
      noNotWrittenClaim(world)
    })

    test(`a failure's move, a mined revert counted (${outcome}): counted once, never twice`, async () => {
      const row = makeRow(5)
      const world = await setup([row])
      world.chain.set(row, { ready: true, txReverts: true })
      const fired = faultOnce(world, (r) => forRow(row)(r) && isPatch(r) && r.body?.consecutive_failures === 1, outcome)
      await world.cycle()
      assert.ok(fired(), "control: the move that counts the miss timed out")
      const sent = sendsOf(world, row)
      assert.equal(sent, 1)
      const after = world.db.row(row.id)
      assert.ok(after.consecutive_failures <= sent, `${after.consecutive_failures} misses counted for ${sent} send(s)`)
      assert.notEqual(after.status, "failed")
      world.chain.set(row, { ready: false, reason: "Price condition not met" })
      await cyclesAfter(world, 3, 30)
      const later = world.db.row(row.id)
      assert.ok(later.consecutive_failures <= sendsOf(world, row), `${later.consecutive_failures} misses counted for ${sendsOf(world, row)} send(s)`)
      assert.equal(later.status, "active", "the row is not left executing")
      noNotWrittenClaim(world)
    })

    test(`the move of an order cancelled on the chain (${outcome}): cancelled, one alert, never sent`, async () => {
      const row = makeRow(6)
      const world = await setup([row])
      cancelOnChain(world, row)
      const fired = faultOnce(world, (r) => forRow(row)(r) && isPatch(r) && r.body?.status === "cancelled", outcome)
      await world.cycle()
      await cyclesAfter(world, 3)
      assert.ok(fired(), "control: the move to cancelled timed out")
      assert.equal(world.db.row(row.id).status, "cancelled")
      assert.equal(sendsOf(world, row), 0)
      assert.equal(world.telegram.filter((t) => t.includes("order-cancelled-on-chain")).length, 1, "one alert")
      noNotWrittenClaim(world)
    })

    test(`the stale-lock release (${outcome}): the row is released (now or next cycle), sent once`, async () => {
      const row = makeRow(7, { status: "executing" })
      row.updated_at = new Date(START - 10 * 60_000).toISOString()
      const world = await setup([row])
      world.chain.set(row, { ready: true })
      const fired = faultOnce(world, (r) => isPatch(r) && r.table === "orders" && r.search.startsWith("?status=eq.executing") && r.search.includes("updated_at=lt."), outcome)
      await world.cycle()
      await cyclesAfter(world, 4)
      assert.ok(fired(), "control: the stale-lock release timed out")
      assert.equal(sendsOf(world, row), 1)
      assert.equal(world.db.row(row.id).status, "executed")
      noNotWrittenClaim(world)
    })

    test(`the expiry (${outcome}): expired (now or next cycle), never sent`, async () => {
      const row = makeRow(8, { expiry: Math.floor(START / 1000) - 60 })
      const world = await setup([row])
      world.chain.set(row, { ready: true })
      const fired = faultOnce(world, (r) => isPatch(r) && r.table === "orders" && r.body?.status === "expired", outcome)
      await world.cycle()
      await cyclesAfter(world, 3)
      assert.ok(fired(), "control: the expiry's write timed out")
      assert.equal(world.db.row(row.id).status, "expired")
      assert.equal(sendsOf(world, row), 0)
      noNotWrittenClaim(world)
    })

    test(`route_not_committed (${outcome}): failed (now or next cycle), never asked, never locked, never sent`, async () => {
      const row = makeRow(9, { v3: false })
      row.order_data.routerDataHash = `0x${"00".repeat(32)}`
      delete row.order_data.routerData
      const world = await setup([row])
      const fired = faultOnce(world, (r) => isPatch(r) && r.body?.error === "route_not_committed", outcome)
      await world.cycle()
      await cyclesAfter(world, 2)
      assert.ok(fired(), "control: the write failing it timed out")
      assert.equal(world.db.row(row.id).status, "failed")
      assert.equal(world.db.row(row.id).error, "route_not_committed")
      assert.equal(sendsOf(world, row), 0)
      assert.deepEqual(world.db.writes().filter((w) => w.body?.status === "executing"), [], "locked")
      noNotWrittenClaim(world)
    })

    test(`unexecutable_token (${outcome}): failed (now or at its next turn), never sent`, async () => {
      const trusted = makeRow(10)
      const burner = makeRow(11, { tokenIn: `0x${(0xbad0000 + 11).toString(16).padStart(40, "0")}` })
      const world = await setup([trusted, burner])
      world.chain.markUntrusted(burner)
      world.chain.set(burner, { burn: true })
      const fired = faultOnce(world, (r) => isPatch(r) && r.body?.error === "unexecutable_token", outcome)
      for (let c = 0; c < 6; c++) await world.cycle()
      assert.ok(fired(), "control: the write failing it timed out")
      assert.equal(world.db.row(burner.id).status, "failed")
      assert.equal(world.db.row(burner.id).error, "unexecutable_token")
      assert.equal(sendsOf(world, burner), 0)
      assert.equal(world.db.row(trusted.id).status, "active")
      noNotWrittenClaim(world)
    })
  }
})

describe("[187 §5] the Split DCA writes, timed out before and after they land", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }))
  afterEach(() => mock.timers.reset())

  for (const outcome of OUTCOMES) {
    test(`the leg search's lock, the chain ahead by 2 (${outcome}): nothing sent, both fills recorded once, the row active again`, async () => {
      const { world, made, t0 } = await legWorld()
      const leg0 = made[0].legs[0]
      world.clock.now = (t0 - 50) * 1000
      const first = await fillElsewhere(world, leg0)
      world.clock.now = (t0 + T / 2 - 40) * 1000
      const second = await fillElsewhere(world, leg0)
      assert.equal(chainCountOf(world, leg0), 2)
      const fired = faultOnce(world, (r) => forRow(leg0)(r) && isPatch(r) && r.body?.status === "executing", outcome)
      for (const offset of [100, T / 2 + 100, T - 20, T - 10]) await cycleAt(world, t0, 0, offset)
      assert.ok(fired(), "control: the lock timed out")
      assert.equal(legSendsOf(world, leg0).length, 2, "nothing sent by the keeper")
      assert.deepEqual(legExecutionsOf(world, leg0).map((e) => [e.execution_number, e.tx_hash]), [[1, first], [2, second]])
      assert.equal(world.db.row(leg0.id).dca_executed, 2)
      assert.equal(world.db.row(leg0.id).status, "active")
      assert.equal(world.logs.some((l) => l.includes("timed out, its outcome unknown -- they are recorded all the same")), true, "the line says the outcome is unknown")
      noNotWrittenClaim(world)
    })

    test(`the basket's status write, every leg complete (${outcome}): completed once the database holds it, never written twice after it landed`, async () => {
      const { world, made, t0 } = await legWorld()
      const lastExec = new Date((t0 - 3_600) * 1000).toISOString().slice(0, 19) + "+00:00"
      for (const leg of made[0].legs) Object.assign(world.db.row(leg.id), { status: "completed", dca_executed: leg.dca_total, dca_last_exec: lastExec })
      const fired = faultOnce(world, (r) => r.table === "baskets" && isPatch(r), outcome)
      await cycleAt(world, t0, 0, 100)
      assert.ok(fired(), "control: the status write timed out")
      await cycleAt(world, t0, 0, 400)
      await cycleAt(world, t0, 0, 700)
      const basket = world.db.tables.baskets.find((b) => b.id === made[0].basket.id)
      assert.equal(basket.status, "completed")
      const statusWrites = world.db.requests.filter((r) => r.table === "baskets" && isPatch(r))
      assert.equal(statusWrites.length, outcome === "landed-timeout" ? 1 : 2, "written again only when it had not landed")
      for (const leg of made[0].legs) assert.equal(legSendsOf(world, leg).length, 0)
    })
  }
})
