// [goal 150b R3.4 / audit A114 S-1] SIGINT / SIGTERM: no new order is started, the running cycle (and the order in
// flight) finishes, then the process exits 0; a second signal exits at once. With the real cycle loop (cycle-loop.js)
// on a hand-driven clock and timers.
//
// Run: node --test contracts/order-engine/executor/shutdown.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { BEFORE_EXIT_LIMIT_MS, createShutdown } from "./shutdown.js"
import { createCycleLoop } from "./cycle-loop.js"

/** A cycle loop whose tick waits for `release()`. Timers are recorded, never fired by themselves. */
function harness() {
  const timers = []
  let releaseTick = null
  const ticks = []
  const loop = createCycleLoop({
    runTick: () =>
      new Promise((resolve) => {
        ticks.push("started")
        releaseTick = () => {
          ticks.push("ended")
          resolve()
        }
      }),
    intervalMs: 30_000,
    now: () => 0,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimer: (t) => {
      if (t) t.cleared = true
    },
  })
  const exits = []
  const logs = []
  const shutdown = createShutdown({ exit: (code) => exits.push(code), log: (m) => logs.push(m) })
  shutdown.attach(loop)
  return { loop, shutdown, exits, logs, ticks, timers, release: () => releaseTick() }
}
const flush = () => new Promise((resolve) => setImmediate(resolve))

describe("the first signal waits for the running cycle, then exits 0", () => {
  test("a cycle is running: requested at once, the loop stopped, exit 0 only after the cycle ended, and no cycle after it", async () => {
    const h = harness()
    const first = h.loop.runFirst()
    await flush()
    assert.deepEqual(h.ticks, ["started"])
    const done = h.shutdown.onSignal("SIGTERM")
    await flush()
    assert.equal(h.shutdown.requested, true, "the execution path takes no new order from now on")
    assert.deepEqual(h.exits, [], "the cycle (and the order in flight) is not cut")
    assert.ok(h.logs[0].includes("SIGTERM: shutting down -- no new order is started; the running cycle finishes"))
    h.release()
    await first
    await done
    assert.deepEqual(h.exits, [0])
    h.loop.start() // what main() does after its first cycle: the loop is stopped, so nothing is scheduled
    assert.equal(h.timers.filter((t) => t.ms === 30_000 && !t.cleared).length, 0)
    assert.equal(h.logs.at(-1), "Shut down cleanly")
  })

  test("no cycle running: exit 0 at once, and the scheduled next cycle is cleared", async () => {
    const h = harness()
    const first = h.loop.runFirst()
    await flush()
    h.release()
    await first
    h.loop.start()
    const next = h.timers.at(-1)
    await h.shutdown.onSignal("SIGINT")
    assert.deepEqual(h.exits, [0])
    assert.equal(next.cleared, true)
  })

  test("before the loop exists (during boot): exit 0 at once", async () => {
    const exits = []
    const s = createShutdown({ exit: (c) => exits.push(c), log: () => {} })
    await s.onSignal("SIGINT")
    assert.deepEqual(exits, [0])
  })
})

describe("a second signal exits at once", () => {
  test("while the first waits for the running cycle: exit 1 now, and the first never exits a second time", async () => {
    const h = harness()
    const first = h.loop.runFirst()
    await flush()
    const waiting = h.shutdown.onSignal("SIGINT")
    await flush()
    await h.shutdown.onSignal("SIGINT")
    assert.deepEqual(h.exits, [1])
    assert.ok(h.logs.at(-1).includes("SIGINT again: exiting now"))
    h.release()
    await first
    await waiting
    assert.deepEqual(h.exits, [1], "one exit only")
  })
})

describe("cycle-loop idle()", () => {
  test("resolves at once with no cycle running, and when the running cycle ends otherwise", async () => {
    const h = harness()
    let resolved = false
    await h.loop.idle()
    const first = h.loop.runFirst()
    await flush()
    h.loop.idle().then(() => (resolved = true))
    await flush()
    assert.equal(resolved, false)
    h.release()
    await first
    await flush()
    assert.equal(resolved, true)
  })
})

