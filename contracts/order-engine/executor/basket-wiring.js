// basket-wiring.js — Split DCA ("basket"): the keeper's side of the coordinator (basket-coordinator.js), wired into
// the ADR-028 order scan. Goal 158, docs/feedback/feat-split-dca-keeper-wiring.md (the duty table) and the binding
// details file, sections B to D.
//
// This file holds, in order:
//   1. the state of the basket tables (details C.3)
//   2. the basket clock: unix seconds that never step back in this process (B.5)
//   3. the basket step of one cycle (B.3 to B.8): ONE read of this chain's baskets and the journals of the active
//      ones, the leg rows, the in-flight list, coordinateBasket for each active basket under CALL_TIME_LIMITS_MS, and
//      the picks of THIS cycle (only those may become ready and execute: B.1 and B.2)

import { CALL_TIME_LIMITS_MS, COORDINATOR_REASONS, REFERENCE_TICK, basketTimeline, coordinateBasket, isStoppedLeg } from "./basket-coordinator.js"
import { BasketDbError, errorName, failureOf, failureText, withTimeLimit } from "./basket-db.js"

/** While the tables are missing, the one line is logged at boot and then once an hour (details C.3). */
export const BASKET_TABLES_LINE_EVERY_MS = 3_600_000

/**
 * The basket tables as this process last found them (details C.3).
 *   off      no probe has run (a process that never ran main(), as the cycle fixture's): no basket code at all
 *   missing  a read answered PGRST205 / 42P01: production today. No basket code, no basket_capable, no alert;
 *            every order is ordinary, except a row with basket_id set, which is never executed
 *   present  both tables answered a read
 *   unknown  the boot probe failed (not "missing"): each cycle asks the probe again, and its answer decides
 *   drift    [goal 158b §2] a column the keeper reads is not there (42703 / PGRST204), at boot or in a cycle: no basket
 *            is decided, basket_capable is false, one alert; ordinary orders go on. Each cycle asks the probe again
 *            (both tables, the cycle's own column lists): `present` once it answers
 * In every state but `present`, a row with basket_id set is never executed (refusesBasketRows).
 * @param {{ log: (line: string) => void, nowMs?: () => number, chainId: number }} p
 */
export function createBasketTables({ log, nowMs = () => Date.now(), chainId }) {
  let state = "off"
  let reason = "the tables were not probed"
  let lineAt = null
  const missingLine = () =>
    `  baskets: tables missing on chain ${chainId} (${reason}; migration 20261116120000 not applied) -- Split DCA is off: ` +
    `no basket read, no basket_capable, every order is ordinary, a row with basket_id is never executed`
  const say = () => {
    lineAt = nowMs()
    log(missingLine())
  }
  return {
    get state() {
      return state
    },
    get reason() {
      return reason
    },
    /** A row with basket_id set may not run unless the tables are there (details C.3). */
    refusesBasketRows() {
      return state !== "present"
    },
    /** Is there basket work to do this cycle (present, or unknown or drift and to be asked again)? */
    active() {
      return state === "present" || state === "unknown" || state === "drift"
    },
    /** The boot probe's answer (probeBasketTables). Never throws. */
    boot(probe) {
      reason = String(probe?.reason ?? "no answer")
      if (probe?.state === "present") {
        state = "present"
        log(`  baskets: tables present on chain ${chainId} (${reason})`)
      } else if (probe?.state === "missing") {
        state = "missing"
        say()
      } else if (probe?.state === "drift") {
        state = "drift"
        log(`  baskets: COLUMN DRIFT on chain ${chainId} (${reason}) -- no basket decision until the tables answer with every column the keeper reads; ordinary orders go on; a row with basket_id is never executed`)
      } else {
        state = "unknown"
        log(`  baskets: tables NOT confirmed on chain ${chainId} (${reason}) -- no basket decision until a basket read answers; a row with basket_id is never executed`)
      }
    },
    /** A cycle's basket read answered: the tables are there (from unknown or drift) or not (from any state). */
    readAnswered(present, why) {
      if (present) {
        if (state === "unknown" || state === "drift") {
          state = "present"
          reason = "a basket read answered"
          log(`  baskets: tables present on chain ${chainId} (a basket read answered)`)
        }
        return
      }
      if (state === "missing") return
      state = "missing"
      reason = String(why ?? "a basket read answered: table missing")
      say()
    },
    /** [goal 158b §2] A read answered 42703 / PGRST204: a column the keeper reads is not there. Said once per change. */
    drift(why) {
      if (state === "missing" || state === "off") return
      if (state !== "drift") {
        state = "drift"
        reason = String(why ?? "a column the keeper reads is not there")
        log(`  baskets: COLUMN DRIFT on chain ${chainId} (${reason}) -- no basket decision until the tables answer with every column the keeper reads; ordinary orders go on; a row with basket_id is never executed`)
      }
    },
    /** Once an hour while missing (only after the boot line: a process that never probed says nothing). */
    hourly() {
      if (state === "missing" && lineAt !== null && nowMs() - lineAt >= BASKET_TABLES_LINE_EVERY_MS) say()
    },
  }
}

// ── 2. the clock (B.5) ───────────────────────────────────────────────────────────────────────────

/**
 * Unix seconds that never go back within this process: a reading lower than the last one handed out gives the last
 * one again (the coordinator remembers nothing between calls; S-7 makes that the wiring's duty). The pre-lock check
 * reads the SAME clock again.
 * @param {() => number} nowMs
 */
