// freeze-read.js — goal 150 details B.7 (owner, 2026-11-18): the keeper's read of the DCA freeze flag
// FAILS CLOSED.
//
// The flag is the single circuit_breaker row id='dca' (the same row the admin route and the create-order API
// use). The keeper used to read it fail-open: any error, a missing row or a missing table meant "not frozen".
// A freeze the keeper cannot see is a freeze that does not hold, so now:
//
//     any error, a timeout, a missing row or a malformed value = FROZEN for this cycle.
//
// Only a well-formed row whose `frozen` is the boolean false lets DCA fills through. Frozen DCA orders are
// delayed, never lost: the execution path returns them to `active` and they resume on a later cycle. Limit
// and take-profit orders are not affected by the flag, readable or not.
//
// Pure of I/O: the fetch is injected. Never throws.

/** Time limit of the freeze read. A read that takes longer counts as unreadable: frozen. */
export const FREEZE_READ_TIMEOUT_MS = 10_000

/**
 * @param {{ supabaseFetch: (path: string, options?: object) => Promise<Response>, timeoutMs?: number }} deps
 * @returns {Promise<{ frozen: boolean, reason: string|null, unreadable: boolean, why?: string }>}
 *   frozen false ONLY for a readable row saying `frozen: false`. `unreadable` true when the flag could not be
 *   read as a boolean; `why` is then a short cause with no URL and no response body in it.
 */
export async function readDcaFreeze({ supabaseFetch, timeoutMs = FREEZE_READ_TIMEOUT_MS }) {
  const closed = (why) => ({ frozen: true, reason: `the freeze flag could not be read (${why}); treated as frozen for this cycle`, unreadable: true, why })
  try {
    const res = await supabaseFetch("circuit_breaker?id=eq.dca&select=frozen,reason", { signal: AbortSignal.timeout(timeoutMs) })
    if (!res || !res.ok) return closed(`HTTP ${res ? res.status : "?"}`)
    const rows = await res.json()
    if (!Array.isArray(rows)) return closed("the answer is not a list")
    if (rows.length === 0) return closed("the row is missing")
    const row = rows[0]
    if (!row || typeof row !== "object" || typeof row.frozen !== "boolean") return closed("`frozen` is not a boolean")
    return { frozen: row.frozen, reason: typeof row.reason === "string" && row.reason ? row.reason : null, unreadable: false }
  } catch (err) {
    const name = err && typeof err === "object" && typeof err.name === "string" ? err.name : ""
    return closed(name === "TimeoutError" || name === "AbortError" ? `no answer in ${timeoutMs} ms` : "the read threw")
  }
}
