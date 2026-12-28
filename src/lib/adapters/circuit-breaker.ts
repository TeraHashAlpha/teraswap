// [CB-01] Circuit breaker per DEX adapter — prevents hammering failed APIs
// States: CLOSED (normal) → OPEN (blocking) → HALF_OPEN (testing) → CLOSED
//
// Separate from source-monitor.ts (telemetry/UI) — this is active flow control.
// In-memory state: resets on Vercel cold start, rebuilds in ~3 failures (~90s).
//
// [P112/M-02] Cold-start pre-seed: on first use, the registry asks the
// source-state-machine for every source's persisted health and force-opens
// any breaker whose KV state is `disabled` or `degraded`. That collapses the
// recovery window from ~90s (3 failures × ~30s) to ~0s for sources already
// known to be unhealthy. KV failures degrade silently to the CLOSED default
// — never blocking the hot path on a KV read.

import { DEFAULT_CHAIN_ID } from '@/lib/chains/registry'

// ── Types & Config ──────────────────────────────────────────

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

/**
 * [SPRINT-9S S3] Per-chain breaker key. A source failing on one chain must not open the
 * breaker for the same source on another chain (e.g. a Bebop outage on Base must not block
 * Bebop on mainnet). Mainnet (DEFAULT_CHAIN_ID) keeps the BARE source name, so its breaker
 * state, the KV pre-seed (keyed by source id) and the dashboard entries are byte-identical to
 * before; every other chain gets a `name:chainId` suffix for an isolated breaker.
 */
export function circuitKey(name: string, chainId?: number): string {
  return chainId === undefined || chainId === DEFAULT_CHAIN_ID ? name : `${name}:${chainId}`
}

export interface CircuitBreakerConfig {
  /** Consecutive failures before opening circuit */
  failureThreshold: number
  /** Time in ms to wait before testing again (OPEN → HALF_OPEN) */
  cooldownMs: number
  /** Max test requests in HALF_OPEN before deciding */
  halfOpenMaxAttempts: number
  /**
   * [fix/zerox-quote-hygiene T4] Cooldown applied when a failure is
   * classified as HTTP 429 (see classifyFailure/onFailure below). Longer
   * than `cooldownMs` because a 429 is the upstream explicitly asking us
   * to back off — 3 quick retries (the normal failureThreshold path)
   * would just draw a second/third 429 and dig the hole deeper. Used only
   * when the upstream response carries no `Retry-After` value; when it
   * does, that value wins (see onFailure).
   */
  rateLimitCooldownMs: number
}

export const DEFAULT_CB_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 3,
  cooldownMs: 60_000,     // 60 seconds
  halfOpenMaxAttempts: 1,
  rateLimitCooldownMs: 300_000, // 5 minutes — see rateLimitCooldownMs doc above
}

// ── [dead-sources-are-loud] Failure classification ──────────
//
// onFailure() used to log the transition (OPEN/HALF_OPEN) without the
// reason — the error was in hand and dropped, so a source that had been
// 401ing for weeks produced nothing but "test failed" in the logs. This
// classifies the error into a short, bounded label + HTTP status (when
// present) WITHOUT ever emitting the raw error message: adapter error
// messages can carry response bodies or (in a crafted case) a URL with a
// query string, and neither belongs in a log line.
export interface FailureClassification {
  errorClass: string
  status?: number
  /**
   * [fix/zerox-quote-hygiene T4] Upstream-requested backoff, in ms, when the
   * adapter could read a `Retry-After` header off a 429 response (see
   * zerox.ts). Undefined when absent — callers fall back to
   * rateLimitCooldownMs.
   */
  retryAfterMs?: number
}

// 3-digit token with a non-word boundary on both sides — matches "0x 401"
// or "Odos 502: ..." but not a run of digits like "chain 42161" (no boundary
// between adjacent digits) or a status baked into an alphanumeric key.
const HTTP_STATUS_RE = /\b([1-5]\d{2})\b/
// [T4] Adapters that can read a Retry-After header embed it in the thrown
// error message as `retryAfterMs=<n>` (see zerox.ts) — every other adapter's
// message simply won't match, so retryAfterMs stays undefined for them.
const RETRY_AFTER_RE = /retryAfterMs=(\d+)/

