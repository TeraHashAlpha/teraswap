// [goal 167 B] A Split DCA leg short of balance or allowance at its send (164-details.md; owner decisions 2026-12-12:
// "B by selector", "the infra-miss trail"), through the SHIPPED cycle (setTimeout faked).
//
// Commit 1 measured where a shortfall is seen: a wallet that stays short never passes canExecute (nothing is attempted);
// one that turns short after the path's own canExecute is seen at the send's gas estimate, before any transaction, as the
// executor's InsufficientBalance() / InsufficientAllowance() (selector only), or as a node's revert text. On origin/main a
// leg's selector miss counts 1 of 8 on the ladder and a text naming the shortfall fails it at once. Here, for a LEG only:
// not failed, not counted, the chunk stays due, the reason stored (last_infra_miss_reason, current until the leg's next
// fill), `unfunded=N` on the scan line, one `basket-leg-unfunded` alert per basket and process.
// `raceShort` (basket-leg-send.fixture.mjs) makes that race: canExecute passes, the estimate reverts.
//
// Run: node --test contracts/order-engine/executor/basket-leg-unfunded.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, basketWorld, cycleOnFakeTimers, loadedAt } from "./basket-cycle.fixture.mjs"
import { NODE_ROUTER_TEXTS, OUTER_SHORT_TEXTS, ROUTER_SHORT_TEXTS, T, contractGate, cycleAt, legWorld, opsAlertsOf, raceShort, restart, selectorOf, sendsOf, simulationRevert } from "./basket-leg-send.fixture.mjs"
import { toHex } from "viem"

import { makeBasket } from "./basket.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { collectErrorText } from "./retry-policy.js"
import { SWAP_FAILED_SELECTOR, decodeSwapFailed, extractRevertData } from "./revert-decode.js"
import { conditionedMoves, statusMoves, undoStatusCondition } from "./status-condition.fixture.mjs"
// leg-unfunded.js is imported inside the tests that use it: on origin/main it does not exist, and every other test here
// must run there (and fail on its own assertion, or pass: T5).
const unfunded = () => import("./leg-unfunded.js")

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** Cycles inside a tick: at the slot, then the retries the back-off allows, then the second slot. */
const OFFSETS = [100, 130, 200, 400, 1_000, 2_500, T / 2 + 100, T / 2 + 130, T / 2 + 400]
const nonceOf = (row) => String(row.order_data.nonce)

/** Runs `ticks` (all of them, OFFSETS each); `each(tick)` before a tick, `after(world)` after every cycle. */
async function runTicks(world, t0, ticks, { each = null, after = null } = {}) {
  const perTick = []
  for (const tick of ticks) {
    if (each) await each(tick)
    const before = world.db.tables.orders.map((r) => [r.id, sendsOf(world, r).length])
    for (const offset of OFFSETS) {
      await cycleAt(world, t0, tick, offset)
      if (after) after(world)
    }
    perTick.splice(perTick.length, 0, { tick, sent: before.map(([id, n]) => sendsOf(world, world.db.row(id)).length - n) })
  }
  return perTick
}

/** A basket of 3 + 2 + 1 chunks over 6 cycles whose keeper starts at `from` (earlier ticks missed: the legs fall behind). */
async function basketFrom() {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T })]
  const world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  return { world, made, t0 }
}

const basketOf = (world, made) => world.db.tables.baskets.find((b) => b.id === made[0].basket.id)
const ladder = (world, legs) => legs.map((l) => Number(world.db.row(l.id).consecutive_failures ?? 0))

