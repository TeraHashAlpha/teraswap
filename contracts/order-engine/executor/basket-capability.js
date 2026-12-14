// basket-capability.js — [goal 158b §3, audit A118 S-2] keeper_runtime_config.basket_capable is a live statement.
//
// Round 1 wrote basket_capable once, at boot: a keeper that stopped, crashed or was rolled back to a version without
// the basket wiring left `true` behind, and the API would create baskets that an older keeper runs as three plain
// DCAs (ADR-027 §5). Now the keeper writes basket_capable and basket_capable_at (its clock, now) together, through
// basket-db.js publishBasketCapable only, and THE READERS' RULE is (runbook § 11, the column's comment):
//
//     a chain is capable when basket_capable is true AND basket_capable_at is less than CAPABLE_FRESH_MS old.
//
// A keeper that stops refreshing is no longer capable, by itself. When it writes (details §3):
//
//   boot, tables present, every condition met            true, now (the boot probe has just answered: the evidence)
//   boot, tables present or drift, a condition unmet     false, now
//   boot, tables missing (or the basket code off)        nothing (the columns are the same migration's)
//   boot, tables unknown                                 nothing; evaluated and written when they are present
//   every tick while capable                             true, now, at most once per CAPABILITY_REFRESH_MS, and
//                                                        [158c §1] ONLY when the most recent basket read of this
//                                                        process answered and is at most CAPABLE_EVIDENCE_MS old;
//                                                        no such read: no refresh (the stamp ages out by itself)
//   [162 D] the step at its deadline for                 nothing: no refresh until a due basket is decided or none is
//   BASKET_STEP_SLOW_MS, no due basket decided           due (the stamp ages out by itself)
//   drift                                                false, now, at once; true again after the next good read
//   [158c §1] basket reads failing for BASKET_READ_FAILING_MS (the clock, from the first failed read of the run,
//   whatever the number of cycles)                       false, now, at once; true again after the next good read
//   shutdown (SIGTERM, SIGINT)                           false, now, within CAPABILITY_STOP_LIMIT_MS (shutdown.js:
//                                                        beside the existing work, never in its way)
//   a write fails                                        logged (kind and HTTP status only); the keeper goes on; the
//                                                        next try no sooner than CAPABILITY_REFRESH_MS; the stamp
//                                                        expires by itself
//
// [goal 158c §1, audit A118b R2-1] Round 2 counted failed CYCLES (10), while the idle probe tick refreshed `true` every
// minute: on a chain with no active order (a full cycle every 300 s) reads failing from minute 6 left the flag readable
// as capable until minute 55. Now the flag follows the evidence, by the clock, on a busy and on an idle chain alike: the
// idle probe tick makes a basket read at least once a minute (executor.js), `true` needs a recent good one, and a run of
// failed reads ends the capability at 5 minutes. The 10 cycles stay for the alert only (basket-wiring.js).
//
// [goal 158c §2, audit A118b R2-3] The cycle never waits for a write: update() sends it and returns. One write at a time
// (a write that falls due while one is out is skipped; the next tick asks again), each under its own 10 s limit, its
// line logged when it settles. The boot's write and the shutdown's false are still awaited (neither is in a cycle; the
// shutdown's is bounded by shutdown.js at 2 s).
//
// The conditions (a V3 executor, the coordinator's self-check, the chain list) are the keeper's, given at boot. Pure:
// the writer, the tables, the basket reads' evidence, the log and the clock are injected.
//
// [goal 158b §4] The chain list: the keeper is capable only on a chain in BASKET_CHAINS (comma-separated chain ids;
// default 8453: SPEC §1 puts phase 1 on Base, Arbitrum out). Anything unparseable means the default, and the boot says
// so. On another chain with the tables present it writes false and decides no basket (chain_not_listed); the legs there
// are held as everywhere (basket-legs.js rule 1).

import { BASKET_READ_FAILING_MS } from "./basket-wiring.js"

/** The readers' rule: a `true` older than this is not capable. */
export const CAPABLE_FRESH_MS = 5 * 60_000
/** While capable, the stamp is written again at most this often (one small PATCH a minute per chain). */
export const CAPABILITY_REFRESH_MS = 60_000
/** [goal 158c §1] `true` is written only when the most recent basket read answered and was asked at most this long ago. */
export const CAPABLE_EVIDENCE_MS = 120_000
/** The shutdown's write has this long; the process exits then whatever the write did. */
export const CAPABILITY_STOP_LIMIT_MS = 2_000
/** [goal 158b §4] Phase 1 (SPEC §1): Base only. */
export const BASKET_CHAINS_DEFAULT = Object.freeze([8453])

