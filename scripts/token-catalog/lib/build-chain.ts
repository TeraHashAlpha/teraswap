/**
 * [CHORE-TOKEN-CATALOG-PIPELINE] buildChainCatalog — the per-chain orchestration:
 *
 *   fetch sources (outage-tolerant) → normalize/merge by (chainId, EIP-55 address)
 *   → cross-verify (>=2 sources, >=3 low-liquidity) → resolve symbol conflicts
 *   → route candidates THROUGH the existing catalog guard (shared verdict collector
 *     + auditChain — reused, not reimplemented) → assemble (cores forced, seeds
 *     preserved, caps logged).
 *
 * All I/O is dependency-injected (fetchers, DefiLlama market fetch, verdict collector)
 * so the orchestration is unit-testable with zero network. The returned verdicts let the
 * caller refresh catalog-guard.trust.json from the SAME single network pass.
 */
import type { Allowlist, Verdict } from '@/lib/chains/catalog-guard'
import type {
  BuildReport,
  CatalogRow,
  CoreToken,
  MarketSignal,
  PipelineConfig,
  SeedToken,
  SingleSourceEvaluation,
  SourceCounts,
  SourceEntry,
  SourceFetchResult,
  SourceId,
  TrustLostSeed,
} from './types'
import { OutageSuspectedError } from './types'
import type { TokenIdentity } from './verdicts'
import {
  mergeByAddress,
  crossVerify,
  resolveSymbolConflicts,
  assembleCatalog,
  externalVoteCount,
  retainFlakySeeds,
  resolveSingleSourceConfig,
  isSingleSourceCoingecko,
  evaluateSingleSource,
  compareForCap,
  medianOf,
  type SingleSourceVerdict,
  type VolumeHistory,
} from './verify'
import { deriveGuardOutcomes } from './guard-gate'
import { evaluateSourceGrowth, snapshotEntries, type HeldBackSource } from './source-growth'

/**
 * [fix/catalog-trust-loss-means-previously-verified — outage circuit breaker] A source whose
 * fetched list falls below this fraction of its PREVIOUS run's size (or hits exactly 0) looks
 * like an outage/rate-limit, not a real change in what that source lists — fail closed rather
 * than let a silently-empty source cascade into mass drops (see CONTINUITY_DROP_ON_VERIFIED_TRUST_LOSS
 * above: THAT policy only narrows an already-verified row losing trust, but a source outage can
 * still starve `votesFor` across the whole chain and manufacture a wave of apparent trust loss).
 */
export const SOURCE_OUTAGE_RATIO_THRESHOLD = 0.7
/** Absolute floor on tolerated trust-loss drops in one run, regardless of chain size. */
export const TRUST_LOSS_DROP_ABS_FLOOR = 5
/** Trust-loss drops beyond this fraction of the chain's continuity seeds also trip the breaker. */
export const TRUST_LOSS_DROP_PCT_THRESHOLD = 0.05

