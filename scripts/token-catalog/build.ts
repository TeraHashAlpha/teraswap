#!/usr/bin/env tsx
/**
 * [CHORE-TOKEN-CATALOG-PIPELINE] tokens:sync — the build-time token-catalog pipeline.
 *
 *   npm run tokens:sync            (npx tsx --tsconfig tsconfig.json scripts/token-catalog/build.ts)
 *   npm run tokens:sync -- --dry-run   (full pipeline, writes NOTHING; prints single-source would-be admissions)
 *
 * Per chain (mainnet 1 + Base 8453):
 *   fetch (uniswap [vendored fallback] / coingecko / 1inch / trustwallet / superchain[Base])
 *   → normalize + curated corrections → merge by (chainId, EIP-55 address)
 *   → DefiLlama market signal → cross-verify (>=2 sources, >=3 low-liquidity)
 *   → symbol-conflict resolution → route through the EXISTING catalog guard
 *     (shared verdict collector + auditChain — PRs #209–#211, reused)
 *   → assemble (cores forced, seeds preserved) → write the committed catalog:
 *         src/config/generated/token-catalog.<chainId>.json
 *   → refresh src/lib/chains/catalog-guard.trust.json from the SAME verdicts.
 *
 * Environment: GUARD_RPC_1 / GUARD_RPC_8453 override the default publicnode RPCs
 * (same knobs as guard:refresh). No API keys required.
 *
 * A source outage NEVER fails the build (logged + continued). The build FAILS only when a
 * CORE token cannot be guard-validated (fail-closed on fund/routing-critical tokens).
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { DEFAULT_TOKENS } from '@/lib/tokens'
import { NATIVE_ETH } from '@/lib/constants'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'
import type { Allowlist, Verdict } from '@/lib/chains/catalog-guard'
import allowlistJson from '@/lib/chains/catalog-guard.allowlist.json'
import { CATEGORY_OVERRIDES } from '../token-category-overrides'
import { PIPELINE_CONFIG, CORE_TOKENS, CATALOG_SIZE_BOUND } from './lib/config'
import seedBaseline from './seed-baseline.json'
import type { CatalogRow, SeedToken, SourceCounts } from './lib/types'
import { OutageSuspectedError } from './lib/types'
import { buildChainCatalog } from './lib/build-chain'
import { makeFetchers, makeMarketFetcher, makeVolumeFetcher, makeVolumeHistoryFetcher } from './lib/fetch-sources'
import { resolveSingleSourceConfig } from './lib/verify'
import { makeCategoryResolver } from './lib/category'
import { applyCuratedCorrections, correctSeed, CURATED_BASE_SEEDS, CURATED_ARBITRUM_SEEDS } from './lib/curated'
import { collectVerdicts, writeTrustFixture } from './lib/verdicts'
import { formatSingleSourceDryRun } from './lib/dry-run'
import { deriveGuardOutcomes } from './lib/guard-gate'
import { decideRefresh, applyAdditionsCap, additionsAllowed, cappableAdditions, renderBlockedSummary, renderPrBodySections, type DecisionLine, type RefreshDecision } from './lib/refresh-decision'
import { ACCEPTED_SIZES_FILE, parseAcceptedSizes } from './lib/source-growth'

const OUT_DIR = path.join('src', 'config', 'generated')

/** [fix/catalog-refresh-drops-untrusted] Where the per-chain decision artifacts go (PR-body sections,
 *  blocked summary, decision JSON). Never under src/ — the workflow reads them, nothing commits them. */
const REPORT_DIR = process.env.TOKENS_SYNC_REPORT_DIR?.trim() || 'catalog-refresh-report'

/** Removed / left-out lines get a real 7-day volume only for this many tokens per chain (one CoinGecko call each). */
const VOLUME_LOOKUP_LIMIT = 40
/** When more new tokens than the cap allows are waiting, the weekly cap ranks by 7-day volume: looked up for the
 *  top-N by 24h volume (one CoinGecko call each, ~6 s apart); the rest rank after them by 24h volume. */
