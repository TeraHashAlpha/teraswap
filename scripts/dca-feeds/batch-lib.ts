/**
 * [feat/dca-feed-batch] PURE core of the monthly feed batch (scripts/dca-feeds/batch.ts is the thin I/O shell).
 * No network, no file access, no clock: every input is passed in, so the rules are testable on recorded fixtures.
 *
 * For a named list of symbols on ONE chain it turns rows of src/config/dca-feed-registrations.json into
 * `enabled: true, action: "register", batch: "<YYYY-MM>"` rows, creating a row that does not exist yet from
 * Chainlink's public feed directory joined to OUR token catalog. No address is typed: the token comes from the
 * catalog, the feed from the directory, and both must already be in EIP-55 form.
 *
 * ALL OR NOTHING: one refused symbol means no config is produced. Every other row is left byte-identical.
 *
 * [feat/dca-feed-batch-2026-12] NAMED EXCEPTIONS. The config's `exceptions` list holds owner decisions, each
 * `{ chain, symbol, token, kind, value, reason, decidedBy: "owner", decidedOn }`, that lift ONE rule for ONE symbol on ONE chain:
 *   category           the directory category `value` (other than low / medium) is accepted for this symbol
 *   underlyingFeed     the row's feed is the feed of another asset, `value` = "ASSET / USD"; the row carries `feedAsset`, and the
 *                      wrapped token's OWN feed must exist and answer within 2 % of it at run time (read for that, never registered)
 *   feedDecimals       a feed answering with `value` (18) decimals; the usual shape is 8
 *   standardProxyOfSvrEntry  [goal 160b, owner decision 2026-12-09] the pair has no plain proxy; take the PRIMARY `proxyAddress`
 *                      (Chainlink's "Standard" proxy) of the ONE directory entry whose `path` is `value`, an entry that also lists an
 *                      SVR secondary proxy. Refused unless, read live on two RPCs, the aggregator behind that proxy is also the one
 *                      behind the entry's SVR proxy, holds the SVR proxy exactly once as an immutable address and the row's proxy
 *                      never (`svrAggregatorProblems`). It replaces round 1's `ensSecondaryProxy` (the SVR read path), which is gone.
 * NO EXCEPTION LIFTS THE OWNER RULE (goal 160c, owner decision 2026-12-10, A119b R2-1): whoever owns a feed proxy can re-point it at
 * once, so for every row, on two RPCs that must agree, `owner()` of the feed proxy must be a contract (`feedProxyProblems`).
 * An exception must name the row's token and must be used by a row (no dead exceptions). Without one, every rule is as strict as
 * before. For EVERY symbol, exception or not, the feed is never an address the directory lists as an entry's `secondaryProxyAddress`
 * (an SVR proxy). A79 S-2: every row the tool touches must be the directory feed of its own asset (or of its `feedAsset`). A79 S-3:
 * `provenanceProblems` replays every recorded batch fixture; lib.ts accepts an enabled phase-2 row only if a replay produces it.
 */
import { getAddress, keccak256 } from 'viem'

export interface RegistrationRow {
  symbol: string; token: string; feed: string; description: string; decimals: number; tokenDecimals: number
  heartbeat: number; maxStaleness: number | null; tier: string; phase: number; enabled: boolean; action: string
  source: string; batch?: string
  /** [feat/dca-feed-batch-2026-12] The asset the feed prices, when it is not the row's symbol (underlyingFeed exception). */
  feedAsset?: string
}
export type ExceptionKind = 'category' | 'underlyingFeed' | 'feedDecimals' | 'standardProxyOfSvrEntry'
export const EXCEPTION_KINDS: readonly ExceptionKind[] = ['category', 'underlyingFeed', 'feedDecimals', 'standardProxyOfSvrEntry']
/** One owner decision that lifts one rule for one symbol on one chain. */
export interface FeedException {
  chain: number; symbol: string; token: string; kind: ExceptionKind; value: string | number
  reason: string; decidedBy: string; decidedOn: string
}
export interface RegistrationConfig {
  schema: number; source: string
  chains: Record<string, { name: string; rows: RegistrationRow[] }>
  exceptions?: FeedException[]
}
/** One entry of Chainlink's reference-data directory (only the fields the batch reads). */
export interface DirectoryEntry {
  name?: string; path?: string; ens?: string | null
  /** The entry's primary proxy: Chainlink's "Standard" proxy. */
  proxyAddress?: string | null
  /** The entry's SVR proxy, over the same aggregator: through it a public round shows only after the aggregator's cutoff (A119 S-1). */
  secondaryProxyAddress?: string | null
  svrDisplayLabel?: string
  heartbeat?: number; decimals?: number; feedCategory?: string
  docs?: { baseAsset?: string; quoteAsset?: string; hidden?: boolean; shutdownDate?: string }
}
/** One token of src/config/generated/token-catalog.<chainId>.json (only the fields the batch reads). */
export interface CatalogToken { address: string; symbol: string; decimals: number; category?: string; verified?: boolean }

