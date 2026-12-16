import {
  FEE_COLLECTOR_ADDRESS,
  DISABLED_SOURCES,
  DEFAULT_SLIPPAGE,
  QUOTE_TIMEOUT_MS,
  PERMIT2_ADDRESS,
  COW_VAULT_RELAYER,
  COW_SETTLEMENT,
  ODOS_ROUTER_V3,
  UNISWAP_SWAP_ROUTER_02,
  BEBOP_JAM_SETTLEMENT,
  BEBOP_BALANCE_MANAGER,
  ZEROX_ALLOWANCE_HOLDER,
  type AggregatorName,
} from './constants'
import { globalLimiter } from './rate-limiter'
import { getQuote as getCachedQuote, setQuote as setCachedQuote, quoteCacheKey } from './quote-cache'
import {
  ADAPTER_REGISTRY,
  withTimeout,
  friendlyError,
  isNoRouteError,
} from './adapters'
import { errorDetailForLog } from './sanitize-error'
import { withCircuitBreaker, getCircuitBreaker, getAllCircuitStates, circuitKey } from './adapters/circuit-breaker'
import { withSwapBuildRetry } from './adapters/swap-build-retry'
import { applyLowQuorumSanityWithReference, getLowQuorumMaxDeviationBps } from './quote-quorum'
import { checkRateLimit, ZEROX_QUOTE_BUILD_MINUTE_LIMIT, ZEROX_QUOTE_BUILD_HOUR_LIMIT } from './kv-rate-limiter'
import { recordQuoteBuildAttempt, classifyQuoteBuildOutcome } from './quote-build-monitor'

// [CHORE-QUOTE-QUORUM / W7-L-02] Count display demotions/drops per source so
// the monitor's outlier detector can page on a systematic mis-scale (the
// OpenOcean class). Server-only deps (KV) ⇒ window-guarded dynamic import,
// fire-and-forget, fail-open — never blocks or breaks the quote path.
function recordDisplayDrops(dropped: NormalizedQuote[]): void {
  if (typeof window !== 'undefined' || dropped.length === 0) return
  void import('./source-health-monitor')
    .then(m => Promise.all(dropped.map(d => m.recordQuoteDisplayDrop(d.source))))
    .catch(() => { /* observability is best-effort */ })
}
import { ROUTER_WHITELIST_BY_CHAIN } from './chains/routers'
import { isSourceRouter } from './chains/source-routers'
import { DEFAULT_CHAIN_ID, getChainConfig } from './chains/registry'
import { isSequencerUp, SequencerDownError } from './chains/sequencer-check'
import { getPublicClientForChain } from './chains/clients'
import { getFeeIncompatibleSources } from './chains/activation'
import { serverRpcEnvUrl, browserRpcEnvUrl } from './rpc-env'
import type { NormalizedQuote, MetaQuoteResult, QuoteMeta, QuoteParams, DEXAdapter } from './adapters'

// ── Re-exports (preserve all existing public API) ───────
export type { NormalizedQuote, MetaQuoteResult, FeeTierCandidate, FeeTierDetection, QuoteMeta, CowQuoteMeta, UniswapV3QuoteMeta, GenericQuoteMeta } from './adapters'
export { submitCowOrder, pollCowOrderStatus, detectUniswapV3FeeTier } from './adapters'
export { SequencerDownError } from './chains/sequencer-check'
export { getAllCircuitStates }

// [SPRINT-9D] Friendly per-source labels for the "no valid quotes" error,
// keyed by AggregatorName so attribution survives reordering and source counts.
// Partial: only the quote sources need a label; anything else falls back to the
// raw source name.
const SOURCE_ERROR_LABELS: Partial<Record<AggregatorName, string>> = {
  '1inch': '1inch', '0x': '0x', velora: 'Velora', odos: 'Odos', kyberswap: 'KyberSwap',
  cowswap: 'CoW', uniswapv3: 'Uniswap V3', openocean: 'OpenOcean', sushiswap: 'SushiSwap',
  balancer: 'Balancer', curve: 'Curve', bebop: 'Bebop',
}

/**
 * [SPRINT-9F backlog] How a settled adapter quote maps to a source-monitor
 * record. THREE outcomes, mirroring the circuit-breaker convention:
 *   • rejected                     → failure (real error: HTTP/parse/timeout)
 *   • resolved null                → no_route (the upstream answered but has no
 *     quote for this pair/size — a legitimate absence, NOT a failure)
 *   • resolved usable amount       → success
 *   • resolved present-but-unusable amount (0 / non-numeric) → 'Zero output'
 *     failure (a data-integrity miss, distinct from a no-route)
 *
 * Pure and total: never throws (a non-numeric `toAmount` is caught and treated
 * as 'Zero output'), so it can't abort the best-effort monitoring loop.
 */
export type AdapterPing =
  | { kind: 'success' }
  | { kind: 'no_route' }
  | { kind: 'failure'; error: string }

