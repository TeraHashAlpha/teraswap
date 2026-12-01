// cycle-loop.js — ADR-028 §4.6 / goal 150 details B.1: ONE cycle at a time, and a watchdog that only speaks.
//
// The keeper used to start a cycle every POLL_INTERVAL_MS with setInterval, which does not wait: a cycle
// that outlasted the interval (a slow receipt, a slow provider) ran beside the next one. Two overlapping
// cycles deleted ADR-026 infra-miss streaks of orders that were still active (audit A88 S-3).
//
// Here the next tick is scheduled only when the previous one has ended. The cadence stays start-to-start:
// a tick that took 5 s is followed by the next one 25 s later; a tick that overran is followed after
// `minGapMs`. Nothing in this file ever ends a tick: the watchdog calls `onLongCycle` when a tick passes
// `watchdogMs` (and again every `reminderMs` while it still runs) and the tick goes on, because it may be
// waiting for a transaction it has already sent.
//
// Pure of I/O: the clock and the timers are injected (cycle-loop.test.mjs drives them by hand).

/** A cycle longer than this pages ops (details B.1: 5 minutes). */
export const CYCLE_WATCHDOG_MS = 5 * 60_000
/** While the same cycle is still running, ops is reminded this often after the first alert. */
export const CYCLE_WATCHDOG_REMINDER_MS = 60 * 60_000
/** The shortest pause between the end of one tick and the start of the next. */
export const CYCLE_MIN_GAP_MS = 1_000

/**
 * @param {{
 *   runTick: () => Promise<unknown>,
 *   intervalMs: number,
 *   watchdogMs?: number,
 *   reminderMs?: number,
 *   minGapMs?: number,
 *   onTickError?: (err: unknown) => Promise<void>|void,
 *   onLongCycle?: (info: { elapsedMs: number, reminder: number }) => Promise<void>|void,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: unknown) => void,
 * }} deps
 */
export function createCycleLoop({
  runTick,
  intervalMs,
  watchdogMs = CYCLE_WATCHDOG_MS,
  reminderMs = CYCLE_WATCHDOG_REMINDER_MS,
  minGapMs = CYCLE_MIN_GAP_MS,
  onTickError = () => {},
  onLongCycle = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let running = false
  let stopped = false
  let nextTimer = null
  let startedAt = null
  let ticks = 0
  let longCycles = 0
  /** [goal 150b R3.4] Resolved when the running tick ends (shutdown waits for it). */
  let idleWaiters = []

  /** One tick, under the watchdog. Returns false (and runs nothing) if a tick is already running. */
  async function tick({ rethrow = false } = {}) {
    if (running) return false
    running = true
    startedAt = now()
    const mine = ++ticks
    let dog = null
    let fired = 0
    const arm = (ms) => {
      dog = setTimer(async () => {
        fired++
        if (fired === 1) longCycles++
        try {
          await onLongCycle({ elapsedMs: now() - startedAt, reminder: fired - 1 })
        } catch {
          /* the watchdog only speaks; a failed alert changes nothing */
        }
        if (running && ticks === mine) arm(reminderMs)
      }, ms)
    }
    arm(watchdogMs)
    try {
      await runTick()
    } catch (err) {
      if (rethrow) throw err
      try {
        await onTickError(err)
      } catch {
        /* reporting a tick error never stops the loop */
      }
    } finally {
      clearTimer(dog)
      running = false
      const waiters = idleWaiters
      idleWaiters = []
      for (const resolve of waiters) resolve()
    }
    return true
  }

  function schedule() {
    if (stopped) return
    const elapsed = startedAt === null ? intervalMs : now() - startedAt
    const delay = Math.max(minGapMs, intervalMs - elapsed)
    nextTimer = setTimer(async () => {
      await tick()
      schedule()
    }, delay)
  }

  return {
    /** The first tick, awaited by main(): a throw is rethrown (fatal at boot, as it always was). */
    async runFirst() {
      await tick({ rethrow: true })
    },
    /** From now on: one tick after another, each scheduled when the previous has ended. */
    start() {
      schedule()
    },
    stop() {
      stopped = true
      clearTimer(nextTimer)
    },
    /** [goal 150b R3.4] Resolves when no tick is running: at once when none is, else when the running one ends. */
    idle() {
      if (!running) return Promise.resolve()
      return new Promise((resolve) => idleWaiters.push(resolve))
    },
    /** For /health. */
    state() {
      return { running, startedAt, ticks, longCycles }
    },
  }
}
