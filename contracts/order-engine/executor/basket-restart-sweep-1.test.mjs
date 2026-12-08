// [goal 158 details F.1] Restart at every await, shard 1 of 3: the first cycle of the sweep's scenario decides tick 0
// and executes its picks; it dies at its k-th outbound call (k % 3 === 1), the call landed or not, and a new process
// goes on on the same database and chain. The invariants of basket-property.fixture.mjs hold for every k. The three
// shards together cover k = 1..n (n counted in each, the same scenario).
//
// Run: node --test contracts/order-engine/executor/basket-restart-sweep-1.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"

import { SWEEP, runScenario, sweepCalls } from "./basket-property.fixture.mjs"

test("restart sweep, shard 1 of 3: a death at each outbound call of the deciding cycle, landed or not, breaks no invariant", { timeout: 900_000 }, async (t) => {
  const { n, violations } = await sweepCalls()
  assert.deepEqual(violations, [])
  assert.ok(n >= 10, `the deciding cycle made ${n} outbound calls`)
  let runs = 0
  for (let k = 1; k <= n; k++) {
    if (k % 3 !== 1) continue
    for (const landed of [false, true]) {
      const out = await runScenario({ ...SWEEP, death: { k, landed } })
      runs++
      assert.deepEqual(out.violations, [], `death at call ${k} (${landed ? "landed" : "not landed"})`)
      assert.equal(out.stats.deaths, 1)
      assert.equal(out.stats.refusedSends, 0)
    }
  }
  t.diagnostic(`restart sweep shard 1: ${n} outbound calls in the deciding cycle, ${runs} runs, 0 violations`)
})
