/**
 * [goal 174] /api/v1/swap differential: over seeded HONEST vendor answers (the `tx.to` is always the picked source's own router
 * on chain 1), every response is byte-identical to origin/main afc025c0: status, JSON body and the CORS / rate-limit headers.
 *
 * Seeded: the request (pinned source or auto-select, tokens, amount, slippage, recipient, unpricedAck), the meta-quote, the
 * adapter's answer or error (an adapter that is disabled or unknown throws exactly what fetchSwapFromSource throws), the
 * router calldata (recipient as asked, another recipient, an unknown selector), DefiLlama and Chainlink prices and the
 * deviation verdict. The router table, SC-04, R1, the price check and the FeeCollector wrapping are real.
 *
 * The golden file was written by running THIS file in a checkout of origin/main afc025c0 with V1_SWAP_DIFFERENTIAL_WRITE=1
 * (it imports nothing main lacks). Regenerate it the same way, never from the branch.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeFunctionData, getAddress, keccak256, toHex, parseAbi } from 'viem'

type Adapter = 'ok' | 'rate-limit' | 'error' | 'no-tx' | 'bad-amount'
type Data = 'recipient' | 'other-recipient' | 'unknown-selector'
type Price = number | null | 'throw'
interface Case {
  adapter: Adapter
  data: Data
  toAmount: string
  llama: Record<string, Price>
  link: Record<string, number | null>
  vspMode: 'null' | 'throw' | 'valid' | 'invalid'
  meta: Array<{ source: string; toAmount: string }>
  metaThrows: boolean
}
let C: Case

vi.mock('@/lib/api-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-auth')>()),
  verifyApiKey: async () => ({
    ok: true, keyId: 'fixture-key-id', keyName: 'test', tier: 'free' as const,
    rateLimitHeaders: { 'X-RateLimit-Limit': '10', 'X-RateLimit-Remaining': '9', 'X-RateLimit-Reset': '1700000060' },
  }),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  const { ROUTER_WHITELIST_BY_CHAIN } = await import('@/lib/chains/routers')
  const { DISABLED_SOURCES } = await import('@/lib/constants')
  return {
    ...actual,
    fetchMetaQuote: async () => {
      if (C.metaThrows) throw new Error('meta-quote upstream 500')
      return { best: C.meta[0], all: C.meta, fetchedAt: 1_800_000_000_000 }
    },
    fetchSwapFromSource: async (source: string, _src: string, _dst: string, _amount: string, _from: string, _slip: number,
      _sd: unknown, _dd: unknown, _qm: unknown, _chain: unknown, recipient: string) => {
      // What fetchSwapFromSource itself throws for these, before any vendor call (api.ts).
      if (DISABLED_SOURCES[source]) throw new Error(`${source} is disabled: ${DISABLED_SOURCES[source]}`)
      const router = ROUTER_WHITELIST_BY_CHAIN[1][source]
      if (!router) throw new Error(`Unknown source: ${source}`)
      if (C.adapter === 'rate-limit') throw new Error(`${source}: rate limit exceeded (429)`)
      if (C.adapter === 'error') throw new Error('upstream 500 at https://api.example.invalid/swap?apiKey=SECRET123')
      const answer: Record<string, unknown> = {
        source, toAmount: C.adapter === 'bad-amount' ? 'not-a-number' : C.toAmount, estimatedGas: 150000, gasUsd: 1.5, routes: ['A → B'],
      }
      if (C.adapter !== 'no-tx') answer.tx = { to: router, data: routerData(C.data, recipient), value: '0', gas: 180000 }
      return answer
    },
  }
})
vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/defillama', () => ({
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  fetchDefiLlamaPrice: async (t: string) => {
    const v = C.llama[t.toLowerCase()]
    if (v === 'throw') throw new Error('llama down')
    return v == null ? null : { price: v, confidence: 0.99 }
  },
  validateSwapPrice: async (p: Record<string, unknown>) => {
    if (C.vspMode === 'null') return null
    if (C.vspMode === 'throw') throw new Error('defillama unreachable')
    if (C.vspMode === 'invalid') return { valid: false, blocked: true, deviation: -0.25, oraclePriceIn: 1.5, oraclePriceOut: 2.5, reason: `blocked ${String(p.amountIn)}` }
    return { valid: true, blocked: false, deviation: 0.0125, oraclePriceIn: 2, oraclePriceOut: 3 }
  },
}))
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: async (t: string, raw: string) => {
    const v = C.link[t.toLowerCase()]
    return v == null ? null : { usd: v * (String(raw).length / 10), price: v, decimals: 0 }
  },
  fetchErc20Decimals: async () => null,
  readErc20Decimals: async () => null,
}))

import { POST } from './route'
import { AGGREGATOR_META } from '@/lib/constants'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'

export const CASES = 400
const SEED = 0x174d1
const T0 = Date.UTC(2026, 11, 15, 12, 0, 0)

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

const derived = (label: string) => getAddress(`0x${keccak256(toHex(label)).slice(-40)}`)
const SENDER = derived('goal 174 v1: the sender')
const OTHER_RECIPIENT = derived('goal 174 v1: a recipient the caller did not ask for')
const ASKED_RECIPIENT = derived('goal 174 v1: a recipient the caller asked for')
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
const bySymbol = (s: string) => GENERATED_TOKEN_CATALOG[1].find((r) => r.symbol === s)!.address
const TOKENS = [NATIVE, bySymbol('WETH'), bySymbol('USDC'), bySymbol('DAI'), bySymbol('USDT')]

const EXACT_INPUT_SINGLE = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
])
const UNKNOWN_SELECTOR = keccak256(toHex('goal 174 v1: no such function')).slice(0, 10)
function routerData(kind: Data, recipient: string): string {
  if (kind === 'unknown-selector') return `${UNKNOWN_SELECTOR}${'00'.repeat(64)}`
  return encodeFunctionData({
    abi: EXACT_INPUT_SINGLE,
    functionName: 'exactInputSingle',
    args: [{
      tokenIn: getAddress(bySymbol('WETH')), tokenOut: getAddress(bySymbol('USDC')), fee: 500,
      recipient: getAddress(kind === 'recipient' ? recipient : OTHER_RECIPIENT), amountIn: 10n ** 18n, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
    }],
  })
}

interface Generated { body: Record<string, unknown>; c: Case }
export function generate(i: number): Generated {
  const r = mulberry32(SEED + i * 7919)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
  const chance = (p: number) => r() < p
  const sources = Object.keys(AGGREGATOR_META)
  const tokenIn = pick(TOKENS)
  let tokenOut = pick(TOKENS)
  if (tokenOut === tokenIn) tokenOut = TOKENS[(TOKENS.indexOf(tokenIn) + 1) % TOKENS.length]
  const body: Record<string, unknown> = {
    tokenIn, tokenOut, amount: pick(['1000000000000000000', '2500000', '123456789012345678901', '1', '75000000000']), sender: SENDER,
  }
  // Mostly the sources v1 builds on chain 1; every other known source (refused or unavailable) now and then.
  if (chance(0.75)) body.source = chance(0.75) ? pick(['1inch', 'velora', 'kyberswap', 'uniswapv3', 'sushiswap', 'curve']) : pick(sources)
  if (chance(0.6)) body.slippage = pick([0.1, 0.5, 1, 3, 15, 49])
  if (chance(0.08)) body.recipient = chance(0.5) ? ASKED_RECIPIENT : SENDER
  if (chance(0.3)) body.unpricedAck = pick([true, true, 'true', false])
  if (chance(0.15)) body.chainId = pick([1, 8453, 42161])
  const priced = (): Price => pick([null, null, 'throw', 1, 2_500, 9_999, 60_000] as const)
  const linked = (): number | null => pick([null, null, 1, 3_000] as const)
  const metaSources = [pick(sources), pick(['1inch', 'velora', 'kyberswap', 'uniswapv3']), pick(sources)]
  const c: Case = {
    adapter: pick(['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'rate-limit', 'error', 'no-tx', 'bad-amount'] as const),
    data: pick(['recipient', 'recipient', 'recipient', 'other-recipient', 'unknown-selector'] as const),
    toAmount: pick(['0', '1', '2950000000', '3000000000000000000', '75000000000']),
    llama: { [tokenIn.toLowerCase()]: priced(), [tokenOut.toLowerCase()]: priced() },
    link: { [tokenIn.toLowerCase()]: linked(), [tokenOut.toLowerCase()]: linked() },
    vspMode: pick(['null', 'throw', 'valid', 'valid', 'invalid'] as const),
    meta: metaSources.map((s, k) => ({ source: s, toAmount: String(2_950_000_000 - k * 1_000_000) })),
    metaThrows: chance(0.05),
  }
  return { body, c }
}

interface Rec { i: number; status: number; body: unknown; headers: Record<string, string | null> }
const HEADERS = ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers', 'x-ratelimit-limit',
  'x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after', 'cache-control', 'content-type']

async function runCase(i: number): Promise<Rec> {
  const g = generate(i)
  C = g.c
  const res = await POST(new NextRequest('http://localhost/api/v1/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': 'tsk_test' }, body: JSON.stringify(g.body),
  }))
  const text = await res.text()
  let body: unknown
  try { body = JSON.parse(text) } catch { body = { __raw: text } }
  const headers: Record<string, string | null> = {}
  for (const h of HEADERS) headers[h] = res.headers.get(h)
  return { i, status: res.status, body, headers }
}

const GOLDEN = join(__dirname, 'route.differential.golden.json')

describe('/api/v1/swap differential vs origin/main afc025c0 over honest vendor answers [goal 174]', () => {
  let records: Rec[] = []
  beforeAll(async () => {
    for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0)
    records = []
    for (let i = 0; i < CASES; i++) records.push(await runCase(i))
    if (process.env.V1_SWAP_DIFFERENTIAL_WRITE === '1') {
      writeFileSync(GOLDEN, JSON.stringify({ base: 'origin/main afc025c0', seed: SEED, cases: CASES, records }) + '\n')
    }
  }, 300_000)
  afterAll(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('every seeded case answers exactly as origin/main did (status, body, headers)', () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as { cases: number; records: Rec[] }
    expect(golden.cases).toBe(CASES)
    const diffs = records.filter((rec, i) => JSON.stringify(rec) !== JSON.stringify(golden.records[i])).map((rec) => rec.i)
    expect(diffs, `cases that differ from main: ${diffs.slice(0, 20).join(', ')}`).toEqual([])
  })

  it('the seeds reach the outcomes of the route, the 200 included, with a router on every 200', () => {
    const outcome = (rec: Rec) => `${rec.status} ${String((rec.body as { error?: unknown; code?: unknown }).code ?? (rec.body as { error?: unknown }).error ?? '')}`
    const seen = [...new Set(records.map(outcome))]
    for (const expected of [
      '200 ', '400 Swap calldata recipient does not match', '400 Unknown swap function selector', '400 Selected source is currently unavailable',
      '400 recipient must equal sender', "400 source '0x' is not supported", '409 unpriced_ack_required', '422 PRICE_GUARD',
      '429 Rate limit exceeded. Please retry.', '502 Upstream service error. Please retry.',
    ]) expect(seen.some((o) => o.startsWith(expected)), `outcome ${expected} (seen: ${seen.sort().join(' | ')})`).toBe(true)
    const ok = records.filter((r) => r.status === 200)
    expect(ok.length).toBeGreaterThan(20)
    for (const r of ok) expect((r.body as { meta: { router: string } }).meta.router).toMatch(/^0x[0-9a-fA-F]{40}$/)
  })
})
