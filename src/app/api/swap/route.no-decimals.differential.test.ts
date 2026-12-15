/**
 * [goal 145b / A116 S-1] /api/swap differential vs origin/main 4bc9967e, over the worlds where the SERVER may have no decimals.
 *
 * CASES seeded swaps on the three chains, each with TRUTHFUL request decimals, between catalog tokens and off-catalog tokens
 * whose on-chain decimals() answers in range, 0, out of range (37, 255), reverts, errors or answers after 3 s; DefiLlama and the
 * server Chainlink leg price each side or not (DefiLlama also unreachable, or below its 0.5 confidence); the trade is 20 USD to
 * 250,000 USD; the quote is fair to 70% under fair (or above); `unpricedAck` absent, true, false or the string 'true'. The price
 * check is REAL (swap-checks.ts, token-decimals.ts, defillama.ts validateSwapPrice): only DefiLlama's HTTP answer, the Chainlink
 * leg, the decimals() read and the route's infrastructure (circuit breaker, rate limit, adapter, recipient) are seeded.
 *
 * origin/main priced with the request's (truthful) decimals; this branch with the chain's. The golden file holds main's answer
 * per seed: it was written by running THIS file in a checkout of origin/main 4bc9967e with SWAP_S1_DIFFERENTIAL_WRITE=1 (main has
 * no token-decimals.ts, so it never calls the decimals() read). Regenerate it the same way, never from the branch.
 *
 * The rule pinned here (owner 2026-12-04, FEEDBACK round 2): NO seed refused on main is executable on the branch; every seed whose
 * two sides have server decimals answers exactly as main; every other differing seed is in one of the counted classes below.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Read = 'ok' | 'revert' | 'rpc-error' | 'slow'
type Llama = number | null | 'throw' | 'http-500' | 'low-confidence'
interface Side { token: string; decimals: number; offCatalog: boolean; read: Read; llama: Llama; link: number | null; truePrice: number }
interface Case { src: Side; dst: Side; toAmount: string; router: string }
let C: Case

vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimit: async () => ({ allowed: true, remaining: 41, resetAt: 1_800_000_000_000 }),
  SWAP_RATE_LIMIT: { limit: 100, windowMs: 60_000 },
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    usesFeeCollector: () => true,
    fetchSwapFromSource: async () => ({
      toAmount: C.toAmount,
      tx: { to: C.router, data: '0x12aa3caf00ff', value: '0' },
    }),
  }
})
vi.mock('@/lib/swap-selectors', () => ({ isKnownSwapSelector: () => true, getSelector: (d: string) => d.slice(0, 10) }))
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: () => ({ valid: true, extracted: null, implicitRecipient: true }),
  validateCallDataRecipientAsync: async () => ({ valid: true, extracted: null, implicitRecipient: true }),
}))
vi.mock('@/lib/chains/activation', () => ({ getChainStatus: () => 'active' }))
vi.mock('@/lib/chains/sequencer-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chains/sequencer-check')>()
  return { ...actual, isSequencerUp: async () => true }
})
vi.mock('@/lib/chains/clients', () => ({ getPublicClientForChain: () => ({}) }))
const sideOf = (token: string): Side | undefined =>
  [C.src, C.dst].find((s) => s.token.toLowerCase() === token.toLowerCase())
vi.mock('@/lib/chainlink', () => ({
  // The server Chainlink leg: a catalog token's feed price x the amount at its real decimals; an off-catalog token has no feed.
  computeTokenAmountUsd: async (token: string, raw: string) => {
    const s = sideOf(token)
    if (!s || s.link == null) return null
    return { usd: (Number(raw) / 10 ** s.decimals) * s.link, price: s.link, decimals: s.decimals }
  },
  // The decimals() read (main never calls either). Never throws, as the real ones: null for a revert or an RPC error; a slow
  // node answers after 3 s unless the caller aborts. readErc20Decimals has no range check (the branch's token-decimals.ts applies
  // 0 to 36); fetchErc20Decimals keeps its 1 to 30 (what round 1, 2e10c6c6, read through).
  readErc20Decimals: (token: string, _chainId?: number, signal?: AbortSignal) => readDecimals(token, signal),
  fetchErc20Decimals: async (token: string) => {
    const d = await readDecimals(token)
    return d === null || d < 1 || d > 30 ? null : d
  },
}))
function readDecimals(token: string, signal?: AbortSignal): Promise<number | null> {
  const s = sideOf(token)
  if (!s) return Promise.resolve(null)
  if (s.read === 'ok') return Promise.resolve(s.decimals)
  if (s.read !== 'slow') return Promise.resolve(null)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(s.decimals), 3_000)
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(null) })
  })
}

import { POST } from './route'
import { GENERATED_TOKEN_CATALOG } from '@/lib/chains/token-catalog.generated'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'

// [goal 174] CHANGED SEED: THE ADAPTER ANSWERED WITH THIS `tx.to` (1INCH V5, A LEGACY ENTRY OF THE MAINNET LIST) ON EVERY CHAIN;
// AN HONEST 1INCH ANSWER CARRIES 1INCH'S OWN ROUTER, SO THE SEED IS NOW 1INCH'S PRIMARY ROUTER ON THE SEED'S CHAIN
// (ROUTER_WHITELIST_BY_CHAIN, ON MAIN TOO), DRAWN WITHOUT ANY RANDOM NUMBER: EVERY OTHER CHOICE OF EVERY SEED IS UNCHANGED.
const MAIN_SEEDED_ROUTER = '0x1111111254EEB25477B68fb85Ed929f73A960582'

export const CASES = 1_200
const SEED = 0x145b
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
const CATALOG_TOKENS: Record<number, string[]> = {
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

interface Generated { body: Record<string, unknown>; c: Case; chainId: number }
export function generate(i: number): Generated {
  const r = mulberry32(SEED + i * 104_729)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
  const chance = (p: number) => r() < p
  const chainChoice = pick(['absent', 1, 1, 8453, 42161] as const)
  const chainId = chainChoice === 'absent' ? 1 : chainChoice
  const offAddr = (k: number) => `0x${'0'.repeat(28)}${k}d1f${i.toString(16).padStart(8, '0')}`

  const side = (k: number, offCatalog: boolean, avoid?: string): Side => {
    const truePrice = pick([0.02, 1, 2, 60, 3000] as const)
    let token: string
    let decimals: number
    let read: Read = 'ok'
    if (offCatalog) {
      token = offAddr(k)
      decimals = pick([0, 6, 8, 9, 18, 18, 24, 36, 37, 255] as const)
      read = pick(['ok', 'ok', 'revert', 'rpc-error', 'slow'] as const)
    } else {
      const tokens = CATALOG_TOKENS[chainId].filter((t) => t !== avoid)
      token = pick(tokens)
      decimals = catalogDecimals(chainId, token)
    }
    const llama: Llama = pick([truePrice, truePrice, truePrice, null, 'throw', 'http-500', 'low-confidence'] as const)
    // Only a catalog token can have a server Chainlink feed.
    const link = !offCatalog && chance(0.35) ? truePrice : null
    return { token, decimals, offCatalog, read, llama, link, truePrice }
  }
  const off = pick(['none', 'none', 'src', 'dst', 'both'] as const)
  const src = side(1, off === 'src' || off === 'both')
  const dst = side(2, off === 'dst' || off === 'both', src.token)

  const usdIn = pick([20, 3_000, 9_500, 12_000, 30_000, 250_000] as const)
  const quality = pick([1, 0.995, 0.95, 0.9, 0.7, 0.3, 1.5] as const)
  const units = (usd: number, s: Side) => {
    const whole = usd / s.truePrice
    // Integer raw amount at the token's real decimals (BigInt: up to 255 decimals).
    const scaled = BigInt(Math.max(1, Math.round(whole * 1e6)))
    return s.decimals >= 6 ? (scaled * 10n ** BigInt(s.decimals - 6)).toString() : (scaled / 10n ** BigInt(6 - s.decimals) || 1n).toString()
  }
  const amount = units(usdIn, src)
  const toAmount = units(usdIn * quality, dst)

  const body: Record<string, unknown> = {
    source: '1inch', src: src.token, dst: dst.token, amount, from: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', slippage: 0.5,
  }
  // TRUTHFUL request decimals; omitted only for an 18-decimal token (main reads the omission as 18).
  if (src.decimals !== 18 || chance(0.5)) body.srcDecimals = src.decimals
  if (dst.decimals !== 18 || chance(0.5)) body.dstDecimals = dst.decimals
  if (chainChoice !== 'absent') body.chainId = chainChoice
  const ack = pick(['absent', 'absent', true, true, false, 'true'] as const)
  if (ack !== 'absent') body.unpricedAck = ack
  return { body, c: { src, dst, toAmount, router: ROUTER_WHITELIST_BY_CHAIN[chainId]['1inch'] }, chainId }
}

/** What the branch knows about a side: a reference price on either source, and server decimals (catalog or a 0-36 read). */
export function sideState(s: Side): { priced: boolean; decimals: boolean } {
  const llamaPriced = typeof s.llama === 'number'
  return { priced: llamaPriced || s.link != null, decimals: !s.offCatalog || (s.read === 'ok' && s.decimals >= 0 && s.decimals <= 36) }
}