describe("[167 B] the executor's two errors and the text rules, decided for a leg (leg-unfunded.js)", () => {
  test("the selectors are viem's own for the executor's errors (positive), and nothing else is (negative)", async () => {
    const { UNFUNDED_SELECTORS, unfundedCauseOf } = await unfunded()
    const loaded = await loadedAt()
    const abi = loaded.loaded.mod.ORDER_EXECUTOR_V3_ABI
    const row = { expiry: 4_000_000_000 }
    const nowSec = 1_800_000_000
    for (const [signature, cause] of [["InsufficientBalance()", "balance"], ["InsufficientAllowance()", "allowance"]]) {
      const err = await simulationRevert(abi, signature)
      assert.equal(unfundedCauseOf({ dbOrder: row, err, nowSec }), cause, signature)
    }
    assert.equal(Object.keys(UNFUNDED_SELECTORS).length, 2)
    for (const s of Object.keys(UNFUNDED_SELECTORS)) assert.equal(s.length, 10, `selector length sentinel: ${s}`)
    // negative controls: another executor error, a router text, a nonce text, a sent transaction, an expired order, a provider page
    assert.equal(unfundedCauseOf({ dbOrder: row, err: await simulationRevert(abi, "InsufficientOutput()"), nowSec }), null)
    assert.equal(unfundedCauseOf({ dbOrder: row, err: Object.assign(new Error("execution reverted: UniswapV2: K"), { name: "ContractFunctionExecutionError" }), nowSec }), null)
    assert.equal(unfundedCauseOf({ dbOrder: row, err: Object.assign(new Error("execution reverted: InvalidNonce"), { name: "ContractFunctionExecutionError" }), nowSec }), null)
    const balanceErr = await simulationRevert(abi, "InsufficientBalance()")
    assert.equal(unfundedCauseOf({ dbOrder: row, err: balanceErr, txSent: true, nowSec }), null, "a sent transaction stays on the ladder")
    assert.equal(unfundedCauseOf({ dbOrder: { expiry: nowSec - 1 }, err: balanceErr, nowSec }), null, "expiry first")
    assert.equal(unfundedCauseOf({ dbOrder: row, err: balanceErr, paused: "rpc-auth", nowSec }), null, "ours already (paused)")
    const page = Object.assign(new Error("execution reverted: exceeds balance"), { status: 502, name: "HttpRequestError" })
    assert.equal(unfundedCauseOf({ dbOrder: row, err: page, nowSec }), null, "a provider page is never read for a cause")
    // the text rules (the same as the ladder's permanent ones)
    assert.equal(unfundedCauseOf({ dbOrder: row, err: Object.assign(new Error("execution reverted: ERC20: transfer amount exceeds balance"), { name: "ContractFunctionExecutionError" }), nowSec }), "balance")
    assert.equal(unfundedCauseOf({ dbOrder: row, err: Object.assign(new Error("execution reverted: ERC20: insufficient allowance"), { name: "ContractFunctionExecutionError" }), nowSec }), "allowance")
  })

  test("the stored reason is current only until the leg's next fill", async () => {
    const { unfundedReasonOf } = await unfunded()
    const at = "2026-12-01T10:00:00.000Z"
    assert.equal(unfundedReasonOf({ last_infra_miss_reason: "unfunded:balance", last_infra_miss_at: at, dca_last_exec: null }), "balance")
    assert.equal(unfundedReasonOf({ last_infra_miss_reason: "unfunded:allowance", last_infra_miss_at: at, dca_last_exec: "2026-12-01T09:00:00.000Z" }), "allowance")
    assert.equal(unfundedReasonOf({ last_infra_miss_reason: "unfunded:balance", last_infra_miss_at: at, dca_last_exec: "2026-12-01T11:00:00.000Z" }), null, "a later fill clears it")
    assert.equal(unfundedReasonOf({ last_infra_miss_reason: "receipt-unavailable", last_infra_miss_at: at }), null)
    assert.equal(unfundedReasonOf({ last_infra_miss_reason: "unfunded:other", last_infra_miss_at: at }), null)
    assert.equal(unfundedReasonOf({}), null)
  })
})

