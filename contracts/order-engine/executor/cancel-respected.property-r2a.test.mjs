// [goal 184b §6] Round 1's property and differential on 100 of round 2's 200 new seeds: 341 to 440 (the other 100:
// cancel-respected.property-r2b.test.mjs). The rules are round 1's (cancel-respected.seeds.fixture.mjs); this tree's counts
// must all be 0 and the differential identical to origin/main 20e1d1a5 but the counted differences.
//
// Run: node --test contracts/order-engine/executor/cancel-respected.property-r2a.test.mjs

import { test, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { differentialSeeds, propertySeeds } from "./cancel-respected.seeds.fixture.mjs"

const FROM = 341
const TO = 440

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

test(`[184b] property, seeds ${FROM}-${TO}, this tree and origin/main: round 1's rules, 0 violations`, { timeout: 1_800_000 }, async () => {
  const { totals, violations } = await propertySeeds(FROM, TO)
  console.log(`[184b] property, seeds ${FROM}-${TO}: this tree ${JSON.stringify(totals.head)}`)
  console.log(`[184b] property, seeds ${FROM}-${TO}: origin/main 20e1d1a5 ${JSON.stringify(totals.main)}`)
  assert.deepEqual(violations, [])
  assert.ok(totals.main.overwritten > 0 && totals.main.sendsAfterRow > 0, "control: on main these seeds find what goal 184 closes")
  assert.ok(totals.head.landed > 50 && totals.head.sends > 50, "control: the keeper sent and filled")
})

test(`[184b] differential, seeds ${FROM}-${TO}, no outside write: identical to origin/main but the counted differences`, { timeout: 1_800_000 }, async () => {
  const totals = await differentialSeeds(FROM, TO)
  console.log(`[184b] differential, seeds ${FROM}-${TO}: ${JSON.stringify(totals)}, identical otherwise`)
  assert.equal(totals.seeds, TO - FROM + 1)
  assert.ok(totals.conditioned > 0, "control: no status move")
})
