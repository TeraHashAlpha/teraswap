// [goal 158c §2, audit A118b R2-3] The seeded property test on its DEADLINE seeds, second half. What is run and checked:
// basket-property-deadline-1.test.mjs (header) and basket-property.fixture.mjs (invariant (e)).
//
// Run: node --test contracts/order-engine/executor/basket-property-deadline-2.test.mjs

import { describe } from "node:test"

import { DEADLINE_SEEDS } from "./basket-property.fixture.mjs"
import { deadlineSeedSuite } from "./basket-property-deadline.fixture.mjs"

describe("[158c §2] the property test, deadline seeds (2 of 2)", () => {
  deadlineSeedSuite(DEADLINE_SEEDS.slice(3))
})
