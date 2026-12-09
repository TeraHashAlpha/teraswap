// @vitest-environment jsdom
/**
 * [goal 145, owner's decision 2026-11-30] One price-age rule, screen and server: a Chainlink price is rejected when it is older
 * than 1.5 x its feed's PUBLISHED heartbeat; a feed with no published heartbeat, after 60 minutes.
 *
 * Property, over seeded (configured token, age) pairs on the three chains: the swap screens' price hook (useChainlinkPrice) and
 * the server reader (fetchChainlinkPriceRaw) reach the SAME verdict, and that verdict is the rule computed here from Chainlink's
 * own heartbeats (the recorded directory slice in scripts/chainlink-heartbeats/__fixtures__, read 2026-12-04), not from the
 * code's table. Every leg of a token's price source is served the same age; a composition is priced only while both legs are
 * fresh, and a direct-preferred token while its direct feed is fresh or, failing that, its composition is.
 *
 * Before goal 145 the screens fell back to 25 h and the server to 60 min for a feed with no recorded heartbeat, and 24 mainnet
 * feeds had none: e.g. mainnet USDC/USD (published 82800 s) at 2 h was priced on the screen and refused by the server.
 *
 * [goal 145b S-2] A third reader: the v1 conditional-order panel's monitor (price-monitor.ts getChainlinkPriceUSD), which reads
 * only a token's DIRECT feed (getChainlinkFeed) through viem clients. Where it prices a token it applies the same rule to that
 * feed; where the token has no direct feed it prices nothing. Before 145b it applied a flat 60 minutes to every feed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { encodeFunctionResult, decodeFunctionData } from 'viem'
import fixture from '../../../scripts/chainlink-heartbeats/__fixtures__/directory-2026-12-04.json'

type Leg = { round: readonly [bigint, bigint, bigint, bigint, bigint]; decimals: number; description: string }
let LEGS: Record<string, Leg> = {}
let CHAIN = 1

vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: true }),
  useReadContract: (opts: { functionName: string; address?: string; query?: { enabled?: boolean } }) => {
    const empty = { data: undefined, isError: false, isLoading: false, failureCount: 0, errorUpdateCount: 0 }
    if (opts.query?.enabled === false || !opts.address) return empty
    const leg = LEGS[String(opts.address).toLowerCase()]
    if (!leg) return { ...empty, isError: true, errorUpdateCount: 1 }
    if (opts.functionName === 'latestRoundData') return { ...empty, data: leg.round }
    if (opts.functionName === 'decimals') return { ...empty, data: leg.decimals }
    if (opts.functionName === 'description') return { ...empty, data: leg.description }
    return empty
  },
}))
vi.mock('@/hooks/useChainId', () => ({ useResolvedChainId: () => CHAIN }))
vi.mock('@/lib/chains/sequencer-check', () => ({
  isSequencerUp: async () => true,
  SEQUENCER_GRACE_PERIOD_SEC: 3600,
  _clearSequencerCache: () => {},
}))
// [goal 145b S-2] The monitor reads through viem clients (mainnet: getPrivateClient; L2: getPublicClientForChain); both answer
// from the same legs. chainlink.ts uses getPublicClientForChain only for isSequencerUp, mocked above.
function legClient() {
  return {
    readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
      const leg = LEGS[String(address).toLowerCase()]
      if (!leg) throw new Error('execution reverted')
      if (functionName === 'latestRoundData') return leg.round
      if (functionName === 'decimals') return leg.decimals
      throw new Error(`unexpected ${functionName}`)
    },
  }
}
vi.mock('@/lib/rpc', async (importOriginal) => ({ ...(await importOriginal<object>()), getPrivateClient: () => legClient() }))
vi.mock('@/lib/chains/clients', async (importOriginal) => ({ ...(await importOriginal<object>()), getPublicClientForChain: () => legClient() }))

import { renderHook } from '@testing-library/react'
import { useChainlinkPrice } from '@/hooks/useChainlinkPrice'
import { fetchChainlinkPriceRaw, chainlinkAggregatorAbi, _clearFeedIdentityCache } from '@/lib/chainlink'
import { listConfiguredFeedTokens, resolveFeed, getFeedExpectation, getChainlinkFeed } from '@/lib/chains/chainlink-feeds'
import { getChainlinkPriceUSD } from '@/lib/price-monitor'

// ── The rule, from Chainlink's published heartbeats ──
type Entry = { proxyAddress?: string | null; secondaryProxyAddress?: string | null; contractAddress?: string | null; heartbeat?: number | string | null }
const DIRS = (fixture as unknown as { directories: Record<string, Entry[]> }).directories
// The one proxy the directory lists only under its aggregator (on-chain aggregator(), mainnet.base.org, 2026-12-04).
const BY_AGGREGATOR: Record<string, string> = { '8453:0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70': '0x05c84a58fe042275b37db038baacd15f410c7bb0' }
function published(chainId: number, feed: string): number | null {
  const f = feed.toLowerCase()
  const list = DIRS[String(chainId)] ?? []
  const agg = BY_AGGREGATOR[`${chainId}:${f}`]
  // CHANGED EXPECTATION (feat/dca-feed-batch-2026-12): A FEED THE DIRECTORY NAMES AS THE secondaryProxyAddress OF EXACTLY ONE
  // ENTRY NOW HAS THAT ENTRY'S PUBLISHED HEARTBEAT (WAS: NO PUBLISHED HEARTBEAT, 60 MIN). Base cbXRP and SOL register the ENS-named
  // secondary proxy of a "Shared SVR" entry (owner decision 2026-12-09); no feed configured before them is matched this way (the
  // slice's only entries with secondaryProxyAddress are theirs, and it is checked last), so no earlier limit moves.
  const secondary = list.filter((x) => (x.secondaryProxyAddress ?? '').toLowerCase() === f)
  const e = list.find((x) => (x.proxyAddress ?? '').toLowerCase() === f)
    ?? (agg ? list.find((x) => (x.contractAddress ?? '').toLowerCase() === agg) : undefined)
    ?? (secondary.length === 1 ? secondary[0] : undefined)
  return e?.heartbeat != null ? Number(e.heartbeat) : null
}
// CHANGED EXPECTATION (goal 145b, A116 low): WAS Math.round(hb * 1.5), NOW Math.floor(hb * 1.5). A PRICE IS NEVER ACCEPTED PAST
// 1.5 x ITS HEARTBEAT: FOR A 255 s HEARTBEAT (ARBITRUM USDC/USD, USDT/USD) THE LIMIT IS 382 s, NOT 383 s; FOR 1755 s (ARBITRUM
// ETH/USD) 2632 s, NOT 2633 s.
const limitOf = (chainId: number, feed: string) => {
  const hb = published(chainId, feed)
  return hb != null ? Math.floor(hb * 1.5) : 3600
}

/** Answer per declared identity, so a composition and a direct feed price the same asset coherently. */
function answerFor(description: string, decimals: number): bigint {
  const usd: Record<string, number> = { 'ETH / USD': 2000, 'BTC / USD': 60000, 'CBETH / USD': 2200 }
  const v = description.endsWith('/ USD') ? (usd[description] ?? 1) : 1.1 // X / ETH, X / BTC, exchange rates
  return BigInt(Math.round(v * 1e6)) * 10n ** BigInt(decimals - 6)
}