export function classifyAdapterResult(
  r: PromiseSettledResult<NormalizedQuote | null>,
): AdapterPing {
  if (r.status === 'rejected') return { kind: 'failure', error: String(r.reason) }
  const v = r.value
  if (v == null) return { kind: 'no_route' }
  try {
    if (v.toAmount && BigInt(v.toAmount) > 0n) return { kind: 'success' }
  } catch {
    /* non-numeric toAmount → fall through to the 'Zero output' failure */
  }
  return { kind: 'failure', error: 'Zero output' }
}

// ══════════════════════════════════════════════════════════
//  META-AGGREGATOR ORCHESTRATOR
// ══════════════════════════════════════════════════════════

/**
 * Fetch quotes from ALL 11 sources in parallel,
 * normalize, sort by best net output.
 */
export async function fetchMetaQuote(
  src: string,
  dst: string,
  amount: string,
  srcDecimals: number = 18,
  dstDecimals: number = 18,
  excludeSources?: string[],
  /** [P217] Target chain. Omitted → mainnet (DEFAULT_CHAIN_ID), so existing
   *  callers (which don't pass it) keep mainnet behaviour exactly. */
  chainId?: number,
): Promise<MetaQuoteResult> {
  // [E-2 / REVIEW-QUALITY-2026-06-11] L2 sequencer-uptime gate on the QUOTE path.
  // The P218 gate protected the Chainlink price READ; quote sourcing was
  // independent, so a down/recovering sequencer could still serve L2 quotes
  // against stale liquidity. Refuse to quote any non-mainnet chain whose
  // sequencer is not confirmed up (isSequencerUp = down→false, recovery grace
  // window→false, RPC error→false fail-safe; result cached 30s). Placed BEFORE
  // the quote cache so cached quotes also stop the moment the check flips.
  // Mainnet is byte-identical: the gate is never consulted for chainId 1/omitted.
  if (chainId != null && chainId !== DEFAULT_CHAIN_ID) {
    const seqUp = await isSequencerUp(chainId, getPublicClientForChain(chainId))
    if (!seqUp) {
      console.warn(`[E-2] Quote refused: chain ${chainId} sequencer down or in grace period`)
      throw new SequencerDownError(chainId)
    }
  }

  // [P188] Server-side cache — check BEFORE the rate limiter so a
  // cache hit never costs a token in the outbound budget.
  const cacheKey = quoteCacheKey({ src, dst, amount, srcDecimals, dstDecimals, excludeSources, chainId })
  const cached = getCachedQuote(cacheKey)
  if (cached) return cached

  // Rate limit: max 120 global requests/min (P187)
  if (!globalLimiter.allow('meta_quote')) {
    throw new Error('Rate limited: too many requests. Please wait a moment.')
  }

  // All available sources from adapter registry
  const allSources = ADAPTER_REGISTRY
    .filter(a => {
      if (DISABLED_SOURCES[a.name]) {
        console.info(`[SOURCE] ${a.name} disabled: ${DISABLED_SOURCES[a.name]}`)
        return false
      }
      return true
    })
    .map(a => ({
      name: a.name,
      fetch: () => a.fetchQuote({ src, dst, amount, srcDecimals, dstDecimals, chainId }) as Promise<NormalizedQuote>,
    }))

  // [CB-01] Skip sources with OPEN circuit breaker
  const cbFiltered = allSources.filter(s => {
    const cb = getCircuitBreaker(circuitKey(s.name, chainId)) // [9S S3] per-chain breaker
    return !cb.isOpen() // isOpen() handles OPEN → HALF_OPEN transition internally
  })

  // NOTE: FEE_INCOMPATIBLE_SOURCES (0x, CoW) are NOT filtered from quotes.
  // They still appear so users can choose them (e.g. CoW, an ordinary source since feat/retire-force-mev).
  // Fee collection is skipped at execution time via usesFeeCollector() check.
  const excludeSet = excludeSources ? new Set(excludeSources.map(s => s.toLowerCase())) : null
  const activeSources = excludeSet
    ? cbFiltered.filter(s => !excludeSet.has(s.name.toLowerCase()))
    : cbFiltered

  const sourceNames: AggregatorName[] = activeSources.map(s => s.name)
  const startTime = Date.now()
  const results = await Promise.allSettled(
    activeSources.map(s =>
      withCircuitBreaker(circuitKey(s.name, chainId), () => withTimeout(s.fetch(), QUOTE_TIMEOUT_MS))
    )
  )
  const elapsed = Date.now() - startTime

  // ── Source monitoring: record success / failure / no-route per aggregator ──
  try {
    const { recordSourcePing, recordSourceNoRoute } = await import('./source-monitor')
    results.forEach((r, i) => {
      const name = sourceNames[i]
      // [SPRINT-9F backlog] classifyAdapterResult distinguishes a legitimate
      // no-route (adapter resolved null) from a real failure and from a
      // present-but-unusable amount ('Zero output'). A no-route is recorded as
      // NOT-a-failure, matching the circuit breaker's neutral treatment — so it
      // never inflates the failure / consecutive-failure counters.
      const ping = classifyAdapterResult(r)
      if (ping.kind === 'success') recordSourcePing(name, true, elapsed)
      else if (ping.kind === 'no_route') recordSourceNoRoute(name, elapsed)
      else recordSourcePing(name, false, elapsed, ping.error)
    })
  } catch { /* monitoring is best-effort */ }

  const quotes: NormalizedQuote[] = results
    .filter((r): r is PromiseFulfilledResult<NormalizedQuote> => r.status === 'fulfilled')
    .map((r) => r.value)
    .filter((q) => {
      try {
        return q.toAmount && BigInt(q.toAmount) > 0n
      } catch {
        return false
      }
    })

  if (quotes.length === 0) {
    // Build a helpful error from the individual failures. [SPRINT-9D] Attribute
    // each error to its ACTUAL source via sourceNames[i] (results[i] ↔
    // activeSources[i] ↔ sourceNames[i]). The previous hardcoded positional
    // array indexed the FILTERED-rejected list, so it misattributed errors once
    // any source was excluded/circuit-open, and had no slot for the 12th source.
    const errors = results
      .map((r, i): string | null =>
        r.status === 'rejected'
          ? friendlyError(SOURCE_ERROR_LABELS[sourceNames[i]] ?? sourceNames[i] ?? 'Unknown', r.reason)
          : null,
      )
      .filter((e): e is string => e !== null)
    const allTimeout = errors.every(e => e.includes('timed out'))
    const allNetwork = errors.every(e => e.includes('Network error'))
    if (allTimeout) throw new Error('All sources timed out. Check your connection and try again.')
    if (allNetwork) throw new Error('Network error. Check your internet connection.')
    throw new Error(`No valid quotes. ${errors[0] || 'Try a different pair or amount.'}`)
  }

  // ── Gas-aware sorting ──
  quotes.sort((a, b) => {
    try {
      const aOut = BigInt(a.toAmount)
      const bOut = BigInt(b.toAmount)

      if (a.gasUsd > 0 || b.gasUsd > 0) {
        const gasDiffUsd = a.gasUsd - b.gasUsd
        const diff = bOut - aOut
        if (diff !== 0n) return diff > 0n ? 1 : -1
        return gasDiffUsd > 0 ? 1 : gasDiffUsd < 0 ? -1 : 0
      }

      const diff = bOut - aOut
      return diff > 0n ? 1 : diff < 0n ? -1 : 0
    } catch {
      return 0
    }
  })

  // ── [CHORE-QUOTE-QUORUM / W7-L-02] Low-quorum sanity band ──
  // With <3 responders the 3×-median filter below cannot discriminate (n=2 ⇒
  // threshold = 1.5×max), so bound the winner to the runner-up instead.
  // [CHORE-QUORUM-LOWCONFIDENCE-FIX] A demoted winner means the runner-up
  // becomes the PRESENTED best — i.e. the quote the user is steered to sign;
  // this is execution-selection-adjacent, not merely cosmetic. The execution
  // gates (SC-04 / R1 / on-chain minimumOutput) are untouched by design and
  // still gate whatever quote is executed.
  // [CHORE-QUORUM-REFERENCE-CONFIRMED-DEMOTION / NEW2-M-01] The pairwise band
  // alone cannot tell "winner too high" from "runner-up too low", so a band
  // trip no longer demotes by itself: an external reference (the existing #18
  // Chainlink / #248 DefiLlama plumbing, resolved lazily ONLY on a trip) must
  // confirm the WINNER is the outlier. Reference confirms the winner → kept,
  // a low-balling runner-up achieves nothing; no reference → lowConfidence
  // flag without reordering.
  let displayQuotes = quotes
  let lowConfidence: boolean | undefined
  if (quotes.length < 3) {
    const sanity = await applyLowQuorumSanityWithReference(quotes, {
      src, dst, amount, srcDecimals, dstDecimals, chainId,
    })
    displayQuotes = sanity.quotes
    lowConfidence = sanity.lowConfidence || undefined
    if (sanity.demoted.length > 0) {
      console.warn(
        `[quote-quorum] demoted low-quorum display outlier(s): ` +
        sanity.demoted.map(d => `${d.source}=${d.toAmount}`).join(', ') +
        ` (band ${getLowQuorumMaxDeviationBps()} bps vs runner-up` +
        (sanity.reference ? `; ${sanity.reference.source} reference confirmed the demotion` : '') +
        ')',
      )
      recordDisplayDrops(sanity.demoted)
    }
  }

  // ── Outlier detection ──
  if (displayQuotes.length >= 2) {
    const amounts = displayQuotes.map(q => { try { return BigInt(q.toAmount) } catch { return 0n } })
    const sorted = [...amounts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const mid = Math.floor(sorted.length / 2)
    const median = sorted.length % 2 === 0
      ? (sorted[mid - 1] + sorted[mid]) / 2n
      : sorted[mid]
    if (median > 0n) {
      const threshold = median * 3n
      const filtered = displayQuotes.filter(q => {
        try {
          return BigInt(q.toAmount) <= threshold
        } catch {
          return true
        }
      })
      // [CHORE-QUOTE-QUORUM] Feed the source-health outlier detector: quotes
      // the 3×-median filter drops here are invisible to H5's quorum-check
      // (it reads the post-filter result), so this counter is the only
      // systematic-mis-scale signal. Fire-and-forget, server-only, fail-open.
      if (filtered.length < displayQuotes.length) {
        recordDisplayDrops(displayQuotes.filter(q => !filtered.includes(q)))
      }

      // ── Cross-quote validation ──
      const CROSS_QUOTE_WARN_THRESHOLD = 0.05
      let crossQuoteDeviation: number | undefined
      let crossQuoteWarning = false

      if (filtered.length > 0) {
        try {
          const bestAmount = BigInt(filtered[0].toAmount)
          crossQuoteDeviation = Number(bestAmount - median) / Number(median)
          if (crossQuoteDeviation > CROSS_QUOTE_WARN_THRESHOLD) {
            crossQuoteWarning = true
          }
        } catch { /* ignore calculation errors */ }
      }

      if (filtered.length > 0) {
        const result: MetaQuoteResult = {
          best: filtered[0],
          all: filtered,
          fetchedAt: Date.now(),
          crossQuoteDeviation,
          crossQuoteWarning,
          lowConfidence,
        }
        setCachedQuote(cacheKey, result)
        return result
      }
    }
  }

  const result: MetaQuoteResult = {
    best: displayQuotes[0],
    all: displayQuotes,
    fetchedAt: Date.now(),
    lowConfidence,
  }
  setCachedQuote(cacheKey, result)
  return result
}

// ══════════════════════════════════════════════════════════
//  READ-ONLY PER-SOURCE QUOTE DIAGNOSTIC  [debug=sources]
// ══════════════════════════════════════════════════════════
//
// Admin-only ground truth for "which sources actually answer on chain X".
// It mirrors fetchMetaQuote's per-source execution — SAME adapter call, SAME
// chainId threading, SAME QUOTE_TIMEOUT_MS — but is deliberately READ-ONLY:
//   • It does NOT route through withCircuitBreaker (which records success/
//     failure and could flip a production breaker toward OPEN).
//   • It reads breaker state via the pure getInfo() snapshot, never isOpen()
//     (which transitions OPEN→HALF_OPEN as a side effect).
// It names each failure's CASE (not friendlyError, which drops the HTTP status)
// so missing-key (early throw) vs 401/403 vs no-route vs Timeout are all
// distinguishable. [goal 143 §2] A case, never the adapter's raw text: that
// goes to the server log (errorDetailForLog). See diagErrorCase.

/** One source's quote outcome. `error`/`toAmount` are mutually informative. */
export interface SourceDiagnostic {
  source: string
  status: 'ok' | 'error'
  toAmount?: string
  error?: string
  latencyMs: number
}

export interface QuoteSourcesDiagnostics {
  chainId: number
  sources: SourceDiagnostic[]
  env: {
    ONEINCH_API_KEY: boolean
    ZEROX_API_KEY: boolean
    ODOS_API_KEY: boolean
    NEXT_PUBLIC_BASE_RPC_URL: boolean
    /** `getChainConfig(chainId).rpc.primary` is a non-empty string. */
    rpcPrimaryConfigured: boolean
    /** Primary RPC answered eth_chainId within the probe window. null = not probed. */
    rpcReachable: boolean | null
  }
}

const RPC_PROBE_TIMEOUT_MS = 3_000

/**
 * [goal 143 §2 / A85 SEC-7, owner 2026-12-08 "HTTP fixed"] The texts a failed source can show in the diagnostic. The
 * adapter's own text (a provider URL, a key in a query string, an upstream body) used to be returned as it was, cut at
 * 200 characters; it now goes to the server log only.
 */
export const DIAG_ERROR_CASES = {
  timeout: 'timeout',
  network: 'network error',
  rateLimited: 'rate limited (429)',
  auth: 'auth rejected (401/403)',
  notConfigured: 'API key not configured',
  noRoute: 'no route or insufficient liquidity',
  upstream5xx: 'upstream server error (5xx)',
  other: 'other error: detail in the server log',
} as const

/** The fixed case for a source's failure. Reads the error only to pick the case; never returns its text. */
export function diagErrorCase(err: unknown): string {
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase()
  if (lower.includes('timeout') || lower.includes('timed out')) return DIAG_ERROR_CASES.timeout
  if (lower.includes('failed to fetch') || lower.includes('fetch failed') || lower.includes('networkerror') || lower.includes('network error')) {
    return DIAG_ERROR_CASES.network
  }
  if (/\b429\b/.test(lower) || lower.includes('rate limit')) return DIAG_ERROR_CASES.rateLimited
  if (/\b40[13]\b/.test(lower) || lower.includes('unauthorized') || lower.includes('forbidden')) return DIAG_ERROR_CASES.auth
  if (lower.includes('not configured')) return DIAG_ERROR_CASES.notConfigured
  if (isNoRouteError(lower)) return DIAG_ERROR_CASES.noRoute
  if (/\b5\d\d\b/.test(lower)) return DIAG_ERROR_CASES.upstream5xx
  return DIAG_ERROR_CASES.other
}

/** Read-only probe of a single adapter. Never mutates circuit-breaker state. */
async function probeSource(adapter: DEXAdapter, params: QuoteParams): Promise<SourceDiagnostic> {
  const source = adapter.name
  // Config-disabled → report without executing (reflects production's skip).
  if (DISABLED_SOURCES[source]) {
    return { source, status: 'error', error: `disabled: ${DISABLED_SOURCES[source]}`, latencyMs: 0 }
  }
  // Read-only breaker check: getInfo() and getState() are pure; only isOpen()
  // mutates (it transitions OPEN→HALF_OPEN once cooldown elapses), so never use it here.
  const cb = getCircuitBreaker(circuitKey(source, params.chainId)).getInfo() // [9S S3] per-chain breaker
  if (cb.state === 'OPEN' && cb.cooldownRemaining > 0) {
    return {
      source,
      status: 'error',
      error: `circuit breaker OPEN: skipped in production (cooldown ${cb.cooldownRemaining}ms)`,
      latencyMs: 0,
    }
  }
  const t0 = Date.now()
  try {
    // SAME call + SAME timeout as fetchMetaQuote, minus the state-mutating wrapper.
    const q = await withTimeout(adapter.fetchQuote(params), QUOTE_TIMEOUT_MS)
    const latencyMs = Date.now() - t0
    let positive = false
    try {
      positive = !!q && !!q.toAmount && BigInt(q.toAmount) > 0n
    } catch { /* non-numeric toAmount → treat as no usable quote */ }
    if (positive) {
      return { source, status: 'ok', toAmount: q!.toAmount, latencyMs }
    }
    return {
      source,
      status: 'error',
      error: q ? `no usable quote (toAmount=${q.toAmount ?? 'undefined'})` : 'null quote (no route)',
      toAmount: q?.toAmount,
      latencyMs,
    }
  } catch (err) {
    console.warn('[diag] source failed:', source, errorDetailForLog(err))
    return { source, status: 'error', error: diagErrorCase(err), latencyMs: Date.now() - t0 }
  }
}

/** Lightweight reachability probe (eth_chainId). Returns false on any failure.
 *  The URL is NEVER logged or returned — it can embed a provider key. */
async function probeRpcReachable(url: string): Promise<boolean> {
  try {
    const res = await withTimeout(
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      }),
      RPC_PROBE_TIMEOUT_MS,
    )
    if (!res.ok) return false
    const data = await res.json().catch(() => null)
    return !!(data && (data.result !== undefined || data.id !== undefined))
  } catch {
    return false
  }
}