export function classifyFailure(err: unknown): FailureClassification {
  if (!(err instanceof Error)) return { errorClass: 'UnknownError' }
  const msg = err.message
  const statusMatch = msg.match(HTTP_STATUS_RE)
  const status = statusMatch ? Number(statusMatch[1]) : undefined
  const retryAfterMatch = msg.match(RETRY_AFTER_RE)
  const retryAfterMs = retryAfterMatch ? Number(retryAfterMatch[1]) : undefined

  if (msg === 'Timeout') return { errorClass: 'TimeoutError' }
  if (/invalid response \(non-json\)/i.test(msg)) return { errorClass: 'ParseError' }
  if (/<!doctype|<html/i.test(msg)) return { errorClass: 'HTMLResponse', status }
  if (status !== undefined) return { errorClass: 'HttpError', status, retryAfterMs }
  if (/failed to fetch|network ?error|econnrefused|enotfound/i.test(msg)) return { errorClass: 'NetworkError' }
  return { errorClass: 'UpstreamError' }
}

function formatFailureSuffix(err: unknown): string {
  const { errorClass, status } = classifyFailure(err)
  return status !== undefined ? `${errorClass} ${status}` : errorClass
}

// ── CircuitBreaker class ────────────────────────────────────

export class CircuitBreaker {
  readonly name: string
  private state: CircuitState = 'CLOSED'
  private consecutiveFailures = 0
  private lastFailureAt = 0
  /** [feat/retire-force-mev C3] HTTP status of the last failure (classifyFailure), so the monitor can tell a 429 from other failures. */
  private lastFailureStatus: number | undefined = undefined
  private halfOpenAttempts = 0
  private config: CircuitBreakerConfig
  /**
   * [T4] The cooldown actually in effect for the CURRENT open period.
   * Normally equals config.cooldownMs; a 429 failure overrides it (to
   * config.rateLimitCooldownMs, or the upstream's own Retry-After when
   * present) for that one open period, then it resets.
   */
  private currentCooldownMs: number

  constructor(name: string, config: Partial<CircuitBreakerConfig> = {}) {
    this.name = name
    this.config = { ...DEFAULT_CB_CONFIG, ...config }
    this.currentCooldownMs = this.config.cooldownMs
  }

  /**
   * Check if circuit is OPEN (blocking requests).
   * Side effect: transitions OPEN → HALF_OPEN when cooldown has elapsed.
   */
  isOpen(): boolean {
    if (this.state === 'OPEN') {
      if (Date.now() - this.lastFailureAt >= this.currentCooldownMs) {
        this.state = 'HALF_OPEN'
        console.log(`[CB] ${this.name}: OPEN → HALF_OPEN (cooldown elapsed)`)
        return false // Allow test request
      }
      return true // Still blocking
    }
    // HALF_OPEN: allow test requests
    // CLOSED: normal operation
    return false
  }

  /** Record a successful call — may close a HALF_OPEN circuit. */
  onSuccess(): void {
    if (this.state === 'HALF_OPEN') {
      this.state = 'CLOSED'
      console.log(`[CB] ${this.name}: HALF_OPEN → CLOSED (test succeeded)`)
    }
    this.consecutiveFailures = 0
    this.halfOpenAttempts = 0
    this.currentCooldownMs = this.config.cooldownMs
  }