describe("[167 B] a leg short at its send, through the shipped keeper", () => {
  test("T1: short at one tick, funded before the next: active, bought at the next tick with that tick's own (≤ 2), the basket completes", async () => {
    const { world, made, t0 } = await legWorld()
    const legs = made[0].legs
    const short = await raceShort(world)
    short.set(nonceOf(legs[0]), "balance")
    const perTick = await runTicks(world, t0, [0], {
      after: (w) => {
        assert.equal(w.db.row(legs[0].id).status, "active", "never failed")
        assert.deepEqual(ladder(w, legs), [0, 0, 0], "nothing on the ladder")
      },
    })
    assert.equal(perTick[0].sent.reduce((a, b) => a + b, 0), 0, "no transaction while short")
    assert.ok(short.attempts.get(nonceOf(legs[0])) >= 2, "tried again inside the tick")
    assert.equal(world.db.row(legs[0].id).last_infra_miss_reason, "unfunded:balance")
    assert.ok(world.logs.some((l) => / unfunded=1 /.test(l)), "the scan line counts it")
    short.clear()
    const later = await runTicks(world, t0, [1, 2, 3, 4, 5, 6, 7, 8])
    const leg0AtTick1 = later[0].sent[world.db.tables.orders.findIndex((r) => r.id === legs[0].id)]
    assert.ok(leg0AtTick1 >= 1 && leg0AtTick1 <= 2, `leg 0 bought at tick 1: ${leg0AtTick1}`)
    for (const t of later) for (const n of t.sent) assert.ok(n <= 2, `at most 2 per leg per tick (tick ${t.tick})`)
    for (const leg of legs) {
      assert.equal(world.db.row(leg.id).status, "executed")
      assert.equal(world.db.row(leg.id).dca_executed, leg.dca_total)
    }
    assert.equal(basketOf(world, made).status, "completed", "soft mode: every leg at its count")
  })

  test("T2: short for 3 ticks, then funded: the same end; no order ever failed, the ladder at 0 throughout", async () => {
    const { world, made, t0 } = await legWorld()
    const legs = made[0].legs
    const short = await raceShort(world)
    const check = (w) => {
      for (const leg of legs) assert.notEqual(w.db.row(leg.id).status, "failed")
      assert.deepEqual(ladder(w, legs), [0, 0, 0])
    }
    await runTicks(world, t0, [0, 1, 2], { each: () => { for (const leg of legs) short.set(nonceOf(leg), "allowance") }, after: check })
    assert.deepEqual(legs.map((l) => sendsOf(world, l).length), [0, 0, 0])
    short.clear()
    await runTicks(world, t0, [3, 4, 5, 6, 7, 8], { after: check })
    for (const leg of legs) assert.equal(world.db.row(leg.id).dca_executed, leg.dca_total)
    assert.equal(basketOf(world, made).status, "completed")
  })

  test("T3: never funded: no order failed, the basket expires after its last grace tick, the attempts stay within the back-off", async () => {
    const { world, made, t0 } = await legWorld()
    const legs = made[0].legs
    const short = await raceShort(world)
    for (const leg of legs) short.set(nonceOf(leg), "balance")
    // every RPC request of this world (its only orders are this basket's legs), and those naming a leg's nonce
    const nonces = new Set(legs.map(nonceOf))
    let rpc = 0
    let rpcLegs = 0
    const inner = world.chain.fail
    world.chain.fail = (info) => {
      rpc++
      if ((info.ids ?? []).some((id) => nonces.has(String(id)))) rpcLegs++
      return inner(info)
    }
    // the first two hours of tick 0, a cycle every 30 s (the keeper's own cadence while orders are active)
    const hourly = []
    const rpcHourly = []
    for (let hour = 0; hour < 2; hour++) {
      const at = short.attempts.get(nonceOf(legs[0])) ?? 0
      const [r0, l0] = [rpc, rpcLegs]
      for (let s = 0; s < 3_600; s += 30) await cycleAt(world, t0, 0, 100 + hour * 3_600 + s)
      hourly.splice(hourly.length, 0, (short.attempts.get(nonceOf(legs[0])) ?? 0) - at)
      rpcHourly.splice(rpcHourly.length, 0, `${rpc - r0} (legs' own ${rpcLegs - l0})`)
    }
    // back-off 30 s doubling to 30 min: at most 7 attempts in the first hour, 2 an hour after it
    assert.ok(hourly[0] <= 7 && hourly[1] <= 2, `attempts per hour: ${hourly}`)
    assert.ok(hourly[0] >= 5, `it does try: ${hourly}`)
    world.hourlyAttempts = hourly
    await runTicks(world, t0, [1, 2, 3, 4, 5, 6, 7, 8])
    for (const leg of legs) assert.notEqual(world.db.row(leg.id).status, "failed")
    // after the last grace tick and the orders' own expiry (basket.fixture.mjs: t0 + (cycles + 4) * cadence + 3600)
    await cycleAt(world, t0, 10, 3_700)
    assert.equal(basketOf(world, made).status, "expired")
    for (const leg of legs) assert.equal(world.db.row(leg.id).status, "expired", "the orders expire by their own rule")
    assert.deepEqual(legs.map((l) => sendsOf(world, l).length), [0, 0, 0])
    console.log(`T3 attempts per hour for leg 0: ${hourly.join(", ")}; RPC requests per hour, all (the legs' own): ${rpcHourly.join(", ")}`)
  })

  test("T4: allowance revoked on one tick, all three legs short: three legs unfunded, ONE alert (basket, leg, cause only)", async () => {
    const { world, made, t0 } = await basketFrom()
    const legs = made[0].legs
    const short = await raceShort(world)
    for (const leg of legs) short.set(nonceOf(leg), "allowance")
    await cycleAt(world, t0, 2, 100) // the keeper starts at tick 2: all three legs are behind and picked
    assert.ok(world.logs.some((l) => / unfunded=3 /.test(l)), "three legs unfunded in one cycle")
    await runTicks(world, t0, [2])
    for (const leg of legs) {
      assert.equal(world.db.row(leg.id).status, "active")
      assert.equal(world.db.row(leg.id).last_infra_miss_reason, "unfunded:allowance")
    }
    const alerts = opsAlertsOf(world, "basket-leg-unfunded")
    assert.equal(alerts.length, 1, "one alert per basket")
    assert.match(alerts[0], new RegExp(`Split DCA basket ${made[0].basket.id}: leg [012] short of allowance`))
    for (const leg of legs) assert.ok(!alerts[0].includes(leg.id) && !alerts[0].includes(leg.wallet ?? "0x-none"), "no order id, no wallet")
    short.clear()
    await runTicks(world, t0, [3, 4, 5, 6, 7, 8])
    for (const leg of legs) assert.equal(world.db.row(leg.id).dca_executed, leg.dca_total)
    assert.equal(opsAlertsOf(world, "basket-leg-unfunded").length, 1)
  })

  test("T6: short at one tick, a router revert at the next: the second counts 1 on the ladder", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    const short = await raceShort(world)
    short.set(nonceOf(leg0), "balance")
    await runTicks(world, t0, [0])
    assert.equal(Number(world.db.row(leg0.id).consecutive_failures ?? 0), 0)
    short.set(nonceOf(leg0), "router")
    await cycleAt(world, t0, 1, 100)
    assert.equal(short.attempts.get(nonceOf(leg0)) >= 1, true)
    assert.equal(Number(world.db.row(leg0.id).consecutive_failures), 1, "a router revert is the order's: 1 of 8")
    assert.equal(world.db.row(leg0.id).status, "active")
  })

  test("T7: the reason is stored, readable, and cleared by the leg's next fill; a text shortfall too (not failed)", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    const short = await raceShort(world)
    short.set(nonceOf(leg0), "text-allowance")
    await cycleAt(world, t0, 0, 100)
    const row = world.db.row(leg0.id)
    assert.equal(row.status, "active", "a text naming the shortfall no longer fails a leg")
    assert.equal(row.error ?? null, null)
    assert.equal(row.last_infra_miss_reason, "unfunded:allowance")
    const { unfundedReasonOf } = await unfunded()
    assert.equal(unfundedReasonOf(row), "allowance")
    // readable after a restart (the row holds it, not the process)
    const next = await restart(world)
    assert.equal(unfundedReasonOf(next.db.row(leg0.id)), "allowance")
    short.clear()
    await cycleAt(next, t0, 0, 3_700)
    assert.equal(next.db.row(leg0.id).dca_executed, 1)
    assert.equal(unfundedReasonOf(next.db.row(leg0.id)), null, "cleared by the fill")
    assert.equal(next.db.row(leg0.id).last_infra_miss_reason, "unfunded:allowance", "the ADR-026 trail itself is never reset")
  })

  test("every other cause for a leg as today: a nonce text fails it at once, an expired leg is expired", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    const short = await raceShort(world)
    short.set(nonceOf(leg0), "text-nonce")
    await cycleAt(world, t0, 0, 100)
    assert.equal(world.db.row(leg0.id).status, "failed")
    assert.equal(world.db.row(leg0.id).error, "nonce_invalid")
    assert.equal(opsAlertsOf(world, "basket-leg-unfunded").length, 0)
  })
})

