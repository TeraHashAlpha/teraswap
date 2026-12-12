// [goal 167 A] The property run of a Split DCA leg's send path, 300 seeds, through the SHIPPED cycle (setTimeout faked):
// faults on the receipt read, on the writes that record a miss or a fill, on the execution row, and restarts between
// cycles (basket-leg-send.property.fixture.mjs names them and the three properties).
// On origin/main 8ebeac6e the same 300 seeds give 73 violations in 41 seeds: 14 picks sent twice (P1), 59 fills the
// database never recorded (P3).
//
// Run: node --test contracts/order-engine/executor/basket-leg-send.property.test.mjs

import { test, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { runSeed } from "./basket-leg-send.property.fixture.mjs"

const SEEDS = 300

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

test(`[167 A] P1-P3 over ${SEEDS} seeds: a pick is sent once at most, never beyond n, every fill recorded once`, async () => {
  const violations = []
  const totals = { cycles: 0, receipt: 0, infra: 0, patch: 0, row: 0, restarts: 0, sends: 0 }
  for (let seed = 1; seed <= SEEDS; seed++) {
    const out = await runSeed(seed)
    violations.push(...out.violations)
    for (const k of Object.keys(totals)) totals[k] += out.stats[k]
  }
  // the faults did happen, in numbers that make the run mean something
  assert.ok(totals.receipt > 1_000 && totals.infra > 300 && totals.patch > 800 && totals.row > 800 && totals.restarts > 1_000, JSON.stringify(totals))
  assert.deepEqual(violations, [], `${violations.length} violation(s); totals ${JSON.stringify(totals)}`)
})