const CAP_VOLUME_LOOKUP_LIMIT = 60

/** `--dry-run`: run the whole pipeline (live sources + RPC reads) but write NOTHING — no catalog,
 *  no trust fixture, no output dir — and print what the single-source volume rule would admit. */
const DRY_RUN = process.argv.includes('--dry-run')

/**
 * [fix/token-sync-cron-landing] Optional single/multi-chain scope, so the cron's per-chain
 * matrix can regenerate ONE chain per job — a failing chain's build no longer needs to block
 * (or re-run) the others. `TOKENS_SYNC_CHAINS` (comma-separated chain ids) restricts
 * PIPELINE_CONFIG.chains; unset ⇒ every chain, exactly today's behavior. writeTrustFixture's
 * per-chain merge (see verdicts.ts) means a scoped run only ever touches its own chain's rows.
 */
function chainsToRun(): number[] {
  const raw = process.env.TOKENS_SYNC_CHAINS?.trim()
  if (!raw) return PIPELINE_CONFIG.chains
  const requested = raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n))
  const supported = new Set(PIPELINE_CONFIG.chains)
  const unknown = requested.filter((c) => !supported.has(c))
  if (unknown.length > 0) {
    throw new Error(`TOKENS_SYNC_CHAINS names unsupported chain(s): ${unknown.join(', ')} (supported: ${PIPELINE_CONFIG.chains.join(', ')})`)
  }
  return requested
}

// Mirrors the runtime CORE_LOCAL_LOGO in src/lib/chains/tokens.ts — bundled, validated,
// never-404 brand assets. Everything else uses the /api/token-logo route (CoinGecko-first
// server-side, DefiLlama fallback) — the documented <TokenLogo> chain, all CSP 'self'.
const CORE_LOCAL_LOGO: Record<string, string> = {
  ETH: '/tokens/eth.png',
  WETH: '/tokens/weth.png',
  USDC: '/tokens/usdc.png',
  USDT: '/tokens/usdt.png',
  DAI: '/tokens/dai.png',
  cbETH: '/tokens/cbeth.png',
  WBTC: '/tokens/wbtc.png',
  LINK: '/tokens/link.png',
  UNI: '/tokens/uni.png',
  USDbC: '/tokens/usdbc.png',
}

function logoFor(chainId: number, address: string, symbol: string): string {
  return CORE_LOCAL_LOGO[symbol] ?? `/api/token-logo?chainId=${chainId}&address=${address.toLowerCase()}`
}

/**
 * Current-catalog seeds for a chain (the never-silently-drop set):
 *  - DEFAULT_TOKENS (mainnet hand-curated list)
 *  - the committed SEED BASELINE (the pinned catalog at pipeline introduction — extracted
 *    programmatically, see seed-baseline.json)
 *  - curated Base additions
 *  - PLUS every post-baseline row in the committed catalog, VERIFIED OR NOT.
 *  Minus native ETH (core-handled). Every seed passes through correctSeed — the same
 *  curated removals/remaps as source entries — so a remapped deprecated address (OHM v1,
 *  KNC legacy) can never ride back in through the seed path [CHORE-OHM-KNC-REMAP].
 *
 * [fix/catalog-seeds-include-unverified-rows] Previously this last step did
 * `if (!t.verified) continue` — "post-baseline additions persist only while verified" — so a
 * row the PREVIOUS run had already demoted to `verified:false` (lost its source agreement,
 * kept honestly unverified per CONTINUITY_DROP_ON_VERIFIED_TRUST_LOSS in build-chain.ts) could
 * never become a seed again. Silently excluded here, it never reached build-chain.ts's seed
 * map at all — bypassing that policy's own drop/keep decision entirely, with none of its
 * logging, reporting, or circuit-breaker accounting. On chain 42161 this erased 153 rows in
 * one run (281→131, PR #538) that were still independently listed by CoinGecko at the time —
 * not a real delisting, just a seed that had already spent its one permitted demotion and
 * could never re-qualify as a seed on the NEXT run. Survival of a seed (previously-verified
 * row that lost trust → dropped + reported; never-verified/already-unverified row → kept,
 * honest ⚠; row that regains agreement → promoted) is decided in exactly ONE place now:
 * build-chain.ts's CONTINUITY_DROP_ON_VERIFIED_TRUST_LOSS block, using `previousCatalog`
 * (never re-derived from `sources` here) — not this admission filter.
 */
