// shutdown.js — goal 150b R3.4 / audit A114 S-1: SIGINT and SIGTERM let the order in flight finish.
//
// The keeper used to `process.exit(0)` on SIGINT / SIGTERM at once. The process manager sends SIGINT for every stop,
// restart and memory restart, so a signal that arrived between a transaction's send and the writes that record it
// left the row `executing` with a fill on the chain and no record (A114 S-1). Now:
//   - the FIRST signal: no new order is started (the execution path checks `requested` before it takes each order);
//     the cycle that is running goes on, so the order in flight finishes its send, its receipt and its writes; no
//     other cycle starts; once the running cycle has ended (or at once when none is running) the process exits 0;
//   - a SECOND signal exits at once (1): the operator asked twice.
// The process manager waits `kill_timeout` (ecosystem.config.cjs: 200 s, owner 2026-12-01: viem's 180 s receipt wait
// plus the writes) before it kills the process; a process killed anyway is reconciled from the chain at the next boot
// (boot-reconcile.js).
//
// [goal 158b §3 / audit A118 S-2] `beforeExit` (optional): work that must be done before the process exits (the keeper
// writes basket_capable=false). It starts at the FIRST signal, right after the flag is set, and runs beside the work
// above, never in its way: the loop is stopped and waited for exactly as without it. The exit (0) then waits for it, at most
// `beforeExitLimitMs` after the signal; a hook that throws or never answers changes nothing else. A second signal
// exits at once, as before.
//
// Pure: the exit, the log, the cycle loop, the hook and the wait are injected.

/** The most the exit waits for `beforeExit`, from the signal. */
export const BEFORE_EXIT_LIMIT_MS = 2_000

/**
 * @param {{ exit: (code: number) => void, log: (msg: string) => void, beforeExit?: (() => unknown) | null,
 *   beforeExitLimitMs?: number, wait?: (ms: number) => Promise<void> }} deps
 */
export function createShutdown({ exit, log, beforeExit = null, beforeExitLimitMs = BEFORE_EXIT_LIMIT_MS, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  /** The hook, started now; resolves when it ends or at its limit, whichever comes first. Never rejects. */
  function startBeforeExit() {
    if (typeof beforeExit !== "function") return null
    let run
    try {
      run = Promise.resolve(beforeExit()).catch(() => {})
    } catch {
      run = Promise.resolve()
    }
    return Promise.race([run, wait(beforeExitLimitMs)])
  }
  let requested = false
  let loop = null
  let exiting = false
  return {
    /** True once a signal arrived: the execution path takes no new order. */
    get requested() {
      return requested
    },
    /** The cycle loop to stop and wait for (main() attaches it once it exists). */
    attach(cycleLoop) {
      loop = cycleLoop
    },
    /** Only the flag (tests; and the first step of onSignal). */
    request() {
      requested = true
    },
    /** The handler of SIGINT / SIGTERM. Never throws. */
    async onSignal(signal) {
      if (requested) {
        if (exiting) return
        exiting = true
        log(`${signal} again: exiting now, without waiting for the running cycle`)
        exit(1)
        return
      }
      requested = true
      const last = startBeforeExit()
      try {
        if (loop) {
          const running = loop.state().running
          log(
            `${signal}: shutting down -- no new order is started${running ? "; the running cycle finishes (the order in flight completes its send and its writes)" : ""}, then the process exits. Send it again to exit at once.`,
          )
          loop.stop()
          await loop.idle()
        } else {
          log(`${signal}: shutting down -- no cycle has started; exiting`)
        }
      } catch {
        /* exit anyway */
      }
      if (last) await last
      if (exiting) return
      exiting = true
      log("Shut down cleanly")
      exit(0)
    },
  }
}
