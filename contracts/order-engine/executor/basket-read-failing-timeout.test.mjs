// [goal 158b, audit A118 S-1 / S-3] The auditor's failure path through the shipped cycle: a restarted keeper whose every
// basket read never answers (ended by the keeper's time limit), 40 cycles, with 0 and with 100 baskets, against origin/main's
// executor.js on the same ordinary rows. The suite is basket-read-failing.fixture.mjs failingReadSuite.
//
// Run: node --test contracts/order-engine/executor/basket-read-failing-timeout.test.mjs

import { describe, test, before, beforeEach, afterEach } from "node:test"

import { failingReadSuite } from "./basket-read-failing.fixture.mjs"

failingReadSuite("timeout", { describe, test, before, beforeEach, afterEach })
