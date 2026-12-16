// [goal 168d R3-1, audit A123c] A Split DCA leg's fill that the boot reconcile finds is identified by its TRANSACTION and
// numbered from the CHAIN: the executor's count read at the fill's own block (less this order's fills later in that
// block). On f12409b8 it was numbered by the count read AFTER the boot window (legBootFill): a fill made by another
// executor while that count was read gave the window's fill A the later fill B's number, and the rule that keeps the
// first boot's fill (`first.number < s.fill.number`) then compared two equal numbers and dropped A for good.
//   R1  the Auditor's scenario (written from the findings file, not its probe): a leg left `executing` one fill behind
//       with fill A; a second executor's fill B lands while the boot reads the count; every leg-search range then fails;
//       a restart 60 minutes in. Ends with A and B both recorded, under their own numbers, in chain order (f12409b8:
//       only B; origin/main records A);
//   R1a control: the search answering: both recorded (f12409b8 too);
//   R1b control: no B: A as #2 (f12409b8 and origin/main too);
//   S1  [goal 168e R4-4] the node cannot serve the state at A's block: one fill behind, A recorded as #2 by the count now at
//       once (on dc887eba it was held until the node answered: for good on a node without archive state);
//   S2  [goal 168e R4-4] the same on R1's give-up: A and B recorded at once by the count now, each under its own number
//       (the latest the count, the first boot's one below it; on dc887eba both held while the node refused);
//   N1  the window's latest fill is the row's own last recorded fill F, and a fill G lands while the boot reads the
//       count (one behind by that count): F is never renumbered and the row never claims G without its row; G is found
//       and recorded as #2 (f12409b8: F's row patched as #2, G never recorded);
//   R2  N1 with every range of the leg's logs refused: G is found by the count search (the executor's count at a block,
//       bisected, and one block's log: no ranged read) and recorded as #2, before the row is released;
//   R3  R1 with no restart: the search gives up and records the window's fill A (#2); B, and a fill C that lands while
//       A's number is read at its block, are found after A by the recount (with a NEW 2-hour bound: the given-up
//       search's start is not its) and recorded as #3 and #4;
//   R4  a boot search finds both missing fills and a fill H lands while it reads (after its range was fixed): H is found
//       after them and recorded as #4, before the row is released;
//   R5  the row stays `executing` while the recount's reads fail, then the later fill is recorded;
//   K1  a fill lands inside the boot's read of the keeper's nonce (a leg left `executing` with NO fill in its window:
//       the only rows that read is made for): found and recorded under its place;
//   K2  a fill lands inside the read of the count AT A's block (the plain reconcile's): A keeps its own number (#2),
//       the later fill is found after it and recorded as #3;
//   W   [A123e R5-2] the line after a failed count read at a past block names what failed: the node has no state there, a
//       timeout, a 429 (on the errors the shipped viem throws); the fills and their numbers are the same in each;
//   M   every number recorded equals the fill's place on the chain, and `dca_executed` never goes down, in every test.
// The chain's blocks follow the clock (2 s, as on Base).
//
// Run: node --test contracts/order-engine/executor/basket-leg-boot-fill-number.test.mjs

import { test, describe, mock, before, after, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, chainHashOf, contractGate, cycleAt, executionsOf, fillElsewhere, opsAlertsOf, restart, sendsOf } from "./basket-leg-send.fixture.mjs"
import { blocksFollowTime } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { startRpcStub } from "./viem-wrapped-errors.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

const lower = (h) => String(h).toLowerCase()
const rowsOf = (world, leg) =>
  executionsOf(world, leg)
    .map((e) => [e.execution_number, lower(e.tx_hash)])
    .sort((a, b) => a[0] - b[0])

/** The leg's fills on the chain, in chain order (tx hashes). */
function chainOrder(world, leg) {
  return [...world.chain.receipts.values()]
    .filter((r) => r.status === "success" && !r.pending && r.logs.some((lg) => lower(lg.topics[1]) === chainHashOf(world, leg)))
    .sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0))
    .map((r) => lower(r.transactionHash))
}