// [goal 167 B round 2, audit A122 S-1] The shortfall rule reads the EXECUTOR's own error only: its two custom errors (by
// selector) and the text rules on the outer error. The ROUTER's revert text, which the V3 executor wraps in
// SwapFailed(bytes) and the order loop decodes into `swapReason`, is a swap that failed inside the router (its pool, its
// own transfer), never the owner short: the contract checks the owner with its own custom errors first. A leg whose swap
// fails that way is decided exactly as on origin/main: these tests run the same basket on this tree's keeper and on
// main's own (main-copy.fixture.mjs, 8ebeac6e) and compare them. All three failed on d9650bb5 (FEEDBACK, Round 2).
describe("[167 B round 2, A122 S-1] the shortfall rule reads the executor's own error, never the router's text in SwapFailed", () => {
  const pureRow = { expiry: 4_000_000_000 }
  const pureNow = 1_800_000_000

  /** This tree's keeper and origin/main's own on the same basket, their clocks equal (each its own database and chain). */
  async function headAndMain() {
    const { mainExecutorSource } = await import("./main-copy.fixture.mjs") // not on origin/main: imported here only
    const { loaded, nowSec } = await loadedAt()
    const t0 = nowSec - 100
    const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T })]
    const mainLoaded = await loadExecutor({ source: mainExecutorSource(), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: loaded.clock.now })
    const head = await basketWorld({ loaded, baskets: made })
    const main = await basketWorld({ loaded: mainLoaded, baskets: made })
    contractGate(head)
    contractGate(main)
    return { head, main, made, t0 }
  }
  /** Every write a keeper made to the database, in order. */
  // [goal 184 C2] CHANGED EXPECTATION: A KEEPER STATUS MOVE CARRIES THE STATUS IT REPLACES (status-condition.fixture.mjs): taken off
  // here, and counted against main's moves where the writes are compared
  const writesOf = (world) => world.db.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD").map(undoStatusCondition).map(({ method, table, search, body }) => ({ method, table, search, body }))

  test("the controls: SwapFailed's selector is the keeper's, the router's text is only in `swapReason`, the outer texts are on the outer error", async () => {
    const { world } = await legWorld()
    const short = await raceShort(world)
    assert.equal(selectorOf("SwapFailed(bytes)"), SWAP_FAILED_SELECTOR, "computed, never typed: the selector the keeper decodes")
    assert.equal(selectorOf("Error(string)").length, 10, "selector length sentinel")
    for (const [kind, text] of Object.entries(ROUTER_SHORT_TEXTS)) {
      const err = short.errors[kind]
      const data = extractRevertData(err)
      assert.ok(typeof data === "string" && data.length > 10 + 64 * 2, `${kind}: revert data length sentinel (${data?.length})`)
      assert.equal(data.slice(0, 10), SWAP_FAILED_SELECTOR, `${kind}: viem's error carries SwapFailed`)
      assert.equal(decodeSwapFailed(data).reason, `Error(string): ${text}`, `${kind}: the loop's swapReason is the router's text`)
      assert.equal(collectErrorText(err).includes(text.toLowerCase()), false, `${kind}: the outer error does not carry the router's text`)
      assert.equal(err.name, "ContractFunctionExecutionError", `${kind}: viem's own error`)
    }
    for (const [kind, text] of Object.entries(OUTER_SHORT_TEXTS)) {
      const err = short.errors[kind]
      assert.equal(extractRevertData(err).slice(0, 10), selectorOf("Error(string)"), `${kind}: Error(string), no SwapFailed`)
      assert.equal(collectErrorText(err).includes(text.toLowerCase()), true, `${kind}: the outer error carries the text`)
      assert.equal(err.name, "ContractFunctionExecutionError", `${kind}: viem's own error`)
    }
  })

  test("unfundedCauseOf with what the order loop passes: the router's text is null, the executor's own errors are a cause", async () => {
    const { unfundedCauseOf } = await unfunded()
    const { world } = await legWorld()
    const short = await raceShort(world)
    for (const kind of Object.keys(ROUTER_SHORT_TEXTS)) {
      const err = short.errors[kind]
      const swapReason = decodeSwapFailed(extractRevertData(err)).reason // as the order loop's catch decodes it (executor.js)
      assert.equal(unfundedCauseOf({ dbOrder: pureRow, err, swapReason, nowSec: pureNow }), null, kind)
    }
    for (const [kind, cause] of [["balance", "balance"], ["allowance", "allowance"], ["outer-exceeds-balance", "balance"], ["outer-insufficient-allowance", "allowance"]]) {
      assert.equal(unfundedCauseOf({ dbOrder: pureRow, err: short.errors[kind], swapReason: null, nowSec: pureNow }), cause, kind)
    }
  })

  for (const [kind, text] of Object.entries(ROUTER_SHORT_TEXTS)) {
    const reason = /balance/.test(text) ? "insufficient_balance" : "insufficient_allowance"
    test(`S1 ${kind}: SwapFailed(Error("${text}")) at a leg's send is decided exactly as on origin/main (failed, ${reason})`, async () => {
      const { head, main, made, t0 } = await headAndMain()
      const leg0 = made[0].legs[0]
      for (const world of [head, main]) {
        const short = await raceShort(world)
        short.set(nonceOf(leg0), kind)
        for (const offset of OFFSETS) await cycleAt(world, t0, 0, offset)
        assert.ok(short.attempts.get(nonceOf(leg0)) >= 1, "the send was tried and refused at its estimate")
      }
      const row = head.db.row(leg0.id)
      assert.deepEqual([row.status, row.error ?? null, row.last_infra_miss_reason ?? null], ["failed", reason, null], "failed at once with the reason, no unfunded trail")
      assert.equal(opsAlertsOf(head, "basket-leg-unfunded").length, 0, "no unfunded alert")
      assert.ok(!head.logs.some((l) => l.includes("Split DCA leg NOT bought")), "no unfunded line")
      assert.ok(head.logs.some((l) => / unfunded=0 /.test(l)) && !head.logs.some((l) => / unfunded=[1-9]/.test(l)), "the scan line counts no unfunded leg")
      // exactly as on origin/main
      assert.deepEqual(head.db.tables.orders, main.db.tables.orders, "every order row as on main")
      assert.deepEqual(head.db.tables.baskets, main.db.tables.baskets, "the basket as on main")
      // a journal row's created_at is the DATABASE's default, stamped by the fake at the real time of its insert
      // (executor-cycle.fixture.mjs), never written by a keeper: compared without it
      const journal = (world) => world.db.tables.basket_ticks.map(({ created_at, ...rest }) => rest)
      assert.equal(head.db.tables.basket_ticks.length, 1, "tick 0's journal row")
      assert.deepEqual(journal(head), journal(main), "the basket's journal as on main")
      assert.deepEqual(head.db.tables.order_executions, main.db.tables.order_executions)
      assert.deepEqual(writesOf(head), writesOf(main), "every database write as on main")
      assert.deepEqual([conditionedMoves(head.db.requests), conditionedMoves(main.db.requests)], [statusMoves(main.db.requests), 0], "every status move here carries the status it replaces")
      // alert.js stamps each alert with the real wall clock (`Time: <ISO>`), not the keeper's: that stamp is not compared
      // (as in leg-send-ordinary-differential.test.mjs)
      const alerts = (w) => w.telegram.map((t) => t.replace(/Time: \d{4}-\d\d-\d\dT[\d:.]+Z/g, "Time: <wall clock>"))
      assert.equal(head.telegram.length, 2, "the new basket's alert and main's stopped-leg alert")
      assert.deepEqual(alerts(head), alerts(main), "every alert as on main")
      assert.deepEqual(head.chain.fills, main.chain.fills, "no transaction on either")
    })
  }

  for (const [kind, cause, what] of [
    ["balance", "balance", "the executor's InsufficientBalance() (selector)"],
    ["allowance", "allowance", "the executor's InsufficientAllowance() (selector)"],
    ["outer-exceeds-balance", "balance", "a text rule on the outer error (Error(string), no SwapFailed)"],
    ["outer-insufficient-allowance", "allowance", "a text rule on the outer error (Error(string), no SwapFailed)"],
  ]) {
    test(`S1 ${kind}: ${what} is still a shortfall: active, unfunded:${cause}, nothing counted, one alert`, async () => {
      const { world, made, t0 } = await legWorld()
      const leg0 = made[0].legs[0]
      const short = await raceShort(world)
      short.set(nonceOf(leg0), kind)
      await cycleAt(world, t0, 0, 100)
      const row = world.db.row(leg0.id)
      assert.deepEqual([row.status, row.error ?? null, Number(row.consecutive_failures ?? 0), row.last_infra_miss_reason], ["active", null, 0, `unfunded:${cause}`])
      assert.equal(sendsOf(world, leg0).length, 0, "nothing sent")
      const alerts = opsAlertsOf(world, "basket-leg-unfunded")
      assert.equal(alerts.length, 1)
      assert.match(alerts[0], new RegExp(`leg \\d short of ${cause}`))
    })
  }
})

