// order-status.js — goal 184: the keeper moves an `orders` row only out of the status it put the row in itself.
//
// [goal 184 C1] The lock (executor.js lockOrder) asks the database how many rows its PATCH changed: it sends
// `Prefer: count=exact`, and PostgREST answers in the Content-Range header, `0-0/1` for one row and `*/0` for none
// (without the count, `0-0/*` and `*/*`). rowsChanged reads that header; the lock goes on only for exactly one row.
// Pure functions only: no request is made here.

/** A Content-Range as it may be shown in a log line (a range is digits, `*`, `-` and `/`); anything else is not shown. */
export function shownRange(contentRange) {
  if (contentRange === null || contentRange === undefined) return "no content-range"
  const text = String(contentRange)
  return /^[0-9*/-]{1,40}$/.test(text) ? `content-range ${text}` : "an unreadable content-range"
}

/**
 * [goal 184 C1] How many rows a PATCH changed, from its Content-Range. The range part (`*` none, `0-N` N+1 rows from the
 * first) and, when PostgREST counted (`count=exact`), the total must say the same number. null when the header is
 * missing, has another shape, does not start at row 0, or its two parts disagree: the answer cannot be read.
 * @param {string|null|undefined} contentRange
 * @returns {number|null}
 */
export function rowsChanged(contentRange) {
  if (typeof contentRange !== "string") return null
  const m = /^(?:\*|(\d{1,9})-(\d{1,9}))\/(\*|\d{1,9})$/.exec(contentRange.trim())
  if (!m) return null
  let ranged = 0
  if (m[1] !== undefined) {
    const first = Number(m[1])
    const last = Number(m[2])
    if (first !== 0 || last < first) return null
    ranged = last - first + 1
  }
  if (m[3] === "*") return ranged
  return Number(m[3]) === ranged ? ranged : null
}

/**
 * [goal 184 C1] The lock's answer: `{ locked: true }` only when the database changed exactly one row; otherwise
 * `{ locked: false, why }`, the reason for the cycle's log line (an HTTP status, no row, or an answer that cannot be read).
 * A request that throws is not answered here: it throws to the caller, as it did before this change.
 * @param {{ ok: boolean, status: number, headers: { get: (name: string) => string|null } }} res
 * @returns {{ locked: boolean, why: string|null }}
 */
export function lockAnswer(res) {
  if (!res || res.ok !== true) return { locked: false, why: `the lock was refused (HTTP ${res ? res.status : "?"})` }
  const range = res.headers.get("content-range")
  const rows = rowsChanged(range)
  if (rows === 1) return { locked: true, why: null }
  if (rows === 0) return { locked: false, why: "no row was locked: it is no longer active (another process holds it, or its status changed)" }
  if (rows === null) return { locked: false, why: `the lock's answer cannot be read (${shownRange(range)})` }
  return { locked: false, why: `the lock changed ${rows} rows, not one` }
}

/**
 * [goal 184 C2] The status each of the keeper's own updateOrderStatus moves comes from. An unlock (to `active`) undoes the
 * keeper's own lock (`executing`); the path's expiry check before the lock (to `expired`) moves a row the keeper read
 * `active`. No other status is ever written through updateOrderStatus.
 */
export const MOVES_FROM = Object.freeze({ active: "executing", expired: "active" })

/**
 * [goal 184 C2] The columns that belong to a status move and are written only with it: `status` itself, `error` (the
 * terminal reason of a `failed`; the site reads any non-null error as a failed order) and `executed_at`. Everything else
 * of the keeper's patch (attempt time, miss reason, counters) records the attempt and is written whatever the status.
 */
export const STATUS_BOUND = Object.freeze(["status", "error", "executed_at"])

/**
 * [goal 184 C2] What of a status patch is still written when the row is no longer in the status the keeper expects: the
 * patch without STATUS_BOUND. null when nothing is left but `updated_at` (an unlock records nothing else).
 * @param {object} patch
 * @returns {object|null}
 */
export function recordOf(patch) {
  const out = { ...patch }
  for (const col of STATUS_BOUND) delete out[col]
  return Object.keys(out).some((k) => k !== "updated_at") ? out : null
}

/** A status as it may be shown in a log line (a status is a short lowercase word); anything else is not shown. */
export function shownStatus(status) {
  return typeof status === "string" && /^[a-z_]{1,24}$/.test(status) ? status : "unknown"
}

/**
 * [goal 184 C3] The reason canExecute gives for an order the executor holds cancelled: "Order cancelled", the same string in
 * v2 (TeraSwapOrderExecutor.sol:325) and v3 (TeraSwapOrderExecutorV3.sol:364). It only CHOOSES which refused rows of the scan
 * get a read of the executor's cancelledOrders mapping; the mapping alone decides.
 */
export const CANCELLED_REASON = "Order cancelled"

/** [goal 184 C3] Whether a canExecute reason is the executor's own cancelled answer (exactly; nothing else is read so). */
export function saysCancelled(reason) {
  return reason === CANCELLED_REASON
}
