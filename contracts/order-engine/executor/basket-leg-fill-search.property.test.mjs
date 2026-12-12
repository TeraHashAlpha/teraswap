// [goal 168 S-2] The property of the search for a Split DCA leg's missing fills, through the SHIPPED cycle: 300 seeds of
// basket-leg-search.fixture.mjs runSearchSeed (one basket of 5 + 5 + 2 chunks over 12 daily cycles, the chain's blocks
// following the clock; drawn per seed: the leg, 1 to n fills made elsewhere at random times, ONE write that records one
// of them failing in the first 1, 2, 3 or 5 cycles that attempt it, and restarts at random). [goal 168 commit 4] The fills
// made elsewhere may take the leg's whole remainder (`wholeRemainder`): the contract then says complete and the leg is
// never ready again, so only the count read for a picked leg the scan did not find ready records them. (At commit 3
// each fill made elsewhere left the keeper at least one chunk; 08c697db and commit 3 both fail this wider run.)
// Asserted for every seed and every leg, at the end:
//   - the database equals the chain: as many execution rows as the executor's count, numbered 1..count, one per fill of
//     the chain IN CHAIN ORDER, and the row's dca_executed equal to the count;
//   - each fill recorded once (no transaction twice);
//   - 0 double sends: the keeper's transactions of a leg in a tick never outnumber its stored picks there, and a leg's
//     fills never pass its n;
// and, over the run: after the last fault (a fill elsewhere, a failed write, a restart) the database is unequal to the
// chain for at most SEARCH_LAG_BOUND cycles (cycles are 4 a tick; the bound is the leg's next pick the contract allows,
// up to 3 ticks away, plus the failed write's cycles).
//
// Run: node --test contracts/order-engine/executor/basket-leg-fill-search.property.test.mjs

import { test, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { runSearchSeed } from "./basket-leg-search.fixture.mjs"

export const SEEDS = 300
export const SEARCH_LAG_BOUND = 20

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

test(`[168 S-2] ${SEEDS} seeds: the database equals the chain, each fill recorded once, 0 double sends, within ${SEARCH_LAG_BOUND} cycles of the last fault`, async () => {
  const violations = []
  const totals = { seeds: 0, made: 0, restarts: 0, failedCycles: 0, keeperSends: 0, byLeg: [0, 0, 0], byWrite: { row: 0, patch: 0 }, kMax: 0, lagMax: 0, wholeRemainder: 0 }
  const lags = new Map()
  for (let seed = 1; seed <= SEEDS; seed++) {
    const out = await runSearchSeed(seed, { wholeRemainder: true })
    violations.push(...out.violations)
    if (out.lag > SEARCH_LAG_BOUND) violations.push(`seed ${seed}: the database stayed unequal to the chain ${out.lag} cycles after the last fault`)
    totals.seeds++
    totals.made += out.stats.made
    totals.restarts += out.stats.restarts
    totals.failedCycles += out.stats.failedCycles
    totals.keeperSends += out.stats.keeperSends
    totals.byLeg[out.stats.leg]++
    if (out.stats.failedCycles > 0) totals.byWrite[out.stats.writeKind]++
    totals.kMax = Math.max(totals.kMax, out.stats.made)
    if (out.stats.lastByElsewhere) totals.wholeRemainder++
    totals.lagMax = Math.max(totals.lagMax, out.lag)
    lags.set(out.lag, (lags.get(out.lag) ?? 0) + 1)
  }
  console.log(`[168 S-2] property: ${JSON.stringify(totals)} lag histogram ${JSON.stringify([...lags].sort((a, b) => a[0] - b[0]))}`)
  assert.deepEqual(violations.slice(0, 20), [], `${violations.length} violation(s)`)
  // the run did what it says: fills made elsewhere, the write failed, restarts, on every leg
  assert.ok(totals.made >= SEEDS, `fills made elsewhere: ${totals.made}`)
  assert.ok(totals.byWrite.row >= 50 && totals.byWrite.patch >= 50, `failed writes: ${JSON.stringify(totals.byWrite)}`)
  assert.ok(totals.restarts >= SEEDS, `restarts: ${totals.restarts}`)
  assert.ok(totals.byLeg.every((n) => n >= 50), `legs: ${totals.byLeg}`)
  assert.ok(totals.wholeRemainder >= 50, `seeds whose leg was completed by a fill made elsewhere: ${totals.wholeRemainder}`)
})
