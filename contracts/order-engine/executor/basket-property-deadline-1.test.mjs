// [goal 158c §2, audit A118b R2-3] The seeded property test (basket-property.fixture.mjs) on its DEADLINE seeds, first
// half: the keeper's basket step with a short deadline (DEADLINE_TEST_MS; the shipped one is 15 s), the round-1 fault mix
// plus `slow` (basket reads, or journal inserts, answering late enough for the deadline to come in the middle of the reads
// or of the decisions). Invariants (a) to (d) as for the fault seeds, and (e): no pick is ever used unless its journal row
// was stored before the deadline of the basket step that used it. Each seed's deadline must have hit (a slow read always
// crosses it). The hits that came with picks (the deadline between two decisions) are counted in the diagnostic: their
// margin is the price sources' real pacing, so they are measured, not asserted; basket-step.test.mjs and
// basket-deadline-keeper.test.mjs prove that case on mocked timers. Two files: each stays within the mutation tool's
// 120 s per file (the seeds wait on real pacing and on the slow answers).
//
// Run: node --test contracts/order-engine/executor/basket-property-deadline-1.test.mjs

import { describe } from "node:test"

import { DEADLINE_SEEDS } from "./basket-property.fixture.mjs"
import { deadlineSeedSuite } from "./basket-property-deadline.fixture.mjs"

describe("[158c §2] the property test, deadline seeds (1 of 2)", () => {
  deadlineSeedSuite(DEADLINE_SEEDS.slice(0, 3))
})