export function createBasketClock(nowMs = () => Date.now()) {
  let last = 0
  return () => {
    const s = Math.floor(nowMs() / 1000)
    if (s > last) last = s
    return last
  }
}

// ── 3. the basket step of one cycle (B.3 to B.8) ──────────────────────────────────────────────────

/** Reasons the wiring itself answers with (the coordinator's own are COORDINATOR_REASONS). All fail closed. */
export const WIRING_REASONS = Object.freeze({
  LEG_HASH_MISMATCH: "leg_hash_mismatch",
  PICK_LEG_COMPLETE: "pick_leg_complete",
  DB_TROUBLE: "db_trouble_this_cycle",
  NO_V3_EXECUTOR: "no_v3_executor",
  /** [goal 158b §4] this chain is not in the keeper's BASKET_CHAINS: no basket is decided here (its legs stay held) */
  CHAIN_NOT_LISTED: "chain_not_listed",
  /** [goal 158c §2] the basket step reached its deadline before this basket was decided: it waits for the next cycle */
  STEP_DEADLINE: "basket_step_deadline",
})

const shortId = (id) => String(id).slice(0, 8)
/** A failure as a log may show it: a BasketDbError's message is built from its kind and HTTP status only; any other
 *  error gives its name. Never a provider's message (it may hold a keyed URL). */
const describe = (err) => (err instanceof BasketDbError ? err.message : errorName(err))
const TRANSPORT_NAMES = new Set(["TimeoutError", "AbortError", "TypeError"])
const isTransportOrTimeout = (err) => TRANSPORT_NAMES.has(errorName(err))
const legHashOf = (basket, i) => String(basket[`leg${i}_order_hash`]).toLowerCase()
const LEGS = [0, 1, 2]
/** D.3: a basket blocked in this many ticks in a row is one alert. */
export const BLOCKED_TICKS_TO_ALERT = 3
/** D.2: the blocked baskets /health lists (the longest-blocked first). */
export const BLOCKED_REPORT_MAX = 50
/** The baskets (and legs) the announcement and the no-pick alert remember, at most. */
const ANNOUNCED_MAX = 10_000
/** [goal 158b §2] A failed basket read in this many cycles in a row is one alert (`basket-read-failing`), once per run. */
export const BASKET_READ_FAILING_CYCLES = 10
/**
 * [goal 158c §1, audit A118b R2-1] Basket reads failing without a break for this long (the keeper's clock, from the first
 * failed read of the run, whatever the number of cycles): basket_capable is written false at once (basket-capability.js),
 * and the alert `basket-read-failing` comes then if the 10 cycles have not come first. The same on a busy chain and on a
 * chain with no active order (a full cycle only every 300 s there: counting cycles alone took 50 minutes).
 */
export const BASKET_READ_FAILING_MS = 5 * 60_000
/** [goal 158c §1] While capable or trying to be, a basket read at least this often: on an idle chain the probe tick makes it. */
export const BASKET_READ_EVERY_MS = 60_000
/**
 * [goal 158c §2, audit A118b R2-3] The basket step's ONE overall deadline per cycle, from the step's start. At it the step
 * returns: the decisions already stored stand and their picks are used, the baskets not decided yet wait for the next
 * cycle (basket_step_deadline), and the scan starts. Round 2 had a limit per call only: basket reads answering after 8 s
 * each held the scan for the reads' sum (A118b). Never a failed read by itself.
 */
export const BASKET_STEP_DEADLINE_MS = 15_000
/**
 * [goal 162 D, audit A118c R3-1] The step hitting that deadline for this long (the keeper's clock, from the first such
 * cycle to the latest, whatever their number) with no due basket decided: one alert (`basket-step-slow`, once per run),
 * and basket_capable is no longer refreshed (basket-capability.js). Basket reads that answer, slowly, are good reads:
 * without this rule nothing said that no basket was being decided.
 */
export const BASKET_STEP_SLOW_MS = 5 * 60_000
/**
 * [goal 162 D] The outcomes that leave a DUE basket due: the step ended before it, or a call of it failed or took too
 * long. Any other refusal is about the basket's own rows (or a transaction in flight): no speed decides it.
 */
const STILL_DUE = new Set([
  WIRING_REASONS.STEP_DEADLINE,
  WIRING_REASONS.DB_TROUBLE,
  COORDINATOR_REASONS.PRICE_ERROR,
  COORDINATOR_REASONS.JOURNAL_UNREADABLE,
  COORDINATOR_REASONS.JOURNAL_WRITE_FAILED,
])

/** What an await of the step throws when the step's deadline came first (never seen outside run()). */
const STEP_DEADLINE = Symbol("basket step deadline")
const stepDeadlineError = () => Object.assign(new Error("the basket step reached its deadline"), { name: "BasketStepDeadline" })

/**
 * [goal 158c §2] One deadline, `ms` from now, on a real timer. `race(p)`: p's answer, or STEP_DEADLINE thrown if the
 * deadline comes first (p then goes on alone; what it answers later is never used). Once it is hit every race throws.
 */
function startDeadline(ms) {
  let hit = false
  let fire = null
  const reached = new Promise((_, reject) => {
    fire = reject
  })
  reached.catch(() => {})
  const timer = setTimeout(() => {
    hit = true
    fire(STEP_DEADLINE)
  }, ms)
  return {
    get hit() {
      return hit
    },
    race(p) {
      if (hit) return Promise.reject(STEP_DEADLINE)
      const answer = Promise.resolve(p)
      answer.catch(() => {}) // a late rejection, after the deadline won, is nobody's
      return Promise.race([answer, reached])
    },
    stop() {
      clearTimeout(timer)
    },
  }
}