/**
 * [goal 158b §4] BASKET_CHAINS: comma-separated chain ids (spaces around a comma allowed). Unset: the default. Set to
 * anything else that is not such a list (empty, a word, 0, a negative, an empty item): the default, and `problem` says
 * so (the keeper logs it at boot). The value itself is never echoed.
 * @param {string|undefined|null} raw
 * @returns {{ chains: number[], problem: string|null }}
 */
export function readBasketChains(raw) {
  const fallback = { chains: [...BASKET_CHAINS_DEFAULT], problem: null }
  if (raw === undefined || raw === null) return fallback
  const parts = String(raw).split(",").map((part) => part.trim())
  if (!parts.every((part) => /^[1-9][0-9]{0,9}$/.test(part))) {
    return { ...fallback, problem: `BASKET_CHAINS is not a comma-separated list of chain ids: the default (${BASKET_CHAINS_DEFAULT.join(",")}) applies` }
  }
  return { chains: [...new Set(parts.map(Number))], problem: null }
}

/**
 * @param {{
 *   db: { publishBasketCapable: (capable: boolean, nowIso: string, opts?: { timeoutMs?: number }) => Promise<{ ok: boolean, reason: string }> },
 *   tables: { state: string },
 *   reads: () => { lastRead: { at: number, ok: boolean }|null, failingSince: number|null, stepSlow?: boolean },
 *   chainId: number,
 *   log: (line: string) => void,
 *   nowMs?: () => number,
 * }} deps `reads`: [158c §1] the basket reads' evidence (basket-wiring.js createBasketStep: lastRead, failingSince;
 *   [162 D] stepSlow: the step has hit its deadline for 5 minutes with no due basket decided)
 */