/** What ONE RPC answered for a feed: description(), decimals(), latestRoundData(). */
export interface FeedReading { description: string; decimals: number; answer: string; updatedAt: number }
export interface ReadFailure { error: string }
export interface LiveReadings {
  /** Unix seconds the readings were taken at. */
  now: number
  /** Keyed by lowercased feed address: one reading per RPC, in RPC order. */
  feeds: Record<string, Array<FeedReading | ReadFailure>>
  /** Keyed by lowercased token address: the token's own decimals(). */
  tokenDecimals: Record<string, number | ReadFailure>
  /** [goal 160c] Who owns each feed proxy and what it points to, keyed by the lowercased feed: one reading per RPC, in RPC order. */
  proxies?: Record<string, Array<ProxyReading | ReadFailure>>
  /** [goal 160b] standardProxyOfSvrEntry: keyed by the lowercased row feed, one reading per RPC, in RPC order. */
  aggregators?: Record<string, Array<AggregatorReading | ReadFailure>>
  /** [goal 160b] The runtime code (eth_getCode) of each aggregator read, keyed by its keccak256; each reading names the hash it got. */
  codes?: Record<string, string>
}
/** [goal 160c, A119b R2-1] What ONE RPC answered for a feed PROXY: where it points and who can re-point it. */
export interface ProxyReading {
  /** `aggregator()` of the feed proxy. */
  aggregator: string
  /** `owner()` of the feed proxy. */
  owner: string
  /** eth_getCode of the owner: its size in bytes (0 = no code) and its first three bytes ('0x' when there is none). */
  ownerCodeSize: number
  ownerCodeHead: string
}
/** What ONE RPC answered for the aggregator behind a Standard proxy (standardProxyOfSvrEntry). */
export interface AggregatorReading {
  /** `aggregator()` of the row's proxy. */
  aggregator: string
  /** `aggregator()` of the directory entry's SVR (secondary) proxy. */
  secondaryAggregator: string
  /** keccak256 of the aggregator's runtime code, as this RPC returned it. */
  codeHash: string
}

/** `maxStaleness` per chain, as already registered on-chain (runbook section 0). */
export const MAX_STALENESS_RULE: Record<number, (heartbeat: number) => number> = {
  8453: hb => hb + 3600,
  42161: hb => 2 * (hb + 13) + 60,
}
export const ALLOWED_CATEGORIES: readonly string[] = ['low', 'medium']
export const BATCH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
export const MIN_RPC_READINGS = 2
/** The usual feed shape: `decimals()` 8. Anything else needs a feedDecimals exception. */
export const USUAL_FEED_DECIMALS = 8
/** The only other value executeTokenUsdFeed accepts (`require(feedDecimals == 8 || feedDecimals == 18)`). */
export const EXCEPTION_FEED_DECIMALS = 18
/** underlyingFeed: the wrapped token's own feed must answer within this many basis points of the registered feed (inclusive). */
export const UNDERLYING_MAX_DEVIATION_BPS = 200n
/** A stablecoin's feed must answer inside this band (hundredths of a dollar, inclusive). */
export const STABLE_BAND_CENTS = { min: 98, max: 102 } as const
const STABLE_CATEGORY = 'Stablecoin'
const DAY_SEC = 86400
/** Row key order of a created row: the order build-config.mjs writes, then `batch`, then `feedAsset` when there is one. */
const ROW_KEYS = ['symbol', 'token', 'feed', 'description', 'decimals', 'tokenDecimals', 'heartbeat', 'maxStaleness',
  'tier', 'phase', 'enabled', 'action', 'source', 'batch', 'feedAsset'] as const
const EXCEPTION_KEYS = ['chain', 'symbol', 'token', 'kind', 'value', 'reason', 'decidedBy', 'decidedOn'] as const
const UNDERLYING_RE = /^([A-Z0-9]+) \/ USD$/
/** A directory `path`: lowercase words joined by single hyphens (e.g. "xrp-usd-shared-svr-2"). */
const ENTRY_PATH_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

export const serializeConfig = (config: RegistrationConfig): string => `${JSON.stringify(config, null, 2)}\n`

const lc = (a: string) => a.toLowerCase()
export function isChecksummed(a: unknown): a is string {
  if (typeof a !== 'string' || a.length !== 42) return false
  try { return getAddress(a) === a } catch { return false }
}
const isFailure = (r: unknown): r is ReadFailure => typeof r === 'object' && r !== null && 'error' in r
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
/** An integer answer with `decimals` places, every place written (1.00000000, not 1). */
function fixed(answer: bigint, decimals: number): string {
  const neg = answer < 0n
  const digits = (neg ? -answer : answer).toString().padStart(decimals + 1, '0')
  const out = decimals > 0 ? `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}` : digits
  return neg ? `-${out}` : out
}

/**
 * The PLAIN proxy of a directory pair: the canonical ENS-named entry. An SVR / shared-SVR sibling has no ENS name,
 * carries a `secondaryProxyAddress` and an "-svr" path; none of those is ever a candidate.
 */
export function isPlainProxy(e: DirectoryEntry): boolean {
  return typeof e.ens === 'string' && e.ens !== '' && e.path === e.ens
    && !e.secondaryProxyAddress && !/svr/i.test(e.path ?? '')
    && e.docs?.hidden !== true && !e.docs?.shutdownDate
}

// ── Named exceptions ─────────────────────────────────────────────────────────────────────────────────────────────────

const exceptionList = (config: RegistrationConfig): FeedException[] => (Array.isArray(config.exceptions) ? config.exceptions : [])
/** The exceptions of one symbol on one chain, by kind (exceptionListProblems guarantees at most one per kind). */
export function exceptionsOf(config: RegistrationConfig, chainId: number, symbol: string): Partial<Record<ExceptionKind, FeedException>> {
  const out: Partial<Record<ExceptionKind, FeedException>> = {}
  for (const e of exceptionList(config)) if (e.chain === chainId && e.symbol === symbol && !out[e.kind]) out[e.kind] = e
  return out
}
const describeException = (e: FeedException) => `${e.kind}=${String(e.value)}`
const underlyingAsset = (e: FeedException | undefined): string | undefined => (e ? UNDERLYING_RE.exec(String(e.value))?.[1] : undefined)

