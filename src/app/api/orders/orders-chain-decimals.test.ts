// @vitest-environment node
/**
 * [goal 201 R1] The decimals a stored order carries are the chain's, never the request's.
 *
 * The REAL route, accept table, checks and decimals reader; the network edge is a stubbed `fetch` that answers
 * `decimals()` per token and refuses everything else, so no RPC or price API is ever asked. The orders are correctly
 * signed (site-order-requests.ts): decimals are not part of the signature, so changing them needs no new one.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeAbiParameters, type Hex } from 'viem'

vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_DCA_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_LIMIT_ENABLED', '')
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS', '')
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', `0x${'a3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM', `0x${'a4'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_BASE_FEE_COLLECTOR', `0x${'c3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_ARBITRUM_FEE_COLLECTOR', `0x${'c4'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_DCA_MIN_CHUNK_USD', '')
  vi.stubEnv('SUPABASE_URL', 'https://db.example.invalid')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-for-tests')
})
const h = vi.hoisted(() => ({ unpriced: '' }))
vi.mock('@supabase/supabase-js', async () => {
  const { memoryDb } = await import('@/test-utils/site-order-requests')
  return { createClient: () => memoryDb() }
})
vi.mock('@/lib/kv-rate-limiter', async (importOriginal) => {
  const allow = async () => ({ allowed: true, remaining: 9, resetAt: 0 })
  return { ...(await importOriginal<typeof import('@/lib/kv-rate-limiter')>()), checkRateLimit: allow, checkRateLimitWithin: allow }
})
vi.mock('@/lib/dca-freeze', () => ({ getDcaFreezeState: async () => ({ frozen: false }) }))
vi.mock('@/lib/order-engine/token-on-chain', () => ({ checkTokenOnChain: async () => ({ onChain: true }) }))
vi.mock('@/lib/order-engine/dca-floor-tier', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/order-engine/dca-floor-tier')>()),
  classifyDcaFloor: async () => 'onchain-feed',
}))
vi.mock('@/lib/defillama', () => ({
  fetchDefiLlamaPrice: async (token: string) => (token.toLowerCase() === h.unpriced ? null : { price: 3000, symbol: 'X', timestamp: 0, confidence: 1 }),
}))

import { POST } from './route'
import { getRpcUrlForChain } from '@/lib/adapters/shared'
import { getCanonicalUsdc } from '@/lib/chains/tokens'
import { getWrappedNative } from '@/lib/chains/registry'
import { NOW_MS, memory, orderRequest, resetMemory, signedOrder, type Body } from '@/test-utils/site-order-requests'
import {
  computeReferenceExpectedOut, decideFloor, decideSingleSourceCap, DCA_ORACLE_FLOOR_BPS, DCA_FAIL_OPEN_MAX_USD,
} from '../../../../contracts/order-engine/executor/order-floor.js'

const DECIMALS_SELECTOR = '0x313ce567'
const uint8 = (n: number) => encodeAbiParameters([{ type: 'uint8' }], [n])
const weth = (chainId: number) => getWrappedNative(chainId).toLowerCase()
const usdc = (chainId: number) => getCanonicalUsdc(chainId)!.address.toLowerCase()
const TOKEN_0 = `0x${'c0'.repeat(20)}`

/** What the chain answers to decimals(), by token: a number, or a way to fail. */
type Answer = number | 'revert' | 'empty' | 'http 500' | 'unreachable' | 'hang'
let chain = new Map<string, Answer>()
let reads: { url: string; token: string }[] = []
/** Tokens whose hung read had its request aborted by the caller. */
let aborted: string[] = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW_MS)
  for (const f of ['warn', 'error', 'log'] as const) vi.spyOn(console, f).mockImplementation(() => {})
  resetMemory()
  reads = []
  h.unpriced = ''
  chain = new Map<string, Answer>([8453, 42161].flatMap((c) => [[weth(c), 18], [usdc(c), 6]] as [string, Answer][]))
  chain.set(TOKEN_0, 0)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { params } = JSON.parse(String(init.body)) as { params: [{ to: string; data: Hex }] }
    if (params[0].data !== DECIMALS_SELECTOR) throw new Error('only decimals() is answered here')
    const token = params[0].to.toLowerCase()
    reads = [...reads, { url: String(url), token }]
    const answer = chain.get(token) ?? 'revert'
    if (answer === 'hang') {
      // never answers; like fetch, rejects only if the caller aborts the request
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = [...aborted, token]
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    }
    if (answer === 'unreachable')throw new TypeError('fetch failed')
    if (answer === 'http 500') return new Response('', { status: 500 })
    if (answer === 'revert') return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } })
    return Response.json({ jsonrpc: '2.0', id: 1, result: answer === 'empty' ? '0x' : uint8(answer) })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
