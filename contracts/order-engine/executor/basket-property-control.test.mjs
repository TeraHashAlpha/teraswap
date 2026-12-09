// [goal 158 details F.1] The seeded property test, its two control seeds: the SHIPPED cycle with two Split DCA baskets
// and ordinary orders, no fault, one keeper process: every stored pick executes exactly once and the four invariants of
// basket-property.fixture.mjs hold. The twelve fault seeds and the fault mix are basket-property.test.mjs (a file of
// their own: each file finishes inside the mutation tool's 120 s limit per file). Mutant B24 runs this file.
//
// Run: node --test contracts/order-engine/executor/basket-property-control.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { CONTROL_SEEDS, runScenario, summary } from "./basket-property.fixture.mjs"

describe("F.1: the seeded property test, control seeds", () => {
  for (const seed of CONTROL_SEEDS) {
    test(`control seed ${seed}: no fault; every stored pick executes exactly once`, { timeout: 300_000 }, async (t) => {
      const out = await runScenario({ seed, faults: false })
      t.diagnostic(`seed ${seed} ${summary(out)}`)
      assert.deepEqual(out.violations, [])
      assert.ok(out.picksStored >= 10)
      assert.equal(out.picksExecuted, out.picksStored)
      assert.equal(out.stats.refusedSends, 0)
    })
  }
})