/** M: every recorded number is the fill's place on the chain (1-based); a transaction once. */
function assertChainNumbers(world, leg) {
  const order = chainOrder(world, leg)
  const rows = rowsOf(world, leg)
  assert.equal(new Set(rows.map((r) => r[1])).size, rows.length, "a fill recorded twice")
  for (const [n, tx] of rows) assert.equal(order[n - 1], tx, `#${n} is the chain's fill #${order.indexOf(tx) + 1}`)
}

/**
 * Leg 0 of a daily basket: the keeper's own fill #1 (recorded); the previous process locked the row and its fill A
 * landed (made here as a fill elsewhere), then it died before recording it. A new process boots at `bootSec`.
 */
async function leftOneBehind({ lockAfterOwnS = null } = {}) {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
  let world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  blocksFollowTime(world)
  const leg = made[0].legs[0]
  await cycleAt(world, t0, 0, 100)
  const own = lower(sendsOf(world, leg)[0].hash)
  assert.equal(world.db.row(leg.id).dca_executed, 1, "control: the keeper's own fill is recorded")
  if (lockAfterOwnS !== null) {
    // N1: the row locked again shortly after its own fill (inside the boot window), the process dead before any send
    world.clock.now = (t0 + 100 + lockAfterOwnS) * 1000
    Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
    return { world, t0, leg, own, A: null }
  }
  world.clock.now = (t0 + T + 250) * 1000
  Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
  world.clock.now = (t0 + T + 300) * 1000
  const A = lower(await fillElsewhere(world, leg))
  assert.equal(chainCountOf(world, leg), 2)
  return { world, t0, leg, own, A }
}

/** A second executor's fill of the leg lands while the keeper reads the leg's count for the first time after `arm()`. */
function fillInsideCountRead(s) {
  const pc = s.world.chain.publicClient
  const read = pc.readContract
  const out = { fill: null, armed: false }
  pc.readContract = async (args) => {
    if (out.armed && args?.functionName === "dcaExecutions" && args.blockNumber === undefined && lower(args.args?.[0]) === chainHashOf(s.world, s.leg)) {
      out.armed = false
      out.fill = lower(await fillElsewhere(s.world, s.leg))
    }
    return read(args)
  }
  return out
}

/** Every getLogs of the LEG's search throws (one order hash, a range; the boot reconcile asks a list). */
function failLegSearch(s) {
  const pc = s.world.chain.publicClient
  const getLogs = pc.getLogs
  const calls = { failed: 0 }
  pc.getLogs = async (args) => {
    if (typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) {
      calls.failed++
      throw new Error("fixture: the node refused the range")
    }
    return getLogs(args)
  }
  return calls
}

/** A second executor's fill of the leg lands inside the first read, after `armed`, that `match(method, args)` names. */
function fillInsideRead(s, method, match) {
  const pc = s.world.chain.publicClient
  const real = pc[method]
  const out = { fill: null, armed: false }
  pc[method] = async (args) => {
    if (out.armed && match(args)) {
      out.armed = false
      out.fill = lower(await fillElsewhere(s.world, s.leg))
    }
    return real(args)
  }
  return out
}

/** The executor's count read AT a block throws while `refuse(args)` (a node without that block's state). */
function stateAtBlockRefused(s, refuse) {
  const pc = s.world.chain.publicClient
  const read = pc.readContract
  const calls = { refused: 0, served: 0 }
  pc.readContract = async (args) => {
    if (args?.functionName === "dcaExecutions" && args.blockNumber !== undefined) {
      if (refuse(args)) {
        calls.refused++
        throw new Error("fixture: missing trie node (the node has no state at that block)")
      }
      calls.served++
    }
    return read(args)
  }
  return calls
}

