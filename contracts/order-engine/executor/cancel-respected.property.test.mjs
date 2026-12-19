// [goal 184 commit 5] The property (184-details.md commit 5): 340 seeds, each run on this tree and on origin/main
// 20e1d1a5's keeper with the same draws (cancel-respected.property.fixture.mjs: ordinary orders and Split DCA legs; a
// cancel in the database, on the chain, both in either order, a basket cancel, an expiry, a failure, landing at every point
// of commit 2's list; database and RPC faults; restarts). Per seed, on this tree:
//   0 outside statuses overwritten (a row's `cancelled` / `expired` / `failed`, a basket's `cancelled`);
//   0 transactions sent after an outside status, chain cancel or basket cancel the keeper could have seen (written before
//     the lock request of the attempt that sent; a basket's, before that attempt's pick row read);
//   0 fills lost but the one pre-existing kind, each one lost by main too (the same transaction): a fill held in memory for
//     the next cycle (its receipt unread, or the write recording it failed) and a restart before that cycle;
//   0 rows left `executing` where main's is not;
//   0 rows cancelled on the chain left `active` or `executing` after the keeper asked their canExecute.
// main's numbers on the same seeds are printed, and must not be 0 where the property is about it (the negative control:
// on main the property finds what goal 184 closes).
//
// Run: node --test contracts/order-engine/executor/cancel-respected.property.test.mjs

import { test, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { EVENTS, POINTS, drawSeed, runSeed } from "./cancel-respected.property.fixture.mjs"

export const SEEDS = 340

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

test(`the draws cover every point and every event (${SEEDS} seeds)`, () => {
  const points = new Map(POINTS.map((p) => [p, 0]))
  const events = new Map(EVENTS.map((e) => [e, 0]))
  for (let seed = 1; seed <= SEEDS; seed++) {
    const d = drawSeed(seed)
    assert.deepEqual(drawSeed(seed), d, "a seed is the same draw every time")
    events.set(d.event, events.get(d.event) + 1)
    if (d.event !== "none") points.set(d.point, points.get(d.point) + 1)
  }
  console.log(`[184] draws: points ${JSON.stringify(Object.fromEntries(points))} events ${JSON.stringify(Object.fromEntries(events))}`)
  for (const [p, n] of points) assert.ok(n >= 5, `point ${p} drawn ${n} time(s) with an outside write`)
  for (const [e, n] of events) assert.ok(n >= 15, `event ${e} drawn ${n} time(s)`)
})

test(`${SEEDS} seeds, this tree and origin/main: no status overwritten, no send after a cancel seen at the lock, no fill lost, no row left executing`, { timeout: 1_800_000 }, async () => {
  const sum = () => ({ overwritten: 0, sendsAfterRow: 0, sendsAfterChain: 0, sendsAfterBasket: 0, fillsLost: 0, lostHeldThenRestart: 0, executing: 0, chainCancelOpen: 0, chainCancelNeverAsked: 0, landed: 0, sends: 0 })
  const totals = { head: sum(), main: sum() }
  const landedAt = new Map(POINTS.map((p) => [p, { cycle: 0, late: 0 }]))
  const violations = []
  for (let seed = 1; seed <= SEEDS; seed++) {
    const d = drawSeed(seed)
    const main = await runSeed(d, "main")
    const head = await runSeed(d, "head")
    for (const [tree, x] of [["head", head], ["main", main]]) {
      const t = totals[tree]
      t.overwritten += x.overwritten
      t.sendsAfterRow += x.sendsAfterSeen.row
      t.sendsAfterChain += x.sendsAfterSeen.chain
      t.sendsAfterBasket += x.sendsAfterSeen.basket
      t.fillsLost += x.fillsLost
      t.lostHeldThenRestart += x.lostHeldThenRestart
      t.executing += x.executing.length
      t.chainCancelOpen += x.chainCancelOpen
      t.chainCancelNeverAsked += x.chainCancelNeverAsked
      t.landed += x.landed
      t.sends += x.keeperSends
    }
    if (d.event !== "none") {
      const at = landedAt.get(d.point)
      if (head.firedIn === "late") at.late++
      else at.cycle++
    }
    const say = (what) => violations.push(`seed ${seed} ${JSON.stringify([d.subject, d.event, d.point, d.variant])}: ${what}`)
    if (head.overwritten !== 0) say(`${head.overwritten} outside status(es) overwritten`)
    if (head.sendsAfterSeen.row + head.sendsAfterSeen.chain + head.sendsAfterSeen.basket !== 0) say(`sent after a cancel it could have seen ${JSON.stringify(head.sendsAfterSeen)}`)
    // [goal 187 §1] CHANGED EXPECTATION: NO FILL LOST AT ALL (WAS: NONE BUT A FILL HELD FOR A CYCLE A RESTART TOOK, P-1, WHICH
    // MAIN LOSES TOO): THE HOLD IS IN THE KEEPER'S HELD-FILLS FILE AND THE NEXT PROCESS RECORDS IT
    if (head.fillsLost !== 0) say(`${head.fillsLost} fill(s) lost (${head.lostHeldThenRestart} held for a cycle a restart took)`)
    const mainLost = new Set(main.lostHashes)
    if (head.lostHashes.some((h) => !mainLost.has(h))) say(`a fill lost that main recorded`)
    const mainExecuting = new Set(main.executing)
    if (head.executing.some((id) => !mainExecuting.has(id))) say(`a row left executing where main's is not`)
    if (head.chainCancelOpen !== 0) say(`${head.chainCancelOpen} row(s) cancelled on the chain left open after the keeper asked`)
  }
  console.log(`[184] property, ${SEEDS} seeds: this tree ${JSON.stringify(totals.head)}`)
  console.log(`[184] property, ${SEEDS} seeds: origin/main 20e1d1a5 ${JSON.stringify(totals.main)}`)
  console.log(`[184] where the first write landed (in its cycle / late, after the attempt's two cycles): ${JSON.stringify(Object.fromEntries(landedAt))}`)
  assert.deepEqual(violations, [])
  // not vacuous: on main the property finds what goal 184 closes
  assert.ok(totals.main.overwritten > 0, "control: main overwrote no outside status")
  assert.ok(totals.main.sendsAfterRow > 0, "control: main sent after no cancel it could have seen")
  assert.ok(totals.main.sendsAfterBasket > 0, "control: main sent no pick of a basket cancelled after the decision")
  assert.ok(totals.main.chainCancelOpen > 0, "control: main left no chain cancel open")
  assert.ok(totals.head.landed > 300 && totals.head.sends > 300, "control: the keeper sent and filled")
  for (const [p, at] of landedAt) assert.ok(at.cycle >= 3, `the first write landed at ${p} in its cycle in only ${at.cycle} seed(s)`)
})