/**
 * Run the read-only per-source diagnostic for `chainId`. Reports each source's
 * outcome (ok / raw error / latency / toAmount), env-var presence as booleans,
 * and the target chain's registry RPC status. Emits ONE presence log line —
 * booleans only, never a secret value.
 */
export async function diagnoseQuoteSources(
  src: string,
  dst: string,
  amount: string,
  srcDecimals: number,
  dstDecimals: number,
  chainId: number,
): Promise<QuoteSourcesDiagnostics> {
  const params: QuoteParams = { src, dst, amount, srcDecimals, dstDecimals, chainId }

  // Per-source probes run concurrently, mirroring fetchMetaQuote's fan-out.
  const sources = await Promise.all(ADAPTER_REGISTRY.map((a) => probeSource(a, params)))

  // Registry RPC status for the target chain. Resolve primary defensively.
  let rpcPrimary = ''
  try {
    // [FEAT-SERVER-RPC-ENV-SPLIT] Probe what the SERVER would use (RPC_URL_<id> first).
    rpcPrimary = serverRpcEnvUrl(chainId) || (getChainConfig(chainId).rpc.primary ?? '')
  } catch { /* unsupported chain → leave empty */ }
  const rpcPrimaryConfigured = rpcPrimary.trim().length > 0
  const rpcReachable = rpcPrimaryConfigured ? await probeRpcReachable(rpcPrimary) : null

  const env = {
    ONEINCH_API_KEY: !!process.env.ONEINCH_API_KEY,
    ZEROX_API_KEY: !!process.env.ZEROX_API_KEY,
    ODOS_API_KEY: !!process.env.ODOS_API_KEY,
    NEXT_PUBLIC_BASE_RPC_URL: !!browserRpcEnvUrl(8453),
    rpcPrimaryConfigured,
    rpcReachable,
  }

  // [req 4] One-line presence log — booleans ONLY, the secret values never leave.
  console.info('[quote-diagnostic] env presence', { chainId, ...env })

  return { chainId, sources, env }
}