afterAll(() => vi.unstubAllEnvs())

async function post(body: Body) {
  resetMemory()
  reads = []
  const res = await POST(orderRequest(body))
  const row = memory.rows[0]
  return {
    status: res.status, json: (await res.json()) as Record<string, unknown>, stored: memory.rows.length, calls: memory.calls,
    decimals: row ? [row.token_in_decimals, row.token_out_decimals] : null,
  }
}
/** The v3 DCA the site signs (WETH to USDC), with its two unsigned decimals replaced; `undefined` leaves the field out. */
async function order(chainId: number, claims: Body = {}, over: Body = {}): Promise<Body> {
  return { ...(await signedOrder(chainId, 3, 'dca', over)), ...claims }
}

describe.each([8453, 42161])('POST /api/orders on chain %i stores the decimals the chain reports [goal 201 R1]', (chainId) => {
  it.each([
    ['tokenOutDecimals omitted on a 6-decimals token (main stored 18)', { tokenOutDecimals: undefined }],
    ['tokenInDecimals omitted', { tokenInDecimals: undefined }],
    ['both omitted', { tokenInDecimals: undefined, tokenOutDecimals: undefined }],
    ['both null', { tokenInDecimals: null, tokenOutDecimals: null }],
    ['both right', {}],
    ['both right, as text: the numbers are stored', { tokenInDecimals: '18', tokenOutDecimals: '6' }],
  ])('%s', async (_name, claims) => {
    const got = await post(await order(chainId, claims))
    expect({ status: got.status, decimals: got.decimals }).toEqual({ status: 201, decimals: [18, 6] })
  })

  it.each([19, 20, 6, 17, 0, -1, 1e9, 'abc', '', true, { a: 1 }])('tokenInDecimals %j on WETH: refused, nothing stored (main took it)', async (claimed) => {
    const got = await post(await order(chainId, { tokenInDecimals: claimed }))
    expect(got).toMatchObject({ status: 422, stored: 0, calls: [] })
    expect(got.json.error).toBe(`tokenInDecimals mismatch: client claimed ${claimed}, on-chain reports 18`)
  })

  it.each([18, 5, 7, 0])('tokenOutDecimals %j on USDC: refused, naming the leg', async (claimed) => {
    const got = await post(await order(chainId, { tokenOutDecimals: claimed }))
    expect(got).toMatchObject({ status: 422, stored: 0, calls: [] })
    expect(got.json.error).toBe(`tokenOutDecimals mismatch: client claimed ${claimed}, on-chain reports 6`)
  })

  it.each((['tokenIn', 'tokenOut'] as const).flatMap((leg) => (['revert', 'empty', 'http 500', 'unreachable', 37] as const).map((why) => [leg, why] as const)))(
    '%s decimals unreadable (%s): refused, nothing stored, whatever is claimed', async (leg, why) => {
      chain.set(leg === 'tokenIn' ? weth(chainId) : usdc(chainId), why)
      for (const claims of [{}, { tokenInDecimals: undefined, tokenOutDecimals: undefined }]) {
        const got = await post(await order(chainId, claims))
        expect(got).toMatchObject({ status: 422, stored: 0, calls: [] })
        expect(got.json).toEqual({ error: `Order value cannot be verified: could not read ${leg} decimals on-chain. Unpriceable v3 orders are blocked.`, unpriceable: true })
      }
    })

  it("each token is read once per request, on the order's chain, output priced or not", async () => {
    for (const unpriced of ['', usdc(chainId)]) {
      h.unpriced = unpriced
      expect((await post(await order(chainId))).status, unpriced).toBe(201)
      expect(reads.map((r) => r.token).sort()).toEqual([weth(chainId), usdc(chainId)].sort())
      expect(new Set(reads.map((r) => r.url))).toEqual(new Set([getRpcUrlForChain(chainId)]))
    }
  })

  // [goal 204 S-2] Selling 6-decimals USDC for an output no source prices: the INPUT is valued, with the chain's decimals.
  // Read with the request's (omitted, so an assumed 18) the chunk would be worth nothing and refused as dust.
  it('the input USD value uses the chain decimals, not the request\'s', async () => {
    h.unpriced = weth(chainId)
    const sell = { tokenIn: getCanonicalUsdc(chainId)!.address, tokenOut: getWrappedNative(chainId), amountIn: '1000000000', minAmountOut: '1' }
    const got = await post(await order(chainId, { tokenInDecimals: undefined, tokenOutDecimals: undefined }, sell))
    expect({ status: got.status, decimals: got.decimals }).toEqual({ status: 201, decimals: [6, 18] })
  })

  it('an order whose signature does not match causes no read', async () => {
    const got = await post({ ...(await order(chainId)), amountIn: '2000000000000000000' })
    expect(got.status).toBe(400)
    expect(reads).toEqual([])
  })
})

