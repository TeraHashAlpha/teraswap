// [goal 158b, audit A118 S-1 / S-3] The auditor's failure path through the shipped cycle: a restarted keeper whose every
// basket read answers 503, 40 cycles, with 0 and with 100 baskets, against origin/main's
// executor.js on the same ordinary rows. The suite is basket-read-failing.fixture.mjs failingReadSuite.
//
// Run: node --test contracts/order-engine/executor/basket-read-failing-503.test.mjs

import { describe, test, before, beforeEach, afterEach } from "node:test"

import { failingReadSuite } from "./basket-read-failing.fixture.mjs"

failingReadSuite("503", { describe, test, before, beforeEach, afterEach })
