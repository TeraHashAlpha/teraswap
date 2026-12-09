/**
 * [goal 145] Recorded Chainlink heartbeats vs the heartbeats Chainlink PUBLISHES, for every feed the app reads.
 *
 * The price-age rule (getFeedStalenessSec in src/lib/chains/chainlink-feeds.ts) rejects a price older than 1.5 x its feed's
 * heartbeat, so a recorded heartbeat that drifts from Chainlink's own value moves a limit nobody chose. This module is pure:
 * the directory lists come in as arguments (check.ts fetches them), and it returns one row per configured feed plus the
 * Markdown table docs/Reports/CHAINLINK-FEED-HEARTBEATS.md. Its tests run on fixtures; no network.
 */
import { DIRECTORY_HOST } from '../dca-feeds/directory'
import {
  listConfiguredFeedTokens,
  listRecordedHeartbeatFeeds,
  resolveFeed,
  getExchangeRatePair,
  getFeedHeartbeatSec,
  getFeedExpectation,
  getFeedStalenessSec,
} from '@/lib/chains/chainlink-feeds'

/** Chainlink's directory file per chain (host: DIRECTORY_HOST). A supported chain missing here fails the check. */
export const HEARTBEAT_DIRECTORY_PATH: Readonly<Record<number, string>> = {
  1: '/feeds-mainnet.json',
  8453: '/feeds-ethereum-mainnet-base-1.json',
  42161: '/feeds-ethereum-mainnet-arbitrum-1.json',
}

export function heartbeatDirectoryUrl(chainId: number): string | null {
  const path = HEARTBEAT_DIRECTORY_PATH[chainId]
  return path ? `https://${DIRECTORY_HOST}${path}` : null
}

/**
 * Proxies the directory does not list under their own address, matched by the aggregator they point to instead. Each value is
 * the proxy's on-chain `aggregator()`, read from a public node; if Chainlink moves the proxy to a new aggregator, the feed no
 * longer matches and the check says so.
 *   8453 ETH/USD 0x7104…Bb70: aggregator() = 0x05c8…7bB0 (mainnet.base.org, block 65987810, 2026-12-04), which the Base
 *   directory lists as `eth-usd-shared-svr-2` (heartbeat 1200 s).
 */
export const MATCH_BY_AGGREGATOR: Readonly<Record<number, Readonly<Record<string, string>>>> = {
  8453: {
    '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70': '0x05c84a58fe042275b37db038baacd15f410c7bb0',
  },
}

/** The directory fields this check reads. */
export interface DirectoryEntry {
  proxyAddress?: string | null
  /**
   * [feat/dca-feed-batch-2026-12] The entry's second proxy over the same aggregator. On Base a pair listed only as "Shared SVR"
   * entries has its ENS-named proxy here (`xrp-usd`, `sol-usd`: the feeds registered for cbXRP and SOL).
   */
  secondaryProxyAddress?: string | null
  contractAddress?: string | null
  heartbeat?: number | string | null
  path?: string | null
  name?: string | null
  docs?: { clicProductName?: string | null } | null
}

export type RowStatus =
  | 'ok' //               recorded = published
  | 'mismatch' //         recorded ≠ published
  | 'unrecorded' //       published, not recorded: the feed falls under the 60 min rule by omission
  | 'unpublished' //      recorded, but the directory has no entry to cite
  | 'not-in-directory' // neither: the 60 min rule applies (mainnet PEPE/USD)

export interface FeedRow {
  chainId: number
  feed: string
  description: string | null
  usedFor: string[]
  recorded: number | null
  published: number | null
  matchedBy: 'proxy' | 'aggregator' | 'secondary' | null
  directoryPath: string | null
  directoryName: string | null
  limitSec: number
  status: RowStatus
}

export interface ConfiguredFeed {
  chainId: number
  feed: string
  usedFor: string[]
}

/**
 * Every feed proxy the app reads, per chain, with what it prices: single feeds, both legs of a composition, the direct primary
 * of a preferred token, and both feeds of a depeg (exchange-rate) pair. Derived from the registries, so a feed added later is
 * covered with no edit here.
 */
