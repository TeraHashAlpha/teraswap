/**
 * [FEAT-DCA-FEED-REGISTRATION-PHASE1] Shared READ-ONLY helpers for plan.ts / verify.ts.
 * Only eth_call / eth_getCode / eth_chainId. No private key, no signing, no sendTransaction anywhere.
 * Addresses come from src/config/dca-feed-registrations.json (<- CSV) and docs/DEPLOYMENTS.md (parsed);
 * none is typed here. Every address passes the 42-char + EIP-55 sentinel; equality is always computed.
 * Runs on node >= 22.18 (native TypeScript type stripping): `node scripts/dca-feeds/plan.ts`.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import config from '../../src/config/dca-feed-registrations.json' with { type: 'json' }
// [feat/dca-feed-batch-2026-12] The batch rules (exceptions, replay) live in ONE place; lib.ts only applies them.
// @ts-expect-error TS5097 - Node's native type stripping requires the .ts extension; tsc is noEmit here
import { BATCH_RE, feedProxyProblems, isReplayedRow, provenanceProblems, replayFixtures, rowExceptionProblems } from './batch-lib.ts'
// type-only: erased before Node resolves it
import type { BatchFixture, ProxyReading, ReadFailure, RegistrationConfig, RegistrationRow } from './batch-lib.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const FIXTURES_DIR = resolve(root, 'scripts/dca-feeds/__fixtures__')
const viem = createRequire(resolve(root, 'package.json'))('viem')
export const { createPublicClient, http, getAddress, parseAbi, encodeFunctionData, encodeAbiParameters, keccak256, toBytes, isAddress } = viem

export const ABI = parseAbi([
  'function queueTokenUsdFeed(address token,address feed,uint8 tokenDecimals,uint256 maxStaleness)',
  'function executeTokenUsdFeed(bytes32 actionId,address token,address feed,uint8 tokenDecimals,uint256 maxStaleness)',
  'function tokenUsdFeeds(address) view returns (address feed,uint8 feedDecimals,uint8 tokenDecimals,uint256 maxStaleness,bool registered)',
  'function admin() view returns (address)',
  'function TIMELOCK_ORACLE_CHANGE() view returns (uint256)',
  'function TIMELOCK_GRACE() view returns (uint256)',
])
const FEED_ABI = parseAbi([
  'function description() view returns (string)',
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
])
const ERC20_ABI = parseAbi(['function decimals() view returns (uint8)'])
const PROXY_ABI = parseAbi(['function aggregator() view returns (address)', 'function owner() view returns (address)'])

export const CHAINS: Record<string, { id: number; name: string; rpc: string[]; deploymentsLabel: string }> = {
  base: { id: 8453, name: 'Base', rpc: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'], deploymentsLabel: 'Base (8453)' },
  arbitrum: { id: 42161, name: 'Arbitrum', rpc: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'], deploymentsLabel: 'Arbitrum One (42161)' },
}

export class SentinelError extends Error {}
export function sentinel(label: string, a: unknown): string {
  if (typeof a !== 'string' || a.length !== 42) throw new SentinelError(`SENTINEL ${label}: not a 42-char address: ${String(a)}`)
  if (!isAddress(a, { strict: false }) || getAddress(a) !== a) throw new SentinelError(`SENTINEL ${label}: fails EIP-55 checksum: ${a}`)
  return a
}
export const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The executor + admin for a chain, PARSED from docs/DEPLOYMENTS.md (never typed). */
export function deploymentsFor(chain: { deploymentsLabel: string }) {
  const lines = readFileSync(resolve(root, 'docs/DEPLOYMENTS.md'), 'utf8').split('\n')
  const hex = /`(0x[0-9a-fA-F]{40})`/
  const row = lines.find(l => l.startsWith('|') && l.includes('OrderExecutor V3') && l.includes(chain.deploymentsLabel))
  const m = row?.match(hex)
  if (!m) throw new SentinelError(`SENTINEL DEPLOYMENTS: no OrderExecutor V3 row for ${chain.deploymentsLabel}`)
  const adminRow = lines.find(l => l.startsWith('|') && l.includes('Contract admin'))
  const am = adminRow?.match(hex)
  if (!am) throw new SentinelError('SENTINEL DEPLOYMENTS: no "Contract admin" row')
  return { executor: sentinel(`${chain.deploymentsLabel} executor`, m[1]), admin: sentinel('DEPLOYMENTS admin', am[1]) }
}

