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
