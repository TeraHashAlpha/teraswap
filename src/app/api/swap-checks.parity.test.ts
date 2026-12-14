/**
 * [SEC-11 / goal 145] /api/v1/swap runs /api/swap's checks and refuses a failed check exactly as /api/swap does.
 *
 * Before this, the keyed route ran neither the selector allow-list nor the oracle price check (A85 SEC-11,
 * v1/swap/route.ts:469-558 at 4a4129ef). Both routes now call runSwapChecks (src/lib/swap-checks.ts).
 *
 * Seeded parity: the same adapter answer and the same oracle answers are served to both routes, /api/swap receiving the NET
 * amount v1 builds the route for. Whenever /api/swap refuses in the check section, v1 refuses with the same status and the
 * same JSON body (and its CORS + key rate-limit headers); whenever /api/swap lets the answer through, so does v1.
 * The recipient checks are the routes' own and differ on purpose, so here they always pass.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
// [goal 144] These cases test what the routes answer, not their per-client limits (route-limits.routes.test.ts does):
// every limit lets the request through, as it does for one client under its limit.
vi.mock('@/lib/route-limits', async (importOriginal) =>
  (await import('@/test-utils/route-limits-off')).routeLimitsOff(await importOriginal<typeof import('@/lib/route-limits')>()))
import { NextRequest } from 'next/server'

interface Scenario {
  data: string
  toAmount: string | undefined
  llama: Record<string, number | null>
  link: Record<string, number | null>
  vsp: 'null' | 'valid' | 'invalid' | 'throw'
}
let S: Scenario
let vspCalls: Array<Record<string, unknown>> = []

vi.mock('@/lib/api-auth', () => ({
  verifyApiKey: async () => ({
    ok: true, keyId: 'k', keyName: 'test', tier: 'free',
    rateLimitHeaders: { 'X-RateLimit-Limit': '10', 'X-RateLimit-Remaining': '9', 'X-RateLimit-Reset': '1700000060' },
  }),
}))
vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimit: async () => ({ allowed: true, remaining: 7, resetAt: 1_800_000_000_000 }),
  SWAP_RATE_LIMIT: { limit: 100, windowMs: 60_000 },
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    usesFeeCollector: () => true,
    validateRouterAddress: () => ({ valid: true }),
    fetchMetaQuote: async () => { throw new Error('not used: the source is pinned') },
    fetchSwapFromSource: async () => ({
      source: '1inch', toAmount: S.toAmount, estimatedGas: 150000, gasUsd: 4, routes: [],
      tx: { to: '0x111111125421cA6dc452d289314280a0f8842A65', data: S.data, value: '0', gas: 180000 },
    }),
  }
})
vi.mock('@/lib/calldata-recipient', () => ({
  validateCallDataRecipient: () => ({ valid: true, extracted: null, implicitRecipient: true }),
  validateCallDataRecipientAsync: async () => ({ valid: true, extracted: null, implicitRecipient: true }),
}))
vi.mock('@/lib/defillama', () => ({
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  fetchDefiLlamaPrice: async (t: string) => {
    const p = S.llama[t.toLowerCase()]
    return p == null ? null : { price: p, confidence: 0.99 }
  },
  validateSwapPrice: async (p: Record<string, unknown>) => {
    vspCalls.push(p)
    if (S.vsp === 'null') return null
    if (S.vsp === 'throw') throw new Error('defillama unreachable')
    if (S.vsp === 'invalid') return { valid: false, blocked: true, deviation: -0.3, oraclePriceIn: 1, oraclePriceOut: 2, reason: `below fair value (${p.decimalsIn}/${p.decimalsOut})` }
    return { valid: true, blocked: false, deviation: -0.01, oraclePriceIn: 1, oraclePriceOut: 2 }
  },
}))
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: async (t: string) => {
    const v = S.link[t.toLowerCase()]
    return v == null ? null : { usd: v, price: 1, decimals: 0 }
  },
  readErc20Decimals: async () => 9, // what the chain answers for OFF_CATALOG (goal 145b: the raw read token-decimals.ts uses)
}))
vi.mock('@/lib/chains/activation', () => ({ getChainStatus: () => 'active' }))

import { POST as swapPOST } from './swap/route'
import { POST as v1POST } from './v1/swap/route'
import { FEE_BPS } from '@/lib/constants'
import { KNOWN_SWAP_SELECTORS } from '@/lib/swap-selectors'

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const WBTC = '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599'
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
const OFF_CATALOG = '0x00000000000000000000000000000000DeaDBeef'
const SENDER = '0x1234567890abcdef1234567890abcdef12345678'
const KNOWN = [...KNOWN_SWAP_SELECTORS]

function v1Request(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/v1/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': 'tsk_test' }, body: JSON.stringify(body),
  })
}
function swapRequest(body: Record<string, unknown>) {
  const text = JSON.stringify(body)
  return new NextRequest('http://localhost/api/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'content-length': String(text.length) }, body: text,
  })
}
const net = (gross: bigint) => gross - (gross * BigInt(FEE_BPS)) / 10_000n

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

beforeEach(() => {
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vspCalls = []
})

describe('/api/v1/swap refuses a failed check exactly as /api/swap [SEC-11]', () => {
  it('seeded: same status and body on every check refusal, both pass when /api/swap passes', async () => {
    const seen = new Set<string>()
    for (let i = 0; i < 300; i++) {
      const r = mulberry32(0x5ec11 + i)
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
      const tokens = [WETH, USDC, WBTC, NATIVE, OFF_CATALOG]
      const tokenIn = pick(tokens)
      let tokenOut = pick(tokens)
      if (tokenOut === tokenIn) tokenOut = tokens[(tokens.indexOf(tokenIn) + 1) % tokens.length]
      const gross = BigInt(pick(['1000000000000000000', '25000000', '500000000000000000000', '100000']))
      const priced = () => pick([null, null, 1, 3000, 60_000] as const)
      S = {
        data: pick([`${pick(KNOWN)}0000`, `${pick(KNOWN)}0000`, `${pick(KNOWN)}0000`, '0xdeadbeef0000']),
        toAmount: pick([undefined, '1', '3000000000', '2000000000000000000', '90000000000']),
        llama: { [tokenIn.toLowerCase()]: priced(), [tokenOut.toLowerCase()]: priced() },
        link: { [tokenIn.toLowerCase()]: pick([null, null, 50, 20_000]), [tokenOut.toLowerCase()]: pick([null, null, 50, 20_000]) },
        vsp: pick(['null', 'valid', 'valid', 'invalid', 'throw'] as const),
      }
      const ack = pick([undefined, undefined, true])
      const common = ack === undefined ? {} : { unpricedAck: ack }

      vspCalls = []
      const a = await swapPOST(swapRequest({ source: '1inch', src: tokenIn, dst: tokenOut, amount: net(gross).toString(), from: SENDER, ...common }))
      const aCalls = vspCalls
      vspCalls = []
      const b = await v1POST(v1Request({ tokenIn, tokenOut, amount: gross.toString(), sender: SENDER, source: '1inch', ...common }))
      const bCalls = vspCalls
      const aBody = await a.json()
      const bBody = await b.json()

      // The price check saw the same inputs on both routes (net amount, chain decimals, value estimate, chain).
      expect(bCalls, `seed ${i}`).toEqual(aCalls)
      if (a.status === 200) {
        if (S.toAmount === undefined) {
          // Past the checks, v1's own FeeCollector wrap needs a quoted output for minimumOutput: its pre-existing 502.
          expect(b.status, `seed ${i}`).toBe(502)
          expect(bBody).toEqual({ error: 'Upstream service error. Please retry.' })
        } else {
          expect(b.status, `seed ${i}: /api/swap passed, v1 ${JSON.stringify(bBody)}`).toBe(200)
        }
        seen.add('200')
      } else {
        expect(b.status, `seed ${i}`).toBe(a.status)
        expect(bBody, `seed ${i}`).toEqual(aBody)
        expect(b.headers.get('access-control-allow-origin')).toBe('*')
        expect(b.headers.get('x-ratelimit-remaining')).toBe('9')
        seen.add(`${a.status} ${aBody.code ?? aBody.error}`)
      }
    }
    // The seeds reached every refusal of the check section.
    for (const o of ['200', '400 Unknown swap function selector', '409 unpriced_ack_required', '422 PRICE_GUARD', '422 ORACLE_UNAVAILABLE']) {
      expect(seen, [...seen].join(' | ')).toContain(o)
    }
  })

  it('an unknown router selector is refused on v1 before the FeeCollector wrap, with /api/swap\'s body', async () => {
    S = { data: '0xdeadbeef0000', toAmount: '3000000000', llama: {}, link: {}, vsp: 'valid' }
    const res = await v1POST(v1Request({ tokenIn: WETH, tokenOut: USDC, amount: '1000000000000000000', sender: SENDER, source: '1inch' }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Unknown swap function selector', selector: '0xdeadbeef' })
    expect(vspCalls).toHaveLength(0)
  })

  it('v1 prices the NET amount with the chain\'s decimals, and accepts unpricedAck as /api/swap does', async () => {
    S = { data: `${KNOWN[0]}0000`, toAmount: '2997000000', llama: { [WETH.toLowerCase()]: 3000, [USDC.toLowerCase()]: 1 }, link: {}, vsp: 'valid' }
    const gross = 1_000_000_000_000_000_000n
    const ok = await v1POST(v1Request({ tokenIn: WETH, tokenOut: USDC, amount: gross.toString(), sender: SENDER, source: '1inch' }))
    expect(ok.status).toBe(200)
    expect(vspCalls[0]).toMatchObject({ amountIn: net(gross).toString(), amountOut: '2997000000', decimalsIn: 18, decimalsOut: 6, chain: 'ethereum' })

    S = { data: `${KNOWN[0]}0000`, toAmount: '5', llama: {}, link: {}, vsp: 'null' }
    const refused = await v1POST(v1Request({ tokenIn: OFF_CATALOG, tokenOut: WBTC, amount: '1000', sender: SENDER, source: '1inch' }))
    expect(refused.status).toBe(409)
    expect((await refused.json()).code).toBe('unpriced_ack_required')
    const acked = await v1POST(v1Request({ tokenIn: OFF_CATALOG, tokenOut: WBTC, amount: '1000', sender: SENDER, source: '1inch', unpricedAck: true }))
    expect(acked.status).toBe(200)
    const notBool = await v1POST(v1Request({ tokenIn: OFF_CATALOG, tokenOut: WBTC, amount: '1000', sender: SENDER, source: '1inch', unpricedAck: 'true' }))
    expect(notBool.status).toBe(409)
  })
})
