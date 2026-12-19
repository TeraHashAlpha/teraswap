// [goal 184b §6] Round 2's 200 new seeds (341 to 540) of round 1's property and differential, run by
// cancel-respected.property-r2a.test.mjs (341-440) and -r2b (441-540): 100 seeds a process (more in one process filled the
// temporary folder in audit A127's 1,400-seed run). The checks are round 1's, unchanged: cancel-respected.property.test.mjs
// (per seed: no outside status overwritten, no send after a cancel it could have seen, no fill lost but the held-then-restart
// kind main loses too, no fill lost that main records, no row left executing where main's is not, no chain cancel left
// open) and cancel-respected.differential.test.mjs (with no outside write: identical to origin/main but the counted
// differences, round 1's and round 2's).

import assert from "node:assert/strict"

import { compareRuns, drawSeed, runSeed } from "./cancel-respected.property.fixture.mjs"

/** The property on seeds `from`..`to`: per-tree totals and the violations (round 1's rule, word for word). */
export async function propertySeeds(from, to) {
  const sum = () => ({ overwritten: 0, sendsAfterRow: 0, sendsAfterChain: 0, sendsAfterBasket: 0, fillsLost: 0, lostHeldThenRestart: 0, executing: 0, chainCancelOpen: 0, chainCancelNeverAsked: 0, landed: 0, sends: 0 })
  const totals = { head: sum(), main: sum() }
  const violations = []
  for (let seed = from; seed <= to; seed++) {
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
  return { totals, violations }
}

/** The differential on seeds `from`..`to` (no outside write): the totals of the counted differences. */
export async function differentialSeeds(from, to) {
  // [goal 187 §1] heldSame / heldCut / heldRecorded / heldMainLost: the holds loaded at a restart (compareRuns)
  // [goal 187 §2] markClears / rowsCleared: the fill writes that cleared a receipt-unavailable mark, the rows left cleared
  const totals = { seeds: 0, basketReads: 0, markedReads: 0, cancelReads: 0, cancelBlockReads: 0, conditioned: 0, lockLines: 0, unlockFailLines: 0, failedExecWording: 0, failsNotMoved: 0, failedExecNotSent: 0, heldSame: 0, heldCut: 0, heldRecorded: 0, heldMainLost: 0, markClears: 0, rowsCleared: 0, requestsHead: 0, requestsMain: 0, rpcHead: 0, rpcMain: 0 }
  for (let seed = from; seed <= to; seed++) {
    const d = drawSeed(seed)
    const main = await runSeed(d, "main", { outside: false })
    const head = await runSeed(d, "head", { outside: false })
    const c = compareRuns(head, main, `seed ${seed} ${JSON.stringify([d.subject, d.point, d.variant, d.dbRate, d.rpcRate, d.restart, d.died])}`)
    assert.equal(c.requestsHead - c.requestsMain, c.basketReads + c.markedReads, `seed ${seed}: database requests in addition`)
    assert.equal(c.rpcHead - c.rpcMain, c.cancelReads + c.cancelBlockReads, `seed ${seed}: RPC calls in addition`)
    totals.seeds++
    for (const k of Object.keys(c)) totals[k] += c[k]
  }
  return totals
}
