// [goal 168d R3-2, audit A123c] A Split DCA leg alert whose send TIMED OUT (no answer in 10 s) is tried again 10, 20 and
// 40 minutes later, then every hour; a refusal (a 4xx), a 429 or another failure keeps the 10-minute retry. A Telegram
// that delivers but answers late looks exactly like a timeout: on f12409b8 it got the alert every 10 minutes, 7 in the
// first hour (origin/main: 3) and about 130 in a day.
//   L1  Telegram delivers every leg alert but answers each after the keeper's 10 s limit, for 24 hours of 60 s cycles:
//       the gaps between tries are the ladder (10, 20, 40, then 60 minutes) plus less than 2 minutes (the 10 s limit and
//       the cycle step); 3 sends in the first hour, 26 in the first 24 hours (25 duplicates);
//   L2  a 429, a 403 and a 502: the 10-minute retry kept, for 2 hours (the control: unchanged);
//   L3  two timeouts, then a refusal: the ladder ends (the next gap is the 10-minute retry), a timeout starts it again;
//   L4  the ladder lives in the process: a restart in it sends the alert at the new process's first cycle (goal 168c
//       R2-3, unchanged) and starts the ladder again (10 minutes); delivered: never sent again, across a restart;
//   L5  a keeper restarted every hour for 6 hours, Telegram late: 3 sends an hour (minutes 0, 10, 30 of each process;
//       f12409b8: 6), the worst a day being 72 (f12409b8: 144).
// The alert is basket-leg-stopped (one leg of the basket cancelled), as in basket-leg-alert-hang.test.mjs. Only the
// leg alerts get the fault; any other alert is answered.
//
// Run: node --test contracts/order-engine/executor/basket-leg-alert-backoff.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { cycleAt, legWorld, opsAlertsOf, restart } from "./basket-leg-send.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
  for (const level of ["error", "warn"]) mock.method(console, level, () => {})
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
  mock.restoreAll()
})

const MIN = 60
const STOPPED = "Ops issue: basket-leg-stopped"

/** A basket with a stopped leg; `fault()` decides each leg alert's answer; every try's time (s from t0) is listed. */
async function stoppedLeg() {
  const { world, made, t0 } = await legWorld(1)
  world.db.row(made[0].legs[1].id).status = "cancelled"
  const s = { world, t0, tries: [], answer: () => "late", at: 0 }
  world.telegram.fault = (text) => {
    if (!String(text).includes("Ops issue: basket-leg-")) return null
    if (String(text).includes(STOPPED)) s.tries[s.tries.length] = s.at
    return s.answer(s.tries.length)
  }
  return s
}

/** Cycles every `step` seconds from `from` to `to` (s from t0, the same tick: the basket's next buy is a day later). */
async function cycles(s, from, to, step = 60) {
  for (let at = from; at <= to; at += step) {
    s.at = at
    await cycleAt(s.world, s.t0, Math.floor(at / 86_400), at % 86_400)
  }
}

const gapsMin = (tries) => tries.slice(1).map((t, i) => (t - tries[i]) / MIN)
const pendingOf = (world) => JSON.parse(readFileSync(join(world.machine.home, ".teraswap-keeper", "pending-leg-alerts-8453.json"), "utf-8"))

