// basket-tick.fixture.mjs — TEST-ONLY helper (not a test: `node --test` does not pick it up) for goal 158c (audit A118b
// R2-1): the SHIPPED keeper loop, with its real timers faked.
//
// The cycle fixture runs executeCycle alone, 30 s apart. A chain with no active order is not run that way: main()'s
// runTick makes a DB-only probe on most ticks and a full cycle every IDLE_POLL_INTERVAL_MS (idle-backoff.js), and the
// shipped cycle loop (cycle-loop.js) schedules the ticks. Round 2's capability tests never ran that path, which is where
// A118b found R2-1. Here:
//   1. executor.js (or `source`) is loaded by the cycle fixture with main()'s own tick appended at module scope:
//      `const cadence = createIdleCadence()` and `async function runTick() { ... }`, cut from main() in the same source,
//      so the tick calls the same module-scope functions main() calls (the probe, executeCycle, the capability);
//   2. that runTick is run by the shipped createCycleLoop at POLL_INTERVAL_MS, its clock and timers injected: a fake
//      scheduler that moves the keeper's clock to each timer's time and waits for the tick it starts to end.
// Nothing of the keeper's own timing is shortened: 30 s ticks, a full cycle every 300 s while idle, the 60 s refresh and
// the 5 minutes are the shipped ones. A tick takes no time on the fake clock (the database and the chain answer at once).

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { createCycleLoop } from "./cycle-loop.js"
import { POLL_INTERVAL_MS } from "./idle-backoff.js"
import { FAKE_API_URL, loadExecutor } from "./executor-cycle.fixture.mjs"
import { BASKET_EXPORTS } from "./basket-cycle.fixture.mjs"

/** The first occurrence of `from` up to the next `to` after it; fails loudly if either is missing. */
function sliceBetween(src, from, to) {
  const a = src.indexOf(from)
  assert.ok(a >= 0, `anchor not found in executor.js: ${JSON.stringify(from)}`)
  const b = src.indexOf(to, a + from.length)
  assert.ok(b >= 0, `end anchor not found after ${JSON.stringify(from)}: ${JSON.stringify(to)}`)
  return src.slice(a, b + to.length)
}

/** main()'s cadence and runTick, as a module-scope factory of the loaded copy (main()'s locals are its parameters). */
export function mainTickSource(src) {
  const main = sliceBetween(src, "async function main() {", "\n}\n")
  const cadence = "  const cadence = createIdleCadence()\n"
  assert.ok(main.includes(cadence), "main() no longer creates its cadence as `const cadence = createIdleCadence()`: update the fixture")
  const tick = sliceBetween(main, "  async function runTick() {", "\n  }\n")
  return `function __mainTick({ publicClient, walletClient, flashbotsPublicClient, flashbotsWalletClient, monitor, watcher }) {\n${cadence}${tick}  return runTick\n}\n`
}

/** A fresh keeper process (executor.js or `source`) with main()'s tick: loaded.mod.__mainTick. */
export async function loadKeeper({ source = new URL("./executor.js", import.meta.url), env = {}, startAt } = {}) {
  const append = mainTickSource(readFileSync(source, "utf8"))
  return loadExecutor({ source, exports: [...BASKET_EXPORTS, "__mainTick"], env: { TERASWAP_API_URL: FAKE_API_URL, ...env }, startAt, append })
}

/**
 * The shipped loop around main()'s tick, on the world's fake clock. `start()` runs the first tick (as main() does with
 * runFirst) and schedules the next; `until(ms)` runs every timer due up to `ms`, in time order. The world's fetch is
 * installed from `start()` to `stop()`. `ticks`: one entry per tick, { at, full } (full: executeCycle ran in it).
 */
export function keeperLoop(world) {
  const clock = world.clock
  const timers = []
  let seq = 0
  const setTimer = (fn, ms) => {
    const id = ++seq
    timers.push({ id, at: clock.now + Math.max(0, ms), fn })
    return id
  }
  const clearTimer = (id) => {
    const i = timers.findIndex((t) => t.id === id)
    if (i >= 0) timers.splice(i, 1)
  }
  const ticks = []
  const errors = []
  const runTick = world.mod.__mainTick({
    publicClient: world.chain.publicClient,
    walletClient: world.chain.walletClient,
    flashbotsPublicClient: null,
    flashbotsWalletClient: null,
    monitor: null,
    watcher: { setIdle() {} },
  })
  const loop = createCycleLoop({
    runTick: async () => {
      const at = clock.now
      const mark = world.logs.length
      try {
        await runTick()
      } finally {
        ticks.push({ at, full: world.logs.slice(mark).some((l) => l.includes("Starting execution cycle...")) })
      }
    },
    intervalMs: POLL_INTERVAL_MS,
    now: () => clock.now,
    setTimer,
    clearTimer,
    onTickError: (err) => {
      errors.push(err)
    },
  })
  return {
    ticks,
    errors,
    async start() {
      world.install()
      await loop.runFirst()
      loop.start()
    },
    async until(endMs) {
      for (;;) {
        let next = null
        for (const t of timers) if (next === null || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t
        if (next === null || next.at > endMs) break
        timers.splice(timers.indexOf(next), 1)
        if (next.at > clock.now) clock.now = next.at
        await next.fn()
      }
      if (clock.now < endMs) clock.now = endMs
    },
    stop() {
      loop.stop()
      world.uninstall()
    },
  }
}

/** Every database request with the fake clock's time it was made at: { at, method, table, search, body }. */
export function stampRequests(world) {
  const seen = []
  const handle = world.db.handle
  world.db.handle = (url, init = {}) => {
    const table = url.pathname.replace(/^\/rest\/v1\//, "")
    seen.push({ at: world.clock.now, method: (init.method || "GET").toUpperCase(), table, search: url.search, body: init.body ? JSON.parse(init.body) : null })
    return handle(url, init)
  }
  return seen
}