/**
 * The basket step. One instance per process; `run` once per cycle, AFTER the reconcile and BEFORE the scan (B.8).
 * @param {object} p
 * @param {object} p.db           basket-db.js createBasketDb(...)
 * @param {object} p.tables       createBasketTables(...)
 * @param {number} p.chainId
 * @param {() => number} p.clock  createBasketClock(...)
 * @param {(line: string) => void} p.log
 * @param {(row: object) => string|null} p.orderHashOf  the struct hash the executor computes for a row (lowercase)
 * @param {object} [p.limits]     CALL_TIME_LIMITS_MS (a test may shorten them; the bounds stay the coordinator's)
 * @param {number} [p.deadlineMs] [goal 158c §2] BASKET_STEP_DEADLINE_MS (a test may shorten it)
 */
export function createBasketStep({ db, tables, chainId, clock, log, orderHashOf, limits = CALL_TIME_LIMITS_MS, deadlineMs = BASKET_STEP_DEADLINE_MS }) {
  let legHashes = null // every leg hash of this chain's active and recent baskets, from the last GOOD read
  let cycle = 0
  // [goal 158b §2] A failed read is never silent: the active baskets of the last good read (the line prints them with a
  // `?` when this cycle's read failed), the cycles in a row whose read failed, and whether that run was alerted.
  let lastGoodCount = null
  let failingCycles = 0
  let failingAlerted = false
  // [goal 158c §1, A118b R2-1] The evidence basket_capable is written on (basket-capability.js): the most recent basket
  // read of this process, a cycle's or the idle probe tick's ({ at: when it was asked (ms), ok: whether it answered }),
  // and the time the run of failed reads began (null: the most recent read answered).
  let lastRead = null
  let failingSince = null
  // [goal 162 D] The run of steps at their deadline with no due basket decided: its first and its latest cycle (ms, null:
  // no run), and whether it was alerted.
  let slowSince = null
  let slowLast = null
  let slowAlerted = false
  // D.2 / D.3, kept in memory for this process (bounded by the active baskets of the chain: pruned on every good read)
  const blocked = new Map() // basketId -> { reason, since (ms), lastTick, streak, alerted }
  const announced = new Set() // baskets this process has looked at for the "new basket" alert
  const stoppedAlerted = new Set() // [goal 162 C] baskets whose first stopped leg this process has alerted
  const unpickedAlerted = new Map() // `${basketId}:${leg}` -> the fill count already alerted

  /** An empty answer: nothing picked. `legHashes` is what the scan keeps out (null = no good read yet, while it matters:
   *  only the rows with basket_id are legs then, basket-legs.js). `fresh` false: `baskets` is the last good count. */
  const answer = () => ({
    cycle,
    picks: new Map(),
    legHashes: tables.active() ? legHashes : new Set(),
    readOk: false,
    stats: { baskets: lastGoodCount ?? 0, fresh: false, decided: 0, picks: 0, blocked: 0, held: 0, stopped: 0, basketReadErrors: 0, failingCycles },
    outcomes: [],
    events: [],
  })

  /**
   * [goal 158c §1] One basket read answered (`ok`) or failed, asked at `at` (ms): the evidence. A failure starts the run
   * of failed reads (failingSince) or extends it; an answer ends it (a log line when there was one), the alert's cycle
   * count included.
   */
  function noteRead(ok, at) {
    lastRead = { at, ok }
    if (!ok) {
      failingSince ??= at
      return
    }
    if (failingCycles > 0 || failingSince !== null) log(`  baskets: the basket read answers again on chain ${chainId} after ${failingCycles} cycle(s) in a row that failed`)
    failingCycles = 0
    failingSince = null
    failingAlerted = false
  }

  /**
   * [goal 158b §2, 158c §1] ONE `basket-read-failing` event per run of failed reads (the ops cooldown applies on top),
   * whichever comes first: BASKET_READ_FAILING_CYCLES cycles in a row, BASKET_READ_FAILING_MS of failed reads by the
   * clock (an idle chain reads between its full cycles too), or column drift.
   */
  function alertIfDue(events, lastFailure, at) {
    const forMs = failingSince === null ? 0 : at - failingSince
    if (failingAlerted || !(failingCycles >= BASKET_READ_FAILING_CYCLES || forMs >= BASKET_READ_FAILING_MS || tables.state === "drift")) return
    failingAlerted = true
    events.push({ kind: "basket-read-failing", cycles: failingCycles, reason: lastFailure ?? "unknown", drift: tables.state === "drift" })
  }

  /**
   * [goal 158b §2] The end of every cycle the step ran in with the tables active: a cycle whose read did not answer
   * (readOk false) adds to the run of failed cycles and may raise the alert (alertIfDue). A good read ends the run.
   * [goal 158c §1] Either way it is the evidence of a read asked at `at`.
   */
  function settle(out, lastFailure, at) {
    if (out.readOk) noteRead(true, at)
    else {
      failingCycles++
      noteRead(false, at)
      alertIfDue(out.events, lastFailure, at)
    }
    out.stats.failingCycles = failingCycles
    return out
  }

  const stepSlow = () => slowSince !== null && slowLast - slowSince >= BASKET_STEP_SLOW_MS

  /**
   * [goal 162 D] Is a decision due for this basket now: its current tick (before the first one, its reference) can still
   * be decided and the journal read this cycle has no row for it. A journal that was not read cannot rule it out: due.
   */
  function isDue(basket, journals) {
    let timeline
    try {
      timeline = basketTimeline(basket)
    } catch {
      return false // refused whatever the speed (basket_unreadable)
    }
    const now = clock()
    const tick = timeline.tickAt(now)
    const open = tick === null ? timeline.referenceDeadline !== null && now < timeline.referenceDeadline : tick <= timeline.lastTick && now < timeline.decisionDeadline(tick)
    return open && !(journals?.get(basket.id) ?? []).some((row) => row.tick === (tick ?? REFERENCE_TICK))
  }

  /**
   * [goal 162 D, audit A118c R3-1] The end of a step whose baskets were read, or that reached its deadline before that
   * (`seen.active` null: what is due is not known, so it counts). A cycle that decided a due basket, or had none due,
   * ends the run of slow steps; one at its deadline with a due basket and none decided starts or extends it, by the
   * clock; any other (a due basket not decided for another reason, inside the deadline) leaves it as it is.
   */
  function noteStep(out, seen, nowMs) {
    const reasonOf = new Map(out.outcomes.map((o) => [o.basketId, o.reason]))
    const due = seen.active === null || seen.active.some((b) => STILL_DUE.has(reasonOf.get(b.id)) && isDue(b, seen.journals))
    if (out.stats.decided > 0 || !due) {
      if (stepSlow()) log(`  baskets: the basket step is no longer slow on chain ${chainId} (it had hit its ${deadlineMs / 1000} s deadline for ${Math.floor((slowLast - slowSince) / 60_000)} minute(s) with no due basket decided)`)
      slowSince = null
      slowLast = null
      slowAlerted = false
      return
    }
    if (out.stats.deadline !== 1) return
    slowSince ??= nowMs
    slowLast = nowMs
    if (slowAlerted || !stepSlow()) return
    slowAlerted = true
    out.events.push({ kind: "basket-step-slow", forMs: slowLast - slowSince })
  }

  /**
   * @param {object} c
   * @param {number} c.nowMs            the keeper's clock (the read window of recent baskets)
   * @param {Iterable<string>} c.executingIds the rows of this chain read `executing` this cycle (a tx may be in flight)
   * @param {Iterable<string>} c.reconcileIds rows whose fill is still to be recorded (held: never decided around)
   * @param {Set<string>|null} c.bootHeldIds rows the boot reconcile still holds; null = not read yet (unreadable)
   * @param {Iterable<string>} c.batchIds this cycle's execution batch (empty at decision time by B.8; kept explicit)
   * @param {(tokens: string[]) => Function} c.priceResolverFor a resolvePrice for this cycle (basket-prices.js)
   * @param {boolean} c.canDecide  false when no V3 executor is configured: the baskets are still read (their legs stay
   *   out of the ordinary path) but none is decided (no_v3_executor, fail closed)
   * @param {boolean} [c.chainListed] [goal 158b §4] false when this chain is not in BASKET_CHAINS: the same, with
   *   chain_not_listed
   */
  async function run(c) {
    cycle++
    if (!tables.active()) return answer()
    const out = answer()
    // [goal 158c §2, A118b R2-3] ONE deadline for the whole step, from here: every await below races it
    const step = startDeadline(deadlineMs)
    const seen = { active: null, journals: null }
    try {
      return await decide(c, out, step, seen)
    } catch (err) {
      if (err !== STEP_DEADLINE) throw err
      return atDeadline(out, seen, c.nowMs)
    } finally {
      step.stop()
    }
  }

  /**
   * [goal 158c §2] The step reached its deadline. The picks already in `out` are those of decisions stored before it (a
   * pick is set only after the coordinator answered, and it answers with picks only for a stored journal row); the
   * baskets without an outcome wait for the next cycle (basket_step_deadline, fail closed). Never a failed read by
   * itself: a basket read that answered before the deadline is a good read; none answered, the run of reads is as it was.
   */
  function atDeadline(out, seen, nowMs) {
    out.stats.deadline = 1
    let waiting = null
    if (seen.active !== null) {
      const done = new Set(out.outcomes.map((o) => o.basketId))
      const rest = seen.active.filter((b) => !done.has(b.id))
      waiting = rest.length
      const detail = `the basket step reached its ${deadlineMs / 1000} s deadline`
      for (const b of rest) out.outcomes.push({ basketId: b.id, tick: null, reason: WIRING_REASONS.STEP_DEADLINE, detail, failClosed: true, picks: [], wrote: [] })
      out.stats.blocked += waiting
      track(seen.active, out, nowMs)
    }
    noteStep(out, seen, nowMs)
    log(
      `  baskets: the basket step reached its ${deadlineMs / 1000} s deadline -- ${waiting === null ? "no basket read answered before it" : `${waiting} basket(s) wait for the next cycle`}; the decisions stored stand; the scan starts`,
    )
    if (out.stats.fresh) {
      out.readOk = true
      return settle(out, null, nowMs)
    }
    out.stats.failingCycles = failingCycles
    return out
  }

  /** The step's work (run() holds its deadline): `seen.active` and `seen.journals` are set once they are read. */
  async function decide({ nowMs, executingIds, reconcileIds, bootHeldIds, batchIds = [], priceResolverFor, canDecide, chainListed = true }, out, step, seen) {
    // [goal 158b §2] Every failed basket or journal read of this cycle: counted (basket_read_errors), logged with its
    // kind and HTTP status only; a column error moves the tables to `drift`; the cycle's run of failures is settled.
    const failed = (what, err) => {
      const { kind } = failureOf(err)
      if (kind === "missing-table") {
        tables.readAnswered(false, `${what}: table missing (HTTP ${err.status})`)
        return answer()
      }
      if (kind === "column-drift") tables.drift(`${what}: a column the keeper reads is not there (HTTP ${err.status})`)
      out.stats.basketReadErrors++
      const why = failureText(err) // a kind and an HTTP status: never a message, a body or a URL
      log(`  baskets: ${what} FAILED (${why}) -- no basket decision this cycle; ordinary orders go on`)
      return settle(out, why, nowMs)
    }

    // [goal 158b §2] Not `present` (the boot probe failed, or a column is gone): the probe is asked again, with the
    // cycle's own column lists for both tables; only its `present` lets this cycle read and decide.
    if (tables.state === "unknown" || tables.state === "drift") {
      const probe = await step.race(db.probe())
      if (probe.state === "missing") {
        tables.readAnswered(false, probe.reason)
        return answer()
      }
      if (probe.state !== "present") {
        if (probe.state === "drift") tables.drift(probe.reason)
        out.stats.basketReadErrors++
        const why = `${probe.kind ?? "error"}, HTTP ${probe.status ?? "-"}`
        log(`  baskets: the tables' probe FAILED (${why}) -- no basket decision this cycle; ordinary orders go on`)
        return settle(out, why, nowMs)
      }
      tables.readAnswered(true)
    }

    // B.3: ONE read of this chain's baskets (active ones and recent ones: owner answer 4), in pages, each under its
    // time limit (basket-db.js). Any page failing ends the basket work of this cycle; the last good leg hashes stay.
    let baskets
    try {
      baskets = await step.race(db.readBaskets({ nowMs }))
    } catch (err) {
      if (err === STEP_DEADLINE) throw err
      return failed("basket read", err)
    }
    tables.readAnswered(true)
    const hashes = new Set()
    for (const b of baskets) for (const i of LEGS) if (typeof b[`leg${i}_order_hash`] === "string") hashes.add(legHashOf(b, i))
    legHashes = hashes
    out.legHashes = hashes
    const active = baskets.filter((b) => b.status === "active")
    seen.active = active
    lastGoodCount = active.length
    out.stats.baskets = active.length
    out.stats.fresh = true
    if (active.length === 0) {
      out.readOk = true
      noteStep(out, seen, nowMs)
      return settle(out, null, nowMs)
    }
    if (canDecide !== true || chainListed !== true) {
      out.readOk = true
      out.stats.blocked = active.length
      const [reason, detail] =
        canDecide !== true
          ? [WIRING_REASONS.NO_V3_EXECUTOR, "no V3 executor is configured on this keeper"]
          : [WIRING_REASONS.CHAIN_NOT_LISTED, `chain ${chainId} is not in this keeper's BASKET_CHAINS`]
      for (const b of active) out.outcomes.push({ basketId: b.id, tick: null, reason, detail, failClosed: true, picks: [], wrote: [] })
      track(active, out, nowMs)
      return settle(out, null, nowMs)
    }

    let journals
    let legRows
    try {
      journals = await step.race(db.readJournals(active.map((b) => b.id)))
      seen.journals = journals
      legRows = await step.race(db.readLegRows(active.flatMap((b) => LEGS.map((i) => legHashOf(b, i)))))
    } catch (err) {
      if (err === STEP_DEADLINE) throw err
      return failed("journal or leg read", err)
    }
    out.readOk = true
    for (const b of active) stoppedLegs(b, legRows, out)

    // B.4: in flight = executing, held for reconcile (or by the boot reconcile), or in this cycle's batch. A list that
    // cannot be built (the boot reconcile has not read its rows yet) is never "nothing in flight": inFlight null makes
    // the coordinator refuse the basket (in_flight_unreadable).
    const inFlight = bootHeldIds === null ? null : new Set([...executingIds, ...reconcileIds, ...bootHeldIds, ...batchIds])

    const tokens = [...new Set(active.flatMap((b) => LEGS.map((i) => String(b[`leg${i}_token_out`]).toLowerCase())))]
    let resolver = null
    const resolvePrice = (token, hint) => {
      resolver ??= priceResolverFor(tokens)
      return resolver(token, hint)
    }

    // B.6: every injected call under its limit. A database call that timed out or lost its connection stops the
    // decisions of this cycle (the rest wait for the next one, so one cycle never waits 10 s per basket); the reason
    // is logged and the keeper loop goes on to the scan.
    let dbTrouble = null
    // [goal 158c §2] past the deadline no new call is made (a decision still out ends at its next call, unused)
    const limited = (name, call) =>
      step.hit
        ? Promise.reject(stepDeadlineError())
        : withTimeLimit(limits[name], call).catch((err) => {
            if (name !== "resolvePrice" && isTransportOrTimeout(err)) dbTrouble ??= `${name}: ${describe(err)}`
            throw err
          })

    for (let k = 0; k < active.length; k++) {
      const basket = active[k]
      if (step.hit) throw STEP_DEADLINE
      if (dbTrouble !== null) {
        log(`  baskets: a database call failed (${dbTrouble}) -- ${active.length - k} basket(s) wait for the next cycle`)
        for (const rest of active.slice(k)) out.outcomes.push({ basketId: rest.id, tick: null, reason: WIRING_REASONS.DB_TROUBLE, detail: dbTrouble, failClosed: true, picks: [], wrote: [] })
        out.stats.blocked = out.stats.blocked + (active.length - k)
        break
      }
      const own = LEGS.map((i) => legHashOf(basket, i))
      // Only this basket's own rows: a second row storing the same signed order (basket_id not this basket's) is
      // never a leg of it. It is kept out of the scan by its computed hash (basket-legs.js) and never runs.
      const rows = legRows.filter((r) => own.includes(String(r.order_hash).toLowerCase()) && r.basket_id === basket.id)
      // The leg rows' stored order_hash must be the hash of their signed fields: the contract counts chunks under the
      // computed hash. A row whose two hashes differ refuses the basket (fail closed), before any decision.
      const mismatch = rows.some((r) => {
        try {
          return orderHashOf(r) !== String(r.order_hash).toLowerCase()
        } catch {
          return true
        }
      })
      let result
      if (mismatch) {
        result = { basketId: basket.id, tick: null, picks: [], wrote: [], reason: WIRING_REASONS.LEG_HASH_MISMATCH, detail: "a leg row's order_hash is not the hash of its signed fields", failClosed: true }
      } else {
        const legIds = new Set(rows.map((r) => r.id))
        // [goal 158c §2] a decision that answers after the deadline is not used this cycle (its row, if stored, is read
        // as a stored decision by the next one)
        result = await step.race(coordinateBasket(
          { basket, orders: rows, inFlight: inFlight === null ? null : [...inFlight].filter((id) => legIds.has(id)).map((orderId) => ({ orderId })) },
          {
            chainId,
            now: clock,
            resolvePrice: (token, hint) => limited("resolvePrice", () => resolvePrice(token, hint)),
            db: {
              readTicks: (id) => limited("readTicks", async () => journals.get(id) ?? []),
              insertTick: (row) => limited("insertTick", (signal) => db.insertTick(row, { signal })),
              setBasketStatus: (id, status) => limited("setBasketStatus", (signal) => db.setBasketStatus(id, status, { signal })),
            },
          },
        ))
      }
      if (result.wrote.some((w) => w.table === "basket_ticks")) out.stats.decided++
      // [goal 158c §2] the deadline during the leg check: this basket's decision is stored, so its picks stand (set
      // below); the step then ends at the deadline
      let late = false
      if (!mismatch && rows.length === 3) {
        newBasket(basket, rows, out)
        try {
          await step.race(legsWithoutPick(basket, own, rows, journals.get(basket.id) ?? [], result.wrote, out, () => step.hit))
        } catch (err) {
          if (err !== STEP_DEADLINE) throw err
          late = true
        }
      }

      // E / R2-1: a pick on a leg the order row says is complete is never executable (only a forged or corrupted
      // journal row could hold one). Checked here, before the pick can be asked.
      const kept = []
      for (const pick of result.picks) {
        const row = rows.find((r) => r.id === pick.orderId)
        if (row && Number.isSafeInteger(row.dca_executed) && Number.isSafeInteger(row.dca_total) && row.dca_executed < row.dca_total) kept.push(pick)
        else log(`  baskets: ${shortId(basket.id)} tick ${pick.tick} leg ${pick.leg}: the pick names a complete leg (${WIRING_REASONS.PICK_LEG_COMPLETE}) -- not executable`)
      }
      if (result.picks.length > 0 && kept.length === 0) {
        result = { ...result, reason: WIRING_REASONS.PICK_LEG_COMPLETE, detail: "every pick named a complete leg", failClosed: true }
      }
      // Only a basket with picks needs its timeline (the coordinator read the basket, so it parses): a basket row that
      // does not parse must never stop the other baskets (basketTimeline throws on one). If it ever threw here, the
      // picks would go: fail closed for this basket alone.
      if (kept.length > 0) {
        let timeline = null
        try {
          timeline = basketTimeline(basket)
        } catch {
          log(`  baskets: ${shortId(basket.id)} its timeline cannot be read -- no pick this cycle`)
          kept.length = 0
          result = { ...result, reason: "internal_error", detail: "the basket's timeline cannot be read", failClosed: true }
        }
        // `done`: the leg's dca_executed this pick was offered on. At the lock the row read again must still say it
        // (basket-legs.js legRefusal): a fill that came in between, another keeper process's included, used the slot.
        for (const pick of kept) out.picks.set(pick.orderId, { ...pick, basketId: basket.id, cycle, timeline, done: rows.find((r) => r.id === pick.orderId).dca_executed })
      }
      out.stats.picks = out.stats.picks + kept.length
      if (result.failClosed) out.stats.blocked++
      if (result.wrote.length > 0 || kept.length > 0 || result.failClosed) {
        const what = kept.length > 0 ? `${kept.length} pick(s): ${kept.map((p) => `leg ${p.leg} slot ${p.slot} ${p.kind}`).join(", ")}` : `${result.reason}${result.detail ? ` (${result.detail})` : ""}`
        log(`  baskets: ${shortId(basket.id)} tick ${result.tick ?? "-"} ${result.failClosed ? "BLOCKED " : ""}${what}`)
      }
      out.outcomes.push({ basketId: basket.id, tick: result.tick, reason: result.reason, detail: result.detail, failClosed: result.failClosed, picks: kept, wrote: result.wrote })
      if (late) throw STEP_DEADLINE
    }
    track(active, out, nowMs)
    noteStep(out, seen, nowMs)
    return settle(out, null, nowMs)
  }

  /**
   * [goal 158c §1, audit A118b R2-1] The idle probe tick's basket read (executor.js runTick, a chain with no active order,
   * when the last read is a minute old): the first part of a cycle's step and nothing more. While the tables are `unknown`
   * or `drift`, the tables' probe (as a cycle asks it first); else ONE read of this chain's baskets. No journal, no leg
   * row, no coordinator, no price, no decision (158b §5's rule for that path is unchanged), and nothing the cycle holds or
   * counts changes (the leg hashes and the count stay those of the last good CYCLE read). It is evidence for
   * basket_capable either way: an answer, or a failure that starts or extends the run of failed reads (and may raise the
   * alert by the clock or by drift). It is not a cycle: a failure here does not add to the alert's cycle count; an answer
   * ends the run, as any good read. Never throws.
   * @param {{ nowMs: number }} p the keeper's clock when the read is asked
   * @returns {Promise<{ readOk: boolean|null, events: object[] }>} readOk null: nothing was read (tables not active, or
   *   the read answered that a table is missing)
   */
  async function read({ nowMs }) {
    const events = []
    if (!tables.active()) return { readOk: null, events }
    const failedHere = (why) => {
      log(`  baskets: idle basket read FAILED (${why}) -- basket_capable is not refreshed on it`)
      noteRead(false, nowMs)
      alertIfDue(events, why, nowMs)
      return { readOk: false, events }
    }
    try {
      if (tables.state === "unknown" || tables.state === "drift") {
        const probe = await db.probe()
        if (probe.state === "missing") {
          tables.readAnswered(false, probe.reason)
          return { readOk: null, events }
        }
        if (probe.state !== "present") {
          if (probe.state === "drift") tables.drift(probe.reason)
          return failedHere(`${probe.kind ?? "error"}, HTTP ${probe.status ?? "-"}`)
        }
        tables.readAnswered(true)
      }
      await db.readBaskets({ nowMs })
      tables.readAnswered(true)
      noteRead(true, nowMs)
      return { readOk: true, events }
    } catch (err) {
      const { kind } = failureOf(err)
      if (kind === "missing-table") {
        tables.readAnswered(false, `basket read: table missing (HTTP ${err.status})`)
        return { readOk: null, events }
      }
      if (kind === "column-drift") tables.drift(`basket read: a column the keeper reads is not there (HTTP ${err.status})`)
      return failedHere(failureText(err))
    }
  }

  /**
   * D.2 / D.3: the last blocked reason of each basket, and its run of blocked TICKS (a tick it was blocked in, then the
   * next one, ...; a tick it was not blocked in, or a gap, starts it again). The run reaching 3 is one event (one alert
   * per run). A basket no longer active is forgotten. Ticks come from the basket's own timeline (the decision clock).
   */
  function track(active, out, nowMs) {
    const ids = new Set(active.map((b) => b.id))
    for (const id of [...blocked.keys()]) if (!ids.has(id)) blocked.delete(id)
    const byId = new Map(active.map((b) => [b.id, b]))
    for (const o of out.outcomes) {
      if (!o.failClosed) {
        blocked.delete(o.basketId)
        continue
      }
      let tick = o.tick
      if (tick === null || tick === undefined) {
        try {
          tick = basketTimeline(byId.get(o.basketId)).tickAt(clock())
        } catch {
          tick = null
        }
      }
      const e = blocked.get(o.basketId)
      if (!e) {
        blocked.set(o.basketId, { reason: o.reason, since: nowMs, lastTick: tick, streak: 1, alerted: false })
        continue
      }
      e.reason = o.reason
      if (tick === null || tick === e.lastTick) continue
      if (e.lastTick !== null && tick === e.lastTick + 1) e.streak += 1
      else e.streak = 1
      e.lastTick = tick
      if (e.streak >= BLOCKED_TICKS_TO_ALERT && !e.alerted) {
        e.alerted = true
        out.events.push({ kind: "basket-blocked", basketId: o.basketId, reason: o.reason, ticks: e.streak, since: e.since })
      }
    }
  }

  /**
   * [goal 162 C, owner decision 2026-12-11] The stopped legs of one active basket (the coordinator's own rule, isStoppedLeg):
   * counted on the line (`stopped=N`, legs), and ONE event per basket and process, the first time one is seen: the basket,
   * each stopped leg's index and its order's status (one of three words), nothing else.
   */
  function stoppedLegs(basket, legRows, out) {
    const stopped = []
    for (const i of LEGS) {
      const row = legRows.find((r) => r.basket_id === basket.id && String(r.order_hash).toLowerCase() === legHashOf(basket, i))
      if (row && isStoppedLeg({ status: row.status, done: row.dca_executed, n: basket[`leg${i}_n`] })) stopped.push({ leg: i, status: row.status })
    }
    out.stats.stopped += stopped.length
    if (stopped.length === 0 || stoppedAlerted.has(basket.id)) return
    stoppedAlerted.add(basket.id)
    if (stoppedAlerted.size > ANNOUNCED_MAX) stoppedAlerted.delete(stoppedAlerted.values().next().value)
    out.events.push({ kind: "basket-leg-stopped", basketId: basket.id, legs: stopped })
  }

  /** D.3: one announcement per new basket (all three legs read, none executed), once per process. */
  function newBasket(basket, rows, out) {
    if (announced.has(basket.id)) return
    announced.add(basket.id)
    if (announced.size > ANNOUNCED_MAX) announced.delete(announced.values().next().value)
    if (rows.every((r) => r.dca_executed === 0)) out.events.push({ kind: "new-basket", basket, legs: rows })
  }

  /**
   * D.3: a leg whose row counts more fills than the journal has picks for it (a leg that took the ordinary path). The
   * journal was read BEFORE the leg rows, so a pick stored and executed by another process in between looks missing:
   * the basket's journal is read again, and only a count still short is an event (once per leg and fill count).
   */
  async function legsWithoutPick(basket, own, rows, journalRows, wrote, out, late = () => false) {
    const fillsOf = own.map((h) => rows.find((r) => String(r.order_hash).toLowerCase() === h)?.dca_executed ?? 0)
    const picksOf = (ticks) => {
      const byTick = new Map()
      for (const r of ticks) byTick.set(r.tick, Array.isArray(r.picks) ? r.picks : [])
      const counts = [0, 0, 0]
      for (const picks of byTick.values()) for (const p of picks) if (LEGS.includes(p?.leg)) counts[p.leg] += 1
      return counts
    }
    const stored = [...journalRows, ...wrote.filter((w) => w.table === "basket_ticks").map((w) => w.row)]
    let picks = picksOf(stored)
    if (!LEGS.some((i) => fillsOf[i] > picks[i])) return
    try {
      const again = await db.readJournals([basket.id])
      if (late()) return // [goal 158c §2] answered after the step's deadline: the step has returned; checked next cycle
      picks = picksOf(again.get(basket.id) ?? [])
    } catch (err) {
      if (late()) return
      out.stats.basketReadErrors++ // [goal 158b §2] a failed journal read: counted on the line (the cycle's read answered)
      const why = describe(err)
      log(`  baskets: ${shortId(basket.id)} counts more fills than picks; the journal could not be read again (${why}) -- checked next cycle`)
      return
    }
    for (const i of LEGS) {
      if (fillsOf[i] <= picks[i]) continue
      const key = `${basket.id}:${i}`
      if (unpickedAlerted.get(key) === fillsOf[i]) continue
      unpickedAlerted.set(key, fillsOf[i])
      if (unpickedAlerted.size > ANNOUNCED_MAX) unpickedAlerted.delete(unpickedAlerted.keys().next().value)
      log(`  baskets: ${shortId(basket.id)} leg ${i} has ${fillsOf[i]} fill(s) and ${picks[i]} stored pick(s) -- a leg executed with no stored pick`)
      out.events.push({ kind: "basket-leg-without-pick", basketId: basket.id, leg: i, fills: fillsOf[i], picks: picks[i] })
    }
  }

  /**
   * [goal 158c §3, audit A118b] executor.js: the basket step threw (an error none of its own paths answered). It counts
   * as a failed basket read, for the clock rule (basket_capable) and for the alert, exactly as any failed read: the run
   * of failed cycles grows, its start is kept or set, `basket-read-failing` may be due. Nothing is picked; the legs stay
   * held by the last good read. `why`: what the alert names as the last failure (never an error's message). With the
   * tables not active there is nothing to read: an empty answer, nothing counted. Never throws.
   * @param {{ nowMs: number, why: string }} p
   */
  function thrown({ nowMs, why }) {
    const out = answer()
    if (!tables.active()) return out
    out.stats.basketReadErrors = 1
    return settle(out, why, nowMs)
  }

  return {
    run,
    read,
    thrown,
    /** [goal 158c §1] The most recent basket read of this process, { at (ms, when asked), ok }, or null (none yet). */
    get lastRead() {
      return lastRead
    },
    /** [goal 158c §1] When the run of failed basket reads began (ms), or null: the most recent read answered. */
    get failingSince() {
      return failingSince
    },
    /** [goal 162 D] Has the step hit its deadline for BASKET_STEP_SLOW_MS with no due basket decided (the run is not over). */
    get stepSlow() {
      return stepSlow()
    },
    /** [goal 158c §1] Is a basket read due: none yet, or the last one asked at least `everyMs` before `nowMs`. */
    readDue(nowMs, everyMs = BASKET_READ_EVERY_MS) {
      return lastRead === null || nowMs - lastRead.at >= everyMs
    },
    /** The leg hashes of the last good read (null: never read). */
    get legHashes() {
      return legHashes
    },
    /** [goal 158b §2] The active baskets of the last good read (null: never read), and the cycles in a row that failed. */
    get lastGoodCount() {
      return lastGoodCount
    },
    get failingCycles() {
      return failingCycles
    },
    /**
     * D.2: the last blocked reason of each basket still blocked (id prefix, reason, since, blocked ticks in a row), the
     * longest-blocked first, at most BLOCKED_REPORT_MAX of them; `total` is how many are blocked.
     */
    blockedReport() {
      const list = [...blocked.entries()]
        .sort((a, b) => a[1].since - b[1].since)
        .slice(0, BLOCKED_REPORT_MAX)
        .map(([id, e]) => ({ basket: shortId(id), reason: e.reason, since: new Date(e.since).toISOString(), ticks: e.streak }))
      return { total: blocked.size, list }
    },
  }
}