/** The shape of the `exceptions` list. Any problem refuses the whole batch. */
export function exceptionListProblems(config: RegistrationConfig): string[] {
  const list: unknown = config.exceptions
  if (list === undefined) return []
  if (!Array.isArray(list)) return ['exceptions is not a list']
  const problems: string[] = []
  const firstOfKind = new Set<string>()
  const firstOfSymbol = new Map<string, { n: number; token: unknown }>()
  list.forEach((raw: unknown, n: number) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) { problems.push(`exception ${n + 1} is not an object`); return }
    const e = raw as Record<string, unknown>
    const at = `exception ${n + 1} (${String(e.symbol)} ${String(e.kind)})`
    const keys = Object.keys(e)
    if (keys.length !== EXCEPTION_KEYS.length || keys.some((k, i) => k !== EXCEPTION_KEYS[i])) {
      problems.push(`${at}: keys must be exactly ${EXCEPTION_KEYS.join(', ')}, in that order`)
    }
    if (!Number.isInteger(e.chain) || !config.chains[String(e.chain)]) problems.push(`${at}: chain ${String(e.chain)} has no rows in the config`)
    if (typeof e.symbol !== 'string' || e.symbol === '') problems.push(`${at}: symbol is empty`)
    if (!isChecksummed(e.token)) problems.push(`${at}: token is not an EIP-55 address`)
    const v = e.value
    switch (e.kind) {
      case 'category':
        if (typeof v !== 'string' || v === '' || ALLOWED_CATEGORIES.includes(v)) problems.push(`${at}: value must be a category other than low or medium`)
        break
      case 'underlyingFeed': {
        const asset = typeof v === 'string' ? UNDERLYING_RE.exec(v)?.[1] : undefined
        if (!asset || asset === String(e.symbol).toUpperCase()) problems.push(`${at}: value must be "ASSET / USD" with ASSET other than the symbol`)
        break
      }
      case 'feedDecimals':
        if (v !== EXCEPTION_FEED_DECIMALS) problems.push(`${at}: value must be ${EXCEPTION_FEED_DECIMALS} (the executor accepts ${USUAL_FEED_DECIMALS} or ${EXCEPTION_FEED_DECIMALS}, and ${USUAL_FEED_DECIMALS} needs no exception)`)
        break
      case 'standardProxyOfSvrEntry':
        if (typeof v !== 'string' || !ENTRY_PATH_RE.test(v)) problems.push(`${at}: value must be a directory entry path (lowercase words joined by hyphens)`)
        break
      default:
        problems.push(`${at}: kind must be one of ${EXCEPTION_KINDS.join(', ')}`)
    }
    if (typeof e.reason !== 'string' || e.reason.trim() === '') problems.push(`${at}: reason is empty`)
    if (e.decidedBy !== 'owner') problems.push(`${at}: decidedBy must be "owner"`)
    if (typeof e.decidedOn !== 'string' || !DATE_RE.test(e.decidedOn)) problems.push(`${at}: decidedOn is not YYYY-MM-DD`)
    const kindKey = `${String(e.chain)}|${String(e.symbol)}|${String(e.kind)}`
    if (firstOfKind.has(kindKey)) problems.push(`${at}: a second entry of this kind for ${String(e.symbol)} on chain ${String(e.chain)}`)
    firstOfKind.add(kindKey)
    const symbolKey = `${String(e.chain)}|${String(e.symbol)}`
    const first = firstOfSymbol.get(symbolKey)
    if (!first) firstOfSymbol.set(symbolKey, { n, token: e.token })
    else if (first.token !== e.token) problems.push(`${at}: names another token than exception ${first.n + 1} for ${String(e.symbol)} on chain ${String(e.chain)}`)
  })
  return problems
}

/**
 * What a row needs from the exceptions list to be an enabled batch row (lib.ts / plan.ts): a tier other than low / medium, a feed
 * with decimals other than 8, or a `feedAsset`, each only with the matching exception for that chain, symbol and token.
 */
export function rowExceptionProblems(row: RegistrationRow, chainId: number, config: RegistrationConfig): string[] {
  const ex = exceptionsOf(config, chainId, row.symbol)
  const own = (e: FeedException | undefined) => (e && e.token === row.token ? e : undefined)
  const problems: string[] = []
  const category = own(ex.category)
  if (!ALLOWED_CATEGORIES.includes(row.tier) && category?.value !== row.tier) problems.push(`tier "${row.tier}" is not low or medium and no category exception names it`)
  const decimals = own(ex.feedDecimals)
  if (row.decimals !== USUAL_FEED_DECIMALS && decimals?.value !== row.decimals) problems.push(`feed decimals ${row.decimals} is not ${USUAL_FEED_DECIMALS} and no feedDecimals exception names it`)
  const under = own(ex.underlyingFeed)
  if (row.feedAsset !== undefined && !(under && under.value === row.description && underlyingAsset(under) === row.feedAsset)) {
    problems.push(`feedAsset "${row.feedAsset}" without an underlyingFeed exception "${row.description}"`)
  }
  if (row.feedAsset === undefined && under) problems.push(`an underlyingFeed exception "${String(under.value)}" but the row has no feedAsset`)
  return problems
}

/**
 * No dead exceptions: every entry must be used by a row of `config` (the config a run would write): the row exists, names the
 * exception's token and shows its effect. A standardProxyOfSvrEntry entry is checked against the directory of `chainId` only: its
 * entry must still be there under that path, list an SVR proxy and have the row's feed as its Standard proxy (runbook §9, when the
 * directory drops or renames a field an exception names).
 */
export function deadExceptionProblems(config: RegistrationConfig, chainId: number, directory: readonly DirectoryEntry[]): string[] {
  const problems: string[] = []
  for (const e of exceptionList(config)) {
    const at = `exception ${e.kind} for ${e.symbol} on chain ${e.chain}`
    const row = config.chains[String(e.chain)]?.rows.find(r => r.symbol === e.symbol)
    if (!row) { problems.push(`${at}: no row uses it (dead)`); continue }
    if (row.token !== e.token) { problems.push(`${at}: names token ${e.token}, the row's token is ${row.token}`); continue }
    const used =
      e.kind === 'category' ? row.tier === e.value
        : e.kind === 'feedDecimals' ? row.decimals === e.value
          : e.kind === 'underlyingFeed' ? row.description === e.value && row.feedAsset === underlyingAsset(e)
            : e.kind === 'standardProxyOfSvrEntry' ? (e.chain !== chainId || directory.some(d => d.path === e.value && d.proxyAddress === row.feed && !!d.secondaryProxyAddress))
              : false
    if (!used) problems.push(`${at}: the row does not use it (dead)`)
  }
  return problems
}