const NOW = 1_800_000_000
function serve(legs: string[], ageSec: number) {
  LEGS = {}
  for (const a of legs) {
    const e = getFeedExpectation(a)!
    LEGS[a.toLowerCase()] = {
      round: [7n, answerFor(e.description, e.decimals), BigInt(NOW - ageSec), BigInt(NOW - ageSec), 7n],
      decimals: e.decimals,
      description: e.description,
    }
  }
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  _clearFeedIdentityCache()
  // The server reads through JSON-RPC eth_call; answer from the same legs the screen sees.
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body?: string }) => {
    const body = JSON.parse(init.body as string)
    const to = String(body.params[0].to).toLowerCase()
    const leg = LEGS[to]
    if (!leg) return { ok: true, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'execution reverted' } }) }
    const { functionName } = decodeFunctionData({ abi: chainlinkAggregatorAbi, data: body.params[0].data })
    const result =
      functionName === 'latestRoundData' ? encodeFunctionResult({ abi: chainlinkAggregatorAbi, functionName, result: leg.round })
        : functionName === 'decimals' ? encodeFunctionResult({ abi: chainlinkAggregatorAbi, functionName, result: leg.decimals })
          : encodeFunctionResult({ abi: chainlinkAggregatorAbi, functionName: 'description', result: leg.description })
    return { ok: true, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) }
  }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TOKENS = listConfiguredFeedTokens()

async function verdicts(chainId: number, token: string) {
  CHAIN = chainId
  const { result, unmount } = renderHook(() => useChainlinkPrice(token, null))
  const screen = result.current.chainlinkPrice != null && !result.current.oracleIntegrityFailed && !result.current.oracleUnavailable
  unmount()
  const server = (await fetchChainlinkPriceRaw(token, chainId)) != null
  const monitor = (await getChainlinkPriceUSD(token, chainId)) != null
  return { screen, server, monitor }
}

