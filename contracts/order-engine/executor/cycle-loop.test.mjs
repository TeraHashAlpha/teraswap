// [ADR-028 §4.6 / goal 150 details B.1] One cycle at a time, and the 5-minute watchdog.
//
// The loop is driven with a hand-rolled clock and timer queue (no real time passes): `advance(ms)` moves the
// clock and runs every timer that falls due, in order, letting each one's promise chain settle.
//
// Run: node --test contracts/order-engine/executor/cycle-loop.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { createCycleLoop, CYCLE_WATCHDOG_MS, CYCLE_WATCHDOG_REMINDER_MS, CYCLE_MIN_GAP_MS } from "./cycle-loop.js"

const INTERVAL = 30_000
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function fakeTime() {
  const clock = { t: 0 }
  const timers = [] // { id, at, fn }
  let nextId = 1
  return {
    clock,
    timers,
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.push({ id, at: clock.t + ms, fn })
      return id
    },
    clearTimer: (id) => {
      const i = timers.findIndex((x) => x.id === id)
      if (i >= 0) timers.splice(i, 1)
    },
    /** Move the clock forward by `ms`, firing due timers in time order. */
    async advance(ms) {
      const end = clock.t + ms
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id)
        const next = timers[0]
        if (!next || next.at > end) break
        timers.shift()
        clock.t = next.at
        next.fn()
        await flush()
      }
      clock.t = end
      await flush()
    },
  }
}

/** A loop whose ticks last as long as the test says: each runTick waits for `finish()`. */
function rig({ durations = [], onLongCycle, onTickError, throwOn = new Set() } = {}) {
  const time = fakeTime()
  const starts = []
  const ends = []
  let concurrent = 0
  let maxConcurrent = 0
  const longCalls = []
  const errors = []
  const loop = createCycleLoop({
    intervalMs: INTERVAL,
    now: time.now,
    setTimer: time.setTimer,
    clearTimer: time.clearTimer,
    runTick: () =>
      new Promise((resolve, reject) => {
        const n = starts.length
        starts.push(time.clock.t)
        concurrent++
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        const lasts = durations[n] ?? 1_000
        time.setTimer(() => {
          concurrent--
          ends.push(time.clock.t)
          if (throwOn.has(n)) reject(new Error(`tick ${n} failed`))
          else resolve()
        }, lasts)
      }),
    onLongCycle: async (info) => {
      longCalls.push({ at: time.clock.t, ...info })
      if (onLongCycle) await onLongCycle(info)
    },
    onTickError: async (err) => {
      errors.push(err.message)
      if (onTickError) await onTickError(err)
    },
  })
  return { time, loop, starts, ends, longCalls, errors, maxConcurrent: () => maxConcurrent }
}

