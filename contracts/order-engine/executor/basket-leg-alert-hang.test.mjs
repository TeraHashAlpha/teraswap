// [goal 168c R2-4, audit A123b] Pending Split DCA leg alerts are sent without holding the cycle: with Telegram hanging
// (no answer until the keeper's 10 s abort), the retry at a cycle's start costs at most ONE send timeout in total,
// whatever the number of pending alerts. On 99c2bea3 they were sent one after another: P pending alerts held the cycle
// P x 10 s (the Auditor's part C: P = 10, 100 s).
//   H   P = 1, 3, 10 baskets, each with a stopped leg (one basket-leg-stopped alert each), Telegram hanging: the first
//       process raises them (pending), a new process sends them at its first cycle, and again 10 minutes later: each of
//       those two cycles takes at least 10 s (the abort) and less than 11 s, and every pending alert was tried;
//   R   Telegram recovers: each delivered exactly once.
// Lengths are the fake-timer milliseconds the cycle needed (basket-cycle.fixture.mjs cycleOnFakeTimers). Only the leg
// alerts hang: another alert (new-split-dca-basket, sent inline later in the cycle, unchanged) is answered.
//
// Run: node --test contracts/order-engine/executor/basket-leg-alert-hang.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { cycleAt, legWorld, opsAlertsOf, restart } from "./basket-leg-send.fixture.mjs"

let consoleLines = []
const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
  consoleLines = []
  for (const level of ["error", "warn"]) mock.method(console, level, (...args) => void consoleLines.splice(consoleLines.length, 0, args.map(String).join(" ")))
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
  mock.restoreAll()
})

const STOPPED = "Ops issue: basket-leg-stopped"
const ONE_TIMEOUT_MS = 10_000

describe("[168c R2-4] pending leg alerts never hold the cycle: a hanging Telegram costs one send timeout in total", () => {
  for (const P of [1, 3, 10]) {
    test(`H+R P = ${P}: the boot cycle and the 10-minute retry each take one timeout (10 s), not P; then delivered once each`, async () => {
      const { world, made, t0 } = await legWorld(P)
      for (const m of made) world.db.row(m.legs[1].id).status = "cancelled"
      const tg = { hanging: true, tries: 0, all: 0 }
      // the leg alerts hang; any other alert (the basket's first-sight announcement, new-split-dca-basket, sent inline
      // later in the cycle as on origin/main) is answered, so the lengths are the pending leg alerts' alone
      world.telegram.fault = (text) => {
        if (!String(text).includes("Ops issue: basket-leg-")) return null
        tg.all++
        if (String(text).includes(STOPPED)) tg.tries++
        return tg.hanging ? "hang" : null
      }
      // the first process raises the P alerts (each send hangs until its abort): all pending
      await cycleAt(world, t0, 0, 100)
      assert.equal(tg.tries, P, "control: P alerts raised, each tried once")
      let w = await restart(world)
      const before = tg.tries
      const allBefore = tg.all
      const boot = await cycleAt(w, t0, 0, 200)
      const bootSends = tg.all - allBefore
      assert.equal(tg.tries - before, P, "the new process tried every pending alert at its first cycle")
      assert.ok(boot.elapsedMs >= ONE_TIMEOUT_MS && boot.elapsedMs < ONE_TIMEOUT_MS + 1_000, `the boot cycle took ${boot.elapsedMs} ms (one timeout: 10 000)`)
      const lengths = []
      for (let s = 230; s <= 200 + 10 * 60 + 30; s += 30) lengths[lengths.length] = (await cycleAt(w, t0, 0, s)).elapsedMs
      assert.equal(tg.tries - before, 2 * P, "tried again 10 minutes later, every one")
      assert.ok(Math.max(...lengths) >= ONE_TIMEOUT_MS && Math.max(...lengths) < ONE_TIMEOUT_MS + 1_000, `the retry cycle took ${Math.max(...lengths)} ms`)
      assert.equal(lengths.filter((ms) => ms >= ONE_TIMEOUT_MS).length, 1, "one cycle held, once")
      console.log(`[168c R2-4] P=${P}: boot cycle ${boot.elapsedMs} ms (${bootSends} pending leg alerts sent, ${P} of them basket-leg-stopped), the 10-minute retry ${Math.max(...lengths)} ms`)
      // Telegram answers again: each delivered exactly once, across a restart
      tg.hanging = false
      w = await restart(w)
      for (let s = 900; s <= 900 + 15 * 60; s += 30) await cycleAt(w, t0, 0, s)
      assert.equal(opsAlertsOf(w, "basket-leg-stopped").length, P, "each delivered once")
      const pending = JSON.parse(readFileSync(join(w.machine.home, ".teraswap-keeper", "pending-leg-alerts-8453.json"), "utf-8"))
      assert.deepEqual(Object.keys(pending), [], "none pending")
    })
  }
})
