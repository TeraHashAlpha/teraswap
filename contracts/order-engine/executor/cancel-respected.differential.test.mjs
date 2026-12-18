// [goal 184 commit 5] The differential (184-details.md commit 5): the property's 340 draws with NO cancel, expiry or
// outside failure (cancel-respected.property.fixture.mjs runSeed `outside: false`: the point's own failure, the database
// and RPC faults and the restarts stay), this tree against origin/main 20e1d1a5's keeper. Ordinary orders and Split DCA
// legs: every database request (method, table, query, Prefer, body), every RPC call, every transaction, every row of every
// table, every alert and every log line identical, apart from (compareRuns):
//   the lock's Prefer (goal 184 C1: `count=exact`, its answer read) and a status move's Prefer and added condition (C2:
//     `&status=eq.executing`, the expiry check's `&status=eq.active`; one request each, as on main);
//   one GET of a pick's basket after each pick row read (C4), and one cancelledOrders read after each path canExecute
//     refusal (C3): the requests this tree makes in addition, counted;
//   the lock line's reason (C1: "not locked: <why>" where main says "already locked") and a failed unlock's line (C2: the
//     unlock goes through patchOrderRow, which says when its PATCH failed; main's never read the answer), counted.
//
// Run: node --test contracts/order-engine/executor/cancel-respected.differential.test.mjs

import { test, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { compareRuns, drawSeed, runSeed } from "./cancel-respected.property.fixture.mjs"

const SEEDS = 340

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

test(`${SEEDS} seeds with no outside write: this tree = origin/main 20e1d1a5 but the lock's request and the added filters`, { timeout: 1_800_000 }, async () => {
  // [goal 187 §1] heldSame / heldCut / heldRecorded / heldMainLost: the holds loaded at a restart (compareRuns)
  // [goal 187 §2] markClears / rowsCleared: the fill writes that cleared a receipt-unavailable mark, the rows left cleared
  const totals = { basketReads: 0, markedReads: 0, cancelReads: 0, cancelBlockReads: 0, conditioned: 0, lockLines: 0, unlockFailLines: 0, failedExecWording: 0, failsNotMoved: 0, failedExecNotSent: 0, heldSame: 0, heldCut: 0, heldRecorded: 0, heldMainLost: 0, markClears: 0, rowsCleared: 0, requestsHead: 0, requestsMain: 0, rpcHead: 0, rpcMain: 0, legSeeds: 0, ordinarySeeds: 0 }
  for (let seed = 1; seed <= SEEDS; seed++) {
    const d = drawSeed(seed)
    const main = await runSeed(d, "main", { outside: false })
    const head = await runSeed(d, "head", { outside: false })
    const c = compareRuns(head, main, `seed ${seed} ${JSON.stringify([d.subject, d.point, d.variant, d.dbRate, d.rpcRate, d.restart, d.died])}`)
    // the requests this tree makes in addition are exactly the counted ones
    // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): PLUS THE BOOT RECONCILE'S ONE READ OF MARKED ROWS PER PROCESS (markedReads)
    assert.equal(c.requestsHead - c.requestsMain, c.basketReads + c.markedReads, `seed ${seed}: database requests in addition`)
    // [goal 184b §3] CHANGED EXPECTATION (ROUND 2): PLUS THE ONE getBlockNumber A CYCLE THAT GIVES THE CANCEL READS THEIR BLOCK
    assert.equal(c.rpcHead - c.rpcMain, c.cancelReads + c.cancelBlockReads, `seed ${seed}: RPC calls in addition`)
    for (const k of Object.keys(c)) totals[k] += c[k]
    if (d.subject === "leg") totals.legSeeds++
    else totals.ordinarySeeds++
  }
  console.log(`[184] differential, ${SEEDS} seeds: ${JSON.stringify(totals)}, identical otherwise`)
  // not vacuous: each counted difference happened, so each comparison above saw it taken off
  assert.ok(totals.markedReads >= SEEDS, "control: a boot that did not read the marked rows") // [goal 184b §2] one boot per seed at least
  assert.ok(totals.basketReads > 0, "control: no pick was read again")
  assert.ok(totals.cancelReads > 0, "control: no path refusal")
  assert.ok(totals.cancelBlockReads > 0, "control: no block read before a cancel read")
  assert.ok(totals.conditioned > 0, "control: no status move")
  assert.ok(totals.lockLines > 0, "control: no refused lock")
  assert.ok(totals.failedExecWording > 0, "control: no failed-exec alert at the cap") // [goal 184b §5]
  assert.ok(totals.heldSame > 0, "control: no hold loaded at a restart") // [goal 187 §1]
  assert.ok(totals.markClears > 0 && totals.rowsCleared > 0, "control: no fill write cleared a mark") // [goal 187 §2]
  assert.ok(totals.legSeeds >= 100 && totals.ordinarySeeds >= 100, JSON.stringify(totals))
})