// [goal 168 R2-1, audit A122b] SwapFailed is never a shortfall, whatever the NODE prints. A node whose own message names the
// router's text (anvil 1.5.1 does for a raw-UTF-8 inner revert) put that text on viem's outer error, where the text rules
// read it: on origin/main 08c697db such a leg stayed active with `unfunded:*`, never failed. The rule now answers null for
// revert data whose selector is SwapFailed, before any text rule (the contract checks the owner before the router call).
// Every test below fails on 08c697db (FEEDBACK, commit 2).
describe("[168 R2-1] SwapFailed data is never a shortfall, even when the node's message names the router's text", () => {
  const pureRow = { expiry: 4_000_000_000 }
  const pureNow = 1_800_000_000

  test("the controls: viem's own error, SwapFailed data, and the router's text on the OUTER error (the node's message)", async () => {
    const { world } = await legWorld()
    const short = await raceShort(world)
    assert.equal(Object.keys(NODE_ROUTER_TEXTS).length, 6, "three texts, two inner shapes")
    for (const [kind, { inner, text }] of Object.entries(NODE_ROUTER_TEXTS)) {
      const err = short.errors[kind]
      assert.equal(err.name, "ContractFunctionExecutionError", `${kind}: viem's own error`)
      const data = extractRevertData(err)
      assert.ok(typeof data === "string" && data.length > 10 + 64 * 2, `${kind}: revert data length sentinel (${data?.length})`)
      assert.equal(data.slice(0, 10), SWAP_FAILED_SELECTOR, `${kind}: the data is SwapFailed`)
      assert.equal(collectErrorText(err).includes(text.toLowerCase()), true, `${kind}: the outer error carries the router's text (the node's message)`)
      const sf = decodeSwapFailed(data)
      // revert-decode.js decodes an Error(string) inner revert to its text and keeps raw bytes as hex
      const expected = inner === "raw" ? `raw bytes: ${toHex(text)}` : `Error(string): ${text}`
      assert.equal(sf?.reason, expected, `${kind}: the loop's swapReason (${inner})`)
    }
  })

  test("leg-unfunded.js's SwapFailed selector is computed, and equal to the one the order loop decodes", async () => {
    const { SWAP_FAILED } = await unfunded()
    assert.equal(SWAP_FAILED, SWAP_FAILED_SELECTOR, "computed from the signature, equal to the selector the order loop decodes")
    assert.equal(SWAP_FAILED, selectorOf("SwapFailed(bytes)"))
    assert.equal(SWAP_FAILED.length, 10, "selector length sentinel")
  })

  test("unfundedCauseOf: null for each of the three texts in both shapes (with and without swapReason); the executor's own errors still a cause", async () => {
    const { unfundedCauseOf } = await unfunded()
    const { world } = await legWorld()
    const short = await raceShort(world)
    for (const kind of Object.keys(NODE_ROUTER_TEXTS)) {
      const err = short.errors[kind]
      const swapReason = decodeSwapFailed(extractRevertData(err)).reason // as the order loop's catch decodes it (executor.js)
      assert.equal(unfundedCauseOf({ dbOrder: pureRow, err, swapReason, nowSec: pureNow }), null, `${kind} (swapReason as the loop passes it)`)
      assert.equal(unfundedCauseOf({ dbOrder: pureRow, err, swapReason: null, nowSec: pureNow }), null, `${kind} (no swapReason)`)
    }
    // positive controls: both executor selectors, and the text rule on the outer error with no SwapFailed data
    for (const [kind, cause] of [["balance", "balance"], ["allowance", "allowance"], ["outer-exceeds-balance", "balance"], ["outer-insufficient-allowance", "allowance"]]) {
      assert.equal(unfundedCauseOf({ dbOrder: pureRow, err: short.errors[kind], swapReason: null, nowSec: pureNow }), cause, kind)
    }
    // a node answer with no revert data at all and a message naming the text: still the outer text rule (no SwapFailed seen)
    const bare = Object.assign(new Error("execution reverted: ERC20: transfer amount exceeds balance"), { name: "ContractFunctionExecutionError" })
    assert.equal(unfundedCauseOf({ dbOrder: pureRow, err: bare, nowSec: pureNow }), "balance")
  })

  /** This tree's keeper and origin/main 8ebeac6e's (before PR #773's rule) on the same basket, their clocks equal. */
  async function headAndPre773() {
    const { mainExecutorSource } = await import("./main-copy.fixture.mjs")
    const { loaded, nowSec } = await loadedAt()
    const t0 = nowSec - 100
    const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T })]
    const mainLoaded = await loadExecutor({ source: mainExecutorSource(), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: loaded.clock.now })
    const head = await basketWorld({ loaded, baskets: made })
    const main = await basketWorld({ loaded: mainLoaded, baskets: made })
    contractGate(head)
    contractGate(main)
    return { head, main, made, t0 }
  }

  for (const [kind, { text }] of Object.entries(NODE_ROUTER_TEXTS)) {
    const reason = /balance/.test(text) ? "insufficient_balance" : "insufficient_allowance"
    test(`R2-1 ${kind}: decided as before PR #773's rule (8ebeac6e): failed at once, ${reason}, no unfunded trail or alert`, async () => {
      const { head, main, made, t0 } = await headAndPre773()
      const leg0 = made[0].legs[0]
      for (const world of [head, main]) {
        const short = await raceShort(world)
        short.set(nonceOf(leg0), kind)
        for (const offset of OFFSETS) await cycleAt(world, t0, 0, offset)
        assert.ok(short.attempts.get(nonceOf(leg0)) >= 1, "the send was tried and refused at its estimate")
      }
      const row = head.db.row(leg0.id)
      assert.deepEqual([row.status, row.error ?? null, row.last_infra_miss_reason ?? null], ["failed", reason, null], "failed at once with the reason, no unfunded trail")
      assert.equal(opsAlertsOf(head, "basket-leg-unfunded").length, 0, "no unfunded alert")
      assert.ok(!head.logs.some((l) => l.includes("Split DCA leg NOT bought")), "no unfunded line")
      assert.deepEqual(head.db.tables.orders, main.db.tables.orders, "every order row as before the rule")
      assert.deepEqual(head.db.tables.order_executions, main.db.tables.order_executions)
      assert.deepEqual(head.chain.fills, main.chain.fills, "no transaction on either")
    })
  }
})

