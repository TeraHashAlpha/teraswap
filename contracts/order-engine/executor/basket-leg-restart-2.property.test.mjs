// [goal 168c R2-1 + R2-2, audit A123b] The property of a Split DCA leg left `executing` two or more fills behind the chain,
// under faults and restarts, against origin/main: seeds 171 to 340 (the draws, the checks and the controls are in
// basket-leg-restart.property.fixture.mjs; basket-leg-restart.property.test.mjs runs the other half, side by side).
//
// Run: node --test contracts/order-engine/executor/basket-leg-restart-2.property.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { MAIN_SHA_168 } from "./main-copy.fixture.mjs"
import { runProperty } from "./basket-leg-restart.property.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

describe("[168c R2-1/R2-2] property: a leg left executing, faults and restarts: never below origin/main", () => {
  test("seeds 171-340, this tree and origin/main " + MAIN_SHA_168, { timeout: 900_000 }, async () => {
    const { violations, totals: t } = await runProperty(171, 340)
    console.log(`[168c R2-1/R2-2 property, seeds 171-340] ${JSON.stringify(t)}`)
    assert.deepEqual(violations.slice(0, 20), [], `${violations.length} violation(s)`)
    // the property drew what it is about
    assert.equal(t.seeds + t.skipped, 170, "control: every seed ran")
    for (const key of ["weekly", "inside", "restarted", "cancelled", "outsideAfter", "searchFails", "gaveUp"]) assert.ok(t[key] > 0, `control: no seed with ${key}`)
    for (const f of ["none", "write1", "outage", "receipt"]) assert.ok((t.faults[f] ?? 0) > 0, `control: no seed with the fault ${f}`)
    assert.ok(t.headRows > t.mainRows, "control: this tree records fills main does not")
    // the hold: the 2-hour bound (120 cycles), the boot reconcile's passes after restarts, a write outage of the given-up fill (30)
    assert.ok(t.longestHold <= 200, `the longest hold: ${t.longestHold} cycles (seed ${t.longestHoldSeed})`)
  })
})
