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
 * [goal 158 details D.2] While the Split DCA basket tables are there (`baskets` not null), four more numbers end it:
 *   baskets=N decided=N picks=N blocked=N
 *     baskets                active baskets read this cycle
 *     decided                journal rows this keeper stored this cycle (one per basket and tick, at most)
 *     picks                  leg picks offered to the scan this cycle
 *     blocked                baskets refused this cycle (fail closed: nothing of them executes)
 *     basket_deadline=1      [goal 158c §2] the basket step reached its deadline (only then)
 * With the tables missing the line is exactly the one above.
 */
export function formatScanLine(s, baskets = null) {
  const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : 0)
  // [goal 158b §2, A118 S-3] `baskets=N?`: the last good count, this cycle had no good basket read of its own (`fresh`
  // false); `held`: rows kept out of the scan as legs; `basket_read_errors`: failed basket or journal reads this cycle.
  // [goal 162 C] `stopped`: legs of the active baskets with chunks left whose order is cancelled, expired or failed (0 in a
  // cycle that did not read the leg rows).
  // [goal 167 A.6] `chain_ahead`: legs found, just before their send, with the executor counting more fills than the
  // database (nothing sent; the missing fills recorded from the chain).
  // [goal 167 B] `unfunded`: legs whose owner was short of balance or allowance at the send's gas estimate this cycle
  // (not failed, not counted, the chunk stays due).
  const tail =
    baskets === null || baskets === undefined
      ? ""
      : ` baskets=${n(baskets.baskets)}${baskets.fresh === false ? "?" : ""} decided=${n(baskets.decided)} picks=${n(baskets.picks)} blocked=${n(baskets.blocked)}` +
        ` held=${n(baskets.held)} stopped=${n(baskets.stopped)} chain_ahead=${n(baskets.chainAhead)} unfunded=${n(baskets.unfunded)} basket_read_errors=${n(baskets.basketReadErrors)}` +
        // [goal 158c §2, A118b R2-3] the basket step reached its deadline this cycle (absent otherwise)
        (baskets.deadline === 1 ? " basket_deadline=1" : "")
  return (
    `scan trusted=${n(s.trusted)} asked=${n(s.trustedAsked)} untrusted=${n(s.untrusted)} asked=${n(s.untrustedAsked)} ` +
    `pool=${n(s.pool)}/${n(s.poolMax)} ready=${n(s.ready)} executed=${n(s.executed)} ` +
    `failed_unexecutable=${n(s.failedUnexecutable)} read_errors=${n(s.readErrors)}${tail}`
  )
}
