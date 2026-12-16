/**
 * [SEC-11 / goal 145] /api/swap differential: the route's behaviour is byte-identical to origin/main f34f8632 (PR #746).
 *
 * SEC-11 moved /api/swap's selector check and oracle price check into ONE function shared with /api/v1/swap
 * (src/lib/swap-checks.ts). This file proves the move changed nothing on /api/swap: CASES seeded requests, each against seeded
 * upstream answers (circuit breaker, rate limit, chain status, sequencer, the adapter's answer or error, the recipient check,
 * DefiLlama and Chainlink prices, the DefiLlama deviation verdict), are posted to the route and every response's status, JSON
 * body and rate-limit/cache headers, plus the exact inputs the price check handed to validateSwapPrice, are compared with the
 * record origin/main produced for the same seed (route.differential.golden.json).
 *
 * Requests carry TRUTHFUL decimals (the catalog's, or the on-chain answer for the one off-catalog token): SEC-12 changes the
 * route only for a request whose decimals disagree with the chain, and that change is pinned by route.decimals.test.ts.
 *
 * The golden file was written by running THIS file in a checkout of origin/main f34f8632 with SWAP_DIFFERENTIAL_WRITE=1
 * (it imports nothing main lacks). Regenerate it the same way, never from the branch.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// ── Seeded case state (every mock below answers from `C`) ───────────────────────────
interface Case {
  halted: boolean
  rateAllowed: boolean
  chainStatus: 'active' | 'unsupported' | 'coming-soon'
  seqUp: boolean
  usesFeeCollector: boolean
  adapter: 'ok' | 'zerox-cap' | 'no-route' | 'error'
  result: { toAmount?: string; tx?: { to: string; data: string; value: string } }
  recipient: { valid: boolean; extracted: string | null; implicitRecipient?: boolean; reason?: string }
  llama: Record<string, number | null | 'throw'>
  link: Record<string, number | null | 'throw'>
  vspMode: 'null' | 'throw' | 'valid' | 'invalid'
  offCatalogDecimals: number | null
}
let C: Case
let vspArgs: unknown = null
/** [goal 174] Set when the seeded adapter answered with a transaction, i.e. the case reached the route's checks with a `tx.to`. */
let answeredTx = false

vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => C.halted }))
vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimit: async () => (C.rateAllowed
    ? { allowed: true, remaining: 41, resetAt: 1_800_000_000_000 }
    : { allowed: false, remaining: 0, resetAt: 1_800_000_060_000 }),
  SWAP_RATE_LIMIT: { limit: 100, windowMs: 60_000 },
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    usesFeeCollector: () => C.usesFeeCollector,
    fetchSwapFromSource: async () => {
      if (C.adapter === 'zerox-cap') throw new actual.ZeroXQuoteCapExceededError()
      if (C.adapter === 'no-route') throw new Error('1inch: No route found for this pair')
      if (C.adapter === 'error') throw new Error('upstream 500 at https://api.example.invalid/swap?apiKey=SECRET123')
      answeredTx = C.result.tx != null
      return JSON.parse(JSON.stringify(C.result))
    },
  }
})
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: () => C.recipient,
  validateCallDataRecipientAsync: async () => C.recipient,
}))
vi.mock('@/lib/defillama', () => ({
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  fetchDefiLlamaPrice: async (token: string) => {
    const v = C.llama[token.toLowerCase()]
    if (v === 'throw') throw new Error('llama down')
    return v == null ? null : { price: v, confidence: 0.99 }
  },
  validateSwapPrice: async (p: Record<string, unknown>) => {
    vspArgs = p
    const tag = `${p.decimalsIn}/${p.decimalsOut}/${Number(p.estimatedValueUsd).toFixed(4)}/${p.chain}/${p.amountIn}/${p.amountOut}`
    if (C.vspMode === 'null') return null
    if (C.vspMode === 'throw') throw new Error('defillama unreachable')
    if (C.vspMode === 'invalid') {
      return { valid: false, blocked: true, deviation: -0.25, oraclePriceIn: 1.5, oraclePriceOut: 2.5, reason: `blocked ${tag}` }
    }
    return { valid: true, blocked: false, deviation: Number(p.decimalsIn) / 1000 - Number(p.decimalsOut) / 7000, oraclePriceIn: Number(p.estimatedValueUsd), oraclePriceOut: tag.length }
  },
}))
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: async (token: string, raw: string) => {
    const v = C.link[token.toLowerCase()]
    if (v === 'throw') throw new Error('rpc down')
    return v == null ? null : { usd: v * (String(raw).length / 10), price: v, decimals: 0 }
  },
  // [goal 145b] token-decimals.ts reads through readErc20Decimals; on main nothing calls it (the golden is unaffected).
  readErc20Decimals: async () => C.offCatalogDecimals,
}))
vi.mock('@/lib/chains/activation', () => ({ getChainStatus: () => C.chainStatus }))
vi.mock('@/lib/chains/sequencer-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains/sequencer-check')>()
  return { ...actual, isSequencerUp: async () => C.seqUp }
})
vi.mock('@/lib/chains/clients', () => ({ getPublicClientForChain: () => ({}) }))