/**
 * [fix/catalog-trust-loss-means-previously-verified — regression in #525] CONTINUITY POLICY:
 * drop on VERIFIED trust loss, never freeze, never sweep up rows that were never verified.
 *
 * Continuity seeding (`deps.seeds`, step 2 below) exists so a source outage can never silently
 * drop a live catalog row. It must NOT also mean a row can never LEAVE: a continuity seed that
 * WAS PREVIOUSLY VERIFIED (`deps.previousCatalog[addr].verified === true` — i.e. it once held
 * >=minSources external agreement AND passed the catalog guard, which itself requires
 * inTrustedList !== false at that time) and whose fresh verdict now says `inTrustedList ===
 * false` AND that no longer reaches `minSources` external agreement is DROPPED here and
 * reported in `report.trustLost` — loudly, never silently.
 *
 * Why (original #525 intent): the trusted-list FATAL (catalog-guard.ts:139-143) exists to stop
 * an untrusted address ENTERING the catalog. Applied to a row that merely LOST its listing, it
 * froze the whole chain's refresh instead (chain 1 from 2026-09-21, HANU) — the guard's purpose
 * inverted.
 *
 * Why this narrower rename (regression found in PRs #527/#529, chain 42161): #525's policy read
 * "not reaching minSources" as LOSS regardless of history, so it also dropped continuity seeds
 * that were NEVER independently verified in the first place — one-source bridge/continuity rows
 * that the app has always shown unverified and the guard has never audited (they never reach
 * `assembleCatalog`'s guard-consulting path — see step 3 there). Real runs: 281 included → 133,
 * because 153 never-verified rows got swept into the drop alongside genuine trust losses. Those
 * rows must persist exactly as they did before #525: kept, honestly unverified, never dropped,
 * never fatal. Only a row that WAS verified and then LOST that verification is a real trust loss.
 *
 * Deliberately UNCHANGED by this policy:
 *  - a NEW address failing the trusted-list check is still fatal (no previous row ⇒ no seed);
 *  - cores are still forced and still throw on any guard failure (verify.ts assembleCatalog);
 *  - hand-curated seeds (`deps.handCuratedSeeds`) are never dropped — a human pinned them;
 *  - `inTrustedList === null` (CoinGecko unreachable) stays warn-only, so an outage drops nothing;
 *  - a seed that still has >= minSources external votes is KEPT (and, being untrusted, still
 *    reds the gate — a human decides: allowlist entry or curated REMOVAL);
 *  - curated REMOVALS win outright — a removed token never reaches this code as a seed;
 *  - a never-verified seed keeps the pre-#525 path: persists unverified, no fatal, no drop —
 *    `deps.previousCatalog` omitted (e.g. older tests, or no previous file yet) means nothing
 *    can be proven "previously verified", so nothing in this loop is ever dropped.
 */
export const CONTINUITY_DROP_ON_VERIFIED_TRUST_LOSS = 'continuity-drop-on-verified-trust-loss' as const

export interface ChainBuildDeps {
  fetchSources: Array<() => Promise<SourceFetchResult>>
  /** Second-phase market fetch (DefiLlama) over the union of discovered addresses. */
  fetchMarket?: (addresses: `0x${string}`[]) => Promise<SourceFetchResult>
  /** [fix/token-search-ranking-squatting Task 2] Third-phase 24h-volume fetch (CoinGecko
   *  /coins/markets), same target addresses as fetchMarket. Outage-tolerant like it. */
  fetchVolume?: (addresses: `0x${string}`[]) => Promise<SourceFetchResult>
  /** [feat/catalog-single-source-volume] Per-token daily 24h-volume history (one CoinGecko call
   *  per token, throttled inside the fetcher), keyed by LOWERCASE address. Omitted ⇒ the
   *  single-source rule is inert (previous behavior). A throw is treated as every call failed. */
  fetchVolumeHistory?: (addresses: `0x${string}`[]) => Promise<Map<string, VolumeHistory>>
  collectVerdicts: (tokens: TokenIdentity[]) => Promise<Verdict[]>
  allowlist: Allowlist
  /** Current-catalog seeds, keyed by LOWERCASE address. Never silently dropped. */
  seeds: Map<string, SeedToken>
  cores: CoreToken[]
  config: PipelineConfig
  categoryFor: (chainId: number, address: string, symbol: string, name: string) => string
  logoFor: (chainId: number, address: string, symbol: string) => string
  log: (msg: string) => void
  /** [fix/token-search-ranking-squatting Task 3] The chain's PREVIOUSLY-committed catalog
   *  rows, keyed by lowercase address — lets a single-source flake be told apart from a
   *  real delisting. Omitted (e.g. in older tests) ⇒ no retention, previous behavior. */
  previousCatalog?: Map<string, CatalogRow>
  /** [fix/catalog-continuity-drop-on-trust-loss] Lowercase addresses pinned BY HAND in this
   *  repo (mainnet DEFAULT_TOKENS, CURATED_BASE_SEEDS, CURATED_ARBITRUM_SEEDS) — exempt from
   *  CONTINUITY_DROP_ON_VERIFIED_TRUST_LOSS. Omitted ⇒ every seed is a continuity seed. */
  handCuratedSeeds?: ReadonlySet<string>
  /** ISO date stamped onto every emitted row's volumeFetchedAt. Defaults to "now". */
  builtAt?: string
  /** [fix/catalog-trust-loss-means-previously-verified — outage circuit breaker] This chain's
   *  per-source fetched-list sizes from the PREVIOUS committed run (catalog JSON's
   *  `counts.sourceCounts`). Omitted ⇒ no baseline yet (first run with the breaker, or a new
   *  source) ⇒ the breaker records this run's counts but compares nothing. */
  previousSourceCounts?: SourceCounts
  /** [fix/catalog-refresh-drops-untrusted] Source sizes the owner accepted for THIS chain
   *  (accepted-source-sizes.json). A source that grew >50% is held back unless accepted. */
  acceptedSourceSizes?: Partial<Record<SourceId, number>>
}