interface Rec { i: number; status: number; body: Record<string, unknown> }
const T0 = 1_800_000_000_000
let nowSpy: { mockReturnValue: (v: number) => unknown }

async function runCase(i: number): Promise<Rec> {
  const g = generate(i)
  C = g.c
  // A new 10-minute slot per seed: DefiLlama's 2-minute price cache never carries a price from one seed to the next.
  nowSpy.mockReturnValue(T0 + i * 600_000)
  const p = POST(new NextRequest('http://localhost/api/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(g.body),
  }))
  let done = false
  void p.then(() => { done = true }, () => { done = true })
  for (let k = 0; k < 100 && !done; k++) await vi.advanceTimersByTimeAsync(100)
  const res = await p
  return { i, status: res.status, body: await res.json() as Record<string, unknown> }
}

const outcome = (r: Rec) => `${r.status}${typeof r.body.code === 'string' ? ` ${r.body.code}` : ''}`
const GOLDEN = join(__dirname, 'route.no-decimals.differential.golden.json')

// [goal 145c / A116b R2-1] THE FORM OF THIS ONE COMPARISON CHANGED: IT WAS BYTE FOR BYTE; A FLOAT FIELD NOW MATCHES WHEN IT AGREES TO
// 12 SIGNIFICANT DIGITS, AND deviation / oracleDeviation ALSO WHEN THEY ARE WITHIN 1e-12 OF EACH OTHER (OWNER 2026-12-07).
// EVERYTHING ELSE (STATUS, CODE, EVERY OTHER FIELD, KEY ORDER) IS STILL EXACT.
// REASON: A COMPUTED FLOAT IS ONE LAST BIT OFF BETWEEN NODE VERSIONS (A RUNTIME `10 ** n` IS ON NODE 20 AND 22, EXACT ON 26), SO NO ONE
// GOLDEN CAN MATCH IT BYTE FOR BYTE ON ALL. A DEVIATION IS A SUBTRACTION OF NEARLY EQUAL NUMBERS (SEED 108 IS 1.9e-16 ON ONE NODE AND 0 ON
// ANOTHER), SO 12 SIGNIFICANT DIGITS ALONE CANNOT HOLD FOR IT; EVERY CROSS-VERSION DIFFERENCE MEASURED IS ABOUT 2e-16. The golden is written on Node 22.
const FLOAT_FIELDS = new Set(['deviation', 'oracleDeviation', 'oraclePriceIn', 'oraclePriceOut'])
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
const sameAnswer = (a: Rec, b: Rec): boolean => {
  const x = splitFloats(a)
  const y = splitFloats(b)
  return x.shape === y.shape && x.floats.length === y.floats.length && x.floats.every(([k, v], i) => floatsAgree(k, v, y.floats[i][1]))
}