export interface Row {
  symbol: string; token: string; feed: string; description: string; decimals: number; tokenDecimals: number
  heartbeat: number; maxStaleness: number | null; tier: string; phase: number; enabled: boolean; action: string; source: string
  /** [feat/dca-feed-batch] Monthly batch (YYYY-MM) that switched this phase-2 row on; written only by batch.ts. */
  batch?: string
  /** [feat/dca-feed-batch-2026-12] The asset the feed prices when it is not the symbol (an underlyingFeed exception). */
  feedAsset?: string
}

let fixtureCache: BatchFixture[] | undefined
/**
 * [feat/dca-feed-batch-2026-12] A79 S-3: the recorded inputs of every batch run, `__fixtures__/batch-<label>/` (meta.json names
 * chain, label, date and symbols; config.before.json and the directory / catalog / live files of that chain). Read once.
 */
export function batchFixtures(): BatchFixture[] {
  if (fixtureCache) return fixtureCache
  const out: BatchFixture[] = []
  for (const name of readdirSync(FIXTURES_DIR).filter(n => n.startsWith('batch-')).sort()) {
    const read = (file: string) => JSON.parse(readFileSync(resolve(FIXTURES_DIR, name, file), 'utf8'))
    const meta = read('meta.json')
    const key = Object.keys(CHAINS).find(k => CHAINS[k].id === meta.chainId)
    if (!key) throw new SentinelError(`SENTINEL: fixture ${name} names chain ${String(meta.chainId)}, which the DCA scripts do not know`)
    out.push({ name, meta, configBefore: read('config.before.json'), directory: read(`directory.${key}.json`), catalog: read(`catalog.${key}.json`), live: read(`live.${key}.json`) })
  }
  fixtureCache = out
  return out
}
let replayCache: Map<string, RegistrationRow[]> | undefined
const replayedRows = (): Map<string, RegistrationRow[]> => (replayCache ??= replayFixtures(batchFixtures()).rows)

/**
 * [feat/dca-feed-batch] A phase-2 row may be enabled ONLY as a well-formed member of a monthly batch.
 * [feat/dca-feed-batch-2026-12] ...and only as the batch tool wrote it: a tier other than low / medium, decimals other than 8 or a
 * `feedAsset` need their named exception in the CURRENT config (chain, symbol, token), and the row must equal, byte for byte, a row
 * that the replay of its recorded fixture produces (A79 S-3: a hand-made row, whatever its label, is not a batch row).
 */
export function isBatchRow(r: Row, chainId: number): boolean {
  return r.phase === 2 && typeof r.batch === 'string' && BATCH_RE.test(r.batch) && r.action === 'register'
    && typeof r.maxStaleness === 'number'
    && rowExceptionProblems(r as RegistrationRow, chainId, config as RegistrationConfig).length === 0
    && isReplayedRow(r as RegistrationRow, chainId, replayedRows())
}
/** The rows plan.ts turns into calldata on `chainId`: enabled phase-1 rows and enabled batch rows. */
export const inPlanScope = (chainId: number) => (r: Row): boolean => r.enabled && (r.phase === 1 || isBatchRow(r, chainId))
export function rowsFor(chainId: number): Row[] {
  return ((config.chains as Record<string, { rows: Row[] }>)[String(chainId)]?.rows ?? [])
}

export function clientsFor(chain: { rpc: string[] }) {
  return chain.rpc.map(url => createPublicClient({ transport: http(url, { retryCount: 2 }) }))
}