export function seedsFor(chainId: number): Map<string, SeedToken> {
  const seeds = new Map<string, SeedToken>()
  const push = (raw: SeedToken) => {
    if (raw.address.toLowerCase() === NATIVE_ETH.toLowerCase()) return
    const s = correctSeed(chainId, raw)
    if (!s) return // curated removal
    const k = s.address.toLowerCase()
    if (!seeds.has(k)) seeds.set(k, s)
  }
  if (chainId === 1) {
    for (const t of DEFAULT_TOKENS) {
      push({ address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, category: t.category, logoURI: t.logoURI })
    }
  }
  const baseline = (seedBaseline as unknown as Record<string, SeedToken[]>)[String(chainId)] ?? []
  for (const t of baseline) {
    push({ address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals })
  }
  if (chainId === 8453) for (const s of CURATED_BASE_SEEDS) push(s)
  if (chainId === 42161) for (const s of CURATED_ARBITRUM_SEEDS) push(s)
  for (const t of GENERATED_TOKEN_CATALOG[chainId] ?? []) {
    push({ address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals })
  }
  return seeds
}

/**
 * [fix/catalog-continuity-drop-on-trust-loss] The subset of seedsFor() that a HUMAN pinned in
 * this repo — mainnet DEFAULT_TOKENS plus the curated Base/Arbitrum additions. Everything else
 * in the seed map is a continuity row (the programmatically-extracted seed baseline, or a
 * still-verified previous-run addition) and is therefore subject to
 * CONTINUITY_DROP_ON_VERIFIED_TRUST_LOSS. Addresses are post-correctSeed (a remap moves the
 * address) and lowercased, matching the key space build-chain.ts compares against.
 */
export function handCuratedSeedsFor(chainId: number): Set<string> {
  const out = new Set<string>()
  const push = (raw: SeedToken) => {
    const s = correctSeed(chainId, raw)
    if (s) out.add(s.address.toLowerCase())
  }
  if (chainId === 1) {
    for (const t of DEFAULT_TOKENS) {
      push({ address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, category: t.category, logoURI: t.logoURI })
    }
  }
  if (chainId === 8453) for (const s of CURATED_BASE_SEEDS) push(s)
  if (chainId === 42161) for (const s of CURATED_ARBITRUM_SEEDS) push(s)
  return out
}

// [fix/token-search-ranking-squatting Task 3] The chain's PREVIOUSLY-committed catalog rows
// (before THIS run overwrites the file) — lets retainFlakySeeds tell a single-source flake
// apart from a real delisting.
function previousCatalogFor(chainId: number): Map<string, CatalogRow> {
  const map = new Map<string, CatalogRow>()
  for (const t of GENERATED_TOKEN_CATALOG[chainId] ?? []) {
    map.set(t.address.toLowerCase(), t as unknown as CatalogRow)
  }
  return map
}

/**
 * [fix/catalog-trust-loss-means-previously-verified — outage circuit breaker] This chain's
 * `counts.sourceCounts` from the PREVIOUSLY-committed catalog file, read straight off disk (the
 * `GeneratedToken` import surface in token-catalog.generated.ts only re-exports `tokens`, not
 * `counts` — see its CatalogFile type). Missing file / missing block / unparseable ⇒ undefined,
 * which buildChainCatalog treats as "no baseline yet, record only" — never fatal here.
 */