export interface ChainBuildResult {
  tokens: CatalogRow[]
  report: BuildReport
  sourcesUsed: SourceId[]
  sourceNotes: string[]
  verdicts: Verdict[]
  /** [fix/catalog-trust-loss-means-previously-verified — outage circuit breaker] This run's
   *  per-source fetched-list sizes — the caller persists it as next run's baseline. */
  sourceCounts: SourceCounts
  /** [fix/catalog-refresh-drops-untrusted] Sources whose list grew >50% against the previous run:
   *  not used this run (the previous snapshot stood in), their recorded size kept at the old number. */
  heldBackSources: HeldBackSource[]
  /** `${chainId}:${addrLower}`-keyed market signals (for reporting). */
  market: Map<string, MarketSignal>
}

const key = (chainId: number, address: string): string => `${chainId}:${address.toLowerCase()}`

export async function buildChainCatalog(chainId: number, deps: ChainBuildDeps): Promise<ChainBuildResult> {
  const { config, seeds, cores, allowlist, categoryFor, logoFor, log } = deps
  const sourceNotes: string[] = []
  const sourcesUsed: SourceId[] = []
  const entries: SourceEntry[] = []
  const market = new Map<string, MarketSignal>()
  const sourceCounts: SourceCounts = {}

  // 1. fetch every source — an outage is logged and skipped, NEVER fatal
  const settled = await Promise.allSettled(deps.fetchSources.map((f) => f()))
  for (const s of settled) {
    if (s.status === 'fulfilled') {
      const { source, entries: fetched, market: m, note } = s.value
      sourcesUsed.push(source)
      entries.push(...fetched)
      sourceCounts[source] = (sourceCounts[source] ?? 0) + fetched.length
      if (m) for (const [k, v] of m) market.set(k, { ...market.get(k), ...v })
      if (note) {
        sourceNotes.push(`${source}: ${note}`)
        log(`source ${source}: ${note}`)
      }
    } else {
      const msg = String((s.reason as Error)?.message ?? s.reason)
      sourceNotes.push(`DOWN ${msg}`)
      log(`source down (build continues): ${msg}`)
    }
  }

  // 1b. [fix/catalog-trust-loss-means-previously-verified — outage circuit breaker] BEFORE
  // assembling: a source whose fetched list collapsed relative to its previous run looks like an
  // outage, not a real change — refuse to build on it rather than let a starved vote count
  // manufacture a wave of apparent trust loss (or silently thin the catalog some other way).
  // Compared against `sourceCounts` above (fulfilled results only — a source that rejected this
  // run has no entry there, so it compares as 0, exactly like a source that "fulfilled" empty).
  // No baseline for a given source (first run, or a brand-new source) ⇒ that source is skipped —
  // record only, per spec.
  for (const [source, prevCount] of Object.entries(deps.previousSourceCounts ?? {})) {
    if (!prevCount || prevCount <= 0) continue // nothing meaningful to compare against
    const now = sourceCounts[source as SourceId] ?? 0
    if (now === 0 || now < prevCount * SOURCE_OUTAGE_RATIO_THRESHOLD) {
      throw new OutageSuspectedError(`source outage suspected: ${source} ${prevCount}→${now}`)
    }
  }

  // 1c. [fix/catalog-refresh-drops-untrusted] GROWTH breaker (the outage breaker above only catches a
  // source that shrinks). A source whose list grew by more than 50% against its previous size is NOT
  // used this run: its entries are replaced by the previous snapshot (rebuilt from the previous
  // catalog's rows, see source-growth.ts) and the recorded size stays at the previous number, so
  // the source stays held back until the owner accepts the new size (accepted-source-sizes.json).
  const heldBackSources = evaluateSourceGrowth({
    chainId,
    previousCounts: deps.previousSourceCounts,
    currentCounts: sourceCounts,
    accepted: deps.acceptedSourceSizes,
  })
  for (const h of heldBackSources) {
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].source === h.source) entries.splice(i, 1)
    entries.push(...snapshotEntries(chainId, h.source, deps.previousCatalog?.values() ?? []))
    sourceCounts[h.source] = h.previous
    const note = `HELD BACK ${h.source}: list grew ${h.previous} → ${h.current} (>50%) — previous snapshot used; accept the new size in scripts/token-catalog/accepted-source-sizes.json`
    sourceNotes.push(note)
    log(`::warning::chain ${chainId} ${note}`)
  }

  // 2. seeds join the pool as 'curated' provenance (canonical priority in conflicts;
  //    NOT an agreement vote — see crossVerify)
  for (const seed of seeds.values()) {
    entries.push({
      chainId,
      address: seed.address,
      symbol: seed.symbol,
      name: seed.name,
      decimals: seed.decimals,
      logoURI: seed.logoURI,
      source: 'curated',
    })
  }

  // 3. merge by (chainId, checksummed address)
  const candidates = mergeByAddress(entries)

  // 4. second/third-phase market signal fetches — DefiLlama (price/identity) and CoinGecko
  // (24h volume), both over candidates that can actually qualify (>= minSources external
  // votes) plus seeds (whose signal can legitimately promote/retain them). Everything else
  // gets rejected by crossVerify regardless, and a defillama price alone must not promote a
  // single-list NEW token (price presence is near-automatic for anything with a pool — too
  // weak as a second identity source).
  const marketTargets = candidates.filter(
    (c) => externalVoteCount(c.sources) >= config.minSources || seeds.has(c.address.toLowerCase()),
  )
  if (deps.fetchMarket) {
    try {
      const res = await deps.fetchMarket(marketTargets.map((c) => c.address))
      if (res.market) for (const [k, v] of res.market) market.set(k, { ...market.get(k), ...v })
      // defillama identity votes (symbol+decimals agreeing coins) join the pool
      if (res.entries.length > 0) {
        sourcesUsed.push(res.source)
        entries.push(...res.entries)
      }
      if (res.note) sourceNotes.push(`${res.source}: ${res.note}`)
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      sourceNotes.push(`DOWN market: ${msg}`)
      log(`market fetch down (build continues): ${msg}`)
    }
  }
  // 4b. [feat/catalog-single-source-volume] single-source candidates (exactly one external vote, and
  // it is CoinGecko) are NOT market targets above — they still need today's 24h volume as a cheap
  // pre-filter (one /coins/markets batch covers 250) so the one-call-per-token history fetch only
  // runs for tokens that could plausibly clear the floor.
  const ssCfg = resolveSingleSourceConfig(config, chainId)
  const ssActive = ssCfg.enabled && deps.fetchVolumeHistory !== undefined
  const ssCandidates = ssActive ? candidates.filter(isSingleSourceCoingecko) : []
  const volumeTargets = [...marketTargets]
  if (ssCandidates.length > 0) {
    const have = new Set(volumeTargets.map((c) => c.address.toLowerCase()))
    for (const c of ssCandidates) if (!have.has(c.address.toLowerCase())) volumeTargets.push(c)
  }
  if (deps.fetchVolume) {
    try {
      const res = await deps.fetchVolume(volumeTargets.map((c) => c.address))
      if (res.market) for (const [k, v] of res.market) market.set(k, { ...market.get(k), ...v })
      if (res.note) sourceNotes.push(`${res.source} volume: ${res.note}`)
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      sourceNotes.push(`DOWN volume: ${msg}`)
      log(`volume fetch down (build continues): ${msg}`)
    }
  }

  const singleSourceVerdicts = new Map<string, SingleSourceVerdict>()
  const ssEvaluations: SingleSourceEvaluation[] = []
  let ssPrefiltered = 0
  if (ssActive && ssCandidates.length > 0) {
    const eligible = ssCandidates.filter(
      (c) => (market.get(key(chainId, c.address))?.volume24hUsd ?? 0) >= ssCfg.minDailyVolumeUsd,
    )
    ssPrefiltered = ssCandidates.length - eligible.length
    log(`single-source volume rule: ${ssCandidates.length} candidate(s), ${eligible.length} pass the 24h pre-filter → ${eligible.length} history call(s)`)
    let history = new Map<string, VolumeHistory>()
    if (eligible.length > 0) {
      try {
        history = await deps.fetchVolumeHistory!(eligible.map((c) => c.address))
      } catch (e) {
        const msg = String((e as Error)?.message ?? e)
        sourceNotes.push(`DOWN single-source history: ${msg}`)
        log(`single-source history down (nothing admitted by the rule this run): ${msg}`)
      }
    }
    for (const c of eligible) {
      const h = history.get(c.address.toLowerCase()) ?? { ok: false as const, error: 'no history result' }
      const verdict = evaluateSingleSource(h, ssCfg)
      singleSourceVerdicts.set(key(chainId, c.address), verdict)
      ssEvaluations.push(
        verdict.status === 'admitted'
          ? { address: c.address, symbol: c.symbol, outcome: 'admitted', dailyVolumeUsd: verdict.admission.dailyVolumeUsd, medianUsd: verdict.medianUsd }
          : verdict.status === 'below-floor'
            ? { address: c.address, symbol: c.symbol, outcome: 'below-floor', dailyVolumeUsd: verdict.dailyVolumeUsd, medianUsd: verdict.medianUsd }
            : { address: c.address, symbol: c.symbol, outcome: 'fetch-failed' },
      )
    }
  }

  // re-merge when the market phase added identity votes
  const merged = entries.length > candidates.length ? mergeByAddress(entries) : candidates

  // 5. cross-verify + symbol-conflict resolution
  const seedKeys = new Set([...seeds.keys()].map((a) => `${chainId}:${a}`))
  const crossVerified = crossVerify(merged, market, seedKeys, config, singleSourceVerdicts)

  // 5a''. [fix/token-search-ranking-squatting Task 3] Retain a previously-verified seed
  // whose vote drop this run is attributable to a source outage, not a real delisting —
  // logged as retained (never silent). New candidates are unaffected: retainFlakySeeds only
  // ever pulls from `rejected`, and a brand-new candidate has no previousCatalog row to match.
  const retention = deps.previousCatalog
    ? retainFlakySeeds(crossVerified.rejected, merged, deps.previousCatalog, sourcesUsed, config)
    : { qualified: [] as ReturnType<typeof retainFlakySeeds>['qualified'], rejected: crossVerified.rejected, retained: [] as ReturnType<typeof retainFlakySeeds>['retained'] }
  for (const r of retention.retained) {
    log(`retained from previous (source flake: ${r.missingSources.join(', ')}): ${r.symbol} ${r.address}`)
  }
  const qualified = [...crossVerified.qualified, ...retention.qualified]
  const rejected = retention.rejected
  const conflictResult = resolveSymbolConflicts(qualified, market, config)

  // 5a. protect curated symbols BEFORE the guard audit (review finding): a NEW candidate
  // holding a seed/core ticker at a different address must lose here — if it reached the
  // audit set, the guard's duplicate-symbol FATAL would mark BOTH sides, and a collision
  // with a CORE ticker (e.g. a 2-list "USDC" impostor) would fail the whole build.
  const protectedSym = new Map<string, string>() // symbolLower → owning addrLower
  for (const s of seeds.values()) protectedSym.set(s.symbol.toLowerCase(), s.address.toLowerCase())
  for (const c of cores) protectedSym.set(c.symbol.toLowerCase(), c.address.toLowerCase())
  conflictResult.kept = conflictResult.kept.filter((c) => {
    const owner = protectedSym.get(c.symbol.toLowerCase())
    if (owner && owner !== c.address.toLowerCase()) {
      conflictResult.rejected.push({ chainId, address: c.address, symbol: c.symbol, reason: 'symbol-conflict', detail: `symbol held by curated ${owner}` })
      return false
    }
    return true
  })

  // 5b. pre-guard growth pruning — don't on-chain-probe hundreds of NEW candidates the
  // maxNewTokensPerChain cap would discard anyway. Same ranking as the assemble cap
  // (volume desc, votes desc, symbol); pruned tokens are reported as capped (no silent caps).
  const coreAddrSet = new Set(cores.map((t) => t.address.toLowerCase()))
  const cap = config.maxNewTokensPerChain[chainId] ?? Number.POSITIVE_INFINITY
  const prunedCapped: Array<{ address: `0x${string}`; symbol: string }> = []
  const prunedDeferred: Array<{ address: `0x${string}`; symbol: string; medianUsd: number }> = []
  let kept = conflictResult.kept
  if (Number.isFinite(cap)) {
    const isNew = (c: (typeof kept)[number]) =>
      !seeds.has(c.address.toLowerCase()) && !coreAddrSet.has(c.address.toLowerCase())
    const newOnes = kept.filter(isNew)
    if (newOnes.length > cap) {
      const item = (c: (typeof kept)[number]) => ({
        address: c.address,
        symbol: c.symbol,
        volume: market.get(`${chainId}:${c.address.toLowerCase()}`)?.volume24hUsd ?? 0,
        votes: externalVoteCount(c.sources),
        admission: c.admission,
      })
      const ranked = [...newOnes].sort((a, b) => compareForCap(item(a), item(b)))
      const keepNew = new Set(ranked.slice(0, cap))
      kept = kept.filter((c) => !isNew(c) || keepNew.has(c))
      for (const c of ranked.slice(cap)) {
        prunedCapped.push({ address: c.address, symbol: c.symbol })
        if (c.admission) prunedDeferred.push({ address: c.address, symbol: c.symbol, medianUsd: medianOf(c.admission.dailyVolumeUsd) })
      }
      log(`growth cap: probing top ${cap} of ${newOnes.length} new candidates (${prunedCapped.length} capped pre-guard)`)
    }
  }
  conflictResult.kept = kept

  // 6. route through the EXISTING catalog guard: qualified ∪ seeds ∪ cores, deduplicated
  const auditables = new Map<string, TokenIdentity & { decimals?: number }>()
  for (const c of conflictResult.kept) {
    auditables.set(c.address.toLowerCase(), { chainId, address: c.address, symbol: c.symbol, decimals: c.decimals })
  }
  for (const seed of seeds.values()) {
    const k = seed.address.toLowerCase()
    if (!auditables.has(k)) auditables.set(k, { chainId, address: seed.address, symbol: seed.symbol, decimals: seed.decimals })
  }
  for (const core of cores) {
    const k = core.address.toLowerCase()
    if (!core.native && !auditables.has(k)) {
      auditables.set(k, { chainId, address: core.address, symbol: core.symbol, decimals: core.decimals })
    }
  }
  const auditList = [...auditables.values()]
  const verdicts = await deps.collectVerdicts(auditList)
  const guard = deriveGuardOutcomes(chainId, auditList, verdicts, allowlist)

  // 6b. CONTINUITY_DROP_ON_VERIFIED_TRUST_LOSS (see the constant above) — a continuity seed that
  // WAS PREVIOUSLY VERIFIED and lost BOTH its trusted-list membership and its external agreement
  // leaves now, reported, instead of riding along as an untrusted row that reds the gate and
  // freezes the chain's refresh. A seed that was NEVER verified is untouched by this block.
  const verdictByAddr = new Map<string, Verdict>()
  for (const v of verdicts) {
    if (v.chainId === chainId) verdictByAddr.set(v.address.toLowerCase(), v)
  }
  const handCurated = deps.handCuratedSeeds ?? new Set<string>()
  const votesFor = (addrLower: string): number => {
    const inKept = conflictResult.kept.find((c) => c.address.toLowerCase() === addrLower)
    const inMerged = merged.find((c) => c.address.toLowerCase() === addrLower)
    return Math.max(
      inKept ? externalVoteCount(inKept.sources) : 0,
      inMerged ? externalVoteCount(inMerged.sources) : 0,
    )
  }
  const trustLost: TrustLostSeed[] = []
  const dropped = new Set<string>()
  for (const [addrLower, seed] of seeds) {
    if (coreAddrSet.has(addrLower)) continue // cores are forced, never dropped
    if (handCurated.has(addrLower)) continue // a human pinned this one
    // inTrustedList true ⇒ nothing to do; null ⇒ warn-only (CoinGecko unreachable at refresh)
    if (verdictByAddr.get(addrLower)?.inTrustedList !== false) continue
    const votes = votesFor(addrLower)
    if (votes >= config.minSources) continue // still independently agreed — a human decides
    // trust LOSS requires having HELD trust: a seed this build has never proven verified
    // (no previous row, or the previous row itself was verified:false) keeps the pre-#525
    // path — persists unverified, no fatal, no drop. Only a row that was ONCE verified and
    // has now lost it is a real regression worth dropping.
    if (!deps.previousCatalog?.get(addrLower)?.verified) continue
    dropped.add(addrLower)
    trustLost.push({
      address: seed.address,
      symbol: seed.symbol,
      reason: `not in any trusted list, ${votes} external vote(s) < ${config.minSources} required`,
    })
    log(`removed (trust lost: ${trustLost[trustLost.length - 1].reason}): ${seed.symbol} ${seed.address}`)
  }
  const liveSeeds = dropped.size === 0 ? seeds : new Map([...seeds].filter(([k]) => !dropped.has(k)))
  if (dropped.size > 0) {
    conflictResult.kept = conflictResult.kept.filter((c) => !dropped.has(c.address.toLowerCase()))
  }

  // 7. assemble — cores forced (throw on guard failure), seeds preserved, caps logged
  const marketByAddr = new Map<string, MarketSignal>()
  for (const [k, v] of market) {
    const [cid, addr] = k.split(':')
    if (Number(cid) === chainId) marketByAddr.set(addr, v)
  }
  const { tokens, report } = assembleCatalog({
    chainId,
    qualified: conflictResult.kept,
    guard,
    seeds: liveSeeds,
    cores,
    market: marketByAddr,
    config,
    categoryFor,
    logoFor,
    builtAt: deps.builtAt ?? new Date().toISOString().slice(0, 10),
  })
  report.rejections.push(...rejected, ...conflictResult.rejected)
  report.conflicts.push(...conflictResult.conflicts)
  report.capped.push(...prunedCapped)
  report.retained.push(...retention.retained)
  report.trustLost.push(...trustLost)

  // [feat/catalog-single-source-volume] run summary for the single-source rule: counts, plus the
  // cap-deferred list (admitted by the rule, dropped by the per-run cap) in descending 7-day median.
  const ss = report.singleSource
  ss.enabled = ssCfg.enabled
  ss.candidates = ssCandidates.length
  ss.prefiltered = ssPrefiltered
  ss.evaluated = ssEvaluations.length
  ss.admitted = ssEvaluations.filter((e) => e.outcome === 'admitted').length
  ss.belowFloor = ssEvaluations.filter((e) => e.outcome === 'below-floor').length
  ss.fetchFailed = ssEvaluations.filter((e) => e.outcome === 'fetch-failed').length
  ss.evaluations = ssEvaluations
  ss.deferred = [...prunedDeferred, ...ss.deferred].sort((a, b) => b.medianUsd - a.medianUsd || (a.symbol.toLowerCase() < b.symbol.toLowerCase() ? -1 : 1))
  if (ssActive) {
    log(`single-source volume rule: admitted ${ss.admitted}, below floor ${ss.belowFloor}, fetch failed ${ss.fetchFailed} (not admitted, fail-closed), pre-filtered ${ss.prefiltered}`)
  }
  if (ss.deferred.length > 0) {
    log(`single-source deferred by the new-token cap (${ss.deferred.length}, by 7-day median desc): ${ss.deferred.map((d) => `${d.symbol} ${d.address} $${Math.round(d.medianUsd).toLocaleString('en-US')}`).join('; ')}`)
  }

  // 7b. [fix/catalog-trust-loss-means-previously-verified — outage circuit breaker] AFTER
  // assembling: even a correctly-scoped drop (step 6b, previously-verified only) can still be
  // implausibly large if something upstream is wrong (e.g. the trusted-list source itself is the
  // one having an outage, flipping inTrustedList to false for rows that never lost anything).
  // Same fail-closed shape as the source-count breaker above.
  const dropThreshold = Math.max(TRUST_LOSS_DROP_ABS_FLOOR, Math.ceil(TRUST_LOSS_DROP_PCT_THRESHOLD * seeds.size))
  if (trustLost.length > dropThreshold) {
    throw new OutageSuspectedError(
      `source outage suspected: trust-loss drops ${trustLost.length} > ${dropThreshold} ` +
        `(max(${TRUST_LOSS_DROP_ABS_FLOOR}, ${TRUST_LOSS_DROP_PCT_THRESHOLD * 100}% of ${seeds.size} seeds))`,
    )
  }

  return { tokens, report, sourcesUsed, sourceNotes, verdicts, market, sourceCounts, heldBackSources }
}