/** Cycles 60 s apart from `fromSec`, at most `max`, until `until()`; `each(i)` first (may return { restart: true }). */
async function cyclesFrom(s, fromSec, { max, until, each = () => null }) {
  const lines = []
  let lastCount = Number(s.world.db.row(s.leg.id).dca_executed)
  for (let i = 0; i < max; i++) {
    const r = await each(i)
    if (r?.restart) s.world = await restart(s.world)
    const mark = s.world.logs.length
    const at = fromSec + i * 60
    await cycleAt(s.world, s.t0, Math.floor((at - s.t0) / T), (at - s.t0) % T)
    lines[lines.length] = s.world.logs.slice(mark)
    const count = Number(s.world.db.row(s.leg.id).dca_executed)
    assert.ok(count >= lastCount, `M: dca_executed went down at cycle ${i}: ${lastCount} -> ${count}`)
    lastCount = count
    if (until(i)) break
  }
  return lines
}

/** Boots a new process at `bootSec` (the clock first: the restart starts there). */
async function bootAt(s, bootSec) {
  s.world.clock.now = bootSec * 1000
  s.world = await restart(s.world)
}

describe("[168d R3-1] a boot-found fill is numbered from the chain, never by a count read at another moment", () => {
  test("R1: one behind with A, B lands during the boot's count read, the search failing, a restart at 60 min: A AND B recorded, each under its own number", async () => {
    const s = await leftOneBehind()
    const B = fillInsideCountRead(s)
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    B.armed = true
    const calls = failLegSearch(s)
    const lines = await cyclesFrom(s, bootSec, {
      max: 4 * 60,
      each: (i) => (i === 60 ? { restart: true } : null),
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    assert.notEqual(B.fill, null, "control: B landed during the boot's count read")
    assert.ok(calls.failed >= 2, "control: the leg's search failed in both processes")
    assert.ok(lines.some((ls) => ls.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l))), "control: given up by the 2-hour bound")
    assert.deepEqual(chainOrder(s.world, s.leg), [s.own, s.A, B.fill], "control: the chain holds own, A, B")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A], [3, B.fill]], "A and B, each under its place on the chain")
    assert.deepEqual(executionsOf(s.world, s.leg).map((e) => lower(e.tx_hash)), [s.own, s.A, B.fill], "recorded in chain order")
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 3)
    assert.equal(lower(s.world.db.row(s.leg.id).tx_hash), B.fill)
    assert.equal(s.world.db.row(s.leg.id).status, "active", "released")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 1, "one give-up alert")
    assertChainNumbers(s.world, s.leg)
  })

  // [goal 168e R4-5, audit A123d Q16] A stored entry in round 3's format (f12409b8: the fill with a `number`, the count read
  // after the boot window, and no place on the chain), left by a keeper of that round: its fill is still the FIRST boot's,
  // kept by its transaction and placed before the later boot's (no place: before), each under its place on the chain; the
  // stored `number` is never used (3 here: B's number, R3-1's defect).
  test("R1c: R1 with the stored entry rewritten to round 3's format before the restart: A and B recorded, in chain order, each under its place", async () => {
    const s = await leftOneBehind()
    const B = fillInsideCountRead(s)
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    B.armed = true
    const calls = failLegSearch(s)
    const file = () => join(s.world.machine.home, ".teraswap-keeper", "leg-boot-searches-8453.json")
    let rewritten = null
    const lines = await cyclesFrom(s, bootSec, {
      max: 4 * 60,
      each: (i) => {
        if (i !== 60) return null
        const stored = JSON.parse(readFileSync(file(), "utf-8"))
        const e = stored[s.leg.id]
        assert.equal(lower(e.fill.txHash), s.A, "control: the first boot stored A")
        assert.ok(e.fill.blockNumber !== undefined, "control: stored with its place (round 4's format)")
        // round 3's format: transaction, executor, the number read after the window; no block, no log index
        stored[s.leg.id] = { lock: e.lock, startedAt: e.startedAt, fill: { txHash: e.fill.txHash, execAddress: e.fill.execAddress, number: 3 } }
        writeFileSync(file(), JSON.stringify(stored), { mode: 0o600 })
        rewritten = stored[s.leg.id]
        return { restart: true }
      },
      until: () => s.world.db.row(s.leg.id).status !== "executing",
    })
    assert.notEqual(rewritten, null, "control: the entry was rewritten before the restart")
    assert.notEqual(B.fill, null, "control: B landed during the boot's count read")
    assert.ok(calls.failed >= 2, "control: the leg's search failed in both processes")
    assert.ok(lines.some((ls) => ls.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l))), "control: given up by the 2-hour bound")
    assert.ok(lines.some((ls) => ls.some((l) => /began \d+ min ago \(stored\)/.test(l))), "control: the restart took the stored start")
    assert.deepEqual(chainOrder(s.world, s.leg), [s.own, s.A, B.fill])
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A], [3, B.fill]], "A and B, each under its place on the chain (never the stored 3 for A)")
    assert.deepEqual(executionsOf(s.world, s.leg).map((e) => lower(e.tx_hash)), [s.own, s.A, B.fill], "recorded in chain order")
    assert.equal(lower(s.world.db.row(s.leg.id).tx_hash), B.fill)
    assert.equal(s.world.db.row(s.leg.id).status, "active", "released")
    assertChainNumbers(s.world, s.leg)
  })

  test("R1a control: the same with the search answering: A and B recorded from the chain", async () => {
    const s = await leftOneBehind()
    const B = fillInsideCountRead(s)
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    B.armed = true
    await cyclesFrom(s, bootSec, { max: 30, until: () => s.world.db.row(s.leg.id).dca_executed === 3 && s.world.db.row(s.leg.id).status !== "executing" })
    assert.notEqual(B.fill, null)
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A], [3, B.fill]])
    assertChainNumbers(s.world, s.leg)
  })

  test("R1b control: no B: A recorded as #2 at the boot", async () => {
    const s = await leftOneBehind()
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    await cyclesFrom(s, bootSec, { max: 10, until: () => s.world.db.row(s.leg.id).status !== "executing" })
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A]])
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 2)
    assertChainNumbers(s.world, s.leg)
  })

  // [goal 168e R4-4, audit A123d] CHANGED EXPECTATION: A IS NO LONGER HELD WHILE THE NODE REFUSES THE READ AT ITS BLOCK (ON A
  // NODE WITHOUT ARCHIVE STATE IT NEVER ANSWERS: HELD FOR GOOD, WHERE ORIGIN/MAIN RECORDS IT); ONE FILL BEHIND, IT IS
  // RECORDED AS #2 BY THE COUNT NOW IN THE FIRST CYCLE
  test("S1: one behind, the node has no state at A's block: A recorded as #2 by the count now at once, never held", async () => {
    const s = await leftOneBehind()
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    const calls = stateAtBlockRefused(s, () => true)
    const lines = await cyclesFrom(s, bootSec, { max: 20, until: () => s.world.db.row(s.leg.id).dca_executed === 2 })
    assert.equal(lines.length, 1, "recorded in the boot's own cycle")
    assert.equal(calls.refused, 1, "control: the node refused the read at A's block")
    assert.ok(lines[0].some((l) => /the chain's fill #2 is recorded \(status active; numbered by the executor's count now: the node cannot serve the state at its block\)/.test(l)))
    assert.equal(lines.flat().some((l) => /unreadable \(try \d+\) -- the order stays held/.test(l)), false, "never held")
    assert.equal(s.world.db.row(s.leg.id).status, "active")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A]])
    assertChainNumbers(s.world, s.leg)
  })

  // [goal 168e R4-4, audit A123d] CHANGED EXPECTATION: AT R1'S GIVE-UP, A AND B ARE NO LONGER HELD WHILE THE NODE REFUSES THE
  // READS AT THEIR BLOCKS: BOTH ARE RECORDED AT ONCE BY THE COUNT NOW (B THE COUNT, #3; A, THE FIRST BOOT'S, ONE BELOW, #2),
  // AS ORIGIN/MAIN NUMBERS A BOOT'S FILL
  test("S2: R1's give-up while the node has no state at those blocks: A and B recorded at once by the count now, each under its own number", async () => {
    const s = await leftOneBehind()
    const B = fillInsideCountRead(s)
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    B.armed = true
    failLegSearch(s)
    const calls = stateAtBlockRefused(s, () => true)
    let gaveUpAt = null
    let cur = 0
    await cyclesFrom(s, bootSec, {
      max: 4 * 60,
      each: (i) => {
        cur = i
        return i === 60 ? { restart: true } : null
      },
      until: () => {
        if (gaveUpAt === null && s.world.logs.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l))) gaveUpAt = cur
        return s.world.db.row(s.leg.id).status !== "executing"
      },
    })
    assert.notEqual(gaveUpAt, null, "control: given up")
    assert.ok(calls.refused >= 2, `control: the node refused ${calls.refused} reads at a block`)
    assert.ok(cur <= gaveUpAt + 1, `recorded at the give-up (cycle ${gaveUpAt}), not held (released at cycle ${cur})`)
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A], [3, B.fill]])
    assert.equal(s.world.db.row(s.leg.id).status, "active")
    assertChainNumbers(s.world, s.leg)
  })

  test("N1: the window's latest fill is the row's own (#1), G lands during the boot's count read: #1 never renumbered, G recorded as #2 by the boot path", async () => {
    const s = await leftOneBehind({ lockAfterOwnS: 200 })
    const G = fillInsideCountRead(s)
    const bootSec = s.t0 + T + 400
    await bootAt(s, bootSec)
    G.armed = true
    const lines = await cyclesFrom(s, bootSec, { max: 8, until: () => s.world.db.row(s.leg.id).status !== "executing" })
    assert.notEqual(G.fill, null, "control: G landed during the boot's count read")
    // the own fill is counted already (never patched as #2); the count read with it is beyond the row: the row stays
    // held and G is found from the row's fill and recorded under its place (legRecount), before the row is released
    assert.ok(lines.some((l) => /the row counts it already: not patched/.test(l)), "the own fill: counted, not patched")
    assert.ok(lines.some((l) => /the chain counts 2 fill\(s\), the database 1 after its fill #1 -- the later fill\(s\) are recorded from the chain too \(the row stays held\)/.test(l)))
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, G.fill]], "G recorded by the boot path, before any pick")
    assert.equal(s.world.db.row(s.leg.id).status, "active", "released once the row equals the chain")
    assert.deepEqual(chainOrder(s.world, s.leg).slice(0, 2), [s.own, G.fill])
    assert.deepEqual(rowsOf(s.world, s.leg).slice(0, 2), [[1, s.own], [2, G.fill]], "G found and recorded; the own fill stays #1")
    assert.equal(s.world.db.row(s.leg.id).dca_executed, rowsOf(s.world, s.leg).length, "the row counts what it holds")
    assertChainNumbers(s.world, s.leg)
  })

  test("R2: N1 with every range of the leg's logs refused: G found by the count search (no ranged read) and recorded as #2 before the release", async () => {
    const s = await leftOneBehind({ lockAfterOwnS: 200 })
    const G = fillInsideCountRead(s)
    const bootSec = s.t0 + T + 400
    await bootAt(s, bootSec)
    G.armed = true
    const calls = failLegSearch(s)
    const lines = await cyclesFrom(s, bootSec, { max: 8, until: () => s.world.db.row(s.leg.id).status !== "executing" })
    assert.notEqual(G.fill, null, "control: G landed during the boot's count read")
    assert.equal(calls.failed, 0, "no range of the leg's logs was read")
    assert.ok(lines.some((ls) => ls.some((l) => /the later fill\(s\) are recorded from the chain too/.test(l))))
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, G.fill]], "G under its place, the own fill #1")
    assert.equal(s.world.db.row(s.leg.id).status, "active")
    assert.equal(opsAlertsOf(s.world, "basket-leg-fill-unrecorded").length, 0, "nothing missing: no alert")
    assertChainNumbers(s.world, s.leg)
  })

  test("K1: a fill lands inside the boot's read of the keeper's nonce (no fill in the row's window): found and recorded as #2", async () => {
    // the row locked 700 s after its own fill: the boot window (from 600 s before the lock) holds no fill of it
    const s = await leftOneBehind({ lockAfterOwnS: 700 })
    const F = fillInsideRead(s, "getTransactionCount", () => true)
    const bootSec = s.t0 + T + 400
    await bootAt(s, bootSec)
    F.armed = true
    await cyclesFrom(s, bootSec, { max: 10, until: () => s.world.db.row(s.leg.id).status !== "executing" && rowsOf(s.world, s.leg).length === 2 })
    assert.notEqual(F.fill, null, "control: the fill landed inside the boot's nonce read")
    assert.deepEqual(chainOrder(s.world, s.leg), [s.own, F.fill])
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, F.fill]])
    assert.equal(s.world.db.row(s.leg.id).dca_executed, 2)
    assertChainNumbers(s.world, s.leg)
  })

  test("K2: a fill lands inside the read of the count AT A's block: A keeps #2, the later fill is found after it and recorded as #3", async () => {
    const s = await leftOneBehind()
    const B = fillInsideRead(s, "readContract", (a) => a?.functionName === "dcaExecutions" && a.blockNumber !== undefined && lower(a.args?.[0]) === chainHashOf(s.world, s.leg))
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    B.armed = true
    const lines = await cyclesFrom(s, bootSec, { max: 10, until: () => s.world.db.row(s.leg.id).status !== "executing" })
    assert.notEqual(B.fill, null, "control: the fill landed inside the read of the count at A's block")
    assert.deepEqual(chainOrder(s.world, s.leg), [s.own, s.A, B.fill])
    assert.ok(lines.some((ls) => ls.some((l) => /the chain counts 3 fill\(s\), the database 2 after its fill #2/.test(l))))
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A], [3, B.fill]])
    assert.equal(s.world.db.row(s.leg.id).status, "active")
    assertChainNumbers(s.world, s.leg)
  })

  test("R3: the search gives up and records A (#2); B and C (landing while A's number is read) found after A by the recount (a new bound): #3, #4", async () => {
    const s = await leftOneBehind()
    const B = fillInsideCountRead(s)
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    B.armed = true
    failLegSearch(s)
    // C: armed once the search has given up, it lands inside the first read of a count at a block (A's or B's numbering)
    const C = { fill: null, armed: false }
    const pc = s.world.chain.publicClient
    const read = pc.readContract
    pc.readContract = async (args) => {
      if (C.armed && args?.functionName === "dcaExecutions" && args.blockNumber !== undefined && lower(args.args?.[0]) === chainHashOf(s.world, s.leg)) {
        C.armed = false
        C.fill = lower(await fillElsewhere(s.world, s.leg))
      }
      return read(args)
    }
    let gaveUp = false
    const lines = await cyclesFrom(s, bootSec, {
      max: 3 * 60,
      each: () => {
        if (!gaveUp && s.world.logs.some((l) => /gave up \(not finished 2 hours after it began\)/.test(l))) {
          gaveUp = true
          C.armed = true
        }
        return null
      },
      until: () => gaveUp && s.world.db.row(s.leg.id).status !== "executing",
    })
    assert.ok(gaveUp, "control: given up")
    assert.notEqual(C.fill, null, "control: C landed while a fill's number was read at its block")
    assert.deepEqual(chainOrder(s.world, s.leg), [s.own, s.A, B.fill, C.fill])
    assert.ok(lines.some((ls) => ls.some((l) => /the chain counts 4 fill\(s\), the database 2 after its fill #2 -- the later fill\(s\) are recorded from the chain too/.test(l))))
    assert.equal(lines.flat().filter((l) => /gave up/.test(l)).length, 1, "the recount did not give up at once (its own bound)")
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A], [3, B.fill], [4, C.fill]])
    assert.equal(s.world.db.row(s.leg.id).status, "active")
    assertChainNumbers(s.world, s.leg)
  })

  test("R4: a boot search finds both missing fills and H lands while it reads: H found after them and recorded as #4 before the release", async () => {
    const s = await leftOneBehind()
    const G = fillInsideCountRead(s)
    // H: inside the first receipt read after G (the search's start: the block of the row's fill), after its latest block
    const H = fillInsideRead(s, "getTransactionReceipt", () => G.fill !== null)
    const bootSec = s.t0 + 2 * T + 400
    await bootAt(s, bootSec)
    G.armed = true
    H.armed = true
    const lines = await cyclesFrom(s, bootSec, { max: 10, until: () => s.world.db.row(s.leg.id).status !== "executing" })
    assert.notEqual(G.fill, null, "control: G landed during the boot's count read (two behind: the boot search)")
    assert.notEqual(H.fill, null, "control: H landed while the search read")
    assert.ok(lines.some((ls) => ls.some((l) => /every missing fill is recorded from the chain/.test(l))), "control: the boot search ran")
    assert.deepEqual(chainOrder(s.world, s.leg), [s.own, s.A, G.fill, H.fill])
    assert.ok(lines.some((ls) => ls.some((l) => /the chain counts 4 fill\(s\), the database 3 after its fill #3/.test(l))))
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, s.A], [3, G.fill], [4, H.fill]])
    assert.equal(s.world.db.row(s.leg.id).status, "active")
    assertChainNumbers(s.world, s.leg)
  })

  // [goal 168e R4-4, audit A123d] CHANGED EXPECTATION: THE RECOUNT NO LONGER ASKS THE COUNT AT A PAST BLOCK AGAIN AFTER THE
  // NODE REFUSED IT (6 REFUSALS ON DC887EBA, FOR GOOD ON A NODE WITHOUT ARCHIVE STATE): REFUSED ONCE, IT GOES ON IN THE LOGS
  // (legFillsFromChain, FROM THE ROW'S LAST RECORDED FILL) AND RECORDS THE LATER FILL, THE ROW HELD UNTIL THEN
  test("R5: the row stays executing while the recount's reads fail, then the later fill is recorded (from the logs after the first refused count at a block)", async () => {
    const s = await leftOneBehind({ lockAfterOwnS: 200 })
    const G = fillInsideCountRead(s)
    const bootSec = s.t0 + T + 400
    await bootAt(s, bootSec)
    G.armed = true
    // the node has no state after the own fill's block for its first 6 such reads: the own fill is numbered (at its own
    // block), the recount's search is refused until then
    const ownBlock = s.world.chain.receipts.get(s.world.db.row(s.leg.id).tx_hash)?.blockNumber ?? s.world.chain.receipts.get(s.own)?.blockNumber
    let refusals = 6
    const calls = stateAtBlockRefused(s, (args) => BigInt(args.blockNumber) > BigInt(ownBlock) && refusals-- > 0)
    let heldCycles = 0
    const lines = await cyclesFrom(s, bootSec, {
      max: 60,
      each: () => {
        const begun = s.world.logs.some((l) => /the later fill\(s\) are recorded from the chain too/.test(l))
        if (begun && rowsOf(s.world, s.leg).length < 2) {
          heldCycles++
          assert.equal(s.world.db.row(s.leg.id).status, "executing", "held while the recount's reads fail")
        }
        return null
      },
      until: () => rowsOf(s.world, s.leg).length === 2 && s.world.db.row(s.leg.id).status !== "executing",
    })
    assert.notEqual(ownBlock, undefined, "control: the own fill's block")
    assert.equal(calls.refused, 1, "control: the recount's count at a block was refused once, never asked again")
    assert.ok(heldCycles >= 1, `control: the row was seen held ${heldCycles} cycle(s)`)
    assert.ok(lines.some((ls) => ls.some((l) => /the search for the fill\(s\) after its last recorded one is not answered/.test(l))))
    assert.ok(lines.some((ls) => ls.some((l) => /the node did not serve the executor's count at a past block -- the search for the fill\(s\) after its last recorded one goes on in the logs/.test(l))))
    assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, G.fill]])
    assert.equal(s.world.db.row(s.leg.id).status, "active")
    assertChainNumbers(s.world, s.leg)
  })
})