// ── Selection ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A feed the batch reads live: the expected identity and heartbeat. */
interface FeedTarget { feed: string; description: string; decimals: number; heartbeat: number }

export interface Candidate {
  symbol: string; token: string; feed: string; description: string; decimals: number; tokenDecimals: number
  heartbeat: number; maxStaleness: number; tier: string; stable: boolean
  /** true = the row is already in the config and is only switched on; false = the row is created. */
  existing: boolean
  /** The asset the feed prices, when it is not the symbol (underlyingFeed). */
  feedAsset?: string
  /** underlyingFeed: the wrapped token's own feed, read live only to compare (never registered). */
  ownFeed?: FeedTarget
  /** standardProxyOfSvrEntry: the entry's SVR (secondary) proxy, read live only for the aggregator check (never registered). */
  svrProxy?: string
  /** The exceptions this candidate uses, as `kind=value` (absent outside the batch, e.g. candidates-lib). */
  exceptions?: string[]
}
export type Selection = { symbol: string; candidate: Candidate; reasons: [] } | { symbol: string; candidate: null; reasons: string[] }

export interface SelectInput {
  config: RegistrationConfig; chainId: number; symbols: readonly string[]
  directory: readonly DirectoryEntry[]; catalog: readonly CatalogToken[]
}

/** Step 1 (no chain reads): which token, which feed, and whether the directory, the catalog and the exceptions allow it. */
export function selectBatch(input: SelectInput): Selection[] {
  const { config, chainId, symbols, directory, catalog } = input
  const rule = MAX_STALENESS_RULE[chainId]
  const rows = config.chains[String(chainId)]?.rows
  return symbols.map((symbol): Selection => {
    const refuse = (...reasons: string[]): Selection => ({ symbol, candidate: null, reasons })
    if (!rule) return refuse(`no maxStaleness rule for chain ${chainId}`)
    if (!rows) return refuse(`chain ${chainId} has no rows in the config`)
    if (symbols.filter(s => s === symbol).length > 1) return refuse('symbol named more than once')

    const matches = rows.filter(r => r.symbol === symbol)
    if (matches.length > 1) return refuse(`${matches.length} config rows carry this symbol`)
    const row = matches[0]
    if (row?.enabled) return refuse('already enabled')

    // OUR catalog: by token address for a row that exists, by exact symbol for a row to create.
    const listed = row ? catalog.filter(t => lc(t.address) === lc(row.token)) : catalog.filter(t => t.symbol === symbol)
    if (listed.length !== 1) return refuse(`${listed.length} catalog tokens match (need exactly 1)`)
    const token = listed[0]
    if (token.verified !== true) return refuse('catalog token is not verified')
    if (!isChecksummed(token.address)) return refuse(`catalog address is not EIP-55: ${token.address}`)
    if (row && row.token !== token.address) return refuse(`row token ${row.token} != catalog ${token.address}`)

    // Named exceptions of this symbol on this chain: each must name THIS token.
    const ex = exceptionsOf(config, chainId, symbol)
    const wrongToken = Object.values(ex).filter(e => e.token !== token.address)
    if (wrongToken.length) return refuse(...wrongToken.map(e => `exception ${e.kind} names token ${e.token}, the row's token is ${token.address}`))
    const under = ex.underlyingFeed
    const feedAsset = underlyingAsset(under)
    if (row && row.feedAsset !== feedAsset) return refuse(`row feedAsset ${String(row.feedAsset)} does not match the underlyingFeed exception (${String(feedAsset)})`)
    const asset = feedAsset ?? symbol

    // Chainlink directory: the directory carries no token address, so a created row joins on the exact
    // symbol ("SYMBOL / USD", or "ASSET / USD" under underlyingFeed); an existing row joins on the description it was built with.
    const description = row ? row.description : `${asset} / USD`
    if (!description.endsWith(' / USD')) return refuse(`description "${description}" is not a "… / USD" feed`)
    if (under && description !== under.value) return refuse(`description "${description}" is not the underlyingFeed "${String(under.value)}"`)
    const named = directory.filter(e => e.name === description && e.docs?.quoteAsset === 'USD'
      && (row ? true : e.docs?.baseAsset === asset))
    if (named.length === 0) return refuse(`the directory has no "${description}" feed on this chain`)
    // A79 S-2: an existing row is held to the same identity as a created one: the directory's base asset is the row's asset.
    // Case is ignored here only (row cbETH, directory CBETH); a created row joined on the exact symbol above.
    if (row) {
      const foreign = named.find(e => lc(e.docs?.baseAsset ?? '') !== lc(asset))
      if (foreign) return refuse(`directory base asset "${String(foreign.docs?.baseAsset)}" of "${description}" is not the row's asset "${asset}"`)
    }
    const plain = named.filter(isPlainProxy)
    const svrEntry = ex.standardProxyOfSvrEntry
    let entry: DirectoryEntry
    let feed: string
    let svrProxy: string | undefined
    if (svrEntry) {
      // [goal 160b] The Standard (primary) proxy of ONE named SVR entry; its SVR proxy is read only for the live aggregator check.
      const path = String(svrEntry.value)
      if (plain.length) return refuse(`"${description}" has ${plural(plain.length, 'plain proxy', 'plain proxies')}: the standardProxyOfSvrEntry exception is not needed`)
      const atPath = directory.filter(e => e.path === path)
      if (atPath.length !== 1) return refuse(`${atPath.length} directory entries have the path "${path}" (need exactly 1)`)
      entry = atPath[0]
      if (!named.includes(entry)) return refuse(`directory entry "${path}" is "${String(entry.name)}" of base asset "${String(entry.docs?.baseAsset)}", not the "${description}" feed of ${asset}`)
      if (entry.docs?.hidden === true || entry.docs?.shutdownDate) return refuse(`directory entry "${path}" is hidden or has a shutdown date`)
      if (!isChecksummed(entry.secondaryProxyAddress)) return refuse(`directory entry "${path}" lists no SVR (secondary) proxy in EIP-55 form (${String(entry.secondaryProxyAddress)}): it is not an SVR entry`)
      svrProxy = entry.secondaryProxyAddress
      if (!isChecksummed(entry.proxyAddress)) return refuse(`directory proxy is not EIP-55: ${String(entry.proxyAddress)}`)
      feed = entry.proxyAddress
      if (row && row.feed !== feed) return refuse(`row feed ${row.feed} is not the Standard proxy ${feed} of directory entry "${path}"`)
    } else {
      if (plain.length !== 1) return refuse(`"${description}": ${plain.length} plain proxies among ${named.length} directory entries (need exactly 1; SVR and secondary proxies never qualify)`)
      entry = plain[0]
      if (!isChecksummed(entry.proxyAddress)) return refuse(`directory proxy is not EIP-55: ${String(entry.proxyAddress)}`)
      feed = entry.proxyAddress
      if (row && row.feed !== feed) return refuse(`row feed ${row.feed} is not the directory's plain proxy ${feed}`)
    }
    // [goal 160b] EVERY symbol, with or without an exception: never an address the directory lists as an SVR (secondary) proxy.
    const svrOf = directory.filter(e => typeof e.secondaryProxyAddress === 'string' && lc(e.secondaryProxyAddress) === lc(feed))
    if (svrOf.length) return refuse(`the feed ${feed} is the SVR (secondary) proxy of directory ${svrOf.length === 1 ? 'entry' : 'entries'} ${svrOf.map(e => `"${String(e.path)}"`).join(', ')}: an SVR proxy is never registered`)

    const reasons: string[] = []
    const category = entry.feedCategory ?? ''
    const cat = ex.category
    if (cat) { if (category !== cat.value) reasons.push(`category exception "${String(cat.value)}" does not match the directory category "${category}"`) }
    else if (!ALLOWED_CATEGORIES.includes(category)) reasons.push(`directory category "${category}" is not low or medium`)
    const heartbeat = entry.heartbeat
    if (typeof heartbeat !== 'number' || !Number.isInteger(heartbeat) || heartbeat <= 0) reasons.push(`directory heartbeat ${String(heartbeat)} is not a positive integer`)
    if (typeof entry.decimals !== 'number') reasons.push('directory entry has no decimals')
    if (row && row.heartbeat !== heartbeat) reasons.push(`row heartbeat ${row.heartbeat} != directory ${String(heartbeat)}`)
    if (row && row.decimals !== entry.decimals) reasons.push(`row feed decimals ${row.decimals} != directory ${String(entry.decimals)}`)
    else if (typeof entry.decimals === 'number') {
      const dec = ex.feedDecimals
      if (dec && entry.decimals !== dec.value) reasons.push(`feedDecimals exception ${String(dec.value)} does not match the directory decimals ${entry.decimals}`)
      else if (!dec && entry.decimals !== USUAL_FEED_DECIMALS) reasons.push(`directory feed decimals ${entry.decimals} is not ${USUAL_FEED_DECIMALS} (a feedDecimals exception is needed)`)
    }
    if (row && row.tokenDecimals !== token.decimals) reasons.push(`row tokenDecimals ${row.tokenDecimals} != catalog ${token.decimals}`)
    let ownFeed: FeedTarget | undefined
    if (under) {
      // The wrapped token's OWN feed (e.g. "CBXRP / USD"), joined on its symbol without case: read only to compare.
      const own = directory.filter(e => e.docs?.quoteAsset === 'USD' && lc(e.docs?.baseAsset ?? '') === lc(symbol) && isPlainProxy(e))
      const o = own[0]
      if (own.length !== 1) reasons.push(`underlyingFeed: ${own.length} plain directory feeds price the wrapped token ${symbol} itself (need exactly 1 to compare)`)
      else if (!isChecksummed(o.proxyAddress)) reasons.push(`underlyingFeed: own feed proxy is not EIP-55: ${String(o.proxyAddress)}`)
      else if (typeof o.heartbeat !== 'number' || o.heartbeat <= 0 || typeof o.decimals !== 'number' || !o.name) reasons.push('underlyingFeed: own feed entry has no name, heartbeat or decimals')
      else if (o.proxyAddress === feed) reasons.push('underlyingFeed: the own feed is the feed itself')
      else ownFeed = { feed: o.proxyAddress, description: o.name, decimals: o.decimals, heartbeat: o.heartbeat }
    }
    if (reasons.length) return refuse(...reasons)

    return {
      symbol, reasons: [],
      candidate: {
        symbol, token: token.address, feed, description, decimals: entry.decimals as number, tokenDecimals: token.decimals,
        heartbeat: heartbeat as number, maxStaleness: rule(heartbeat as number), tier: category,
        stable: token.category === STABLE_CATEGORY, existing: !!row,
        ...(feedAsset ? { feedAsset } : {}), ...(ownFeed ? { ownFeed } : {}), ...(svrProxy ? { svrProxy } : {}),
        exceptions: EXCEPTION_KINDS.filter(k => ex[k]).map(k => describeException(ex[k] as FeedException)),
      },
    }
  })
}