export function collectConfiguredFeeds(): ConfiguredFeed[] {
  const byKey = new Map<string, ConfiguredFeed>()
  const add = (chainId: number, feed: string, use: string) => {
    const key = `${chainId}:${feed.toLowerCase()}`
    const row = byKey.get(key) ?? { chainId, feed, usedFor: [] }
    if (!row.usedFor.includes(use)) row.usedFor.push(use)
    byKey.set(key, row)
  }
  for (const { chainId, token } of listConfiguredFeedTokens()) {
    const r = resolveFeed(token, chainId)
    if (!r) continue
    const t = token.toLowerCase()
    if (r.kind === 'single') add(chainId, r.leg.address, `${t} price`)
    else {
      if (r.kind === 'preferred') add(chainId, r.primary.address, `${t} price (direct)`)
      add(chainId, r.base.address, `${t} price (base leg)`)
      add(chainId, r.quote.address, `${t} price (quote leg)`)
    }
    const pair = getExchangeRatePair(token, chainId)
    if (pair) {
      add(chainId, pair.market, `${t} depeg (market)`)
      add(chainId, pair.exchangeRate, `${t} depeg (exchange rate)`)
    }
  }
  return [...byKey.values()]
}

function findEntry(chainId: number, feed: string, directory: readonly DirectoryEntry[]): { entry: DirectoryEntry; by: 'proxy' | 'aggregator' | 'secondary' } | null {
  const f = feed.toLowerCase()
  const byProxy = directory.find((e) => (e.proxyAddress ?? '').toLowerCase() === f)
  if (byProxy) return { entry: byProxy, by: 'proxy' }
  const aggregator = MATCH_BY_AGGREGATOR[chainId]?.[f]
  if (aggregator) {
    const byAggregator = directory.find((e) => (e.contractAddress ?? '').toLowerCase() === aggregator)
    if (byAggregator) return { entry: byAggregator, by: 'aggregator' }
  }
  // [feat/dca-feed-batch-2026-12] Last: the directory names the proxy itself, as an entry's secondaryProxyAddress (no typed
  // address). Exactly one entry must name it; two would leave the heartbeat ambiguous, so neither is cited.
  const bySecondary = directory.filter((e) => (e.secondaryProxyAddress ?? '').toLowerCase() === f)
  if (bySecondary.length === 1) return { entry: bySecondary[0], by: 'secondary' }
  return null
}

/**
 * A directory string as the report may show it, or 'invalid'. The report is Markdown built from network data, so a value is
 * shown only when it has the plain shape Chainlink uses (`eth-usd-shared-svr-2`, `ETH/USD-RefPrice-DF-Base-001`): letters,
 * digits, `.`, `/`, `-`, space; at most 80 characters. A pipe, backtick, angle bracket or line break never reaches the table.
 */
export function safeDirectoryText(value: unknown): string | null {
  if (value == null || value === '') return null
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ./-]{0,79}$/.test(value) ? value : 'invalid'
}

function publishedHeartbeat(entry: DirectoryEntry | undefined): number | null {
  if (!entry || entry.heartbeat == null || entry.heartbeat === '') return null
  const n = Number(entry.heartbeat)
  return Number.isInteger(n) && n > 0 ? n : null
}

function statusOf(recorded: number | null, published: number | null): RowStatus {
  if (recorded != null && published != null) return recorded === published ? 'ok' : 'mismatch'
  if (published != null) return 'unrecorded'
  if (recorded != null) return 'unpublished'
  return 'not-in-directory'
}

/** Used-for text of a recorded heartbeat whose feed no price path reads (checked against the directory all the same). */
export const NOT_READ = 'not read by a price path'

/**
 * One row per configured feed, plus one per recorded heartbeat whose feed no price path reads (`usedFor` = [NOT_READ], on
 * the chain whose directory lists it): a recorded value is checked even when nothing reads it today, since a later edit
 * could start trusting it. `directories` maps chain id to that chain's directory list.
 */
export function compareHeartbeats(
  feeds: readonly ConfiguredFeed[],
  directories: Readonly<Record<number, readonly DirectoryEntry[]>>,
): FeedRow[] {
  const configured = new Set(feeds.map((f) => f.feed.toLowerCase()))
  const unread: ConfiguredFeed[] = listRecordedHeartbeatFeeds()
    .filter((f) => !configured.has(f))
    .map((f) => {
      const chain = Object.keys(directories).map(Number).find((c) => findEntry(c, f, directories[c] ?? []))
      return { chainId: chain ?? 0, feed: f, usedFor: [NOT_READ] }
    })
  const rows = [...feeds, ...unread].map((f): FeedRow => {
    const hit = findEntry(f.chainId, f.feed, directories[f.chainId] ?? [])
    const recorded = getFeedHeartbeatSec(f.feed)
    const published = publishedHeartbeat(hit?.entry)
    return {
      chainId: f.chainId,
      feed: f.feed,
      description: getFeedExpectation(f.feed)?.description ?? null,
      usedFor: [...f.usedFor].sort(),
      recorded,
      published,
      matchedBy: hit?.by ?? null,
      directoryPath: safeDirectoryText(hit?.entry.path),
      directoryName: safeDirectoryText(hit?.entry.docs?.clicProductName ?? hit?.entry.name),
      limitSec: getFeedStalenessSec(f.feed),
      status: statusOf(recorded, published),
    }
  })
  rows.sort((a, b) => a.chainId - b.chainId || String(a.description).localeCompare(String(b.description)) || a.feed.localeCompare(b.feed))
  return rows
}

