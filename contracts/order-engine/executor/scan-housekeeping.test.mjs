// [goal 150 details B.8, B.9] Two complete reads before in-memory state is dropped; one alert of a kind per
// hour; the exact shape of the cycle line.
//
// Run: node --test contracts/order-engine/executor/scan-housekeeping.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { SCAN_ALERT_COOLDOWN_MS, createAbsenceTracker, createAlertGate, emptyScanStats, formatScanLine } from "./scan-housekeeping.js"

/** Apply the tracker to a Map the way executor.js does; returns the ids dropped. */
function sweep(tracker, held, present) {
  const keep = tracker.keep(held.keys(), present)
  const dropped = []
  for (const id of [...held.keys()]) {
    if (!keep.has(id)) {
      held.delete(id)
      dropped.push(id)
    }
  }
  return dropped
}

describe("createAbsenceTracker: dropped only after TWO complete reads without the order", () => {
  test("present: kept. Absent once: kept. Absent twice in a row: dropped", () => {
    const tracker = createAbsenceTracker()
    const held = new Map([["a", 1], ["b", 1], ["c", 1]])
    assert.deepEqual(sweep(tracker, held, ["a", "b", "c"]), [])
    assert.deepEqual(sweep(tracker, held, ["a", "c"]), [], "one absence dropped the state")
    assert.deepEqual([...tracker.absentOnce()], ["b"])
    assert.deepEqual(sweep(tracker, held, ["a", "c"]), ["b"])
    assert.deepEqual([...held.keys()], ["a", "c"])
  })

  test("an order that comes back after one absence starts again from zero", () => {
    const tracker = createAbsenceTracker()
    const held = new Map([["a", 1]])
    sweep(tracker, held, []) // absent once
    sweep(tracker, held, ["a"]) // back
    assert.deepEqual([...tracker.absentOnce()], [])
    assert.deepEqual(sweep(tracker, held, []), [], "the earlier absence was counted although the order came back")
    assert.deepEqual(sweep(tracker, held, []), ["a"])
  })

  test("an incomplete read is not passed in, so it neither counts an absence nor clears one", () => {
    const tracker = createAbsenceTracker()
    const held = new Map([["a", 1]])
    sweep(tracker, held, []) // complete read without a
    // ... an incomplete read happens here: executor.js does not call keep() at all ...
    assert.deepEqual([...tracker.absentOnce()], ["a"])
    assert.deepEqual(sweep(tracker, held, []), ["a"], "the next COMPLETE read without it is the second")
  })

  test("the A88 S-3 shape: an active order locked (`executing`) during one read keeps its streak", () => {
    const tracker = createAbsenceTracker()
    const streaks = new Map(Array.from({ length: 10 }, (_, i) => [`order-${i}`, { streak: 3 }]))
    const all = [...streaks.keys()]
    for (let cycle = 0; cycle < 50; cycle++) {
      const locked = `order-${cycle % 10}` // each cycle one of them is `executing` while the read runs
      sweep(tracker, streaks, all.filter((id) => id !== locked))
    }
    assert.equal(streaks.size, 10, "a streak of an order that was still active was deleted")
  })

  test("state held for an id that is not tracked any more is forgotten (bounded)", () => {
    const tracker = createAbsenceTracker()
    const held = new Map([["a", 1], ["b", 1]])
    sweep(tracker, held, [])
    held.delete("a") // the owner of the map removed it itself (a fill)
    sweep(tracker, held, ["b"])
    assert.deepEqual([...tracker.absentOnce()], [])
  })

  test("accepts a Set, an array or any iterable for both arguments", () => {
    const tracker = createAbsenceTracker()
    assert.deepEqual([...tracker.keep(new Set(["a", "b"]), new Set(["a"]))].sort(), ["a", "b"])
    assert.deepEqual([...tracker.keep(["a", "b"].values(), ["a"].values())], ["a"])
  })
})

describe("createAlertGate: one alert of a kind per hour", () => {
  test("the first passes, the next ones inside the hour do not, the first after it does; kinds are separate", () => {
    const clock = { t: 0 }
    const gate = createAlertGate({ now: () => clock.t })
    assert.equal(gate.allow("untrusted-pool"), true)
    assert.equal(gate.allow("untrusted-pool"), false)
    assert.equal(gate.allow("scan-read-failed"), true)
    clock.t = SCAN_ALERT_COOLDOWN_MS - 1
    assert.equal(gate.allow("untrusted-pool"), false)
    clock.t = SCAN_ALERT_COOLDOWN_MS
    assert.equal(gate.allow("untrusted-pool"), true)
    assert.equal(gate.allow("untrusted-pool"), false)
    assert.equal(SCAN_ALERT_COOLDOWN_MS, 3_600_000)
  })
})

describe("the cycle line", () => {
  test("exactly the shape the details give", () => {
    const line = formatScanLine({ trusted: 1234, trustedAsked: 1230, untrusted: 398, untrustedAsked: 25, pool: 400, poolMax: 400, ready: 7, executed: 5, failedUnexecutable: 2, readErrors: 3 })
    assert.equal(line, "scan trusted=1234 asked=1230 untrusted=398 asked=25 pool=400/400 ready=7 executed=5 failed_unexecutable=2 read_errors=3")
    assert.match(line, /^scan trusted=\d+ asked=\d+ untrusted=\d+ asked=\d+ pool=\d+\/400 ready=\d+ executed=\d+ failed_unexecutable=\d+ read_errors=\d+$/)
  })

  test("a cycle that counted nothing", () => {
    assert.equal(formatScanLine(emptyScanStats(400)), "scan trusted=0 asked=0 untrusted=0 asked=0 pool=0/400 ready=0 executed=0 failed_unexecutable=0 read_errors=0")
  })

  test("only non-negative whole numbers can appear, whatever is passed in", () => {
    const line = formatScanLine({ trusted: "12abc", trustedAsked: -4, untrusted: 3.9, untrustedAsked: null, pool: "https://rpc/v2/key", poolMax: 400, ready: undefined, executed: NaN, failedUnexecutable: Infinity, readErrors: "7" })
    assert.equal(line, "scan trusted=0 asked=0 untrusted=3 asked=0 pool=0/400 ready=0 executed=0 failed_unexecutable=0 read_errors=7")
  })
})