// ── Live checks ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Two RPCs that both answer and agree, the expected identity, answer > 0, age <= 2x heartbeat. `prefix` names a feed other than the row's. */
function readingProblems(target: FeedTarget, live: LiveReadings, prefix: string): { reasons: string[]; first?: FeedReading; answer: bigint } {
  const reasons: string[] = []
  const readings = live.feeds[lc(target.feed)] ?? []
  if (readings.length < MIN_RPC_READINGS) reasons.push(`${prefix}${readings.length} RPC reading(s) of the feed (need ${MIN_RPC_READINGS})`)
  const good: FeedReading[] = []
  readings.forEach((r, i) => { if (isFailure(r)) reasons.push(`${prefix}RPC ${i + 1} read failed: ${r.error}`); else good.push(r) })
  const first = good[0]
  let answer = 0n
  if (first) {
    if (good.some(r => r.description !== first.description || r.decimals !== first.decimals || r.answer !== first.answer || r.updatedAt !== first.updatedAt)) {
      reasons.push(`${prefix}RPCs disagree on the feed (description, decimals, answer or updatedAt)`)
    }
    if (first.description !== target.description) reasons.push(`${prefix}description "${first.description}" != "${target.description}"`)
    if (first.decimals !== target.decimals) reasons.push(`${prefix}feed decimals ${first.decimals} != ${target.decimals}`)
    try { answer = BigInt(first.answer) } catch { reasons.push(`${prefix}answer "${first.answer}" is not an integer`) }
    if (!(answer > 0n)) reasons.push(`${prefix}answer ${first.answer} not > 0`)
    const age = live.now - first.updatedAt
    if (age > 2 * target.heartbeat) reasons.push(`${prefix}age ${age}s > 2x heartbeat ${target.heartbeat}s`)
  }
  return { reasons, first, answer }
}

