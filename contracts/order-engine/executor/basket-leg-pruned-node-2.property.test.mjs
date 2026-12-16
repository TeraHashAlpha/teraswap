// [goal 168e R4-4, audit A123d] The round 4 property's seeds again (a Split DCA leg left `executing` two or more fills
// behind, faults and restarts, a fill made by another executor inside a read of the boot path, against origin/main
// 08c697db) with a node WITHOUT archive state (it keeps the state of its last 128 blocks) in a third of the draws, drawn
// from a stream of its own (basket-leg-restart.property.fixture.mjs prunedNodeProperty). Seeds 171 to 340 here, 1 to 170
// in basket-leg-pruned-node.property.test.mjs, side by side.
//   0 seeds below origin/main (its count, and every fill it recorded); 0 fills recorded twice (transaction or number);
//   every number this tree records is the fill's place on the chain; the other legs lose no fill. CHANGED EXPECTATION:
//   SEEDS 170 AND 226, ACCEPTED BY THE OWNER IN WRITING ON 2026-12-16, KEEP EXACTLY THEIR PINNED VIOLATIONS (they need a
//   second whitelisted executor: PRUNED_ACCEPTED_VIOLATIONS, basket-leg-restart.property.fixture.mjs).
//
// Run: node --test contracts/order-engine/executor/basket-leg-pruned-node-2.property.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"

import { MAIN_SHA_168 } from "./main-copy.fixture.mjs"
import { prunedNodeProperty } from "./basket-leg-restart.property.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

describe("[168e R4-4] property: a node without archive state in a third of the draws: never below origin/main, every number the chain's", () => {
  test("seeds 171-340, this tree and origin/main " + MAIN_SHA_168, { timeout: 900_000 }, async () => {
    await prunedNodeProperty(171, 340)
  })
})