function previousSourceCountsFor(chainId: number): SourceCounts | undefined {
  const file = path.join(OUT_DIR, `token-catalog.${chainId}.json`)
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { counts?: { sourceCounts?: SourceCounts } }
    return raw.counts?.sourceCounts
  } catch {
    return undefined
  }
}

/** [rule A] Source sizes the owner accepted for this chain (scripts/token-catalog/accepted-source-sizes.json).
 *  A missing file means "nothing accepted"; a malformed one throws — never silently "everything". */
function acceptedSourceSizesFor(chainId: number) {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(ACCEPTED_SIZES_FILE, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return {}
    throw new Error(`${ACCEPTED_SIZES_FILE} is not readable JSON: ${String((e as Error)?.message ?? e)}`)
  }
  return parseAcceptedSizes(raw, chainId)
}

/** Thrown after every chain was processed when at least one chain's refresh was blocked. */
export class RefreshBlockedError extends Error {}

/** 7-day volume (sum of the last 7 daily 24h-volume readings, CoinGecko — the catalog's own volume source)
 *  for the tokens a PR body lists. Any failure ⇒ null for that token ("n/a"), never a made-up number. */
async function sevenDayVolumes(chainId: number, lines: DecisionLine[], log: (m: string) => void, limit = VOLUME_LOOKUP_LIMIT): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>()
  const wanted = lines.slice(0, limit)
  for (const l of lines) out.set(l.address.toLowerCase(), null)
  if (wanted.length === 0) return out
  try {
    const history = await makeVolumeHistoryFetcher(chainId, 7, undefined, log)(wanted.map((l) => l.address as `0x${string}`))
    for (const [addr, h] of history) {
      if (h.ok && h.dailyVolumeUsd.length > 0) out.set(addr, h.dailyVolumeUsd.slice(-7).reduce((a, b) => a + b, 0))
    }
  } catch (e) {
    log(`7-day volume lookup failed (lines show n/a): ${String((e as Error)?.message ?? e)}`)
  }
  return out
}

function writeDecisionArtifacts(chainId: number, decision: RefreshDecision, volume7d: Map<string, number | null>): void {
  fs.mkdirSync(REPORT_DIR, { recursive: true })
  fs.writeFileSync(path.join(REPORT_DIR, `pr-body.${chainId}.md`), renderPrBodySections(decision, volume7d))
  const { catalog, ...summary } = decision
  fs.writeFileSync(path.join(REPORT_DIR, `decision.${chainId}.json`), JSON.stringify({ ...summary, kept: catalog.length }, null, 2) + '\n')
  const blocked = renderBlockedSummary(decision, volume7d)
  if (blocked) fs.writeFileSync(path.join(REPORT_DIR, `blocked.${chainId}.txt`), blocked)
}

/** Exported so a category-only regeneration can use the pipeline's exact seed/override wiring without a network run. */
export function categoryResolver() {
  const seedCategories = new Map<string, string>()
  for (const t of DEFAULT_TOKENS) seedCategories.set(`1:${t.address.toLowerCase()}`, t.category)
  for (const s of CURATED_BASE_SEEDS) {
    if (s.category) seedCategories.set(`8453:${s.address.toLowerCase()}`, s.category)
  }
  for (const s of CURATED_ARBITRUM_SEEDS) {
    if (s.category) seedCategories.set(`42161:${s.address.toLowerCase()}`, s.category)
  }
  const overrides = new Map<string, string>()
  for (const [addr, cat] of Object.entries(CATEGORY_OVERRIDES)) overrides.set(`1:${addr.toLowerCase()}`, cat)
  return makeCategoryResolver({ seedCategories, overrides })
}