describe("createCycleLoop: one cycle at a time", () => {
  test("ticks shorter than the interval keep the 30 s start-to-start cadence", async () => {
    const r = rig({ durations: [5_000, 2_000, 9_000, 1_000] })
    const first = r.loop.runFirst()
    await r.time.advance(5_000)
    await first
    r.loop.start()
    await r.time.advance(95_000)
    assert.deepEqual(r.starts, [0, 30_000, 60_000, 90_000])
    assert.equal(r.maxConcurrent(), 1)
  })

  test("a cycle that outlasts the interval: no second cycle starts until it has ended (overlap)", async () => {
    const r = rig({ durations: [1_000, 70_000, 1_000] })
    const first = r.loop.runFirst()
    await r.time.advance(1_000)
    await first
    r.loop.start()
    // tick 2 starts at 30 s and lasts 70 s: at 60 s and 90 s setInterval would have started two more.
    await r.time.advance(98_999) // t = 99 999, one millisecond before tick 2 ends
    assert.deepEqual(r.starts, [0, 30_000], `a cycle started while another was running: ${r.starts}`)
    assert.equal(r.maxConcurrent(), 1)
    await r.time.advance(1) // tick 2 ends at 100 000
    assert.deepEqual(r.ends, [1_000, 100_000])
    assert.equal(r.starts.length, 2, "the next cycle must wait the minimum gap")
    await r.time.advance(CYCLE_MIN_GAP_MS)
    assert.deepEqual(r.starts, [0, 30_000, 100_000 + CYCLE_MIN_GAP_MS])
    assert.equal(r.maxConcurrent(), 1)
    assert.equal(r.longCalls.length, 0)
  })

  test("300 ticks of random length up to 4 intervals never overlap, and none is skipped", async () => {
    let seed = 0xadc028
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), seed / 0x1_0000_0000)
    const durations = Array.from({ length: 300 }, () => 1 + Math.floor(rnd() * INTERVAL * 4))
    const r = rig({ durations })
    const first = r.loop.runFirst()
    await r.time.advance(durations[0])
    await first
    r.loop.start()
    await r.time.advance(durations.reduce((a, b) => a + b, 0) + 300 * INTERVAL)
    assert.ok(r.starts.length >= 300, `only ${r.starts.length} ticks ran`)
    assert.equal(r.maxConcurrent(), 1)
    for (let i = 1; i < 300; i++) {
      const wanted = Math.max(r.starts[i - 1] + INTERVAL, r.ends[i - 1] + CYCLE_MIN_GAP_MS)
      assert.equal(r.starts[i], wanted, `tick ${i} started at ${r.starts[i]}, expected ${wanted}`)
    }
  })

  test("a tick asked for while one is running does nothing", async () => {
    const r = rig({ durations: [10_000, 10_000] })
    const first = r.loop.runFirst()
    await flush()
    await r.loop.runFirst() // a second caller: returns at once, runs nothing
    assert.equal(r.starts.length, 1)
    await r.time.advance(10_000)
    await first
    assert.deepEqual(r.loop.state(), { running: false, startedAt: 0, ticks: 1, longCycles: 0 })
  })

  test("the first tick's error is rethrown (fatal at boot, as before); a later one is reported and the loop goes on", async () => {
    const r = rig({ durations: [1_000], throwOn: new Set([0]) })
    const first = r.loop.runFirst()
    const seen = first.then(() => null, (e) => e)
    await r.time.advance(1_000)
    assert.equal((await seen)?.message, "tick 0 failed")
    assert.deepEqual(r.errors, [])

    const r2 = rig({ durations: [1_000, 1_000, 1_000], throwOn: new Set([1]) })
    const f2 = r2.loop.runFirst()
    await r2.time.advance(1_000)
    await f2
    r2.loop.start()
    await r2.time.advance(65_000)
    assert.deepEqual(r2.errors, ["tick 1 failed"])
    assert.deepEqual(r2.starts, [0, 30_000, 60_000])
  })

  test("a failing error reporter does not stop the loop", async () => {
    const r = rig({
      durations: [1_000, 1_000, 1_000],
      throwOn: new Set([1]),
      onTickError: async () => {
        throw new Error("reporter down")
      },
    })
    const first = r.loop.runFirst()
    await r.time.advance(1_000)
    await first
    r.loop.start()
    await r.time.advance(65_000)
    assert.deepEqual(r.starts, [0, 30_000, 60_000])
  })

  test("stop() ends the scheduling", async () => {
    const r = rig({ durations: [1_000, 1_000] })
    const first = r.loop.runFirst()
    await r.time.advance(1_000)
    await first
    r.loop.start()
    r.loop.stop()
    await r.time.advance(120_000)
    assert.deepEqual(r.starts, [0])
  })
})