describe("[167 B] T5: an ordinary order, the same misses: exactly as on origin/main", () => {
  const START = Date.parse("2026-12-01T00:00:00.000Z")
  for (const [kind, expected] of [["text-balance", ["failed", "insufficient_balance", 1]], ["text-allowance", ["failed", "insufficient_allowance", 1]], ["balance", ["active", null, 1]], ["allowance", ["active", null, 1]]]) {
    test(`${kind}: ${expected[0]}${expected[1] ? ` (${expected[1]})` : `, ${expected[2]} of 8 on the ladder`}`, async () => {
      const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
      const dca = makeRow(1, { type: "dca", dcaTotal: 4 })
      const world = createWorld({ loaded, rows: [dca], abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
      contractGate(world)
      world.chain.gate.world = world
      const short = await raceShort(world)
      short.set(nonceOf(dca), kind)
      world.clock.now = START + 60_000
      world.chain.gate.apply()
      await cycleOnFakeTimers(world, { advanceMs: 0 })
      const row = world.db.row(dca.id)
      assert.deepEqual([row.status, row.error ?? null, Number(row.consecutive_failures ?? 0)], expected)
      assert.equal(row.last_infra_miss_reason ?? null, null, "no unfunded trail on an ordinary order")
      assert.ok(!world.logs.some((l) => l.includes("unfunded")), "no unfunded line")
    })
  }
})