import { POST } from './route'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'
import { KNOWN_SWAP_SELECTORS } from '@/lib/swap-selectors'
import { AGGREGATOR_APIS } from '@/lib/constants'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'

// ── Seeded generator ─────────────────────────────────────────────────────────────
export const CASES = 800
// [goal 176] CHANGED EXPECTATION: 'uniswap' AND 'teraswap_order_engine' HAVE NO ADAPTER AND ARE NO LONGER ON THE ALLOW-LIST. EVERY SEED
// NAMING ONE OF THEM THAT GETS AS FAR AS THE SOURCE GUARD (81 OF THE 96) NOW ANSWERS 400 INVALID_SOURCE, WITH NO RATE-LIMIT HEADERS AND
// NO PRICE CHECK. 39 OF THE 81 ANSWERED 400 WITH THE ROUTER ERROR (goal 174, listed below); THE OTHER 42 ANSWERED WHATEVER THE SEED
// DREW AFTER THE GUARD (200, 400, 409, 422, 429, 502, 503). WAS: 761 compared with main, 39 left to the router test.
const COMPARED_WITH_MAIN = 719
const REFUSED_BY_NAME = 81
const NO_ADAPTER_SOURCES = ['uniswap', 'teraswap_order_engine']
/** The seeds that answered the router error before goal 176. */
const WAS_ROUTER_REFUSAL = [
  33, 107, 124, 129, 136, 152, 160, 180, 188, 228, 285, 287, 320, 326, 342, 452, 454, 472, 492, 499,
  556, 559, 565, 569, 575, 578, 619, 639, 659, 679, 682, 685, 710, 720, 752, 764, 779, 786, 796,
]
const SEED = 0x5ec11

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