// ══════════════════════════════════════════════════════════
//  FEE INTEGRITY VALIDATION
// ══════════════════════════════════════════════════════════

/**
 * Validate that the swap quote respects the expected fee deduction.
 */
export function validateFeeIntegrity(
  quoteToAmount: string,
  swapToAmount: string,
  source: AggregatorName,
): { valid: boolean; reason?: string } {
  const skipSources: AggregatorName[] = ['uniswapv3', 'curve', 'cowswap']
  if (skipSources.includes(source)) return { valid: true }

  const quoted = BigInt(quoteToAmount)
  const swapped = BigInt(swapToAmount)

  if (quoted <= 0n) return { valid: true }

  const tolerance = quoted * 2n / 100n
  if (swapped > quoted + tolerance) {
    return {
      valid: false,
      reason: `Fee integrity check failed for ${source}: swap output (${swapToAmount}) is unexpectedly higher than quoted (${quoteToAmount}). Partner fee may not be applied.`,
    }
  }

  return { valid: true }
}

// ══════════════════════════════════════════════════════════
//  SWAP DISPATCHER
// ══════════════════════════════════════════════════════════

// [fix/zerox-quote-hygiene T3] Thrown when the per-identity 0x quote-build
// cap (ZEROX_QUOTE_BUILD_MINUTE_LIMIT / _HOUR_LIMIT) is exceeded. Callers
// map this to a 429 with an actionable message — the swap itself is never
// blocked, since the caller already has other quotes to pick from (see
// fetchMetaQuote's fan-out); only 0x specifically is skipped for this request.
export class ZeroXQuoteCapExceededError extends Error {
  constructor() {
    super('0x quote-build cap exceeded for this identity: choose a different source and retry.')
    this.name = 'ZeroXQuoteCapExceededError'
  }
}