export interface LiveFeed { ok: boolean; reasons: string[]; description?: string; decimals?: number; answer?: string; ageSec?: number }
/** Live feed check: description() ends "/ USD" and equals the config, decimals() matches, answer > 0, fresh. */
export async function checkFeedLive(client: any, feed: string, exp: { description: string; decimals: number; heartbeat: number }): Promise<LiveFeed> {
  const reasons: string[] = []
  try {
    const code = await client.getCode({ address: feed })
    if (!code || code === '0x') return { ok: false, reasons: ['no contract code at feed'] }
    const [description, decimals, round] = await Promise.all([
      client.readContract({ address: feed, abi: FEED_ABI, functionName: 'description' }),
      client.readContract({ address: feed, abi: FEED_ABI, functionName: 'decimals' }),
      client.readContract({ address: feed, abi: FEED_ABI, functionName: 'latestRoundData' }),
    ])
    const answer = round[1] as bigint, updatedAt = Number(round[3])
    const ageSec = Math.floor(Date.now() / 1000) - updatedAt
    if (!String(description).endsWith('/ USD')) reasons.push(`description "${description}" does not end with "/ USD"`)
    if (description !== exp.description) reasons.push(`description "${description}" != config "${exp.description}"`)
    if (Number(decimals) !== exp.decimals) reasons.push(`decimals ${decimals} != config ${exp.decimals}`)
    if (!(answer > 0n)) reasons.push(`answer ${answer} not > 0`)
    if (ageSec > 2 * exp.heartbeat) reasons.push(`age ${ageSec}s > 2x heartbeat ${exp.heartbeat}s`)
    // executeTokenUsdFeed itself reverts ("Feed seems dead") when the feed is >= 24h stale at execution.
    if (ageSec >= 86400) reasons.push(`age ${ageSec}s >= 86400s: executeTokenUsdFeed would revert`)
    return { ok: reasons.length === 0, reasons, description, decimals: Number(decimals), answer: answer.toString(), ageSec }
  } catch (e) {
    return { ok: false, reasons: [`read failed: ${(e as Error).message.split('\n')[0]}`] }
  }
}

/** [feat/dca-feed-batch] What ONE RPC answers for a feed, uninterpreted (batch-lib.ts applies the rules). Never throws. */
export async function readFeedReading(client: any, feed: string): Promise<{ description: string; decimals: number; answer: string; updatedAt: number } | { error: string }> {
  try {
    const code = await client.getCode({ address: feed })
    if (!code || code === '0x') return { error: 'no contract code at feed' }
    const [description, decimals, round] = await Promise.all([
      client.readContract({ address: feed, abi: FEED_ABI, functionName: 'description' }),
      client.readContract({ address: feed, abi: FEED_ABI, functionName: 'decimals' }),
      client.readContract({ address: feed, abi: FEED_ABI, functionName: 'latestRoundData' }),
    ])
    return { description: String(description), decimals: Number(decimals), answer: (round[1] as bigint).toString(), updatedAt: Number(round[3]) }
  } catch (e) {
    return { error: (e as Error).message.split('\n')[0] }
  }
}

/**
 * [goal 160c, A119b R2-1] What ONE RPC answers for a feed proxy, uninterpreted (batch-lib.ts, `feedProxyProblems`, applies the rule):
 * `aggregator()`, `owner()`, and the size and first bytes of the owner's code. Never throws.
 */
export async function readFeedProxy(client: any, feed: string): Promise<ProxyReading | ReadFailure> {
  try {
    const [aggregator, owner] = await Promise.all((['aggregator', 'owner'] as const).map(functionName =>
      client.readContract({ address: feed, abi: PROXY_ABI, functionName })))
    const code: string = (await client.getCode({ address: owner })) ?? '0x'
    return { aggregator: String(aggregator), owner: String(owner), ownerCodeSize: (code.length - 2) / 2, ownerCodeHead: code.slice(0, 8) }
  } catch (e) {
    return { error: (e as Error).message.split('\n')[0] }
  }
}