/**
 * [goal 160b] How many PUSH32 instructions of `code` (hex runtime bytecode) push `address` as a 32-byte word (12 zero bytes, then
 * the 20 address bytes): the form in which solc embeds an `address immutable` at each place the code reads it. The walk steps over
 * every PUSH's data, so data bytes are never read as an instruction. 0 when `code` is not hex.
 */
export function pushWordCount(code: string, address: string): number {
  const hex = (code.startsWith('0x') ? code.slice(2) : code).toLowerCase()
  if (!/^([0-9a-f]{2})*$/.test(hex)) return 0
  const word = '00'.repeat(12) + address.slice(2).toLowerCase()
  let n = 0
  for (let pc = 0; pc * 2 < hex.length;) {
    const op = parseInt(hex.slice(pc * 2, pc * 2 + 2), 16)
    const size = op >= 0x60 && op <= 0x7f ? op - 0x5f : 0 // PUSH1 (0x60) .. PUSH32 (0x7f)
    if (op === 0x7f && hex.slice(pc * 2 + 2, pc * 2 + 66) === word) n += 1
    pc += 1 + size
  }
  return n
}

/**
 * [goal 160b] standardProxyOfSvrEntry, read live on two RPCs that must agree: the aggregator behind the row's proxy must be the one
 * behind the entry's SVR proxy, its recorded code must hash to what each RPC returned, and in that code the SVR proxy must appear
 * exactly once as an immutable address (POSITIVE control: Chainlink's DualAggregator keeps its SVR proxy in `i_secondaryProxy`, an
 * immutable compared with msg.sender in `_getLatestRound`, with no getter) while the row's proxy must never appear (the check
 * itself: the aggregator does not hold the row's proxy as its SVR proxy).
 */
function svrAggregatorProblems(feed: string, svrProxy: string, live: LiveReadings): string[] {
  const p = 'SVR entry aggregator: '
  const reasons: string[] = []
  const readings = live.aggregators?.[lc(feed)] ?? []
  if (readings.length < MIN_RPC_READINGS) reasons.push(`${p}${readings.length} RPC reading(s) (need ${MIN_RPC_READINGS})`)
  const good: AggregatorReading[] = []
  readings.forEach((r, i) => { if (isFailure(r)) reasons.push(`${p}RPC ${i + 1} read failed: ${r.error}`); else good.push(r) })
  const first = good[0]
  if (!first) return reasons
  if (good.some(r => r.aggregator !== first.aggregator || r.secondaryAggregator !== first.secondaryAggregator || r.codeHash !== first.codeHash)) {
    reasons.push(`${p}RPCs disagree on the aggregator, the SVR proxy's aggregator or the code hash`)
  }
  if (!isChecksummed(first.aggregator)) reasons.push(`${p}aggregator() of ${feed} is not an EIP-55 address: ${String(first.aggregator)}`)
  if (first.secondaryAggregator !== first.aggregator) reasons.push(`${p}${feed} reads aggregator ${first.aggregator}, the SVR proxy ${svrProxy} reads ${first.secondaryAggregator}: not one aggregator`)
  const code = live.codes?.[first.codeHash]
  if (typeof code !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(code)) {
    reasons.push(`${p}no recorded code for hash ${first.codeHash}`)
  } else if (keccak256(code as `0x${string}`) !== first.codeHash) {
    reasons.push(`${p}the recorded code does not hash to ${first.codeHash}`)
  } else {
    const own = pushWordCount(code, feed)
    const svr = pushWordCount(code, svrProxy)
    if (own !== 0) reasons.push(`${p}${first.aggregator} holds the row's proxy ${feed} as an immutable address (${own} PUSH32): it may be its SVR proxy`)
    if (svr !== 1) reasons.push(`${p}positive control failed: ${first.aggregator} holds the SVR proxy ${svrProxy} ${svr} time(s) as an immutable address (need exactly 1), so its SVR proxy cannot be read this way`)
  }
  return reasons
}

/** The code of an externally owned account that delegates (EIP-7702) is this prefix and an address. No contract can start with 0xef (EIP-3541). */
export const DELEGATION_CODE_HEAD = '0xef0100'

/**
 * [goal 160c, owner decision 2026-12-10, A119b R2-1] The owner of a Chainlink proxy can re-point it at once (`proposeAggregator`, then
 * `confirmAggregator`, no delay), so one key behind a registered feed stands below the executor's 48 h timelock. For EVERY row the
 * tool registers (batch.ts, its replay, candidates.ts) or re-reads (plan.ts, verify.ts): two RPCs answer and agree, and the owner is a
 * contract on both. An address with no code is refused, and so is an EIP-7702 account, which has code but is still one key. There is
 * no exception kind for this. An empty list = the row may stand.
 */