/**
 * [T3] Self-imposed ceiling on 0x FIRM /quote (swap-build) calls, scoped to
 * `callerIdentity` (client IP for the in-app /api/swap route; an API key id
 * for a future /v1/swap caller — see FEEDBACK for why /v1/swap can't reach
 * this today). Exists purely to keep OUR key under 0x's own throttling
 * threshold — never a security control, so it fails OPEN (allows the
 * build) on a KV error, matching checkRateLimit's own fail-open contract.
 */
async function checkZeroXQuoteBuildCap(callerIdentity: string): Promise<boolean> {
  const [perMinute, perHour] = await Promise.all([
    checkRateLimit(`zerox-quote-build:min:${callerIdentity}`, ZEROX_QUOTE_BUILD_MINUTE_LIMIT.limit, ZEROX_QUOTE_BUILD_MINUTE_LIMIT.windowMs),
    checkRateLimit(`zerox-quote-build:hour:${callerIdentity}`, ZEROX_QUOTE_BUILD_HOUR_LIMIT.limit, ZEROX_QUOTE_BUILD_HOUR_LIMIT.windowMs),
  ])
  return perMinute.allowed && perHour.allowed
}

/**
 * Fetch swap tx data from the WINNING aggregator.
 *
 * [T1] Every call records a fire-and-forget quote-build attempt (source,
 * chain, pair, amount bucket, outcome, request id) — see
 * quote-build-monitor.ts. [T3] When `source` is '0x' and `callerIdentity`
 * is supplied, a per-identity build cap is checked first; on exceed, 0x is
 * skipped (ZeroXQuoteCapExceededError, recorded as outcome '429') without
 * ever calling the adapter.
 */
