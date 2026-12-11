// [goal 158 details F.1] The seeded property test: twelve fault seeds of the SHIPPED cycle with Split DCA baskets, one
// or two keeper processes, and the fault mix over all of them; the faults, the chain model and the four invariants are
// described in basket-property.fixture.mjs. The two control seeds (no fault) are basket-property-control.test.mjs and
// the restart sweep basket-restart-sweep-{1,2,3}.test.mjs: separate files, so each finishes inside the mutation tool's
// 120 s limit per file and node --test runs them side by side (this file is not run by a mutant).
//
// Run: node --test contracts/order-engine/executor/basket-property.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { FAULT_SEEDS, runScenario, summary } from "./basket-property.fixture.mjs"

describe("F.1: the seeded property test", () => {
  const runs = [] // every seed's result, for the last test of this block (node:test runs them in order)
  for (const seed of FAULT_SEEDS) {
    test(`seed ${seed}: the four invariants hold under the drawn faults`, { timeout: 300_000 }, async (t) => {
      const out = await runScenario({ seed, faults: true })
      runs.push(out)
      t.diagnostic(`seed ${seed} ${summary(out)}`)
      assert.deepEqual(out.violations, [])
      assert.ok(out.picksExecuted <= out.picksStored)
      // one process: the keeper's own checks stop every send the chain would refuse
      if (out.plan.two === null) assert.equal(out.stats.refusedSends, 0)
    })
  }
  test("over the fault seeds, every fault kind of the details happened at least once", (t) => {
    const faulted = runs.filter((r) => FAULT_SEEDS.includes(r.seed))
    assert.equal(faulted.length, FAULT_SEEDS.length, "a seed test did not finish")
    const sum = (k) => faulted.reduce((n, r) => n + r.stats[k], 0)
    const mix = {
      down: sum("downTicks"),
      price: sum("priceFaults"),
      journal: sum("journalFaults"),
      restart: sum("deaths"),
      restartLanded: sum("deathsLanded"),
      rpc: sum("rpcFaults"),
      stableOutOfBand: sum("outOfBandTicks"),
      cancelled: faulted.filter((r) => r.plan.cancel !== null).length,
      expired: faulted.filter((r) => r.plan.expire !== null).length,
      twoProcesses: faulted.filter((r) => r.plan.two !== null).length,
      concurrentRounds: sum("concurrentRounds"),
      duplicateInserts: sum("duplicateInserts"),
      refusedSends: sum("refusedSends"),
      // [goal 162 C] a stopped leg no longer ends its basket: decisions stored and fills sent beside one
      decisionsBesideStopped: sum("decisionsBesideStopped"),
      fillsBesideStopped: sum("fillsBesideStopped"),
    }
    t.diagnostic(`fault mix over ${faulted.length} seeds: ${JSON.stringify(mix)}`)
    for (const [kind, n] of Object.entries(mix)) if (kind !== "refusedSends") assert.ok(n > 0, `no ${kind} in any seed`)
  })
})