describe('a decimals() read that never answers is a failed read [goal 204 S-1]', () => {
  it.each(['tokenIn', 'tokenOut'] as const)('%s: 422 at 2.5 s, the request aborted, nothing stored', async (leg) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(NOW_MS)
    const body = await order(8453)
    const hung = leg === 'tokenIn' ? weth(8453) : usdc(8453)
    chain.set(hung, 'hang')
    aborted = []
    let got: Awaited<ReturnType<typeof post>> | undefined
    void post(body).then((answer) => { got = answer })
    await vi.waitFor(() => expect(reads).toHaveLength(2))
    await vi.advanceTimersByTimeAsync(2_000)
    expect({ got, aborted }).toEqual({ got: undefined, aborted: [] })
    await vi.advanceTimersByTimeAsync(500)
    await vi.waitFor(() => expect(got).toBeDefined())
    expect(got).toMatchObject({ status: 422, stored: 0, calls: [] })
    expect(got!.json).toEqual({ error: `Order value cannot be verified: could not read ${leg} decimals on-chain. Unpriceable v3 orders are blocked.`, unpriceable: true })
    expect(aborted).toEqual([hung])
  })
})

describe('a decimals claim that is not a number or a numeric text is refused [goal 204 S-4]', () => {
  const NOT_A_NUMBER = 'a value that is not a number'
  // JSON objects whose own toString/valueOf are not functions: converting one throws (the route answered 500)
  const HOSTILE = { toString: 1, valueOf: 1 }
  it.each([
    ['tokenIn', HOSTILE, 18], ['tokenOut', HOSTILE, 6], ['tokenIn', [HOSTILE], 18], ['tokenOut', [HOSTILE], 6],
    ['tokenIn', [18], 18], ['tokenOut', [6], 6],
  ] as const)('%sDecimals %j: 422, nothing stored', async (leg, claimed, onChain) => {
    const got = await post(await order(8453, { [`${leg}Decimals`]: claimed }))
    expect(got).toMatchObject({ status: 422, stored: 0, calls: [] })
    expect(got.json).toEqual({ error: `${leg}Decimals mismatch: client claimed ${NOT_A_NUMBER}, on-chain reports ${onChain}` })
  })

  it.each(['', '  '])('blank text %j on a 0-decimals token: 422, though Number() reads it as 0', async (claimed) => {
    const got = await post(await order(42161, { tokenInDecimals: claimed }, { tokenIn: TOKEN_0, amountIn: '1000000' }))
    expect(got).toMatchObject({ status: 422, stored: 0, calls: [] })
  })
})