export async function fetchSwapFromSource(
  source: AggregatorName,
  src: string,
  dst: string,
  amount: string,
  from: string,
  slippage: number = DEFAULT_SLIPPAGE,
  srcDecimals: number = 18,
  dstDecimals: number = 18,
  quoteMeta?: QuoteMeta,
  chainId?: number,
  /** [P101] Optional output destination. Defaults to `from`. */
  recipient?: string,
  /** [T3] Caller identity (IP or API-key id) for the 0x quote-build cap. */
  callerIdentity?: string,
): Promise<NormalizedQuote> {
  // [server-side] globalThis.crypto.randomUUID() — same convention as the
  // other server route that generates request-scoped ids (telegram/webhook).
  const requestId = globalThis.crypto.randomUUID()
  const resolvedChainId = chainId ?? DEFAULT_CHAIN_ID
  const recordAttempt = (outcome: import('./quote-build-monitor').QuoteBuildOutcome) =>
    recordQuoteBuildAttempt({
      source, chainId: resolvedChainId, sellToken: src, buyToken: dst, amount,
      outcome, requestId, wallet: from,
    })

  if (DISABLED_SOURCES[source]) {
    recordAttempt('sim-failed')
    throw new Error(`${source} is disabled: ${DISABLED_SOURCES[source]}`)
  }
  const adapter = ADAPTER_REGISTRY.find(a => a.name === source)
  if (!adapter) {
    recordAttempt('sim-failed')
    throw new Error(`Unknown source: ${source}`)
  }

  // [T3] 0x-only, and only when the caller supplied an identity to scope it
  // to. Checked BEFORE the circuit breaker / adapter call so an exceeded cap
  // never counts against the breaker's failure streak (it isn't an upstream
  // failure) and never burns an actual 0x request.
  if (source === '0x' && callerIdentity) {
    const withinCap = await checkZeroXQuoteBuildCap(callerIdentity)
    if (!withinCap) {
      recordAttempt('429')
      throw new ZeroXQuoteCapExceededError()
    }
  }

  try {
    // [SPRINT-9J J2] Bound + retry the build so a slow upstream fails fast as a
    // clean JSON error instead of the function running to a platform HTML 504.
    // The build is idempotent (no on-chain broadcast) so the retry is safe; the
    // circuit breaker sees only the final outcome of the retried attempt.
    const result = await withCircuitBreaker(circuitKey(source, chainId), () => // [9S S3] per-chain breaker
      withSwapBuildRetry((signal) => adapter.fetchSwapData({
        src, dst, amount, from, slippage,
        srcDecimals, dstDecimals,
        quoteMeta,
        chainId,
        recipient,
        signal,
      }))
    )
    if (!result) throw new Error(`${source}: no swap data returned`) // caught below → classified 'sim-failed'
    recordAttempt('built')
    return result
  } catch (err) {
    recordAttempt(classifyQuoteBuildOutcome(err))
    throw err
  }
}