  /**
   * Record a failed call — may open the circuit.
   * [dead-sources-are-loud] `err` is optional so existing direct callers
   * (tests, the [SPRINT-9S S3] per-chain tests) keep working; passing it
   * puts the reason on the OPEN transition log line.
   *
   * [T4 / fix/zerox-quote-hygiene] A 429 is NOT run through the normal
   * failureThreshold counting — the upstream has explicitly told us to
   * back off, so the very first 429 opens the circuit immediately (no
   * 2 more failures needed first) with the longer rate-limit cooldown
   * (config.rateLimitCooldownMs, or the upstream's own Retry-After when
   * the adapter could read one — see classifyFailure). This applies from
   * CLOSED or HALF_OPEN alike, since a 429 during a HALF_OPEN probe is
   * just as clear a "not yet" signal as one during normal traffic.
   */
  onFailure(err?: unknown): void {
    this.consecutiveFailures++
    this.lastFailureAt = Date.now()

    const { status, retryAfterMs } = classifyFailure(err)
    this.lastFailureStatus = status
    if (status === 429) {
      this.currentCooldownMs = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : this.config.rateLimitCooldownMs
      const wasOpen = this.state === 'OPEN'
      this.state = 'OPEN'
      this.halfOpenAttempts = 0
      if (!wasOpen) {
        console.warn(
          `[CB] ${this.name}: → OPEN immediately (429) — cooldown ${this.currentCooldownMs}ms` +
          (retryAfterMs ? ' (honoring Retry-After)' : ''),
        )
      }
      return
    }

    if (this.state === 'HALF_OPEN') {
      this.halfOpenAttempts++
      if (this.halfOpenAttempts >= this.config.halfOpenMaxAttempts) {
        this.state = 'OPEN'
        this.currentCooldownMs = this.config.cooldownMs
        console.warn(`[CB] ${this.name}: HALF_OPEN → OPEN (test failed) — ${formatFailureSuffix(err)}`)
        this.halfOpenAttempts = 0
      }
    } else if (this.state === 'CLOSED') {
      if (this.consecutiveFailures >= this.config.failureThreshold) {
        this.state = 'OPEN'
        this.currentCooldownMs = this.config.cooldownMs
        console.warn(`[CB] ${this.name}: CLOSED → OPEN (${this.consecutiveFailures} consecutive failures) — ${formatFailureSuffix(err)}`)
      }
    }
  }

  /**
   * [P112/M-02] Drive the breaker to OPEN without waiting for the failure
   * threshold. Used by initFromKV() to align the in-memory state with a
   * persistent "this source is unhealthy" signal from KV on cold start.
   *
   * Sets consecutiveFailures to the threshold so the diagnostic info
   * surfaces the right count, and lastFailureAt to now so the normal
   * cooldown timer applies — the next request after cooldownMs probes
   * the upstream again via the HALF_OPEN transition.
   */
  forceOpen(reason: string): void {
    this.state = 'OPEN'
    this.consecutiveFailures = this.config.failureThreshold
    this.lastFailureAt = Date.now()
    this.currentCooldownMs = this.config.cooldownMs
    console.warn(`[CB] ${this.name}: pre-seeded OPEN from KV (${reason})`)
  }

  /** Current state */
  getState(): CircuitState {
    return this.state
  }

  /** Debugging/metrics info */
  getInfo() {
    const cooldownRemaining = this.state === 'OPEN'
      ? Math.max(0, this.currentCooldownMs - (Date.now() - this.lastFailureAt))
      : 0
    return {
      name: this.name,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      lastFailureAt: this.lastFailureAt,
      lastFailureStatus: this.lastFailureStatus,
      cooldownRemaining,
    }
  }
}

// ── Registry ────────────────────────────────────────────────

const breakers = new Map<string, CircuitBreaker>()

/** Get or create circuit breaker for a source */
export function getCircuitBreaker(name: string, config?: Partial<CircuitBreakerConfig>): CircuitBreaker {
  let cb = breakers.get(name)
  if (!cb) {
    cb = new CircuitBreaker(name, config)
    breakers.set(name, cb)
  }
  return cb
}

/** Get all circuit breaker states (for metrics/dashboard) */
export function getAllCircuitStates(): Array<ReturnType<CircuitBreaker['getInfo']>> {
  return Array.from(breakers.values()).map(cb => cb.getInfo())
}

/**
 * [fix/monitor-self-source-alerts] Mainnet sources whose breaker is OPEN right now (after the KV
 * pre-seed). Read via the PURE getState() — never isOpen() — so asking does not flip OPEN → HALF_OPEN
 * and the monitor never becomes the half-open probe of a source that is backing off (a 429'd source
 * would otherwise be re-hit by the quorum the instant its cooldown elapses). Real user traffic is the
 * only thing that half-opens a breaker.
 */
export async function getOpenBreakerSources(): Promise<string[]> {
  await ensureInitialized()
  return Array.from(breakers.values())
    .filter(cb => cb.getState() === 'OPEN' && !cb.name.includes(':'))
    .map(cb => cb.name)
}

/**
 * [goal 199 R3] The state of one breaker, after the KV pre-seed. Pure like getOpenBreakerSources: reading it never half-opens the
 * breaker, so whoever asks does not become the source's test request.
 */