describe('price age: screen and server apply the one rule [goal 145]', () => {
  it('seeded tokens x ages on the three chains: both sides agree, and agree with 1.5 x the published heartbeat (else 60 min)', async () => {
    const shapes = new Set<string>()
    let accepted = 0
    let refused = 0
    let monitorAccepted = 0
    let monitorRefused = 0
    for (let i = 0; i < 400; i++) {
      const r = mulberry32(0x145 + i)
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
      const { chainId, token } = pick(TOKENS)
      const src = resolveFeed(token, chainId)!
      const legs = src.kind === 'single' ? [src.leg.address] : src.kind === 'composed' ? [src.base.address, src.quote.address] : [src.primary.address, src.base.address, src.quote.address]
      const L = (a: string) => limitOf(chainId, a)
      const limit =
        src.kind === 'single' ? L(src.leg.address)
          : src.kind === 'composed' ? Math.min(L(src.base.address), L(src.quote.address))
            : Math.max(L(src.primary.address), Math.min(L(src.base.address), L(src.quote.address)))
      // Ages around every limit that matters: this source's, the old 60 min and 25 h fallbacks, and anywhere up to 40 h.
      const age = pick([limit - 1, limit, limit + 1, 3599, 3601, 5401, 89_999, 90_001, Math.floor(r() * 144_000)])
      serve(legs, age)
      const v = await verdicts(chainId, token)
      const expected = age <= limit
      // [goal 145b S-2] The monitor: the rule on the token's direct feed (every leg is served the same age); no direct feed
      // among the served legs, no price.
      const direct = getChainlinkFeed(token, chainId)?.toLowerCase() ?? null
      const monitorExpected = direct != null && legs.some((a) => a.toLowerCase() === direct) ? age <= L(direct) : false
      expect(v, `${chainId} ${token} (${src.kind}) age ${age}s, limit ${limit}s, direct ${direct}`).toEqual({ screen: expected, server: expected, monitor: monitorExpected })
      if (src.kind === 'single') expect(v.monitor, `${chainId} ${token} single: the monitor reads the same feed`).toBe(expected)
      shapes.add(src.kind)
      if (expected) accepted++
      else refused++
      if (direct != null) {
        if (monitorExpected) monitorAccepted++
        else monitorRefused++
      }
    }
    expect(shapes).toEqual(new Set(['single', 'composed', 'preferred']))
    expect(accepted).toBeGreaterThan(50)
    expect(refused).toBeGreaterThan(50)
    expect(monitorAccepted).toBeGreaterThan(50)
    expect(monitorRefused).toBeGreaterThan(50)
  })

  it('a feed with no published heartbeat (mainnet PEPE/USD) is refused after 60 minutes on both sides', async () => {
    const PEPE_TOKEN = TOKENS.find((t) => t.chainId === 1 && resolveFeed(t.token, 1)?.kind === 'single' && getFeedExpectation((resolveFeed(t.token, 1) as { leg: { address: string } }).leg.address)?.description === 'PEPE / USD')!
    const feed = (resolveFeed(PEPE_TOKEN.token, 1) as { leg: { address: string } }).leg.address
    expect(published(1, feed)).toBeNull()
    expect(getChainlinkFeed(PEPE_TOKEN.token, 1)?.toLowerCase()).toBe(feed.toLowerCase())
    serve([feed], 3600)
    expect(await verdicts(1, PEPE_TOKEN.token)).toEqual({ screen: true, server: true, monitor: true })
    serve([feed], 3601)
    expect(await verdicts(1, PEPE_TOKEN.token)).toEqual({ screen: false, server: false, monitor: false })
  })

  it('mainnet USDC/USD (published 82800 s): priced on both sides at 34 h 30 min, refused on both just after', async () => {
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
    const src = resolveFeed(USDC, 1) as { kind: 'single'; leg: { address: string } }
    expect(published(1, src.leg.address)).toBe(82800)
    expect(getChainlinkFeed(USDC, 1)?.toLowerCase()).toBe(src.leg.address.toLowerCase())
    serve([src.leg.address], 124_200)
    expect(await verdicts(1, USDC)).toEqual({ screen: true, server: true, monitor: true })
    serve([src.leg.address], 124_201)
    expect(await verdicts(1, USDC)).toEqual({ screen: false, server: false, monitor: false })
  })

  it('[goal 145b S-2] mainnet USDC/USD at 2 h (inside its 82800 s heartbeat): the monitor prices it like the screen and server', async () => {
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
    const src = resolveFeed(USDC, 1) as { kind: 'single'; leg: { address: string } }
    serve([src.leg.address], 7200)
    expect(await verdicts(1, USDC)).toEqual({ screen: true, server: true, monitor: true })
  })

  it('[goal 145b] 1.5 x a 255 s heartbeat is 382.5 s: priced at 382 s, refused at 383 s (never past the rule), on both sides', async () => {
    const ARB_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
    const src = resolveFeed(ARB_USDC, 42161) as { kind: 'single'; leg: { address: string } }
    expect(src.kind).toBe('single')
    expect(published(42161, src.leg.address)).toBe(255)
    expect(getChainlinkFeed(ARB_USDC, 42161)?.toLowerCase()).toBe(src.leg.address.toLowerCase())
    serve([src.leg.address], 382)
    expect(await verdicts(42161, ARB_USDC)).toEqual({ screen: true, server: true, monitor: true })
    serve([src.leg.address], 383)
    expect(await verdicts(42161, ARB_USDC)).toEqual({ screen: false, server: false, monitor: false })
  })
})