// ══════════════════════════════════════════════════════════
//  FEE COLLECTOR HELPERS
// ══════════════════════════════════════════════════════════

/**
 * Check if a FeeCollector is deployed/configured for `chainId`.
 * [P224 review] Mainnet keeps its exact prior check (byte-identical); other
 * chains read the per-chain registry (feeCollector !== null).
 */
export function isFeeCollectorActive(chainId: number = DEFAULT_CHAIN_ID): boolean {
  if (chainId === DEFAULT_CHAIN_ID) {
    return !!FEE_COLLECTOR_ADDRESS && FEE_COLLECTOR_ADDRESS.length === 42
  }
  try {
    return getChainConfig(chainId).contracts.feeCollector !== null
  } catch {
    return false
  }
}

/**
 * Check if a source uses the FeeCollector proxy for fee collection on `chainId`.
 * [P224 review] Now chain-aware: uses the per-chain fee-incompatible set. For
 * chainId 1 this is identical to the prior `isFeeCollectorActive() &&
 * !FEE_INCOMPATIBLE_SOURCES.includes(source)`.
 *
 * NOTE: the FeeCollector *address* used to build swap calldata (useSwap /
 * useSplitSwap / buildSimulationTx) and fetchApproveSpender's per-source
 * addresses are still mainnet-pinned — those must be made per-chain before Base
 * swaps go live (see FEEDBACK.md / DEPLOY.md). The activation guard keeps Base
 * gated until then.
 */
export function usesFeeCollector(source: AggregatorName, chainId: number = DEFAULT_CHAIN_ID): boolean {
  return isFeeCollectorActive(chainId) && !getFeeIncompatibleSources(chainId).includes(source)
}

// ══════════════════════════════════════════════════════════
//  APPROVE SPENDER
// ══════════════════════════════════════════════════════════

/**
 * Fetch the approved spender address for a given source on a given chain.
 * [P226] Chain-aware. Mainnet (chainId 1) is byte-identical to the prior
 * behaviour; other chains resolve from ROUTER_WHITELIST_BY_CHAIN.
 */
export async function fetchApproveSpender(source: AggregatorName, chainId: number = DEFAULT_CHAIN_ID): Promise<`0x${string}`> {
  // FeeCollector-routed sources approve the chain's FeeCollector.
  if (usesFeeCollector(source, chainId)) {
    const fc = getChainConfig(chainId).contracts.feeCollector
    if (fc) return fc
    // FeeCollector expected but not deployed — fall through to the per-source
    // spender so we never return null/zero.
  }

  // [ADR-010] Bebop approves the JAM Balance Manager (approvalTarget) — NOT the
  // settlement (tx.to) and NOT the FeeCollector. Same address on chains 1 + 8453.
  if (source === 'bebop') return BEBOP_BALANCE_MANAGER

  if (chainId !== DEFAULT_CHAIN_ID) {
    // ── Non-mainnet — resolve from the per-chain router whitelist ──
    const spender = ROUTER_WHITELIST_BY_CHAIN[chainId]?.[source]
    if (!spender) throw new Error(`No spender configured for ${source} on chain ${chainId}`)
    return spender
  }

  // ── Mainnet — unchanged per-source spenders ──
  switch (source) {
    case '1inch':
      return '0x111111125421cA6dc452d289314280a0f8842A65' as `0x${string}`
    case '0x':
      // [ADR-021] The v2 allowance-holder flow pulls the taker's ERC-20 with a plain
      // AllowanceHolder.transferFrom (selector 0x15dacbea, present in its mainnet
      // runtime code), so the AllowanceHolder is the spender — NOT Permit2, which was
      // the spender only for the permit2 endpoint this adapter no longer calls.
      // Matches what chains 8453/42161 already resolve via ROUTER_WHITELIST_BY_CHAIN.
      return ZEROX_ALLOWANCE_HOLDER as `0x${string}`
    case 'velora':
      return '0x216B4B4Ba9F3e719726886d34a177484278BfcaE' as `0x${string}`
    case 'odos':
      return ODOS_ROUTER_V3 as `0x${string}`
    case 'kyberswap':
      return '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5' as `0x${string}`
    case 'cowswap':
      return COW_VAULT_RELAYER as `0x${string}`
    case 'uniswapv3':
      return UNISWAP_SWAP_ROUTER_02 as `0x${string}`
    case 'openocean':
      return '0x6352a56caadC4F1E25CD6c75970Fa768A3304e64' as `0x${string}`
    case 'sushiswap':
      return '0x46B3fDF7b5CDe91Ac049936bF0bDb12c5d22202e' as `0x${string}`
    case 'balancer':
      return '0xBA12222222228d8Ba445958a75a0704d566BF2C8' as `0x${string}`
    case 'curve':
      return '0x16C6521Dff6baB339122a0FE25a9116693265353' as `0x${string}`
    default:
      throw new Error(`Unknown source: ${source}`)
  }
}