const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
// [goal 174] CHANGED SEED: EVERY ADAPTER ANSWER CARRIED THIS ONE `tx.to` (1INCH V5, A LEGACY ENTRY OF THE MAINNET LIST), WHATEVER THE
// SOURCE AND CHAIN. AN HONEST ANSWER CARRIES THE SOURCE'S OWN ROUTER, SO THE SEED IS NOW THE SOURCE'S PRIMARY ROUTER ON THE
// REQUEST'S CHAIN (ROUTER_WHITELIST_BY_CHAIN, ON MAIN TOO), DRAWN WITHOUT ANY RANDOM NUMBER (EVERY OTHER CHOICE OF EVERY SEED IS
// UNCHANGED). A SOURCE WITH NO ROUTER ON THE CHAIN ('uniswap' AND 'teraswap_order_engine' HAVE NO ADAPTER, SO NO HONEST ANSWER)
// KEEPS THIS VALUE: see the comparison below.
const MAIN_SEEDED_ROUTER = '0x1111111254EEB25477B68fb85Ed929f73A960582'
function seededRouter(source: unknown, chainChoice: string | number): string {
  const chainId = chainChoice === 'absent' ? 1 : Number(chainChoice)
  const table = ROUTER_WHITELIST_BY_CHAIN[chainId]
  return typeof source === 'string' && table && Object.prototype.hasOwnProperty.call(table, source) ? table[source] : MAIN_SEEDED_ROUTER
}
const OFF_CATALOG = '0x00000000000000000000000000000000DeaDBeef'
/** What the chain answers for OFF_CATALOG's decimals(): one value per chain, as for any deployed token. */
const OFF_CATALOG_DECIMALS: Record<number, number> = { 1: 6, 8453: 8, 42161: 18 }
const TOKENS_BY_CHAIN: Record<number, string[]> = {
  1: [NATIVE, '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    '0x6B175474E89094C44Da98b954EedeAC495271d0F', '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', '0xdAC17F958D2ee523a2206206994597C13D831ec7'],
  8453: [NATIVE, '0x4200000000000000000000000000000000000006', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cF0DEc22'],
  42161: [NATIVE, '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f'],
}
function catalogDecimals(chainId: number, token: string): number {
  if (token.toLowerCase() === NATIVE.toLowerCase()) return 18
  const row = GENERATED_TOKEN_CATALOG[chainId].find((r) => r.address.toLowerCase() === token.toLowerCase())
  if (!row) throw new Error(`fixture token ${token} not in the ${chainId} catalog`)
  return row.decimals
}

interface Generated { body: string; c: Case }
function generate(i: number): Generated {
  const r = mulberry32(SEED + i * 7919)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
  const chance = (p: number) => r() < p
  const chainChoice = pick(['absent', 'absent', 'absent', 1, 1, 8453, 8453, 42161, 42161, '8453', '42161', 999] as const)
  const chainId = chainChoice === 'absent' ? 1 : chainChoice === 999 ? 1 : Number(chainChoice)
  const tokens = TOKENS_BY_CHAIN[chainId]
  const offCatalog = chainChoice !== 999 && chance(0.12)
  const src = offCatalog && chance(0.5) ? OFF_CATALOG : pick(tokens)
  let dst = offCatalog && src !== OFF_CATALOG ? OFF_CATALOG : pick(tokens)
  if (dst === src) dst = tokens[(tokens.indexOf(src) + 1) % tokens.length] ?? tokens[0]
  const offDecimals = OFF_CATALOG_DECIMALS[chainId]
  const dec = (t: string) => (t === OFF_CATALOG ? offDecimals : catalogDecimals(chainId, t))
  const sources = Object.keys(AGGREGATOR_APIS)
  const known = [...KNOWN_SWAP_SELECTORS]

  const body: Record<string, unknown> = {}
  if (!chance(0.04)) body.source = chance(0.05) ? 'not-a-source' : pick(sources)
  if (!chance(0.03)) body.src = chance(0.03) ? '0x1234' : src
  if (!chance(0.03)) body.dst = dst
  if (!chance(0.03)) body.amount = pick(['1000000000000000000', '2500000', '123456789012345678901', '1', '99999999999999999999999'])
  if (!chance(0.03)) body.from = chance(0.03) ? 'not-an-address' : '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'
  if (chance(0.7)) body.slippage = chance(0.12) ? pick([16, -1, 'abc']) : pick([0, 0.1, 0.5, 1, 3, 15, '2'])
  // Truthful decimals: the catalog's (or the on-chain answer below); omitted only for an 18-decimal token.
  if (dec(src) !== 18 || chance(0.6)) body.srcDecimals = dec(src)
  if (dec(dst) !== 18 || chance(0.6)) body.dstDecimals = dec(dst)
  if (chainChoice !== 'absent') body.chainId = chainChoice
  if (chance(0.25)) body.recipient = chance(0.15) ? pick(['bad-recipient', 42]) : '0x1111111111111111111111111111111111111111'
  if (chance(0.3)) body.unpricedAck = pick([true, true, 'true', false, 1])
  if (chance(0.15)) body.quoteMeta = { route: pick(['a', 'b']) }
  if (chance(0.02)) body.pad = 'x'.repeat(11_000)

  const priced = (): number | null | 'throw' => pick([null, null, 'throw', 0, 1, 2_500, 9_999, 15_000, 60_000] as const)
  const c: Case = {
    halted: chance(0.03),
    rateAllowed: !chance(0.05),
    chainStatus: chainChoice === 999 ? 'unsupported' : chance(0.04) ? 'coming-soon' : 'active',
    seqUp: !chance(0.08),
    usesFeeCollector: chance(0.6),
    adapter: pick(['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'zerox-cap', 'no-route', 'error'] as const),
    result: {},
    recipient: pick([
      { valid: true, extracted: '0xd8da6bf26964af9d7eed9e03e53415d37aa96045' },
      { valid: true, extracted: null, implicitRecipient: true },
      { valid: true, extracted: null },
      { valid: false, extracted: '0x9999999999999999999999999999999999999999', reason: 'mismatch' },
      { valid: false, extracted: null, reason: 'decode failed' },
    ]),
    llama: {},
    link: {},
    vspMode: pick(['null', 'throw', 'valid', 'valid', 'invalid'] as const),
    offCatalogDecimals: offDecimals,
  }
  if (chance(0.85)) c.result.toAmount = pick(['0', '1', '2950000000', '3000000000000000000', '75000000000'])
  if (chance(0.9)) {
    c.result.tx = { to: seededRouter(body.source, chainChoice), value: '0', data: pick([`${pick(known)}00ff`, `${pick(known)}00ff`, '0xdeadbeef00ff', '']) }
  }
  for (const t of [src, dst]) {
    c.llama[t.toLowerCase()] = priced()
    c.link[t.toLowerCase()] = priced()
  }

  const text = chance(0.02) ? '{"source": not json' : JSON.stringify(body)
  return { body: text, c }
}

interface Record_ { i: number; status: number; body: unknown; headers: Record<string, string | null>; validateSwapPriceArgs: unknown }

async function runCase(i: number): Promise<Record_> {
  const g = generate(i)
  C = g.c
  vspArgs = null
  answeredTx = false
  const req = new NextRequest('http://localhost/api/swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'content-length': String(g.body.length) },
    body: g.body,
  })
  const res = await POST(req)
  const text = await res.text()
  let body: unknown
  try { body = JSON.parse(text) } catch { body = { __raw: text } }
  const headers: Record<string, string | null> = {}
  for (const h of ['x-ratelimit-remaining', 'x-ratelimit-reset', 'cache-control', 'retry-after', 'content-type']) headers[h] = res.headers.get(h)
  if (answeredTx && g.c.result.tx?.to === MAIN_SEEDED_ROUTER) noRouterAnswered.add(i)
  return { i, status: res.status, body, headers, validateSwapPriceArgs: vspArgs }
}

const GOLDEN = join(__dirname, 'route.differential.golden.json')
/** [goal 174] Seeds whose source has no router on the request's chain and whose adapter answered with a transaction. */
const noRouterAnswered = new Set<number>()

/** [goal 176] Main answered these before the source guard (body cap, halt, missing fields): they stay compared with main. */
const answeredBeforeTheGuard = (main: Record_): boolean => {
  const b = main.body as { halted?: unknown; error?: unknown }
  return main.status === 413 || b.halted === true || String(b.error).startsWith('Missing required fields')
}
const sourceOf = (i: number): unknown => {
  try { return (JSON.parse(generate(i).body) as { source?: unknown }).source } catch { return undefined }
}
const INVALID_SOURCE_ANSWER = {
  status: 400,
  body: { error: 'Unknown aggregator source', code: 'INVALID_SOURCE' },
  headers: { 'x-ratelimit-remaining': null, 'x-ratelimit-reset': null, 'cache-control': null, 'retry-after': null, 'content-type': 'application/json' },
  validateSwapPriceArgs: null,
}
const refusedByName = (golden: Record_[]): number[] =>
  golden.filter((main) => NO_ADAPTER_SOURCES.includes(String(sourceOf(main.i))) && !answeredBeforeTheGuard(main)).map((main) => main.i)

// [goal 145c / A116b R2-1] THE FORM OF THIS ONE COMPARISON CHANGED: IT WAS BYTE FOR BYTE; A FLOAT FIELD NOW MATCHES WHEN IT AGREES TO
// 12 SIGNIFICANT DIGITS, AND deviation / oracleDeviation ALSO WHEN THEY ARE WITHIN 1e-12 OF EACH OTHER (OWNER 2026-12-07).
// EVERYTHING ELSE (STATUS, CODE, HEADERS, EVERY OTHER FIELD, KEY ORDER) IS STILL EXACT.
// REASON: A COMPUTED FLOAT IS ONE LAST BIT OFF BETWEEN NODE VERSIONS (A RUNTIME `10 ** n` IS ON NODE 20 AND 22, EXACT ON 26), SO NO ONE
// GOLDEN CAN MATCH IT BYTE FOR BYTE ON ALL. A DEVIATION IS A SUBTRACTION OF NEARLY EQUAL NUMBERS (SEED 108 IS 1.9e-16 ON ONE NODE AND 0 ON
// ANOTHER), SO 12 SIGNIFICANT DIGITS ALONE CANNOT HOLD FOR IT; EVERY CROSS-VERSION DIFFERENCE MEASURED IS ABOUT 2e-16. Same rule as route.no-decimals.differential.test.ts.
const FLOAT_FIELDS = new Set(['deviation', 'oracleDeviation', 'oraclePriceIn', 'oraclePriceOut', 'estimatedValueUsd'])
const DEVIATION_FIELDS = new Set(['deviation', 'oracleDeviation'])
const DEVIATION_FLOOR = 1e-12
const floatsAgree = (field: string, a: number, b: number) =>
  a.toPrecision(12) === b.toPrecision(12) || (DEVIATION_FIELDS.has(field) && Math.abs(a - b) <= DEVIATION_FLOOR)
/** The record with every float replaced by a marker (so the shape, the status, every other field and the key order are compared
 *  exactly), and the floats in document order. */
function splitFloats(r: unknown): { shape: string; floats: Array<[string, number]> } {
  const floats: Array<[string, number]> = []
  const shape = JSON.stringify(r, (k, v: unknown) => {
    if (FLOAT_FIELDS.has(k) && typeof v === 'number') { floats.push([k, v]); return '\u0000float' }
    return v
  })
  return { shape, floats }
}
const sameAnswer = (a: Record_, b: Record_): boolean => {
  const x = splitFloats(a)
  const y = splitFloats(b)
  return x.shape === y.shape && x.floats.length === y.floats.length && x.floats.every(([k, v], i) => floatsAgree(k, v, y.floats[i][1]))
}

describe('/api/swap differential vs origin/main f34f8632 [SEC-11]', () => {
  let records: Record_[] = []
  beforeAll(async () => {
    for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {})
    records = []
    noRouterAnswered.clear()
    for (let i = 0; i < CASES; i++) records.push(await runCase(i))
    if (process.env.SWAP_DIFFERENTIAL_WRITE === '1') {
      writeFileSync(GOLDEN, JSON.stringify({ base: 'origin/main f34f8632', seed: SEED, cases: CASES, records }) + '\n')
    }
  })

  // CHANGED EXPECTATION (goal 143 §1, A110 P-3: malformed input is a 400 or 413, never a 5xx): THE SEEDED CASES WHOSE BODY IS
  // NOT JSON ('{"source": not json', 2% of the seeds) ANSWERED MAIN'S 502 CARRYING THE PARSER'S TEXT ("Unexpected token 'o'...").
  // THEY NOW ANSWER 400 { error: 'Invalid JSON body' }; THEIR HEADERS AND PRICE-CHECK INPUTS ARE STILL MAIN'S. EVERY OTHER CASE
  // IS STILL COMPARED WITH MAIN'S RECORD, UNCHANGED. The golden file is untouched (it stays main's, as its header asks).
  it('every seeded case answers exactly as origin/main did (status, body, headers, price-check inputs)', () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as { cases: number; records: Record_[] }
    expect(golden.cases).toBe(CASES)
    const notJson = new Set(records.filter((rec) => generate(rec.i).body === '{"source": not json').map((rec) => rec.i))
    // [goal 174] CHANGED COMPARISON: MAIN'S 200 BODY ECHOES THE SEEDED `tx.to`; THE GOLDEN HOLDS 1INCH V5 THERE, WHICH IS NOW
    // REPLACED BY THE ROUTER THIS SEED CARRIES (ITS SOURCE'S PRIMARY). NOTHING ELSE IN THE RECORD IS TOUCHED. The seeds whose source
    // has no router on the chain and whose adapter answered with a transaction are not compared here: the next test pins them.
    const withSeededRouter = (main: Record_, i: number): Record_ => {
      const b = main.body as { tx?: { to?: unknown } } | null
      const to = generate(i).c.result.tx?.to
      if (main.status !== 200 || b?.tx?.to !== MAIN_SEEDED_ROUTER || to == null) return main
      return { ...main, body: { ...(main.body as object), tx: { ...b.tx, to } } }
    }
    const expected = (i: number): Record_ => {
      const main = withSeededRouter(golden.records[i], i)
      if (!notJson.has(i) || main.status !== 502) return main
      return { ...main, status: 400, body: { error: 'Invalid JSON body' } }
    }
    const refused = new Set(refusedByName(golden.records))
    const diffs = records.filter((rec, i) => !refused.has(i) && !sameAnswer(rec, expected(i))).map((rec) => rec.i)
    expect(diffs, `cases that differ from main: ${diffs.slice(0, 20).join(', ')}`).toEqual([])
    // The 16 not-JSON seeds main answered with the parser's 502; the halted ones answered 503 before any read, as now.
    expect(golden.records.filter((rec) => notJson.has(rec.i) && rec.status === 502).length).toBe(16)
    expect(golden.records.filter((rec) => notJson.has(rec.i) && rec.status === 502).every((rec) => /Unexpected token/.test(String((rec.body as { error?: unknown }).error)))).toBe(true)
    // [goal 174, goal 176] How many seeds were compared, and how many were left to the next test: both pinned.
    expect(records.length - refused.size).toBe(COMPARED_WITH_MAIN)
    expect(refused.size).toBe(REFUSED_BY_NAME)
  })

  // [goal 176] CHANGED EXPECTATION (goal 174 pinned the router error for these): A NAME WITH NO ADAPTER IS REFUSED BY NAME, 400
  // INVALID_SOURCE, BEFORE THE RATE LIMIT AND THE ADAPTER, SO NO SEED REACHES THE ROUTER CHECK WITHOUT A ROUTER ANY MORE.
  it('a source with no adapter is refused by name: 400 INVALID_SOURCE, whatever else the seed drew', () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as { records: Record_[] }
    const refused = refusedByName(golden.records)
    expect(refused.length).toBe(REFUSED_BY_NAME)
    for (const i of refused) {
      const { status, body, headers, validateSwapPriceArgs } = records[i]
      expect({ i, status, body, headers, validateSwapPriceArgs }).toEqual({ i, ...INVALID_SOURCE_ANSWER })
    }
    expect(WAS_ROUTER_REFUSAL.length).toBe(39)
    expect(WAS_ROUTER_REFUSAL.filter((i) => !refused.includes(i))).toEqual([])
    expect(new Set(refused.map((i) => sourceOf(i)))).toEqual(new Set(NO_ADAPTER_SOURCES))
    expect(noRouterAnswered.size).toBe(0)
  })

  it('the seeds reach every outcome of the route', () => {
    const outcome = (rec: Record_): string => {
      const b = rec.body as Record<string, unknown>
      const code = typeof b?.code === 'string' ? b.code : b?.priceGuard ? 'priceGuard' : b?.sequencerDown ? 'sequencerDown' : b?.halted ? 'halted' : ''
      return `${rec.status}${code ? ` ${code}` : ''}`
    }
    const seen = new Set(records.map(outcome))
    for (const expected of [
      '200', '400', '400 INVALID_SOURCE', '400 CHAIN_UNSUPPORTED', '409 CHAIN_COMING_SOON', '409 unpriced_ack_required', '413',
      '422 PRICE_GUARD', '422 ORACLE_UNAVAILABLE', '422 NO_ROUTE', '429', '429 ZEROX_QUOTE_CAP_EXCEEDED', '502', '503 halted',
      '503 sequencerDown',
    ]) expect(seen, `outcome ${expected} (seen: ${[...seen].sort().join(' | ')})`).toContain(expected)
    // Both 400s of the check section: the unknown selector and the recipient mismatch.
    const errors = new Set(records.filter((r) => r.status === 400).map((r) => (r.body as { error?: string }).error))
    expect(errors).toContain('Unknown swap function selector')
    expect(errors).toContain('Swap calldata recipient does not match your wallet. Possible API compromise.')
    // 200 with and without the oracle fields attached.
    expect(records.some((r) => r.status === 200 && (r.body as Record<string, unknown>).oracleDeviation !== undefined)).toBe(true)
    expect(records.some((r) => r.status === 200 && (r.body as Record<string, unknown>).oracleDeviation === undefined)).toBe(true)
  })
})
