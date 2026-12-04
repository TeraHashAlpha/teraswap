// scan-housekeeping.js — goal 150 details B.8, B.9: when in-memory state about an order may be dropped, how
// often an ops alert may repeat, and the one line a cycle logs. Pure of I/O.

/**
 * [details B.8] State the keeper holds in memory about an order (its ADR-026 infra-miss streak, its strikes,
 * its cached call) is dropped only when the order was absent from TWO COMPLETE reads of the active orders in
 * a row. One absence proves nothing: a row is briefly `executing` (locked) between two reads, and overlapping
 * or partial reads once deleted streaks of orders that were still active (audit A88 S-3). An incomplete read
 * is not a read: it changes nothing here.
 */
export function createAbsenceTracker() {
  /** ids that were absent from the last complete read. */
  const absentOnce = new Set()
  return {
    /**
     * Call ONLY with the ids of a complete read.
     * @param {Iterable<string>} held     ids the keeper holds state for
     * @param {Iterable<string>} present  ids of the complete read just made
     * @returns {Set<string>} the held ids to KEEP: every one that is present, or absent for the first time
     */
    keep(held, present) {
      const here = present instanceof Set ? present : new Set(present)
      const keep = new Set()
      const stillAbsent = new Set()
      for (const id of held) {
        if (here.has(id)) keep.add(id)
        else if (!absentOnce.has(id)) {
          keep.add(id) // first absence: kept, remembered
          stillAbsent.add(id)
        }
        // absent from the previous complete read too: not kept
      }
      absentOnce.clear()
      for (const id of stillAbsent) absentOnce.add(id)
      return keep
    },
    /** For tests. */
    absentOnce() {
      return new Set(absentOnce)
    },
  }
}

/** An ops alert of one kind goes out at most this often while its condition lasts (details B.9). */
export const SCAN_ALERT_COOLDOWN_MS = 60 * 60_000

/**
 * [goal 150b R3.3 / audit A114 S-1] Ops is alerted when the process's resident memory passes this: 200 MB, below the
 * 256 MB at which pm2 restarts the keeper (ecosystem.config.cjs `max_memory_restart`, unchanged).
 */
export const RSS_ALERT_ABOVE_BYTES = 200 * 1_048_576

/** `allow(kind)` is true at most once per `cooldownMs` for each kind. */
export function createAlertGate({ cooldownMs = SCAN_ALERT_COOLDOWN_MS, now = Date.now } = {}) {
  const lastSent = new Map()
  return {
    allow(kind) {
      const t = now()
      const last = lastSent.get(kind)
      if (last !== undefined && t - last < cooldownMs) return false
      lastSent.set(kind, t)
      return true
    },
  }
}

/** A cycle's numbers before anything was counted. */
export function emptyScanStats(poolMax) {
  return { trusted: 0, trustedAsked: 0, untrusted: 0, untrustedAsked: 0, pool: 0, poolMax, ready: 0, executed: 0, failedUnexecutable: 0, readErrors: 0 }
}

/**
 * [details B.9] The one line a cycle logs, in exactly this shape:
 *   scan trusted=N asked=N untrusted=N asked=N pool=N/400 ready=N executed=N failed_unexecutable=N read_errors=N
 *     trusted / asked        trusted rows read, and how many of them were asked canExecute this cycle
 *     untrusted / asked      untrusted rows that can be asked, and how many were asked alone this cycle (25 at most)
 *     pool                   active untrusted rows of the chain, against the ceiling enforced at creation
 *     ready                  rows on the ready list after this cycle
 *     executed               fills this cycle
 *     failed_unexecutable    rows marked failed / unexecutable_token this cycle
 *     read_errors            reads that failed this cycle (a page of orders, the registry, a batch, a single call)
 * Numbers only: nothing an order or a provider said is in it.
 */
export function formatScanLine(s) {
  const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : 0)
  return (
    `scan trusted=${n(s.trusted)} asked=${n(s.trustedAsked)} untrusted=${n(s.untrusted)} asked=${n(s.untrustedAsked)} ` +
    `pool=${n(s.pool)}/${n(s.poolMax)} ready=${n(s.ready)} executed=${n(s.executed)} ` +
    `failed_unexecutable=${n(s.failedUnexecutable)} read_errors=${n(s.readErrors)}`
  )
}