export function createBasketCapability({ db, tables, reads, chainId, log, nowMs = () => Date.now() }) {
  /** The keeper's own conditions, given at boot: [] all met, else the reasons; null = never given (tables missing). */
  let unmet = null
  /** The last value this process STORED: true | false | null (nothing stored yet). */
  let stored = null
  /** The stamp of that write (ISO), or null. */
  let storedAt = null
  /** The last attempt (ms) and whether it failed: a failed write is tried again no sooner than the refresh period. */
  let lastAttemptMs = null
  let lastFailed = false
  let stopping = false
  /** The write in flight, if any: the shutdown's false is sent after it, so the false is the one that lands last. */
  let inflight = null
  /** [goal 158c §2] update()'s write and its line, until both are done (settled()). */
  let pending = null

  /** The columns exist only with the tables: present or drift (a column of `baskets` or `basket_ticks` is gone). */
  const writable = () => unmet !== null && (tables.state === "present" || tables.state === "drift")

  /** What the keeper may say now, and why. */
  function wanted() {
    if (tables.state === "drift") return { capable: false, because: "a column the keeper reads on the basket tables is not there (drift)" }
    if (unmet.length > 0) return { capable: false, because: unmet.join("; ") }
    // [goal 158c §1] false by the clock: the run of failed basket reads, from its first, whatever the number of cycles
    const { failingSince } = reads()
    const failingMs = failingSince === null ? 0 : nowMs() - failingSince
    if (failingMs >= BASKET_READ_FAILING_MS) return { capable: false, because: `no basket read has answered for ${Math.floor(failingMs / 60_000)} minute(s)` }
    return { capable: true, because: "a V3 executor is configured, both basket tables answered, the coordinator's self-check passed, the chain is in BASKET_CHAINS" }
  }

  /**
   * [goal 158c §1] The evidence `true` is written on: the most recent basket read answered, at most CAPABLE_EVIDENCE_MS ago.
   * [goal 162 D, audit A118c R3-1] And the basket step is not slow: reads that answer are no evidence that baskets are
   * decided. No `false` is written for it: the stamp is not refreshed, so CAPABLE_FRESH_MS turns it false.
   */
  function evidence() {
    const { lastRead, stepSlow = false } = reads()
    return !stepSlow && lastRead !== null && lastRead.ok === true && nowMs() - lastRead.at <= CAPABLE_EVIDENCE_MS
  }

  /** THE write (one function: both columns). Never throws. */
  async function write(capable, opts) {
    const at = new Date(nowMs()).toISOString()
    lastAttemptMs = nowMs()
    const run = (async () => {
      try {
        return await db.publishBasketCapable(capable, at, opts)
      } catch {
        return { ok: false, reason: "error, HTTP -" }
      }
    })()
    inflight = run
    let res
    try {
      res = await run
    } finally {
      if (inflight === run) inflight = null
    }
    lastFailed = !res.ok
    if (res.ok) {
      stored = capable
      storedAt = at
    }
    return res
  }

  return {
    get stored() {
      return stored
    },
    get storedAt() {
      return storedAt
    },

    /**
     * At boot, after the tables' probe. `why`: the keeper's unmet conditions ([] = all met). Missing (or off): nothing,
     * ever, in this process, and no line (the tables' line is the one). Unknown: nothing now; update() writes once they
     * are present. Present: the probe (both tables, the cycle's own column lists) has just answered, which is the evidence
     * for this one write. Never throws.
     * @param {string[]} why
     */
    async boot(why) {
      const state = tables.state
      // [goal 158b §5 / A118 S-5] Tables missing: the tables' own line is the boot's ONE basket line; nothing more here.
      if (state === "missing" || state === "off") return
      unmet = [...why]
      if (state === "unknown") {
        log(`  baskets: basket_capable NOT published on chain ${chainId} (the basket tables are ${state}) -- it is written when a basket read answers`)
        return
      }
      const { capable, because } = wanted()
      const res = await write(capable)
      log(`  baskets: basket_capable=${capable} on chain ${chainId} (${because})${res.ok ? "" : ` -- NOT stored: ${res.reason}`}`)
    },

    /**
     * Every tick (the cycle's start, right after the basket step, the idle probe): a change is written at once, the
     * same value again (true only) at most once per CAPABILITY_REFRESH_MS. A failed write waits that long too.
     * [goal 158c §1] `true` (a change or a refresh) only on the evidence of a recent good basket read: without it nothing
     * is written, and a stored `true` ages out by its stamp.
     * [goal 158c §2, audit A118b R2-3] The write is NOT awaited: update() returns as soon as it is sent, so a write that
     * does not answer never holds the cycle (round 2 awaited it twice a cycle: up to 2 x 10 s before the scan). It keeps
     * its own time limit (basket-db.js publishBasketCapable: BASKET_READ_TIMEOUT_MS, 10 s); its line is logged when it
     * settles, and `stored` follows it then. Never two in flight: while one is out, a write that falls due is skipped
     * (the next tick asks again). Never throws. @returns {boolean} whether it sent a write
     */
    update() {
      if (stopping || !writable()) return false
      if (inflight !== null) return false
      const { capable, because } = wanted()
      if (capable && !evidence()) return false
      const since = lastAttemptMs === null ? Infinity : nowMs() - lastAttemptMs
      const change = capable !== stored
      const due = change ? !lastFailed || since >= CAPABILITY_REFRESH_MS : capable === true && since >= CAPABILITY_REFRESH_MS
      if (!due) return false
      const before = stored
      pending = write(capable)
        .then((res) => {
          if (!res.ok) log(`  baskets: basket_capable=${capable} NOT stored on chain ${chainId} (${res.reason}) -- the stamp expires by itself`)
          else if (before !== capable) log(`  baskets: basket_capable=${capable} on chain ${chainId} (${because})`)
        })
        .catch(() => {})
      return true
    },

    /** [goal 158c §2] Resolves once update()'s last write has answered (or hit its limit) and its line is logged. */
    settled() {
      return pending ?? Promise.resolve()
    },

    /**
     * At shutdown: false, now, its request limited to CAPABILITY_STOP_LIMIT_MS, after a write already in flight. Nothing
     * after it (update() is a no-op once stopping). Never throws. shutdown.js waits for it at most its own limit.
     */
    async stop() {
      stopping = true
      if (!writable()) return
      // a write sent before the signal lands first (shutdown.js bounds the whole at its limit)
      if (inflight) await inflight
      const res = await write(false, { timeoutMs: CAPABILITY_STOP_LIMIT_MS })
      log(`  baskets: basket_capable=false on chain ${chainId} (the keeper is shutting down)${res.ok ? "" : ` -- NOT stored: ${res.reason}`}`)
    },
  }
}