export function feedProxyProblems(feed: string, readings: ReadonlyArray<ProxyReading | ReadFailure> | undefined): string[] {
  const p = 'feed owner: '
  const why = 'the owner of a feed proxy can re-point it at once, so it must be a contract; no exception lifts this'
  const reasons: string[] = []
  const list = readings ?? []
  if (list.length < MIN_RPC_READINGS) reasons.push(`${p}${list.length} RPC reading(s) of owner() and aggregator() (need ${MIN_RPC_READINGS})`)
  list.forEach((r, i) => { if (isFailure(r)) reasons.push(`${p}RPC ${i + 1} read failed: ${r.error}`) })
  const good = list.flatMap((r, i) => (isFailure(r) ? [] : [{ ...r, rpc: i + 1 }]))
  const first = good[0]
  if (!first) return reasons
  if (good.some(r => r.aggregator !== first.aggregator || r.owner !== first.owner || r.ownerCodeSize !== first.ownerCodeSize || r.ownerCodeHead !== first.ownerCodeHead)) {
    reasons.push(`${p}the RPCs disagree on aggregator(), owner() or the owner's code of ${feed}`)
  }
  if (!isChecksummed(first.aggregator)) reasons.push(`${p}aggregator() of ${feed} is not an EIP-55 address: ${String(first.aggregator)}`)
  if (!isChecksummed(first.owner)) reasons.push(`${p}owner() of ${feed} is not an EIP-55 address: ${String(first.owner)}`)
  // One line per owner that is not a contract, naming it and the RPCs that say so.
  const at = (bad: typeof good) => (bad.length === list.length && list.length >= MIN_RPC_READINGS ? 'both RPCs' : bad.map(r => `RPC ${r.rpc}`).join(', '))
  const bare = good.filter(r => !(r.ownerCodeSize > 0))
  const delegated = good.filter(r => r.ownerCodeSize > 0 && lc(r.ownerCodeHead) === DELEGATION_CODE_HEAD)
  if (bare.length) reasons.push(`${p}owner() of ${feed} is ${bare[0].owner}, which has no code (${at(bare)}): ${why}`)
  if (delegated.length) reasons.push(`${p}owner() of ${feed} is ${delegated[0].owner}, an account with an EIP-7702 delegation and not a contract (${at(delegated)}): ${why}`)
  return reasons
}

/** Step 2: the live checks plan.ts applies, on TWO RPCs that must agree, plus the stablecoin band and the underlyingFeed comparison. */
export function liveProblems(c: Candidate, live: LiveReadings): string[] {
  const { reasons, first, answer } = readingProblems(c, live, '')
  if (first) {
    const age = live.now - first.updatedAt
    if (age >= DAY_SEC) reasons.push(`age ${age}s >= ${DAY_SEC}s: executeTokenUsdFeed would revert`)
    if (c.stable && answer > 0n) {
      const unit = 10n ** BigInt(first.decimals)
      if (answer * 100n < BigInt(STABLE_BAND_CENTS.min) * unit || answer * 100n > BigInt(STABLE_BAND_CENTS.max) * unit) {
        reasons.push(`stablecoin answer ${first.answer} (${first.decimals} dp) is outside 0.98 to 1.02`)
      }
    }
  }
  if (c.ownFeed) {
    const own = readingProblems(c.ownFeed, live, `own feed ${c.ownFeed.description}: `)
    reasons.push(...own.reasons)
    if (first && own.first && !own.reasons.length && answer > 0n && own.answer > 0n && first.decimals <= 18 && own.first.decimals <= 18) {
      const a = answer * 10n ** BigInt(18 - first.decimals)
      const b = own.answer * 10n ** BigInt(18 - own.first.decimals)
      if ((a > b ? a - b : b - a) * 10000n > UNDERLYING_MAX_DEVIATION_BPS * a) {
        reasons.push(`underlyingFeed: ${c.description} ${fixed(answer, first.decimals)} and ${c.ownFeed.description} ${fixed(own.answer, own.first.decimals)} are more than 2 % apart`)
      }
    }
  }
  reasons.push(...feedProxyProblems(c.feed, live.proxies?.[lc(c.feed)]))
  if (c.svrProxy) reasons.push(...svrAggregatorProblems(c.feed, c.svrProxy, live))
  const dec = live.tokenDecimals[lc(c.token)]
  if (dec === undefined) reasons.push('token decimals() was not read')
  else if (isFailure(dec)) reasons.push(`token decimals() read failed: ${dec.error}`)
  else if (dec !== c.tokenDecimals) reasons.push(`token decimals() ${dec} != ${c.tokenDecimals}`)
  return reasons
}

// ── The batch ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface BatchReportRow {
  symbol: string; status: 'enable' | 'create' | 'refused'; reasons: string[]
  token?: string; feed?: string; description?: string; category?: string; heartbeat?: number; maxStaleness?: number; ageSec?: number
  /** The exceptions the row used, as `kind=value`. */
  exceptions?: string[]
}
export interface BatchResult {
  /** The whole next config, or null when ANY symbol was refused (nothing may be written). */
  next: RegistrationConfig | null
  report: BatchReportRow[]
}
export interface ApplyInput extends SelectInput {
  /** Batch label, YYYY-MM. */
  batch: string
  /** Day the directory was read (YYYY-MM-DD); recorded in the `source` of a CREATED row only. */
  date: string
  live: LiveReadings
}