describe("createCycleLoop: the watchdog", () => {
  test("no alert for a cycle that ends before 5 minutes, even one millisecond before", async () => {
    const r = rig({ durations: [CYCLE_WATCHDOG_MS - 1] })
    const first = r.loop.runFirst()
    await r.time.advance(CYCLE_WATCHDOG_MS - 1)
    await first
    await r.time.advance(CYCLE_WATCHDOG_REMINDER_MS * 2)
    assert.deepEqual(r.longCalls, [])
    assert.equal(r.loop.state().longCycles, 0)
  })

  test("a cycle that passes 5 minutes pages once, is NOT ended, and no other cycle starts beside it", async () => {
    const r = rig({ durations: [1_000, 11 * 60_000, 1_000] })
    const first = r.loop.runFirst()
    await r.time.advance(1_000)
    await first
    r.loop.start()
    await r.time.advance(29_000 + CYCLE_WATCHDOG_MS - 1) // one millisecond before the long cycle passes 5 minutes
    assert.deepEqual(r.longCalls, [])
    await r.time.advance(1)
    assert.deepEqual(r.longCalls, [{ at: 30_000 + CYCLE_WATCHDOG_MS, elapsedMs: CYCLE_WATCHDOG_MS, reminder: 0 }])
    assert.equal(r.loop.state().running, true, "the watchdog ended the cycle")
    assert.equal(r.ends.length, 1)
    await r.time.advance(6 * 60_000) // the cycle ends by itself at 30 s + 11 min
    assert.deepEqual(r.ends, [1_000, 30_000 + 11 * 60_000])
    assert.equal(r.longCalls.length, 1, "one alert per long cycle inside the first hour")
    assert.equal(r.maxConcurrent(), 1)
    assert.equal(r.loop.state().longCycles, 1)
    await r.time.advance(CYCLE_MIN_GAP_MS)
    assert.equal(r.starts.length, 3, "the loop goes on after a long cycle")
    await r.time.advance(CYCLE_WATCHDOG_REMINDER_MS * 2)
    assert.equal(r.longCalls.length, 1, "a watchdog timer outlived its cycle")
  })

  test("a cycle that never ends is paged again every hour, counted once", async () => {
    const r = rig({ durations: [10 * 24 * 3_600_000] })
    r.loop.runFirst()
    await r.time.advance(CYCLE_WATCHDOG_MS + 2 * CYCLE_WATCHDOG_REMINDER_MS + 1)
    assert.deepEqual(
      r.longCalls.map((c) => [c.elapsedMs, c.reminder]),
      [
        [CYCLE_WATCHDOG_MS, 0],
        [CYCLE_WATCHDOG_MS + CYCLE_WATCHDOG_REMINDER_MS, 1],
        [CYCLE_WATCHDOG_MS + 2 * CYCLE_WATCHDOG_REMINDER_MS, 2],
      ],
    )
    assert.equal(r.loop.state().longCycles, 1)
    assert.equal(r.loop.state().running, true)
  })

  test("a failing alert changes nothing: the cycle ends normally and the loop goes on", async () => {
    const r = rig({
      durations: [6 * 60_000, 1_000],
      onLongCycle: async () => {
        throw new Error("telegram down")
      },
    })
    const first = r.loop.runFirst()
    await r.time.advance(6 * 60_000)
    await first
    r.loop.start()
    await r.time.advance(CYCLE_MIN_GAP_MS)
    assert.equal(r.starts.length, 2)
    assert.equal(r.longCalls.length, 1)
  })

  test("the limits are the ones the details name", () => {
    assert.equal(CYCLE_WATCHDOG_MS, 300_000)
    assert.equal(CYCLE_WATCHDOG_REMINDER_MS, 3_600_000)
  })
})

describe("executor.js is wired to the loop", () => {
  const SRC = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")
  const code = SRC.split("\n")
    .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*"))
    .join("\n")

  test("no cycle is started with setInterval", () => {
    assert.equal(/\bsetInterval\s*\(/.test(code), false, "executor.js still schedules with setInterval: cycles can overlap")
  })

  test("main() runs the first tick through the loop and then starts it", () => {
    assert.match(code, /createCycleLoop\(\{/)
    assert.match(code, /await cycleLoop\.runFirst\(\)/)
    assert.match(code, /cycleLoop\.start\(\)/)
    assert.ok(code.indexOf("await cycleLoop.runFirst()") < code.indexOf("cycleLoop.start()"))
  })

  test("the watchdog pages ops and counts the long cycle; it has no way to end a cycle", () => {
    const from = code.indexOf("onLongCycle:")
    assert.ok(from > 0, "the loop is created without a watchdog handler")
    const body = code.slice(from, code.indexOf("\n  })", from))
    assert.match(body, /alertOps\(/)
    assert.match(body, /kind: "long-cycle"/)
    assert.match(body, /stats\.longCycles/)
    assert.equal(/process\.exit|abort\(|\.stop\(\)/.test(body), false, "the watchdog must never end a cycle")
  })
})
