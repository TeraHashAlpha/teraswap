// [goal 199 R1] Whose requests were the /api/swap lines of 2026-12-22, 22:14 to 22:22 UTC (Base, Velora, HttpError 400)?
//
// Runs the keeper's real retry functions on its real 30 s poll, with /api/swap answering what it answers for a Velora build
// that fails (502, no code: src/hooks/useSwap.build-failure-on-base.test.ts step 1), from the first poll after the DCA order
// was stored at 22:13:23. Reads nothing from production: the log times are the constants below.
// Run: node --test contracts/order-engine/executor/velora-build-failure-cadence.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"

import { POLL_INTERVAL_MS } from "./idle-backoff.js"
import { classifySwapApiMiss, isInBackoffWindow, recordInfraMiss } from "./retry-policy.js"
import { sourceForRouter } from "./swap-route.js"

const at = (clock) => Date.parse(`2026-12-22T${clock}.000Z`)
const clock = (ms) => new Date(ms).toISOString().slice(11, 19)
const LOGGED = ["22:14:26", "22:15:56", "22:18:26", "22:22:56"]
const STORED = at("22:13:23")
const FIRST_POLL = at("22:13:26") // the first point of the logged times' 30 s grid after the order was stored

/** Every poll at which the keeper asks /api/swap, when each answer is the same failure, `buildMs` after the poll started. */
function attempts({ until, buildMs = 1_500, poll = POLL_INTERVAL_MS }) {
  const { cause, reason } = classifySwapApiMiss({ status: 502 })
  assert.equal(cause, "infra") // not counted against the order: tried again, spaced by the infra backoff
  const misses = new Map()
  let out = []
  for (let now = FIRST_POLL; now <= until; now += poll) {
    const s = misses.get("dca")
    if (s && isInBackoffWindow({ count: s.streak, lastAttempt: s.lastAttempt, nowMs: now })) continue
    out = [...out, clock(now)]
    recordInfraMiss(misses, "dca", { reason, nowMs: now + buildMs })
  }
  return out
}

test("a Base DCA order is signed for Velora's router, and the keeper asks /api/swap for that source only", () => {
  assert.equal(sourceForRouter("0x6a000f20005980200259b80c5102003040001068"), "velora")
})

test("the four logged times are the keeper's own retries of an order stored at 22:13:23", () => {
  assert.deepEqual(LOGGED.map((t) => (at(t) - at(LOGGED[0])) % POLL_INTERVAL_MS), [0, 0, 0, 0], "all four sit on one 30 s grid")
  assert.ok(FIRST_POLL > STORED && FIRST_POLL - STORED < POLL_INTERVAL_MS)
  // 22:13:26 fails while the breaker is CLOSED, which logs nothing; the next four are the logged ones.
  assert.deepEqual(attempts({ until: at("22:25:00") }), ["22:13:26", ...LOGGED])
})

test("control: another poll interval does not give the logged times", () => {
  assert.notDeepEqual(attempts({ until: at("22:25:00"), poll: 20_000 }), ["22:13:26", ...LOGGED])
})

test("what production should show next if this is right: one more request at 22:31:26", () => {
  assert.equal(attempts({ until: at("22:35:00") }).at(-1), "22:31:26")
})