export interface ProxyCheck {
  /** One reading per RPC, in RPC order. */
  readings: Array<ProxyReading | ReadFailure>
  /** Why the row may not stand (`feedProxyProblems`); empty = the owner is a contract and the RPCs agree. */
  reasons: string[]
  /** What plan.ts and verify.ts print beside the row: one value when every RPC gives it, else one per RPC. */
  aggregator: string
  owner: string
}
/**
 * [goal 160c, A119b R2-3] plan.ts / verify.ts: re-read `aggregator()` and `owner()` of a row's feed proxy on EVERY RPC, now, and apply the
 * owner rule. The batch run read them once; the proxy can be re-pointed or handed over between the batch, the queue and the execute.
 */
export async function checkFeedProxy(clients: any[], feed: string): Promise<ProxyCheck> {
  const readings = await Promise.all(clients.map(c => readFeedProxy(c, feed)))
  const shown = (text: (r: ProxyReading) => string) => {
    const each = readings.map(r => ('error' in r ? 'read failed' : text(r)))
    return each.every(t => t === each[0]) ? each[0] : each.map((t, i) => `RPC ${i + 1} ${t}`).join(', ')
  }
  return {
    readings, reasons: feedProxyProblems(feed, readings),
    aggregator: shown(r => r.aggregator),
    owner: shown(r => `${r.owner} (${r.ownerCodeSize > 0 ? `${r.ownerCodeSize} B` : 'NO CODE'})`),
  }
}

/**
 * [feat/dca-feed-batch-2026-12, goal 160b] standardProxyOfSvrEntry: what ONE RPC answers for the aggregator behind a Standard proxy,
 * uninterpreted (batch-lib.ts applies the rules): `aggregator()` of the proxy and of the directory entry's SVR proxy, then
 * `eth_getCode` of the proxy's aggregator and its keccak256. Never throws.
 */
export async function readSvrAggregator(client: any, feed: string, svrProxy: string): Promise<{ aggregator: string; secondaryAggregator: string; codeHash: string; code: string } | { error: string }> {
  try {
    const [aggregator, secondaryAggregator] = await Promise.all([feed, svrProxy].map(address =>
      client.readContract({ address, abi: PROXY_ABI, functionName: 'aggregator' })))
    const code = await client.getCode({ address: aggregator })
    if (!code || code === '0x') return { error: `no contract code at the aggregator ${String(aggregator)}` }
    return { aggregator: String(aggregator), secondaryAggregator: String(secondaryAggregator), codeHash: keccak256(code), code }
  } catch (e) {
    return { error: (e as Error).message.split('\n')[0] }
  }
}

export async function readTokenDecimals(client: any, token: string): Promise<number> {
  return Number(await client.readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }))
}

export interface Onchain { feed: string; feedDecimals: number; tokenDecimals: number; maxStaleness: bigint; registered: boolean }
export async function readOnchain(client: any, executor: string, token: string): Promise<Onchain> {
  const r = await client.readContract({ address: executor, abi: ABI, functionName: 'tokenUsdFeeds', args: [token] })
  return { feed: r[0], feedDecimals: Number(r[1]), tokenDecimals: Number(r[2]), maxStaleness: r[3], registered: r[4] }
}

/** A deterministic address with no code, computed from a label (negative control; never typed). */
export function deadAddress(): string {
  return getAddress('0x' + keccak256(toBytes('dca-feeds negative control')).slice(26))
}

export interface ChainContext { key: string; chain: typeof CHAINS[string]; executor: string; admin: string; clients: any[]; rows: Row[]; controls: any[] }