describe("executor.js wires it", () => {
  const SRC = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")
  test("both signals go to the shutdown handler; nothing exits at once any more", () => {
    const tail = SRC.slice(SRC.indexOf("\n// Handle graceful shutdown"))
    assert.match(tail, /process\.on\("SIGINT", \(\) => \{\n {2}void shutdown\.onSignal\("SIGINT"\)\n\}\)/)
    assert.match(tail, /process\.on\("SIGTERM", \(\) => \{\n {2}void shutdown\.onSignal\("SIGTERM"\)\n\}\)/)
    assert.equal(/process\.on\("SIG(?:INT|TERM)"[^)]*\)\s*=>\s*\{[^}]*process\.exit/.test(tail), false)
  })
  test("main() attaches the cycle loop, and the execution path checks the flag before it takes an order", () => {
    assert.ok(SRC.includes("shutdown.attach(cycleLoop)"))
    const loop = SRC.slice(SRC.indexOf("  for (const dbOrder of readyBatch) {"))
    assert.ok(loop.startsWith("  for (const dbOrder of readyBatch) {\n    if (executed >= MAX_BATCH) break\n    if (shutdown.requested) break"))
  })
  test("pm2 gives the process 200 s before it kills it (owner, 2026-12-01)", async () => {
    const { createRequire } = await import("node:module")
    const eco = createRequire(import.meta.url)("./ecosystem.config.cjs")
    for (const app of eco.apps) assert.equal(app.kill_timeout, 200_000)
  })
})

// [goal 158b §3 / audit A118 S-2] `beforeExit`: started at the first signal, beside the running cycle's end, never in its
// way; the exit waits for it at most its limit.
describe("beforeExit: the work before the exit (the keeper writes basket_capable=false)", () => {
  function hooked({ hook, limitMs = 2_000 }) {
    const h = harness()
    let limitReached = null
    const waits = []
    const shutdown = createShutdown({
      exit: (code) => h.exits.push(code),
      log: (m) => h.logs.push(m),
      beforeExit: hook,
      beforeExitLimitMs: limitMs,
      wait: (ms) =>
        new Promise((resolve) => {
          waits.push(ms)
          limitReached = resolve
        }),
    })
    shutdown.attach(h.loop)
    return { ...h, shutdown, waits, reachLimit: () => limitReached() }
  }

  test(`the default limit is ${BEFORE_EXIT_LIMIT_MS} ms`, () => {
    assert.equal(BEFORE_EXIT_LIMIT_MS, 2_000)
  })

  test("a cycle running: the hook starts at the signal, the loop is stopped as before, exit 0 after the cycle AND the hook", async () => {
    let started = 0
    let endHook = null
    const h = hooked({
      hook: () => {
        started++
        return new Promise((resolve) => {
          endHook = resolve
        })
      },
    })
    const first = h.loop.runFirst()
    await flush()
    const done = h.shutdown.onSignal("SIGTERM")
    await flush()
    assert.equal(started, 1, "started at the signal, while the cycle runs")
    assert.equal(h.shutdown.requested, true)
    assert.deepEqual(h.waits, [2_000])
    h.release()
    await first
    await flush()
    assert.deepEqual(h.exits, [], "the cycle ended; the exit waits for the hook")
    endHook()
    await done
    assert.deepEqual(h.exits, [0])
    assert.deepEqual(h.ticks, ["started", "ended"])
    h.loop.start() // the loop was stopped as without the hook: nothing is scheduled
    assert.equal(h.timers.filter((t) => t.ms === 30_000 && !t.cleared).length, 0)
  })

  test("a hook that never answers: the exit comes at the limit, nothing else waits", async () => {
    const h = hooked({ hook: () => new Promise(() => {}) })
    const done = h.shutdown.onSignal("SIGINT")
    await flush()
    assert.deepEqual(h.exits, [])
    h.reachLimit()
    await done
    assert.deepEqual(h.exits, [0])
    assert.equal(h.logs.at(-1), "Shut down cleanly")
  })

  test("a hook that throws, or rejects: exit 0 as without it", async () => {
    for (const hook of [() => {
      throw new Error("sync")
    }, () => Promise.reject(new Error("async"))]) {
      const h = hooked({ hook })
      await h.shutdown.onSignal("SIGTERM")
      assert.deepEqual(h.exits, [0])
    }
  })

  test("a second signal while the hook is pending exits 1 at once; the hook runs once", async () => {
    let started = 0
    const h = hooked({
      hook: () => {
        started++
        return new Promise(() => {})
      },
    })
    const first = h.shutdown.onSignal("SIGINT")
    await flush()
    await h.shutdown.onSignal("SIGINT")
    assert.deepEqual(h.exits, [1])
    h.reachLimit()
    await first
    assert.deepEqual(h.exits, [1], "no exit 0 after the exit 1")
    assert.equal(started, 1)
  })

  test("executor.js gives the shutdown the capability's stop() as its hook", () => {
    const SRC = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")
    assert.ok(SRC.includes("const shutdown = createShutdown({ exit: (code) => process.exit(code), log: (msg) => log(msg), beforeExit: () => basketCapability.stop() })"))
  })
})