export function applyBatch(input: ApplyInput): BatchResult {
  const { config, chainId, batch, date, live } = input
  const selections = selectBatch(input)
  const global: string[] = []
  if (!BATCH_RE.test(batch)) global.push(`batch "${batch}" is not YYYY-MM`)
  if (!DATE_RE.test(date)) global.push(`date "${date}" is not YYYY-MM-DD`)
  if (input.symbols.length === 0) global.push('no symbols named')
  global.push(...exceptionListProblems(config))

  const report: BatchReportRow[] = selections.map((s) => {
    if (!s.candidate) return { symbol: s.symbol, status: 'refused', reasons: [...global, ...s.reasons] }
    const c = s.candidate
    const reasons = [...global, ...liveProblems(c, live)]
    const reading = (live.feeds[lc(c.feed)] ?? []).find((r): r is FeedReading => !isFailure(r))
    return {
      symbol: c.symbol, status: reasons.length ? 'refused' : c.existing ? 'enable' : 'create', reasons,
      token: c.token, feed: c.feed, description: c.description, category: c.tier, heartbeat: c.heartbeat,
      maxStaleness: c.maxStaleness, ageSec: reading ? live.now - reading.updatedAt : undefined, exceptions: c.exceptions,
    }
  })
  if (global.length && report.length === 0) report.push({ symbol: '(batch)', status: 'refused', reasons: global })
  if (report.some(r => r.status === 'refused')) return { next: null, report }

  const next = structuredClone(config)
  const rows = next.chains[String(chainId)].rows
  for (const s of selections) {
    const c = s.candidate as Candidate
    const row = rows.find(r => r.symbol === c.symbol)
    if (row) {
      // Only the batch fields change; identity fields were proven equal to the directory and the catalog above.
      Object.assign(row, { maxStaleness: c.maxStaleness, tier: c.tier, enabled: true, action: 'register', batch })
    } else {
      const created: RegistrationRow = {
        symbol: c.symbol, token: c.token, feed: c.feed, description: c.description, decimals: c.decimals,
        tokenDecimals: c.tokenDecimals, heartbeat: c.heartbeat, maxStaleness: c.maxStaleness, tier: c.tier,
        phase: 2, enabled: true, action: 'register', source: `chainlink-directory ${date}`, batch, feedAsset: c.feedAsset,
      }
      rows.push(Object.fromEntries(ROW_KEYS.filter(k => created[k] !== undefined).map(k => [k, created[k]])) as unknown as RegistrationRow)
    }
  }
  // No dead exceptions: every entry must be used by a row of the config this run would write.
  const dead = deadExceptionProblems(next, chainId, input.directory)
  if (dead.length) return { next: null, report: report.map(r => ({ ...r, status: 'refused' as const, reasons: [...r.reasons, ...dead] })) }
  return { next, report }
}

// ── A79 S-3: provenance of every batch row ───────────────────────────────────────────────────────────────────────────

/** One recorded batch run: `__fixtures__/batch-<label>/` (meta.json + the four inputs batch.ts read). */
export interface BatchFixture {
  name: string
  meta: { chainId: number; batch: string; date: string; symbols: string[] }
  configBefore: RegistrationConfig
  directory: DirectoryEntry[]
  catalog: CatalogToken[]
  live: LiveReadings
}

/** The rows each fixture's replay produces for its own label, keyed `${chainId}|${batch}`; a replay that refuses is a problem. */
export function replayFixtures(fixtures: readonly BatchFixture[]): { rows: Map<string, RegistrationRow[]>; problems: string[] } {
  const rows = new Map<string, RegistrationRow[]>()
  const problems: string[] = []
  for (const f of fixtures) {
    const { chainId, batch, date, symbols } = f.meta
    const { next, report } = applyBatch({ config: f.configBefore, chainId, symbols, batch, date, directory: f.directory, catalog: f.catalog, live: f.live })
    if (!next) {
      problems.push(`fixture ${f.name}: the replay refuses: ${report.filter(r => r.status === 'refused').map(r => `${r.symbol}: ${r.reasons.join('; ')}`).join(' | ')}`)
      continue
    }
    rows.set(`${chainId}|${batch}`, (next.chains[String(chainId)]?.rows ?? []).filter(r => r.batch === batch))
  }
  return { rows, problems }
}

/**
 * Every batch label in `config` has exactly ONE recorded fixture for its chain, every fixture has rows in `config`, and each replay
 * produces exactly the rows that carry its label, byte for byte. An empty list = every batch row was written by the tool.
 */
export function provenanceProblems(config: RegistrationConfig, fixtures: readonly BatchFixture[]): string[] {
  const { rows: replayed, problems } = replayFixtures(fixtures)
  const byKey = new Map<string, BatchFixture[]>()
  for (const f of fixtures) byKey.set(`${f.meta.chainId}|${f.meta.batch}`, [...(byKey.get(`${f.meta.chainId}|${f.meta.batch}`) ?? []), f])
  const committed = new Map<string, RegistrationRow[]>()
  for (const [chain, c] of Object.entries(config.chains)) {
    for (const r of c.rows) if (r.batch !== undefined) committed.set(`${chain}|${r.batch}`, [...(committed.get(`${chain}|${r.batch}`) ?? []), r])
  }
  for (const [key, rows] of committed) {
    const [chain, batch] = key.split('|')
    const at = `batch ${batch} on chain ${chain}`
    const own = byKey.get(key) ?? []
    if (own.length === 0) { problems.push(`${at}: no recorded fixture replays it (rows ${rows.map(r => r.symbol).join(', ')})`); continue }
    if (own.length > 1) { problems.push(`${at}: ${own.length} recorded fixtures (${own.map(f => f.name).join(', ')}), need exactly 1`); continue }
    const replay = replayed.get(key)
    if (!replay) continue // its replay refused: already a problem above
    const name = own[0].name
    for (const r of rows) {
      const p = replay.find(x => x.symbol === r.symbol)
      if (!p) problems.push(`${at}: row ${r.symbol} is not produced by the replay of fixture ${name}`)
      else if (JSON.stringify(p) !== JSON.stringify(r)) problems.push(`${at}: row ${r.symbol} differs from the replay of fixture ${name}`)
    }
    for (const p of replay) if (!rows.some(r => r.symbol === p.symbol)) problems.push(`${at}: the replay of fixture ${name} produces ${p.symbol}, the config has no such row`)
  }
  for (const [key, own] of byKey) {
    if (!committed.has(key)) for (const f of own) problems.push(`fixture ${f.name}: no row of chain ${f.meta.chainId} carries batch ${f.meta.batch}`)
  }
  return problems
}

/** The rows a recorded replay produced, for lib.ts: a phase-2 row is a batch row only if it equals one of these. */
export function isReplayedRow(row: RegistrationRow, chainId: number, replayed: Map<string, RegistrationRow[]>): boolean {
  if (typeof row.batch !== 'string') return false
  const text = JSON.stringify(row)
  return (replayed.get(`${chainId}|${row.batch}`) ?? []).some(p => JSON.stringify(p) === text)
}