export async function getBreakerState(name: string): Promise<CircuitState> {
  await ensureInitialized()
  return breakers.get(name)?.getState() ?? 'CLOSED'
}

/** Reset all circuit breakers (for testing) */
export function resetAllCircuitBreakers(): void {
  breakers.clear()
  // [P112/M-02] Also clear the lazy-init cache so tests can drive a
  // fresh boot. Without this, the second test in a file would short-
  // circuit on the cached promise from the first.
  initPromise = null
}

// ── [P112/M-02] KV pre-seed ─────────────────────────────────

/**
 * Read every persisted source status from KV and pre-open any breaker
 * whose state is `disabled` or `degraded`. Active sources are left to
 * be created on first use (default CLOSED).
 *
 * Errors are swallowed with a console.warn — the hot path can never
 * block on KV. The result is best-effort accuracy: when KV is healthy
 * we eliminate the 3-failure warm-up; when it isn't, we fall back to
 * the pre-P112 behaviour. Dynamic import of source-state-machine keeps
 * the dependency graph one-way (state machine → breaker is fine; the
 * breaker importing the state machine eagerly would create a cycle
 * via monitoring-loop).
 */
export async function initFromKV(): Promise<void> {
  try {
    const { getAllStatuses } = await import('@/lib/source-state-machine')
    const statuses = await getAllStatuses()
    for (const status of statuses) {
      if (status.state === 'active') continue
      const cb = getCircuitBreaker(status.id)
      cb.forceOpen(`kv state=${status.state}`)
    }
  } catch (err) {
    console.warn(
      '[CB] initFromKV failed; defaulting all breakers to CLOSED:',
      err instanceof Error ? err.message : err,
    )
  }
}

/**
 * Cached promise for the cold-start init. Shared across all callers so
 * concurrent requests on a fresh Lambda await the same KV round-trip
 * instead of each firing their own. Reset by resetAllCircuitBreakers()
 * for the test suite.
 */
let initPromise: Promise<void> | null = null

/**
 * Ensure pre-seed init has run at least once. Lazy + idempotent: the
 * first caller drives the KV read; everyone else races to the same
 * resolved promise.
 */
function ensureInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = initFromKV()
  }
  return initPromise
}

// ── Wrapper ─────────────────────────────────────────────────

/**
 * Wrap an adapter call with circuit breaker protection.
 * If circuit is OPEN, rejects immediately without calling the adapter.
 * Records success/failure to transition states.
 *
 * [P112/M-02] Awaits the lazy KV pre-seed before the OPEN check so the
 * very first request after a cold start sees the persisted state. The
 * pre-seed is a single KV read shared across all concurrent callers —
 * adds one round-trip to the cold-start path, no overhead on warm.
 *
 * [SPRINT-9F backlog] no-route vs failure convention — the breaker recognises
 * THREE outcomes, not two:
 *   • throw            → real failure  → onFailure() (may OPEN the breaker)
 *   • resolved value   → success       → onSuccess() (resets / may CLOSE)
 *   • resolved null/undefined → no-route → NEUTRAL: touch neither counter.
 * Adapters return `null` for a legitimate no-route (the upstream answered
 * but has no quote for this pair/size — bebop.ts:82 — or a deliberate
 * off-chain skip — curve.ts:307/312). That is NOT a failure, so it must
 * not trip the breaker; but it is NOT proof of health either, so it must
 * not reset a real failure streak (which onSuccess() would, masking a
 * source sliding toward OPEN). Keeping it neutral makes the breaker count
 * ONLY real failures. Non-nullable callers are unaffected (a value is
 * always a success).
 */
export async function withCircuitBreaker<T>(
  name: string,
  fn: () => Promise<T>,
  config?: Partial<CircuitBreakerConfig>,
): Promise<T> {
  await ensureInitialized()
  const cb = getCircuitBreaker(name, config)

  if (cb.isOpen()) {
    throw new Error(`[CB] ${name}: circuit is OPEN — skipping request`)
  }

  try {
    const result = await fn()
    // A resolved null/undefined is a no-route → NEUTRAL (see doc above).
    if (result != null) cb.onSuccess()
    return result
  } catch (err) {
    cb.onFailure(err)
    throw err
  }
}