describe('/api/swap, no server decimals: differential vs origin/main 4bc9967e [goal 145b S-1]', () => {
  let records: Rec[] = []
  beforeAll(async () => {
    for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {})
    nowSpy = vi.spyOn(Date, 'now') as unknown as typeof nowSpy
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      const u = String(url)
      const key = u.slice('https://coins.llama.fi/prices/current/'.length)
      const s = sideOf(key.split(':')[1] ?? '')
      if (!u.startsWith('https://coins.llama.fi/') || !s || s.llama == null) return { ok: true, status: 200, json: async () => ({ coins: {} }) }
      if (s.llama === 'throw') throw new Error('llama unreachable')
      if (s.llama === 'http-500') return { ok: false, status: 500, json: async () => ({}) }
      const confidence = s.llama === 'low-confidence' ? 0.3 : 0.99
      const price = s.llama === 'low-confidence' ? s.truePrice : s.llama
      return { ok: true, status: 200, json: async () => ({ coins: { [key]: { price, symbol: 'T', timestamp: 1, confidence } } }) }
    }))
    records = []
    for (let i = 0; i < CASES; i++) records.push(await runCase(i))
    if (process.env.SWAP_S1_DIFFERENTIAL_WRITE === '1') {
      writeFileSync(GOLDEN, JSON.stringify({ base: 'origin/main 4bc9967e', seed: SEED, cases: CASES, records }) + '\n')
    }
  }, 300_000)
  afterAll(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // [goal 174] CHANGED COMPARISON: MAIN'S 200 BODY ECHOES THE SEEDED `tx.to`; THE GOLDEN HOLDS 1INCH V5 THERE, NOW REPLACED BY THE
  // ROUTER THIS SEED CARRIES (1INCH'S PRIMARY ON ITS CHAIN). NOTHING ELSE IN ANY RECORD IS TOUCHED; EVERY SEED IS STILL COMPARED.
  const withSeededRouter = (m: Rec): Rec => {
    const b = m.body as { tx?: { to?: unknown } }
    if (m.status !== 200 || b.tx?.to !== MAIN_SEEDED_ROUTER) return m
    return { ...m, body: { ...m.body, tx: { ...b.tx, to: generate(m.i).c.router } } }
  }
  const golden = () => {
    const g = JSON.parse(readFileSync(GOLDEN, 'utf8')) as { base: string; cases: number; records: Rec[] }
    return { ...g, records: g.records.map(withSeededRouter) }
  }

  it('no seed refused on main is executable here', () => {
    const g = golden()
    expect(g.cases).toBe(CASES)
    const opened = records.filter((r, i) => g.records[i].status !== 200 && r.status === 200).map((r) => `${r.i}: ${outcome(g.records[r.i])} -> 200`)
    expect(opened).toEqual([])
  })

  it('every seed whose two sides have server decimals answers exactly as main (status and body)', () => {
    const g = golden()
    let both = 0
    const diffs: number[] = []
    for (const r of records) {
      const { c } = generate(r.i)
      if (!sideState(c.src).decimals || !sideState(c.dst).decimals) continue
      both++
      if (!sameAnswer(r, g.records[r.i])) diffs.push(r.i)
    }
    expect(diffs).toEqual([])
    expect(both).toBe(671)
  })

  it('every other differing seed is in a counted class, and the seeds reach every per-side state', () => {
    const g = golden()
    const classes: Record<string, number> = {}
    const same: Record<string, number> = {}
    const states = new Set<string>()
    for (const r of records) {
      const { c } = generate(r.i)
      const s = [sideState(c.src), sideState(c.dst)]
      for (const x of s) states.add(`${x.priced ? 'price' : 'no price'}, ${x.decimals ? 'decimals' : 'no decimals'}`)
      const m = g.records[r.i]
      const why = s.some((x) => x.priced && !x.decimals) ? 'a priced side without decimals'
        : s.some((x) => !x.decimals) ? 'a side without price or decimals' : 'both sides with decimals'
      if (sameAnswer(r, m)) {
        if (why !== 'both sides with decimals') same[`${outcome(r)} (${why})`] = (same[`${outcome(r)} (${why})`] ?? 0) + 1
        continue
      }
      const key = `${outcome(m)} -> ${outcome(r)} (${why})`
      classes[key] = (classes[key] ?? 0) + 1
    }
    expect(states).toEqual(new Set(['price, decimals', 'price, no decimals', 'no price, decimals', 'no price, no decimals']))
    // Measured on this branch against the golden (FEEDBACK round 2, evidence 2). Each class is intended:
    //  - a priced side without decimals: its value is unknown, taken as above $10k → 422 ORACLE_UNAVAILABLE (owner 2026-12-04);
    //  - a side without price or decimals: the pair is unpriceable → 409 without consent, or 422 ORACLE_UNAVAILABLE above $10k
    //    where main refused with 422 PRICE_GUARD ("DefiLlama is unreachable" for the side it could not price).
    expect(classes).toEqual(EXPECTED_CLASSES)
    // Seeds with a side lacking decimals that still answer exactly as main (by answer).
    expect(same).toEqual(EXPECTED_SAME)
  })
})

const EXPECTED_CLASSES: Record<string, number> = {
  // Intended: main valued the side with the request's decimals and let the swap through; here its value is unknown.
  '200 -> 422 ORACLE_UNAVAILABLE (a priced side without decimals)': 142,
  // Both refused: main on the deviation or the high-value rule, here before either can be computed.
  '422 PRICE_GUARD -> 422 ORACLE_UNAVAILABLE (a priced side without decimals)': 108,
  // Intended: main let a small trade through with one side unpriced (fail-open); here the pair is unpriceable, so consent first.
  '200 -> 409 unpriced_ack_required (a side without price or decimals)': 48,
  // Both refused above $10k: main with 422 PRICE_GUARD ("DefiLlama is unreachable"), here 422 ORACLE_UNAVAILABLE (spec 145b §1).
  '422 PRICE_GUARD -> 422 ORACLE_UNAVAILABLE (a side without price or decimals)': 58,
}
const EXPECTED_SAME: Record<string, number> = {
  // The consent path as main: unpricedAck: true on a pair whose side without decimals has no price (main: 200, no deviation either).
  '200 (a side without price or decimals)': 81,
  // Neither side valued: today's no-price rule, as main.
  '409 unpriced_ack_required (a side without price or decimals)': 92,
}
