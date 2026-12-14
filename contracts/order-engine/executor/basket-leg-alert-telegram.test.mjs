// [goal 168b S-2, audit A123] A Split DCA leg alert's "sent by an earlier process" mark is written only after Telegram
// answered OK. On 8dc89e4e the mark was written when the gate was asked, BEFORE the send, and the send's answer was never
// read: a 429, a 502, a network error or an unconfigured Telegram on the first send, then restarts, and the alert was
// never delivered on that machine (A123: head 0 alerts, origin/main 3). Now:
//   a failed send, or Telegram not configured, writes no mark; the same process tries it again, no more than once every
//     10 minutes, and a later process sends it (no mark);
//   delivered once, the mark holds across restarts as before;
//   every failed Telegram send logs one line naming the alert's kind and its basket or order id.
// The alert here is basket-leg-stopped (a cancelled leg, seen at every cycle); the fake Telegram answers what
// `world.telegram.fault` says (executor-cycle.fixture.mjs).
//
// Run: node --test contracts/order-engine/executor/basket-leg-alert-telegram.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { cycleAt, legWorld, opsAlertsOf, restart } from "./basket-leg-send.fixture.mjs"

// alert.js writes its failed-send line to the process's console (stderr), not to the fixture's per-load console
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

const marksOf = (world) => {
  const dir = join(world.machine.home, ".teraswap-keeper")
  return existsSync(dir) ? readdirSync(dir).filter((f) => /^leg-alert-8453-[0-9a-f]{32}\.json$/.test(f)) : []
}
const failedLines = (world, basketId) => consoleLines.filter((l) => l.includes("[ALERT] Telegram") && l.includes("kind=basket-leg-stopped") && l.includes(`id=${basketId}`))

/** How Telegram fails: an HTTP status, "network" (fetch throws), or "unconfigured" (no bot token in the env). */
const MODES = [429, 502, "network", "unconfigured"]

/** Telegram fails as `mode` while `on()`; the attempts that reached it are counted (an unconfigured send never does). */
function breakTelegram(world, mode, on) {
  const saved = process.env.TELEGRAM_BOT_TOKEN
  const attempts = { n: 0 }
  world.telegram.fault = () => {
    attempts.n++
    return on() && mode !== "unconfigured" ? mode : null
  }
  /** One cycle, with the bot token removed meanwhile for "unconfigured". */
  const cycle = async (w, ...at) => {
    const unset = mode === "unconfigured" && on()
    if (unset) delete process.env.TELEGRAM_BOT_TOKEN
    try {
      await cycleAt(w, ...at)
    } finally {
      if (unset) process.env.TELEGRAM_BOT_TOKEN = saved
    }
  }
  return { attempts, cycle }
}

describe("[168b S-2] a leg alert's mark only after Telegram answered OK", () => {
  for (const mode of MODES) {
    test(`${mode}: no mark, the next process sends it, then restarts say it never again`, async () => {
      const { world, made, t0 } = await legWorld()
      const basketId = made[0].basket.id
      world.db.row(made[0].legs[1].id).status = "cancelled"
      let failing = true
      const tg = breakTelegram(world, mode, () => failing)
      await tg.cycle(world, t0, 0, 100)
      assert.equal(opsAlertsOf(world, "basket-leg-stopped").length, 0, "control: not delivered")
      assert.deepEqual(marksOf(world), [], "no mark written")
      assert.equal(failedLines(world, basketId).length, 1, "one line naming the kind and the basket")
      failing = false
      let w = await restart(world)
      await cycleAt(w, t0, 0, 160)
      assert.equal(opsAlertsOf(w, "basket-leg-stopped").length, 1, "the next process sends it")
      assert.equal(marksOf(w).length, 1, "the mark, once delivered")
      for (let i = 1; i <= 3; i++) {
        w = await restart(w)
        await cycleAt(w, 0 + t0, 0, 160 + 60 * i)
      }
      assert.equal(opsAlertsOf(w, "basket-leg-stopped").length, 1, "never again")
    })

    test(`${mode}: the same process tries again no more than once every 10 minutes, and stops once delivered`, async () => {
      const { world, made, t0 } = await legWorld()
      const basketId = made[0].basket.id
      world.db.row(made[0].legs[1].id).status = "cancelled"
      let failing = true
      const tg = breakTelegram(world, mode, () => failing)
      const tries = () => failedLines(world, basketId).length
      // 25 minutes of 30 s cycles, failing: tried at 0, 10 and 20 minutes only
      for (let s = 0; s < 25 * 60; s += 30) await tg.cycle(world, t0, 0, 100 + s)
      assert.equal(tries(), 3, "tried at 0, 10 and 20 minutes")
      assert.equal(opsAlertsOf(world, "basket-leg-stopped").length, 0)
      assert.deepEqual(marksOf(world), [])
      // Telegram answers again: delivered at the next try (30 minutes), once
      failing = false
      for (let s = 25 * 60; s < 45 * 60; s += 30) await tg.cycle(world, t0, 0, 100 + s)
      assert.equal(opsAlertsOf(world, "basket-leg-stopped").length, 1, "delivered once")
      assert.equal(marksOf(world).length, 1)
      assert.equal(tries(), 3, "no failed line after it")
    })
  }

  test("control: Telegram answering OK at once: one alert, one mark, no failed line (as before)", async () => {
    const { world, made, t0 } = await legWorld()
    world.db.row(made[0].legs[1].id).status = "cancelled"
    for (let s = 0; s < 25 * 60; s += 30) await cycleAt(world, t0, 0, 100 + s)
    assert.equal(opsAlertsOf(world, "basket-leg-stopped").length, 1)
    assert.equal(marksOf(world).length, 1)
    assert.equal(failedLines(world, made[0].basket.id).length, 0)
  })
})
