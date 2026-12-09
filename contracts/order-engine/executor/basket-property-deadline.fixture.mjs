// basket-property-deadline.fixture.mjs — TEST-ONLY helper (not a test): the deadline seeds' suite, shared by
// basket-property-deadline-{1,2}.test.mjs (goal 158c §2). The scenario and invariant (e): basket-property.fixture.mjs.

import { test } from "node:test"
import assert from "node:assert/strict"

import { DEADLINE_TEST_MS, runScenario, summary } from "./basket-property.fixture.mjs"

/** One test per seed, then the shard's totals (node:test runs them in order). */
export function deadlineSeedSuite(seeds) {
  const runs = []
  for (const seed of seeds) {
    test(`seed ${seed}: invariants (a) to (e) hold; the basket step's deadline (${DEADLINE_TEST_MS} ms here) hit`, { timeout: 300_000 }, async (t) => {
      const out = await runScenario({ seed, faults: true, deadline: { ms: DEADLINE_TEST_MS } })
      runs.push(out)
      t.diagnostic(`seed ${seed} ${summary(out)}`)
      assert.deepEqual(out.violations, [])
      assert.ok(out.picksExecuted <= out.picksStored)
      // one process: the keeper's own checks stop every send the chain would refuse
      if (out.plan.two === null) assert.equal(out.stats.refusedSends, 0)
      assert.ok(out.stats.slowReads > 0 && out.stats.deadlineHits > 0, `the deadline never hit (slow reads ${out.stats.slowReads})`)
      assert.ok(out.stats.decisions > 0 && out.stats.picksChecked > 0, "nothing decided: (e) had nothing to check")
    })
  }
  test("the shard's totals", (t) => {
    assert.equal(runs.length, seeds.length, "a seed test did not finish")
    const sum = (k) => runs.reduce((n, r) => n + r.stats[k], 0)
    const totals = { stepRuns: sum("stepRuns"), deadlineHits: sum("deadlineHits"), deadlineHitsWithPicks: sum("deadlineHitsWithPicks"), picksChecked: sum("picksChecked"), slowReads: sum("slowReads"), slowInserts: sum("slowInserts"), decisions: sum("decisions"), duplicateInserts: sum("duplicateInserts") }
    t.diagnostic(`deadline seeds ${seeds.join(", ")}: ${JSON.stringify(totals)}`)
    assert.ok(totals.deadlineHits > 0)
  })
}