async function run() {
  const log = (m: string) => console.error(m)
  const allowlist = allowlistJson as unknown as Allowlist
  const categoryFor = categoryResolver()
  const allVerdicts: Verdict[] = []
  if (!DRY_RUN) fs.mkdirSync(OUT_DIR, { recursive: true })
  const builtAt = new Date().toISOString().slice(0, 10)
  const chains = chainsToRun()
  const blockedChains: number[] = []
  if (chains.length !== PIPELINE_CONFIG.chains.length) log(`scoped run: chain(s) ${chains.join(', ')} (of ${PIPELINE_CONFIG.chains.join(', ')})`)

  for (const chainId of chains) {
    log(`\n━━ chain ${chainId} ━━`)
    const { fetchers, getCgSet } = makeFetchers(chainId)
    const result = await buildChainCatalog(chainId, {
      fetchSources: fetchers.map((f) => async () => {
        const r = await f()
        return { ...r, entries: applyCuratedCorrections(r.entries) }
      }),
      fetchMarket: makeMarketFetcher(chainId),
      fetchVolume: makeVolumeFetcher(chainId),
      fetchVolumeHistory: makeVolumeHistoryFetcher(chainId, resolveSingleSourceConfig(PIPELINE_CONFIG, chainId).days, undefined, log),
      collectVerdicts: (tokens) => {
        const cg = getCgSet()
        return collectVerdicts(tokens, { log, cgSets: cg ? new Map([[chainId, cg]]) : undefined })
      },
      allowlist,
      seeds: seedsFor(chainId),
      handCuratedSeeds: handCuratedSeedsFor(chainId),
      cores: CORE_TOKENS[chainId],
      config: PIPELINE_CONFIG,
      categoryFor,
      logoFor,
      log,
      previousCatalog: previousCatalogFor(chainId),
      previousSourceCounts: previousSourceCountsFor(chainId),
      acceptedSourceSizes: acceptedSourceSizesFor(chainId),
      builtAt,
    })

    if (DRY_RUN) {
      log(`\nwould include ${result.report.included} token(s) (verified ${result.report.verified}) — dry run, ${path.join(OUT_DIR, `token-catalog.${chainId}.json`)} NOT written`)
      for (const l of formatSingleSourceDryRun(chainId, result.tokens, result.report)) log(l)
      continue
    }

    // [fix/catalog-refresh-drops-untrusted] The decision: what may ship for this chain. A token the
    // guard calls fatal is left out (new) or removed (already on the site, listed in the PR body); a
    // dead upstream list, a protected token or an over-cap removal blocks the chain and changes NOTHING.
    const previousRows = [...previousCatalogFor(chainId).values()]
    const protectedAddresses = new Set([...CORE_TOKENS[chainId].map((c) => c.address.toLowerCase()), ...handCuratedSeedsFor(chainId)])
    const audit = (rows: readonly CatalogRow[]) => deriveGuardOutcomes(chainId, [...rows], result.verdicts, allowlist)
    let decision = decideRefresh({
      chainId,
      previous: previousRows,
      candidate: result.tokens,
      audit,
      protectedAddresses,
      trustedList: { previous: previousSourceCountsFor(chainId)?.coingecko ?? null, current: result.sourceCounts.coingecko ?? null },
      pipelineDropReasons: new Map(result.report.trustLost.map((t) => [t.address.toLowerCase(), t.reason])),
      heldBackSources: result.heldBackSources,
    })
    // [rule B] at most 25 additions per chain (and never past the chain's size bound), highest 7-day volume first.
    // Volumes are looked up only when the cap actually bites.
    let capVolumes = new Map<string, number | null>()
    if (!decision.blocked) {
      const capInput = { previous: previousRows, protectedAddresses, sizeBound: CATALOG_SIZE_BOUND[chainId] }
      const cappable = cappableAdditions(decision, previousRows, protectedAddresses)
      if (cappable.length > additionsAllowed(decision, capInput).allowed) {
        const top = [...cappable].sort((a, b) => (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1)).slice(0, CAP_VOLUME_LOOKUP_LIMIT)
        capVolumes = await sevenDayVolumes(chainId, top.map((r) => ({ chainId, symbol: r.symbol, address: r.address, why: '' })), log, CAP_VOLUME_LOOKUP_LIMIT)
      }
      decision = applyAdditionsCap(decision, { ...capInput, volume7d: capVolumes, audit })
    }
    const volume7d = await sevenDayVolumes(chainId, [...decision.attempted.removed, ...decision.attempted.leftOut], log)
    for (const [addr, v] of capVolumes) if (!volume7d.has(addr) || volume7d.get(addr) == null) volume7d.set(addr, v)
    writeDecisionArtifacts(chainId, decision, volume7d)
    log(`\ndecision: kept ${decision.catalog.length}, removed ${decision.attempted.removed.length}, left out ${decision.attempted.leftOut.length}, held back by the cap ${decision.heldBack.length}, sources held back ${decision.heldBackSources.length}`)
    for (const h of decision.heldBackSources) log(`  SOURCE HELD BACK  ${h.source} ${h.previous} → ${h.current} (chain ${h.chainId})`)
    for (const l of decision.heldBack) log(`  HELD BACK (cap)  ${l.symbol} ${l.address} — ${l.why}`)
    for (const l of decision.attempted.removed) log(`  REMOVED  ${l.symbol} ${l.address} — ${l.why}`)
    for (const l of decision.attempted.leftOut) log(`  LEFT OUT ${l.symbol} ${l.address} — ${l.why}`)
    if (decision.blocked) {
      blockedChains[blockedChains.length] = chainId
      log(`::error::refresh BLOCKED for chain ${chainId} (${decision.blocked.reason}): ${decision.blocked.detail} — nothing written for this chain`)
      continue
    }
    const finalTokens = decision.catalog

    // keep only verdicts for tokens that actually shipped (the guard gate audits the
    // final catalog; extra rows would go stale as sources churn)
    const shipped = new Set(finalTokens.map((t) => t.address.toLowerCase()))
    allVerdicts.push(...result.verdicts.filter((v) => shipped.has(v.address.toLowerCase())))

    const file = path.join(OUT_DIR, `token-catalog.${chainId}.json`)
    const payload = {
      $comment:
        'AUTO-GENERATED by scripts/token-catalog/build.ts (npm run tokens:sync) — DO NOT EDIT BY HAND. ' +
        'Cross-verified multi-source token catalog; see docs/Prompts/CHORE-TOKEN-CATALOG-PIPELINE.md. ' +
        'verified:true = >=minSources independent sources agreed on this (chainId, EIP-55 address) AND the catalog guard passed it on-chain ' +
        '(or, for a row carrying `admission`, ONE source + 24h volume >= admission.minDailyVolumeUsd on each of the last admission.days days, AND the guard).',
      // v2 [fix/token-search-ranking-squatting]: rows carry volume24hUsd/volumeSource/
      // volumeFetchedAt (null, never a misleading 0, when no source resolved a volume).
      schemaVersion: 2,
      chainId,
      config: {
        minSources: PIPELINE_CONFIG.minSources,
        lowLiqMinSources: PIPELINE_CONFIG.lowLiqMinSources,
        liquidityFloorUsd: PIPELINE_CONFIG.liquidityFloorUsd,
        defillamaConfidenceMin: PIPELINE_CONFIG.defillamaConfidenceMin,
        maxNewTokensPerChain: PIPELINE_CONFIG.maxNewTokensPerChain[chainId] ?? null,
        requiredSourceForNew: PIPELINE_CONFIG.requiredSourceForNew,
      },
      sourcesUsed: [...result.sourcesUsed].sort(),
      counts: { included: finalTokens.length, verified: finalTokens.filter((t) => t.verified).length, sourceCounts: result.sourceCounts },
      tokens: finalTokens,
    }
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n')

    // ── build report (feeds FEEDBACK) ──
    const populatedVolume = finalTokens.filter((t) => t.volume24hUsd != null).length
    log(`\nwrote ${file}`)
    log(`  volume24hUsd populated: ${populatedVolume}/${finalTokens.length}`)
    log(`  sources used: ${payload.sourcesUsed.join(', ') || 'NONE'}`)
    for (const n of result.sourceNotes) log(`  note: ${n}`)
    log(`  included: ${finalTokens.length} (verified: ${finalTokens.filter((t) => t.verified).length})`)
    if (result.report.unverifiedSeeds.length) {
      log(`  UNVERIFIED SEEDS (kept, honest ⚠ — flag in FEEDBACK):`)
      for (const s of result.report.unverifiedSeeds) log(`    ${s.symbol} ${s.address} — ${s.reason}`)
    }
    if (result.report.trustLost.length) {
      log(`  REMOVED (trust lost — continuity drop, FEEDBACK):`)
      for (const t of result.report.trustLost) log(`    ${t.symbol} ${t.address} — ${t.reason}`)
    }
    if (result.report.conflicts.length) {
      log(`  symbol conflicts (kept canonical, rejected rest):`)
      for (const c of result.report.conflicts) log(`    ${c.symbol}: kept ${c.kept}, rejected ${c.rejected.join(', ')}`)
    }
    if (result.report.capped.length) log(`  capped (over maxNewTokensPerChain): ${result.report.capped.length}`)
    if (result.report.retained.length) {
      log(`  retained from previous (source flake — FEEDBACK):`)
      for (const r of result.report.retained) log(`    ${r.symbol} ${r.address} — missing: ${r.missingSources.join(', ')}`)
    }
    const byReason = new Map<string, number>()
    for (const r of result.report.rejections) byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + 1)
    for (const [reason, n] of byReason) log(`  rejected ${reason}: ${n}`)
  }

  if (DRY_RUN) {
    log('\ndry run complete — no files written')
    return
  }
  // a blocked chain must NOT be passed as "covered": writeTrustFixture replaces a covered chain's rows
  // with the (empty) verdict set and would wipe the verdicts the unchanged catalog still needs.
  const written = chains.filter((c) => !blockedChains.includes(c))
  if (written.length > 0) {
    const { file, count } = writeTrustFixture(allVerdicts, written)
    log(`\nrefreshed ${file}: ${count} verdicts (same pass as the catalog build)`)
  }
  if (blockedChains.length > 0) {
    throw new RefreshBlockedError(`refresh blocked for chain(s) ${blockedChains.join(', ')} — see ${REPORT_DIR}/blocked.<chain>.txt; nothing was changed for them`)
  }
}

// [fix/catalog-seeds-include-unverified-rows] CLI guard (same pattern as
// scripts/check-product-claims.mjs / scripts/token-catalog/lib/fetch-sources.ts) — without it,
// build.test.ts importing `seedsFor` would trigger the real network pipeline as an import
// side effect. Only run() when this file is the entrypoint actually invoked, never on import.
if (import.meta.url === `file://${process.argv[1]}`) {
  run().catch((e) => {
    const msg = String(e?.message ?? e)
    console.error(`\nBUILD FAILED: ${msg}`)
    // [fix/catalog-trust-loss-means-previously-verified] one ::error:: annotation line so the
    // failure surfaces in the GitHub Actions run summary — no catalog written, no PR opened
    // (the PR step only runs after this script exits 0). Not tied to any separate alert wiring.
    const label = e instanceof OutageSuspectedError ? 'catalog outage breaker tripped' : e instanceof RefreshBlockedError ? 'catalog refresh blocked' : 'catalog build failed'
    console.error(`::error::${label}: ${msg}`)
    process.exit(1)
  })
}