describe("[168d R3-2] a timed-out leg alert backs off: 10, 20, 40 minutes, then hourly; a refusal or a 429 keeps 10 minutes", () => {
  test("L1: Telegram delivers late for 24 hours: the ladder; 3 sends in the first hour, 26 in the first day", async () => {
    const s = await stoppedLeg()
    await cycles(s, 100, 100 + 24 * 3_600 + 30 * MIN)
    const first = s.tries[0]
    const inFirst = (h) => s.tries.filter((t) => t - first < h * 3_600).length
    const gaps = gapsMin(s.tries.filter((t) => t - first < 24 * 3_600))
    const ladder = [10, 20, 40]
    for (const [i, g] of gaps.entries()) {
      const want = ladder[i] ?? 60
      assert.ok(g >= want && g < want + 2, `gap ${i + 1}: ${g} minutes (the ladder: ${want}, plus less than 2)`)
    }
    assert.equal(inFirst(1), 3, `sends in the first hour (origin/main: 3; f12409b8: 7): ${inFirst(1)}`)
    assert.equal(inFirst(24), 26, `sends in the first 24 hours: ${inFirst(24)}`)
    assert.equal(opsAlertsOf(s.world, "basket-leg-stopped").length, s.tries.length, "control: Telegram delivered every one")
    assert.equal(Object.values(pendingOf(s.world)).length, 1, "still pending: no answer ever came")
    console.log(`# [168d R3-2 L1] tries at minutes ${s.tries.map((t) => Math.round((t - first) / MIN)).join(" ")}; first hour ${inFirst(1)}, first day ${inFirst(24)}`)
  })

  for (const status of [429, 403, 502]) {
    test(`L2: Telegram answers ${status}: the 10-minute retry, for 2 hours`, async () => {
      const s = await stoppedLeg()
      s.answer = () => status
      await cycles(s, 100, 100 + 2 * 3_600)
      const gaps = gapsMin(s.tries)
      assert.ok(gaps.length >= 11, `control: ${s.tries.length} tries`)
      for (const g of gaps) assert.ok(g >= 10 && g < 11, `a gap of ${g} minutes (the 10-minute retry)`)
    })
  }

  test("L3: two timeouts, then a refusal: the ladder ends (10 minutes); a timeout starts it again", async () => {
    const s = await stoppedLeg()
    s.answer = (n) => (n === 3 ? 403 : "late") // tries 1, 2: late; 3: refused; 4 on: late
    await cycles(s, 100, 100 + 3 * 3_600)
    const gaps = gapsMin(s.tries).slice(0, 5)
    const want = [10, 20, 10, 10, 20] // after try 1 (timeout #1), 2 (#2), 3 (refused: reset), 4 (timeout #1), 5 (#2)
    for (const [i, g] of gaps.entries()) assert.ok(g >= want[i] && g < want[i] + 2, `gap ${i + 1}: ${g} minutes (want ${want[i]}, plus less than 2)`)
  })

  test("L4: a restart in the ladder: sent at the new process's first cycle, the ladder starts again; delivered: never again", async () => {
    const s = await stoppedLeg()
    await cycles(s, 100, 100 + 15 * MIN) // tries at 0 and 10 minutes: the next would be due 20 minutes after the second
    assert.equal(s.tries.length, 2, "control: two timed-out tries before the restart")
    s.world = await restart(s.world)
    await cycles(s, 100 + 16 * MIN, 100 + 60 * MIN)
    assert.equal(s.tries[2], 100 + 16 * MIN, "sent at the new process's first cycle (goal 168c R2-3)")
    const gaps = gapsMin(s.tries.slice(2))
    assert.ok(gaps[0] >= 10 && gaps[0] < 12, `the ladder again from its start: ${gaps[0]} minutes`)
    assert.ok(gaps[1] >= 20 && gaps[1] < 22, `then: ${gaps[1]} minutes`)
    s.answer = () => null // Telegram answers: delivered
    await cycles(s, 100 + 61 * MIN, 100 + 4 * 3_600)
    const delivered = s.tries.length
    s.world = await restart(s.world)
    await cycles(s, 100 + 4 * 3_600 + MIN, 100 + 6 * 3_600)
    assert.equal(s.tries.length, delivered, "delivered: never sent again, across a restart")
    assert.deepEqual(Object.keys(pendingOf(s.world)), [], "none pending")
  })

  test("L5: a keeper restarted every hour for 6 hours, Telegram late: 3 sends an hour", async () => {
    const s = await stoppedLeg()
    const perHour = []
    for (let h = 0; h < 6; h++) {
      if (h > 0) s.world = await restart(s.world)
      const before = s.tries.length
      await cycles(s, 100 + h * 3_600, 100 + (h + 1) * 3_600 - MIN)
      perHour[perHour.length] = s.tries.length - before
    }
    assert.deepEqual(perHour, [3, 3, 3, 3, 3, 3], `sends in each process's hour: ${perHour.join(" ")} (f12409b8: 6 each)`)
  })
})