// ══════════════════════════════════════════════════════════
//  SECURITY: Router Address Whitelist
// ══════════════════════════════════════════════════════════

/** Whitelisted router addresses (lowercase). Only these can receive swap transactions.
 *  [FULL-H-02] Also the source of truth for the client-side spender allowlist
 *  (src/lib/trusted-addresses.ts) — these are exactly the addresses a swap may
 *  legitimately approve as an ERC-20 spender. */
export const ROUTER_WHITELIST: Set<string> = new Set([
  PERMIT2_ADDRESS.toLowerCase(),
  COW_VAULT_RELAYER.toLowerCase(),
  COW_SETTLEMENT.toLowerCase(),
  ODOS_ROUTER_V3.toLowerCase(),
  UNISWAP_SWAP_ROUTER_02.toLowerCase(),
  '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', // KyberSwap Aggregator Router
  '0x6352a56caadc4f1e25cd6c75970fa768a3304e64', // OpenOcean Exchange Proxy
  '0x46b3fdf7b5cde91ac049936bf0bdb12c5d22202e', // SushiSwap RouteProcessor4
  '0xba12222222228d8ba445958a75a0704d566bf2c8', // Balancer Vault V2
  '0x111111125421ca6dc452d289314280a0f8842a65', // 1inch AggregationRouter v6
  '0x1111111254eeb25477b68fb85ed929f73a960582', // 1inch AggregationRouter v5 (legacy)
  // [2026-09-03 / ADR-021] 0x Exchange Proxy v1 — retained, NOT removed (rule #4):
  // no current swap flow targets it (the adapter is on API v2 everywhere), but the
  // deployed mainnet OrderExecutor still whitelists it on-chain.
  '0xdef1c0ded9bec7f1a1670819833240f027b25eff', // 0x Exchange Proxy v1 (mainnet)
  ZEROX_ALLOWANCE_HOLDER.toLowerCase(),         // [ADR-021] 0x v2 AllowanceHolder (swap target + approval spender)
  '0xdef171fe48cf0115b1d80b88dc8eab59176fee57', // ParaSwap Augustus V5 (legacy)
  '0x6a000f20005980200259b80c5102003040001068', // ParaSwap Augustus V6 (Velora)
  '0x216b4b4ba9f3e719726886d34a177484278bfcae', // ParaSwap Augustus V6.2
  '0x16c6521dff6bab339122a0fe25a9116693265353', // Curve CurveRouterNG (mainnet)
  BEBOP_JAM_SETTLEMENT.toLowerCase(),           // [ADR-010] Bebop JamSettlement (tx.to)
  BEBOP_BALANCE_MANAGER.toLowerCase(),          // [ADR-010] Bebop Balance Manager (approvalTarget)
  ...(FEE_COLLECTOR_ADDRESS ? [FEE_COLLECTOR_ADDRESS.toLowerCase()] : []),
])

/**
 * Validate that a swap transaction targets the SOURCE's own router on `chainId`.
 *
 * [goal 174] It tests the source's set for the chain (src/lib/chains/source-routers.ts), the same table the server's
 * runSwapChecks uses on both swap routes. It used to test membership of the chain's whole list (ROUTER_WHITELIST on
 * mainnet, getRouterWhitelist elsewhere), where `source` only named the message: 1inch answering with Uniswap's router
 * passed. Same signature and same `reason` text as before. ROUTER_WHITELIST / getRouterWhitelist stay the spender lists
 * (trusted-addresses.ts) and are not consulted here any more.
 */
export function validateRouterAddress(
  txTo: string,
  source: AggregatorName,
  chainId: number = DEFAULT_CHAIN_ID,
): { valid: boolean; reason?: string } {
  if (isSourceRouter(txTo, source, chainId)) {
    return { valid: true }
  }

  console.error(
    `[TeraSwap] BLOCKED: Swap target ${txTo} for ${source} is NOT in the router whitelist. ` +
    `If this is a legitimate new router, add it to SOURCE_ROUTERS_BY_CHAIN (src/lib/chains/source-routers.ts).`
  )

  return {
    valid: false,
    reason: `Swap target ${txTo} for ${source} is NOT in the router whitelist. Possible API compromise.`,
  }
}