/** Rows that fail the check. `not-in-directory` does not: such a feed has no heartbeat to record and gets the 60 min rule. */
export function failures(rows: readonly FeedRow[]): FeedRow[] {
  return rows.filter((r) => r.status === 'mismatch' || r.status === 'unrecorded' || r.status === 'unpublished')
}

const CHAIN_NAME: Readonly<Record<number, string>> = { 1: 'Ethereum Mainnet (1)', 8453: 'Base (8453)', 42161: 'Arbitrum One (42161)' }

const fmtSec = (s: number | null) => (s == null ? '-' : `${s} s`)

/** The generated report. `readAt` is the date the directory files were read (YYYY-MM-DD). */
export function renderReport(rows: readonly FeedRow[], readAt: string): string {
  const out: string[] = []
  out.push('# Chainlink feed heartbeats: recorded vs published')
  out.push('')
  out.push('<!-- GENERATED by `npx --yes tsx --tsconfig tsconfig.json scripts/chainlink-heartbeats/check.ts > docs/Reports/CHAINLINK-FEED-HEARTBEATS.md`. Do not edit by hand. -->')
  out.push('')
  out.push(`Every Chainlink feed the app reads, with the heartbeat recorded in \`src/lib/chains/chainlink-feeds.ts\` (\`FEED_HEARTBEAT_SEC\`) and the`)
  out.push(`heartbeat Chainlink publishes for it in its reference-data directory (\`https://${DIRECTORY_HOST}\`), read ${readAt}.`)
  out.push('The price-age rule, the same on the swap screens and the server: a price is rejected when older than 1.5 x its feed\'s')
  out.push('heartbeat (the Limit column); a feed with no recorded heartbeat, after 60 minutes. CI job `chainlink-heartbeats` (report-only) runs this check.')
  out.push('')
  const bad = failures(rows)
  out.push(`Feeds: ${rows.length}. Recorded = published: ${rows.filter((r) => r.status === 'ok').length}. Not in the directory (60 min rule): ${rows.filter((r) => r.status === 'not-in-directory').length}. Failing: ${bad.length}.`)
  const unread = rows.filter((r) => r.usedFor.includes(NOT_READ)).length
  if (unread) out.push(`Recorded heartbeats whose feed is ${NOT_READ}: ${unread} (rows marked so below, checked like the rest).`)
  for (const chainId of [...new Set(rows.map((r) => r.chainId))].sort((a, b) => a - b)) {
    out.push('')
    out.push(`## ${CHAIN_NAME[chainId] ?? `Chain ${chainId}`}`)
    out.push('')
    out.push(`Source: \`${heartbeatDirectoryUrl(chainId) ?? 'no directory file'}\`, the entry named in the Directory entry column.`)
    out.push('')
    out.push('| Feed | Proxy | Used for | Published | Directory entry | Recorded | Limit | Status |')
    out.push('|---|---|---|---|---|---|---|---|')
    for (const r of rows.filter((x) => x.chainId === chainId)) {
      const entry = r.directoryPath
        ? `\`${r.directoryPath}\`${r.directoryName ? ` (${r.directoryName})` : ''}${r.matchedBy === 'aggregator' ? ', matched by aggregator' : r.matchedBy === 'secondary' ? ', its secondary proxy' : ''}`
        : 'none'
      out.push(`| ${r.description ?? '?'} | \`${r.feed}\` | ${r.usedFor.join('; ')} | ${fmtSec(r.published)} | ${entry} | ${fmtSec(r.recorded)} | ${fmtSec(r.limitSec)} | ${r.status} |`)
    }
  }
  out.push('')
  return out.join('\n')
}
