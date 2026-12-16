// [goal 168d R3-1, audit A123c] The property of round 3 (a Split DCA leg left `executing` two or more fills behind, under
// faults and restarts, against origin/main 08c697db) with a fill of the leg made by another executor INSIDE a read of
// the boot path, in every process (basket-leg-restart.property.fixture.mjs `insideReads`: the kind of read and which one
// of them are drawn). Seeds 171 to 340 here, 1 to 170 in basket-leg-boot-read.property.test.mjs, side by side.
//   0 seeds below origin/main (its count, and every fill it recorded); 0 fills recorded twice (transaction or number);
//   every number this tree records is the fill's place on the chain; the other legs lose no fill.
//
// Run: node --test contracts/order-engine/executor/basket-leg-boot-read-2.property.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"

import { MAIN_SHA_168 } from "./main-copy.fixture.mjs"
import { bootReadProperty } from "./basket-leg-restart.property.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

describe("[168d R3-1] property: fills inside every read of the boot path, faults and restarts: never below origin/main, every number the chain's", () => {
  test("seeds 171-340, this tree and origin/main " + MAIN_SHA_168, { timeout: 900_000 }, async () => {
    await bootReadProperty(171, 340)
  })
})