/** The Arbitrum catalog holds a 0-decimals token (CAW). main sold it (its decimals were not read) and refused to buy it. */
describe('a token of 0 decimals keeps the answers it had on main [goal 201 R1]', () => {
  const sell = { tokenIn: TOKEN_0, amountIn: '1000000' }
  it('sold: stored with 0', async () => {
    const got = await post(await order(42161, { tokenInDecimals: 0 }, sell))
    expect({ status: got.status, decimals: got.decimals }).toEqual({ status: 201, decimals: [0, 6] })
  })
  it('sold with the field omitted: 0, not 18', async () => {
    expect((await post(await order(42161, { tokenInDecimals: undefined }, sell))).decimals).toEqual([0, 6])
  })
  it('sold for a token no source prices: refused, as on main', async () => {
    h.unpriced = usdc(42161)
    const got = await post(await order(42161, { tokenInDecimals: 0 }, sell))
    expect(got).toMatchObject({ status: 422, stored: 0 })
    expect(got.json.error).toMatch(/could not read tokenIn decimals on-chain, and the output token has no price coverage/)
  })
  it('bought: refused, as on main', async () => {
    const got = await post(await order(42161, { tokenOutDecimals: 0 }, { tokenOut: TOKEN_0 }))
    expect(got).toMatchObject({ status: 422, stored: 0 })
  })
})

/**
 * Audit A133's table, through the route: a buy of 1 WETH at $3000 for USDC, judged by the KEEPER'S OWN functions with the
 * decimals the row holds. `half` = a route paying 50% too little passes; `cap` = the $250 single-source cap lets the buy through.
 */
describe("the keeper's floor and cap read a row no request can bend [goal 201 proof 2]", () => {
  const judge = (srcDecimals: number, dstDecimals: number) => {
    const netAmountIn = 10n ** 18n
    const referenceExpectedOut = computeReferenceExpectedOut({ netAmountIn, srcDecimals, dstDecimals, priceInUsd: 3000, priceOutUsd: 1 })
    const passes = (builtExpectedOut: string) =>
      decideFloor({ builtExpectedOut, referenceExpectedOut, maxSlippageBps: DCA_ORACLE_FLOOR_BPS, hasReference: true }).ok
    const notionalUsd = (Number(netAmountIn) / 10 ** srcDecimals) * 3000
    return { fair: passes('3000000000'), half: passes('1500000000'), cap: decideSingleSourceCap({ notionalUsd, maxUsd: DCA_FAIL_OPEN_MAX_USD }).ok }
  }
  const RIGHT = { fair: true, half: false, cap: false }

  it("control, A133's measurement: 19 lets the bad route pass, 20 passes the cap too (19 is sized at $300), 6 refuses a fair route", () => {
    expect([18, 19, 20, 6].map((d) => judge(d, 6))).toEqual([
      RIGHT, { fair: true, half: true, cap: false }, { fair: true, half: true, cap: true }, { fair: false, half: false, cap: false },
    ])
  })

  it('every claim: refused, or a row the keeper judges rightly', async () => {
    const ins = [undefined, null, 0, 1, 6, 17, 18, 19, 20, 24, 30, '18', '19']
    const outs = [undefined, null, 0, 5, 6, 7, 18, '6']
    let stored = 0
    for (const tokenInDecimals of ins) {
      for (const tokenOutDecimals of outs) {
        const got = await post(await order(8453, { tokenInDecimals, tokenOutDecimals }))
        if (got.decimals === null) {
          expect(got.status).toBe(422)
          continue
        }
        stored += 1
        expect(judge(got.decimals[0] as number, got.decimals[1] as number), `${tokenInDecimals} ${tokenOutDecimals}`).toEqual(RIGHT)
      }
    }
    expect(stored).toBe(4 * 4) // omitted, null, the number, the number as text: for each leg
  })
})