describe("[A123e R5-2] the line after a failed count read at a past block names the error's kind", () => {
  const GOES_ON = "-- the search for the fill(s) after its last recorded one goes on in the logs"
  const noState = `the node did not serve the executor's count at a past block ${GOES_ON}`
  const notRead = (kind) => `the executor's count at a past block could not be read (${kind}) ${GOES_ON}`
  // [what, what the node's provider answers, the line]
  const CASES = [
    ["a pruned node (a missing trie node)", { rpc: { code: -32000, message: "missing trie node 0f1e (path ) <nil>" } }, noState],
    ["a pruned node (historical state)", { rpc: { code: -32000, message: "required historical state unavailable" } }, noState],
    ["a timeout", { hang: true }, notRead("TimeoutError")],
    ["a 429", { http: 429, body: "Too Many Requests" }, notRead("HttpRequestError, HTTP 429")],
    ["a 429 whose page speaks of historical state", { http: 429, body: "historical state needs a paid plan" }, notRead("HttpRequestError, HTTP 429")],
    // viem keeps no HTTP status when the body is a JSON-RPC error, and its innermost cause is that body, which has no name
    ["a 429 with a JSON-RPC body", { http: 429, rpc: { code: -32005, message: "rate limited" } }, notRead("LimitExceededRpcError")],
  ]
  /** The errors the shipped viem throws for each answer, taken before any test mocks the timers. */
  const errors = new Map()
  before(async () => {
    const stub = await startRpcStub()
    for (const [what, spec] of CASES) errors.set(what, await stub.readError(spec))
    await stub.stop()
  })
  after(() => errors.clear())

  for (const [what, , line] of CASES) {
    test(`W: ${what}: the line names it, the later fill recorded the same`, async () => {
      const s = await leftOneBehind({ lockAfterOwnS: 200 })
      const G = fillInsideCountRead(s)
      const bootSec = s.t0 + T + 400
      await bootAt(s, bootSec)
      G.armed = true
      // the recount's first count at a block after the own fill's fails with viem's own error
      const ownBlock = s.world.chain.receipts.get(s.world.db.row(s.leg.id).tx_hash)?.blockNumber ?? s.world.chain.receipts.get(s.own)?.blockNumber
      const pc = s.world.chain.publicClient
      const read = pc.readContract
      let refused = 0
      pc.readContract = async (args) => {
        if (args?.functionName === "dcaExecutions" && args.blockNumber !== undefined && BigInt(args.blockNumber) > BigInt(ownBlock)) {
          refused++
          throw errors.get(what)
        }
        return read(args)
      }
      const lines = await cyclesFrom(s, bootSec, { max: 60, until: () => rowsOf(s.world, s.leg).length === 2 && s.world.db.row(s.leg.id).status !== "executing" })
      assert.notEqual(ownBlock, undefined, "control: the own fill's block")
      assert.equal(refused, 1, "control: one failed read at a past block")
      const said = lines.flat().filter((l) => l.includes(GOES_ON))
      assert.equal(said.length, 1, "one line")
      assert.ok(said[0].endsWith(`Order ${s.leg.id.slice(0, 8)}... ${line}`), said[0])
      assert.deepEqual(rowsOf(s.world, s.leg), [[1, s.own], [2, G.fill]])
      assert.equal(s.world.db.row(s.leg.id).status, "active")
      assertChainNumbers(s.world, s.leg)
    })
  }
})