/** Build the per-chain context and run EVERY sentinel. Throws SentinelError on any failure. */
export async function buildContext(key: string): Promise<ChainContext> {
  const chain = CHAINS[key]
  if (!chain) throw new SentinelError(`unknown chain "${key}" (use: ${Object.keys(CHAINS).join(', ')})`)
  const rows = rowsFor(chain.id)
  if (rows.length === 0) throw new SentinelError(`SENTINEL: no config rows for chain ${chain.id}`)
  for (const r of rows) { sentinel(`${chain.name} ${r.symbol} token`, r.token); sentinel(`${chain.name} ${r.symbol} feed`, r.feed) }
  // [feat/dca-feed-batch-2026-12] A79 S-3: every batch label has exactly one recorded fixture whose replay is the committed rows.
  const provenance = provenanceProblems(config as RegistrationConfig, batchFixtures())
  if (provenance.length) throw new SentinelError(`SENTINEL: batch provenance: ${provenance.join('; ')}`)
  const outside = rows.filter(r => r.phase === 2 && r.enabled && !isBatchRow(r, chain.id))
  if (outside.length) throw new SentinelError(`SENTINEL: a phase-2 row is enabled outside a monthly batch: ${outside.map(r => r.symbol).join(', ')} (needs batch YYYY-MM, action register, maxStaleness, tier low|medium and feed decimals 8 or their named exception, and a recorded fixture whose replay produces the row)`)
  const { executor, admin } = deploymentsFor(chain)
  const clients = clientsFor(chain)
  const primary = clients[0]
  const chainId = await primary.getChainId()
  if (chainId !== chain.id) throw new SentinelError(`SENTINEL: RPC chainId ${chainId} != ${chain.id}`)
  const code = await primary.getCode({ address: executor })
  if (!code || code === '0x') throw new SentinelError(`SENTINEL: no code at executor ${executor}`)
  const onchainAdmin = await primary.readContract({ address: executor, abi: ABI, functionName: 'admin' })
  if (!eq(onchainAdmin, admin)) throw new SentinelError(`SENTINEL: on-chain admin ${onchainAdmin} != DEPLOYMENTS admin ${admin}`)
  const controls: any[] = []
  // Negative control: a dead address must FAIL the live-feed check, or the check proves nothing.
  const dead = await checkFeedLive(primary, deadAddress(), { description: 'X / USD', decimals: 8, heartbeat: 3600 })
  if (dead.ok) throw new SentinelError('SENTINEL: negative control (dead address) PASSED the feed check - check is broken')
  controls.push({ control: 'negative: dead address', address: deadAddress(), result: 'FAIL as required', reasons: dead.reasons })
  // Positive control: every enabled phase-0 row (already registered, canonical) must read back equal and live.
  for (const r of rows.filter(x => x.phase === 0 && x.enabled)) {
    const on = await readOnchain(primary, executor, r.token)
    const live = await checkFeedLive(primary, r.feed, r)
    if (!on.registered || !eq(on.feed, r.feed) || !live.ok) {
      throw new SentinelError(`SENTINEL: positive control ${r.symbol} failed (registered=${on.registered} feed=${on.feed} live=${live.ok} ${live.reasons.join('; ')})`)
    }
    controls.push({ control: `positive: ${chain.name} ${r.symbol} registered feed == config, live ok, left unchanged`, token: r.token, feed: r.feed, result: 'PASS' })
  }
  return { key, chain, executor, admin, clients, rows, controls }
}

export function actionHash(token: string, feed: string, tokenDecimals: number, maxStaleness: bigint): string {
  return keccak256(encodeAbiParameters(
    [{ type: 'string' }, { type: 'address' }, { type: 'address' }, { type: 'uint8' }, { type: 'uint256' }],
    ['setTokenUsdFeed', token, feed, tokenDecimals, maxStaleness]))
}
export function parseArgs(argv: string[]): { chains: string[] } {
  const i = argv.indexOf('--chain')
  const v = i >= 0 ? argv[i + 1] : undefined
  return { chains: v ? [v] : Object.keys(CHAINS) }
}
