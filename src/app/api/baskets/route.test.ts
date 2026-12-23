// @vitest-environment node
/**
 * [goal 188 A to G] POST and GET /api/baskets, the REAL route and the REAL shared order checks, with the network edges
 * mocked (src/test-utils/basket-route-mocks.ts): supabase-js is the in-memory double (src/test-utils/orders-memory-db.ts,
 * which models create_basket_within_ceilings; the SQL itself runs in create-basket-within-ceilings.pg.test.ts). Requests
 * are built and signed as a client must (src/test-utils/basket-request.ts).
 *
 * One case per rule of B, C and D that a basket can reach (each fails when its rule is removed: FEEDBACK lists the mutant
 * runs), the gates of A, the store's outcomes, all or none, and what GET answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', `0x${'a3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_DCA_MIN_CHUNK_USD', '')
  // [goal 200] DCA live on Base, as in production: POST /api/orders accepts only what the site offers
  vi.stubEnv('NEXT_PUBLIC_DCA_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_BASE_FEE_COLLECTOR', `0x${'c3'.repeat(20)}`)
  vi.stubEnv('SUPABASE_URL', 'http://supabase.test')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key')
  vi.stubEnv('BASKET_DCA_ENABLED', 'true')
})

vi.mock('@supabase/supabase-js', () => import('@/test-utils/orders-memory-db'))
vi.mock('@/lib/kv-rate-limiter', async (orig) => (await import('@/test-utils/basket-route-mocks')).rateLimiterMock(await orig<object>()))
vi.mock('@/lib/basket/capability', async () => (await import('@/test-utils/basket-route-mocks')).capabilityMock())
vi.mock('@/lib/basket/legs', async () => (await import('@/test-utils/basket-route-mocks')).legsMock())
vi.mock('@/lib/dca-freeze', async () => (await import('@/test-utils/basket-route-mocks')).freezeMock())
vi.mock('@/lib/order-engine/token-on-chain', async () => (await import('@/test-utils/basket-route-mocks')).tokenOnChainMock())
vi.mock('@/lib/order-engine/dca-floor-tier', async (orig) => (await import('@/test-utils/basket-route-mocks')).floorTierMock(await orig<object>()))
vi.mock('@/lib/order-engine/trust-class', async (orig) => (await import('@/test-utils/basket-route-mocks')).trustClassMock(await orig<object>()))
vi.mock('@/lib/defillama', async () => (await import('@/test-utils/basket-route-mocks')).defillamaMock())
vi.mock('@/lib/chainlink', async () => (await import('@/test-utils/basket-route-mocks')).chainlinkMock())

import { getAddress, keccak256, toHex, zeroHash } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { getWhitelistedRouters } from '@/lib/order-engine/config'
import { GET, POST } from './route'
import { POST as postOrder } from '../orders/route'
import { BASKET_WORDS, LEG_CHECK_WORDS, createBasket } from '@/lib/basket/create'
import { BAND_DEFAULT_BPS, CADENCES_S, MIN_CYCLES } from '@/lib/basket/params'
import { ORDERS_READ_HEADER_ISSUED, ORDERS_READ_HEADER_SIGNATURE, buildOrdersReadTypedData } from '@/lib/order-engine/read-auth'
import { TRUSTED_POOL_FULL_MESSAGE, UNTRUSTED_POOL_FULL_MESSAGE } from '@/lib/order-engine/order-ceilings'
import { db } from '@/test-utils/orders-memory-db'
import { basketRoute as h } from '@/test-utils/basket-route-mocks'
import {
  BASKET_TOKENS, CLIENT_PRICE_OUT_USD, DCA_ROUTER, NOT_IN_REGISTRY, buildBasket, keyOf, signOrder, tokenTag, v3MessageOf, type BasketOptions, type BuiltBasket,
} from '@/test-utils/basket-request'

const NOW_MS = Date.UTC(2026, 11, 19, 12, 0, 0)
const NOW_S = Math.floor(NOW_MS / 1000)
const DAY_S = 86_400
const USDC = BASKET_TOKENS.tokenIn.address
const LEG = BASKET_TOKENS.legs.map((l) => l.address)
const ZERO_FEED = `0x${'0'.repeat(40)}`

function post(body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return POST(new NextRequest('http://localhost/api/baskets', {
    method: 'POST',
    body: text,
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'x-forwarded-for': '203.0.113.7', ...headers },
  }))
}
async function answer(body: unknown, headers: Record<string, string> = {}) {
  const res = await post(body, headers)
  return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> }
}
/** A valid basket whose body `change` edits after signing (an unsigned field, or a signed one the server must refuse). */
async function refused(change: (b: BuiltBasket) => void | Promise<void>, opts: BasketOptions = {}) {
  const b = await buildBasket(NOW_S, opts)
  await change(b)
  const res = await answer(b.body)
  return { status: res.status, body: res.body, written: { baskets: db.baskets.length, orders: db.rows.length } }
}
const orderOf = (b: BuiltBasket, i: number) => (b.body.orders as Record<string, unknown>[])[i]
/** The address with the case of one letter flipped: its checksum no longer holds. */
function badChecksum(address: string): string {
  const cs = getAddress(address)
  const i = [...cs].findIndex((c, k) => k > 1 && /[a-fA-F]/.test(c))
  return cs.slice(0, i) + (cs[i] === cs[i].toUpperCase() ? cs[i].toLowerCase() : cs[i].toUpperCase()) + cs.slice(i + 1)
}
/** Prices by token (lower case); a token not named keeps the default (DefiLlama 2 000, Chainlink $50). */
function prices(llama: Record<string, number | null>, link: Record<string, number | null>) {
  h.llama = (t) => (Object.hasOwn(llama, t) ? llama[t] : 2_000)
  h.linkUsd = (t) => (Object.hasOwn(link, t) ? link[t] : 50)
}

async function readHeaders(key = 1, issuedAt = NOW_S - 60): Promise<Record<string, string>> {
  const account = privateKeyToAccount(keyOf(key))
  const signature = await account.signTypedData(buildOrdersReadTypedData(account.address, issuedAt))
  return { [ORDERS_READ_HEADER_ISSUED]: String(issuedAt), [ORDERS_READ_HEADER_SIGNATURE]: signature }
}
async function read(query: Record<string, string>, headers: Record<string, string> = {}) {
  const url = new URL('http://localhost/api/baskets')
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  const res = await GET(new NextRequest(url, { headers: { 'x-forwarded-for': '203.0.113.7', ...headers } }))
  return { status: res.status, cache: res.headers.get('cache-control'), body: (await res.json()) as Record<string, unknown> }
}
const tickRow = (basketId: unknown, tick: number, decidedAt: string, p: (number | null)[], s: (string | null)[], picks: unknown, idleReason: string | null) => ({
  basket_id: basketId, tick, decided_at: decidedAt,
  leg0_price: p[0], leg0_price_source: s[0], leg1_price: p[1], leg1_price_source: s[1], leg2_price: p[2], leg2_price_source: s[2],
  picks, idle_reason: idleReason,
})
/** n live orders of `wallet` on Base that are not legs (the ceilings count them). */
function seedLive(n: number, wallet: string, { tokenIn = tokenTag(0x0bad), priceFeed = ZERO_FEED } = {}) {
  for (let k = 0; k < n; k++) {
    const at = db.rows.length
    db.rows.push({
      id: `seed-${at}`, wallet, chain_id: 8453, status: 'active', token_in: tokenIn, price_feed: priceFeed,
      order_hash: `0x${(0x5eed0000 + at).toString(16).padStart(64, '0')}`, signature: `0x${(at + 1).toString(16).padStart(130, '0')}`,
    })
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW_MS)
  vi.stubEnv('BASKET_DCA_ENABLED', 'true')
  db.reset()
  h.reset()
})
afterEach(() => {
  vi.useRealTimers()
})

// ── F ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('POST /api/baskets: a valid basket', () => {
  it('201: the basket and its three legs, stored all together, answered in the F shape with no signature or order_data', async () => {
    const b = await buildBasket(NOW_S)
    const res = await answer(b.body)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const basket = res.body.basket as Record<string, unknown>
    expect(Object.keys(res.body)).toEqual(['basket'])
    expect(Object.keys(basket).sort()).toEqual(
      ['bandBps', 'cadenceS', 'capital', 'chainId', 'createdAt', 'cycles', 'firstBuy', 'id', 'legs', 'mode', 'split', 'stableLeg', 'status', 't0', 'thresholdBps', 'tokenIn'].sort(),
    )
    const legs = basket.legs as Record<string, unknown>[]
    expect(legs.map((l) => Object.keys(l).sort())).toEqual(Array(3).fill(['amountIn', 'index', 'n', 'orderHash', 'orderId', 'status', 'symbol', 'tokenOut']))
    expect(legs.map((l) => l.orderHash)).toEqual(b.hashes)
    expect(legs.map((l) => l.n)).toEqual(b.n)
    expect(legs.map((l) => l.amountIn)).toEqual(b.amounts.map(String))
    expect(legs.map((l) => l.symbol)).toEqual(['WETH', 'cbBTC', 'AERO'])
    expect(basket).toMatchObject({ status: 'active', chainId: 8453, capital: '1000000000', firstBuy: 'reference', mode: 'soft', thresholdBps: 2500, stableLeg: null, bandBps: null, split: [[1, 4], [1, 4], [1, 2]] })
    expect(JSON.stringify(res.body)).not.toMatch(/signature|order_data|orderData/i)
    expect(db.baskets).toHaveLength(1)
    expect(db.rows).toHaveLength(3)
    expect(db.rows.every((r) => r.basket_id === basket.id && r.status === 'active')).toBe(true)
    // the stored hash is the server's; the stored symbols and decimals the registry's
    expect(db.rows.map((r) => r.order_hash)).toEqual(b.hashes)
    expect(db.rows.map((r) => [r.token_out_symbol, r.token_out_decimals, r.token_in_symbol, r.token_in_decimals])).toEqual([['WETH', 18, 'USDC', 6], ['cbBTC', 8, 'USDC', 6], ['AERO', 18, 'USDC', 6]])
    expect(h.rateCalls).toEqual([{ key: expect.stringMatching(/^baskets-create:/), limit: 5, windowMs: 60_000 }])
    // below the pool ceiling the class is not needed: one call, no class
    expect(db.basketCreations.map((c) => [c.trust, c.answer])).toEqual([[null, 'basket']])
  })

  it('a mixed-case address with a valid checksum is accepted and stored lower case', async () => {
    const b = await buildBasket(NOW_S)
    b.body.wallet = getAddress(b.owner)
    expect((await answer(b.body)).status).toBe(201)
    expect(db.baskets[0].wallet).toBe(b.owner)
  })
})

// ── A ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('POST /api/baskets: the gates (A)', () => {
  it.each([['unset', undefined], ['empty', ''], ['"false"', 'false'], ['"1"', '1'], ['"TRUE"', 'TRUE']])('A.1 the flag %s: 503, nothing counted or read; the first of the gates', async (_, value) => {
    vi.stubEnv('BASKET_DCA_ENABLED', value)
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res).toMatchObject({ status: 503, body: { error: 'Split DCA is not available' } })
    // before the body cap, the next gate
    expect((await post('x'.repeat(30_001))).status).toBe(503)
    expect(h.rateCalls).toEqual([])
    expect(db.basketCreations).toEqual([])
    expect(db.calls).toEqual([])
  })
  it('A.4 the body cap: 413 above 30 000 bytes, before the limiter', async () => {
    const res = await post('x'.repeat(30_001))
    expect(res.status).toBe(413)
    expect(h.rateCalls).toEqual([])
  })
  it('A.4 the limiter: 429 with its headers, nothing read', async () => {
    h.rate = false
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(429)
    expect(res.body).toEqual({ error: 'Rate limit exceeded. Try again in 60 seconds.' })
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(db.basketCreations).toEqual([])
  })
  it('a body that is not a JSON object: 400', async () => {
    expect((await post('{not json')).status).toBe(400)
    expect((await post('[1,2]')).status).toBe(400)
  })
  it.each([[1], [42161], ['8453'], [null]])('A.2 the chain %s: 400', async (chainId) => {
    const res = await refused((b) => void (b.body.chainId = chainId))
    expect(res).toMatchObject({ status: 400, body: { error: 'Split DCA is available on Base only (chainId=8453)' }, written: { baskets: 0, orders: 0 } })
  })
  it('A.3 the capability not capable: 503 with its own reason word', async () => {
    h.capability = { capable: false, reason: 'stale' }
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res).toMatchObject({ status: 503, body: { error: 'Split DCA is paused. Try again in a few minutes.', reason: 'stale' } })
  })
  it('A.3 the DCA freeze: 403, the operator text not echoed', async () => {
    h.frozen = true
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: BASKET_WORDS.frozen, frozen: true })
  })
  it('A.3 no v3 executor for the chain: 503', async () => {
    const got = await createBasket((await buildBasket(NOW_S)).body, 1, { db: {} as never })
    expect(got).toEqual({ status: 503, body: { error: BASKET_WORDS.notAvailable } })
  })
  it('no database client: 503', async () => {
    const got = await createBasket((await buildBasket(NOW_S)).body, 8453, { db: null })
    expect(got).toEqual({ status: 503, body: { error: BASKET_WORDS.notAvailable } })
  })
  it('the token registry cannot be read: 503', async () => {
    h.tokens = 'null'
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: BASKET_WORDS.tokensUnreadable })
  })
})

// ── B ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('POST /api/baskets: the body (B)', () => {
  const legsOf = (b: BuiltBasket) => b.body.legs as Record<string, unknown>[]
  const cases: [string, (b: BuiltBasket) => void, Record<string, unknown>][] = [
    ['an unknown key', (b) => void (b.body.extra = 1), { error: BASKET_WORDS.unknownField }],
    ['a wallet that is not an address', (b) => void (b.body.wallet = '0x1234'), { error: BASKET_WORDS.invalidAddress, field: 'wallet' }],
    ['a mixed-case wallet with a wrong checksum', (b) => void (b.body.wallet = badChecksum(b.owner)), { error: BASKET_WORDS.invalidAddress, field: 'wallet' }],
    ['a tokenIn that is not an address', (b) => void (b.body.tokenIn = 'usdc'), { error: BASKET_WORDS.invalidAddress, field: 'tokenIn' }],
    ['capital 0', (b) => void (b.body.capital = '0'), { error: BASKET_WORDS.invalidValue, field: 'capital' }],
    ['capital with a leading zero', (b) => void (b.body.capital = '01000000000'), { error: BASKET_WORDS.invalidValue, field: 'capital' }],
    ['capital as a number', (b) => void (b.body.capital = 1_000_000_000), { error: BASKET_WORDS.invalidValue, field: 'capital' }],
    ['capital of 2^256', (b) => void (b.body.capital = (2n ** 256n).toString()), { error: BASKET_WORDS.invalidValue, field: 'capital' }],
    ['a split not offered', (b) => void (b.body.split = [[1, 3], [1, 3], [1, 4]]), { error: BASKET_WORDS.splitNotOffered, field: 'split' }],
    ['a cadence not offered', (b) => void (b.body.cadenceS = 3_600), { error: BASKET_WORDS.cadenceNotOffered, field: 'cadenceS' }],
    ['cycles below the minimum', (b) => void (b.body.cycles = MIN_CYCLES - 1), { error: BASKET_WORDS.cycles, field: 'cycles' }],
    ['cycles not whole', (b) => void (b.body.cycles = MIN_CYCLES + 0.5), { error: BASKET_WORDS.cycles, field: 'cycles' }],
    ['t0 not a number', (b) => void (b.body.t0 = String(NOW_S)), { error: BASKET_WORDS.invalidValue, field: 't0' }],
    ['t0 zero', (b) => void (b.body.t0 = 0), { error: BASKET_WORDS.invalidValue, field: 't0' }],
    ['a firstBuy not offered', (b) => void (b.body.firstBuy = 'later'), { error: BASKET_WORDS.invalidValue, field: 'firstBuy' }],
    ['thresholdBps 0', (b) => void (b.body.thresholdBps = 0), { error: BASKET_WORDS.invalidValue, field: 'thresholdBps' }],
    ['thresholdBps 10 000', (b) => void (b.body.thresholdBps = 10_000), { error: BASKET_WORDS.invalidValue, field: 'thresholdBps' }],
    ['a mode not offered', (b) => void (b.body.mode = 'hard'), { error: BASKET_WORDS.invalidValue, field: 'mode' }],
    ['two legs', (b) => void (b.body.legs = legsOf(b).slice(0, 2)), { error: BASKET_WORDS.invalidValue, field: 'legs' }],
    ['an unknown key in a leg', (b) => void (legsOf(b)[1].weight = 1), { error: BASKET_WORDS.unknownField }],
    ['a leg that is not an address', (b) => void (legsOf(b)[2].tokenOut = 'weth'), { error: BASKET_WORDS.invalidAddress, field: 'legs' }],
    ['two orders', (b) => void (b.body.orders = (b.body.orders as unknown[]).slice(0, 2)), { error: BASKET_WORDS.invalidValue, field: 'orders' }],
    ['an unknown key in an order', (b) => void (orderOf(b, 2).note = 'x'), { error: BASKET_WORDS.unknownField, leg: 2 }],
  ]
  it.each(cases)('%s: 400, nothing written', async (_, change, body) => {
    const res = await refused(change)
    expect(res).toEqual({ status: 400, body, written: { baskets: 0, orders: 0 } })
  })
  it('the defaults: firstBuy reference, rule 9 threshold and mode', async () => {
    const b = await buildBasket(NOW_S)
    delete b.body.firstBuy
    expect((await answer(b.body)).status).toBe(201)
    expect(db.baskets[0]).toMatchObject({ first_buy: 'reference', threshold_bps: 2500, mode: 'soft' })
  })
})

// ── C ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('POST /api/baskets: what the server derives (C)', () => {
  const legsOf = (b: BuiltBasket) => b.body.legs as Record<string, unknown>[]
  it('C.1 a token sold that is not the catalog USDC: 400', async () => {
    const res = await refused((b) => void (b.body.tokenIn = LEG[3]))
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.tokenInNotSold, field: 'tokenIn' } })
  })
  it('C.3 two legs with the same token: 400', async () => {
    const res = await refused((b) => void (legsOf(b)[2].tokenOut = LEG[0]))
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.legsSame, field: 'legs' } })
  })
  it('C.3 a leg that buys the token sold: 400', async () => {
    const res = await refused((b) => void (legsOf(b)[1].tokenOut = USDC))
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.legIsTokenIn, field: 'legs' } })
  })
  it('C.3 a leg the registry does not serve: 403 naming the token', async () => {
    const res = await refused((b) => void (legsOf(b)[2].tokenOut = NOT_IN_REGISTRY))
    expect(res).toEqual({ status: 403, body: { error: BASKET_WORDS.tokenNotAvailable, token: NOT_IN_REGISTRY }, written: { baskets: 0, orders: 0 } })
  })
  it('C.4 two stable legs: 400', async () => {
    const res = await refused(() => {}, { legs: [0, 4, 5] })
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.stables, field: 'legs' } })
  })
  it('C.4 one stable leg: stableLeg must name it; the band defaults to the default', async () => {
    const wrong = await refused((b) => void (b.body.stableLeg = 0), { legs: [0, 1, 4] })
    expect(wrong).toMatchObject({ status: 400, body: { error: BASKET_WORDS.invalidValue, field: 'stableLeg' } })
    const ok = await answer((await buildBasket(NOW_S, { legs: [0, 1, 4], nonceBase: 7100 })).body)
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(ok.body.basket).toMatchObject({ stableLeg: 2, bandBps: BAND_DEFAULT_BPS })
    expect(db.baskets[0]).toMatchObject({ stable_leg: 2, band_bps: BAND_DEFAULT_BPS, band_ack_at: null })
  })
  it.each([[0], [10_000], [1.5]])('C.4 a band of %s: 400', async (band) => {
    const res = await refused((b) => void (b.body.bandBps = band), { legs: [0, 1, 4] })
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.invalidValue, field: 'bandBps' } })
  })
  it('C.4 a band above 10% needs the acknowledgement, stored with the server time; at 10% exactly it does not', async () => {
    const no = await refused((b) => void (b.body.bandBps = 1_001), { legs: [0, 1, 4] })
    expect(no).toEqual({ status: 400, body: { error: BASKET_WORDS.bandAck, requires: 'bandAck' }, written: { baskets: 0, orders: 0 } })
    const notTrue = await refused((b) => void Object.assign(b.body, { bandBps: 1_001, bandAck: false }), { legs: [0, 1, 4], nonceBase: 7200 })
    expect(notTrue).toMatchObject({ status: 400, body: { error: BASKET_WORDS.bandAck } })
    const yes = await answer((await buildBasket(NOW_S, { legs: [0, 1, 4], bandBps: 1_001, bandAck: true, nonceBase: 7300 })).body)
    expect(yes.status, JSON.stringify(yes.body)).toBe(201)
    expect(db.baskets[0]).toMatchObject({ band_bps: 1_001, band_ack_at: new Date(NOW_MS).toISOString() })
    const atBound = await answer((await buildBasket(NOW_S, { key: 2, legs: [0, 1, 4], bandBps: 1_000, nonceBase: 7400 })).body)
    expect(atBound.status).toBe(201)
    expect(db.baskets[1]).toMatchObject({ band_bps: 1_000, band_ack_at: null })
  })
  it('C.4 bandAck that is not a boolean: 400', async () => {
    const res = await refused((b) => void (b.body.bandAck = 'yes'), { legs: [0, 1, 4] })
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.invalidValue, field: 'bandAck' } })
  })
  it.each([['stableLeg'], ['bandBps'], ['bandAck']])('C.4 no stable leg but %s given: 400', async (field) => {
    const res = await refused((b) => void (b.body[field] = field === 'bandAck' ? true : 1))
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.invalidValue, field } })
  })
  it.each([[-301, 400], [-300, 201], [60, 201], [61, 400]])('C.5 t0 at now %s s: %s', async (offset, status) => {
    const res = await answer((await buildBasket(NOW_S, { t0Offset: offset })).body)
    expect(res.status, JSON.stringify(res.body)).toBe(status)
    if (status === 400) expect(res.body).toEqual({ error: BASKET_WORDS.t0, serverNow: NOW_S })
  })
  it('C.6 firstBuy "now" needs firstLeg 0; "reference" refuses a firstLeg', async () => {
    const missing = await refused((b) => void delete b.body.firstLeg, { firstBuy: 'now' })
    expect(missing).toMatchObject({ status: 400, body: { error: BASKET_WORDS.firstLeg, field: 'firstLeg' } })
    const one = await refused((b) => void (b.body.firstLeg = 1), { firstBuy: 'now', nonceBase: 7100 })
    expect(one).toMatchObject({ status: 400, body: { error: BASKET_WORDS.firstLeg, field: 'firstLeg' } })
    const ref = await refused((b) => void (b.body.firstLeg = 0), { nonceBase: 7200 })
    expect(ref).toMatchObject({ status: 400, body: { error: BASKET_WORDS.invalidValue, field: 'firstLeg' } })
    const ok = await answer((await buildBasket(NOW_S, { firstBuy: 'now', nonceBase: 7300 })).body)
    expect(ok.status).toBe(201)
    expect(db.baskets[0].first_buy).toBe('now')
  })
  it('C.2 every leg expiry within the 90-day order limit (weekly: 8 cycles pass, 9 do not)', async () => {
    const weekly = CADENCES_S[2]
    const nine = await refused(() => {}, { cadence: weekly, cycles: 9 })
    expect(nine).toMatchObject({ status: 400, body: { error: BASKET_WORDS.cycles, field: 'cycles' } })
    const eight = await answer((await buildBasket(NOW_S, { cadence: weekly, cycles: 8, nonceBase: 7100 })).body)
    expect(eight.status, JSON.stringify(eight.body)).toBe(201)
  })
  it('C.7 a capital that leaves a leg nothing to buy: 400 (chooseN never refuses: it gives each leg at least one chunk)', async () => {
    const res = await refused((b) => void (b.body.capital = '3'))
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.capital, field: 'capital' } })
  })

  // C.8: each signed field the basket derives, changed in one order
  const leg1: [string, (o: Record<string, unknown>) => void][] = [
    ['orderType', (o) => void (o.orderType = 'limit')],
    ['chainId', (o) => void (o.chainId = 1)],
    ['wallet', (o) => void (o.wallet = tokenTag(0x7777))],
    ['tokenIn', (o) => void (o.tokenIn = LEG[3])],
    ['tokenOut', (o) => void (o.tokenOut = LEG[3])],
    ['amountIn', (o) => void (o.amountIn = String(BigInt(o.amountIn as string) + 1n))],
    ['dcaInterval', (o) => void (o.dcaInterval = (o.dcaInterval as number) + 1)],
    ['dcaTotal', (o) => void (o.dcaTotal = (o.dcaTotal as number) + 1)],
    ['expiry', (o) => void (o.expiry = (o.expiry as number) - 1)],
    ['maxSlippageBps', (o) => void (o.maxSlippageBps = '300')],
    ['nonce', (o) => void (o.nonce = 'seven')],
    ['router', (o) => void (o.router = 'router')],
    ['priceFeed', (o) => void (o.priceFeed = '0x12')],
    ['tokenInSymbol', (o) => void (o.tokenInSymbol = 'USDT')],
    ['tokenOutSymbol', (o) => void (o.tokenOutSymbol = 'WETH')],
    ['tokenInDecimals', (o) => void (o.tokenInDecimals = 18)],
    ['tokenOutDecimals', (o) => void (o.tokenOutDecimals = 6)],
  ]
  it.each(leg1)('C.8 leg 1 %s not what the basket derives: 400 naming it', async (field, change) => {
    const res = await refused((b) => change(orderOf(b, 1)))
    expect(res).toEqual({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 1, field }, written: { baskets: 0, orders: 0 } })
  })
  it('C.8 the registry symbols and decimals, when the client sends them, are accepted', async () => {
    const b = await buildBasket(NOW_S, {
      beforeSign: (o, i) => void Object.assign(o, { tokenInSymbol: 'USDC', tokenInDecimals: 6, tokenOutSymbol: BASKET_TOKENS.legs[i].symbol, tokenOutDecimals: BASKET_TOKENS.legs[i].decimals }),
    })
    expect((await answer(b.body)).status).toBe(201)
  })
  it('C.8 two legs with one nonce: 400', async () => {
    const res = await refused(() => {}, { beforeSign: (o) => void (o.nonce = 9) })
    expect(res).toMatchObject({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 1, field: 'nonce' } })
  })
  it('E: the client orderHash must be the server hash, lower case (an upper-case copy is refused)', async () => {
    const upper = await refused((b) => void (orderOf(b, 2).orderHash = `0x${String(orderOf(b, 2).orderHash).slice(2).toUpperCase()}`))
    expect(upper).toEqual({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 2, field: 'orderHash' }, written: { baskets: 0, orders: 0 } })
    const other = await refused((b) => void (orderOf(b, 0).orderHash = orderOf(b, 1).orderHash), { nonceBase: 7100 })
    expect(other).toMatchObject({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 0, field: 'orderHash' } })
  })
})

// ── C.8, goal 188b S-1 ──────────────────────────────────────────────────────────────────────────────────────────────
describe('POST /api/baskets: every other signed field is the server\'s (goal 188b S-1)', () => {
  const resign = (change: (o: Record<string, unknown>) => void, leg = 1, opts: BasketOptions = {}): BasketOptions =>
    ({ ...opts, beforeSign: (o, i) => void (i === leg && change(o)) })
  const otherRouter = () => {
    const other = Object.values(getWhitelistedRouters(8453)).find((r) => r.address.toLowerCase() !== DCA_ROUTER.toLowerCase())
    if (!other) throw new Error('Base has one router only in config')
    return other.address
  }
  // each field changed in leg 1 BEFORE signing: the owner's own key signs the changed order, the signature holds
  const resigned: [string, string, (o: Record<string, unknown>) => void][] = [
    ['routerDataHash', 'a pinned route hash', (o) => void (o.routerDataHash = keccak256(toHex('a route the keeper never builds')))],
    ['priceFeed', 'a price feed', (o) => void (o.priceFeed = tokenTag(0x0f0f))],
    ['targetPrice', 'a target price', (o) => void (o.targetPrice = '1')],
    ['priceCondition', "the condition 'below'", (o) => void (o.priceCondition = 'below')],
    ['router', "another of the chain's whitelisted routers", (o) => void (o.router = otherRouter())],
    ['maxSlippageBps', 'a slippage other than leg 0\'s', (o) => void (o.maxSlippageBps = 200)],
    ['maxSlippageBps', 'a slippage above the v3 cap (501)', (o) => void (o.maxSlippageBps = 501)],
  ]
  it.each(resigned)('%s (%s), re-signed by the owner: 400 naming it, nothing written', async (field, _, change) => {
    const res = await refused(() => {}, resign(change))
    expect(res).toEqual({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 1, field }, written: { baskets: 0, orders: 0 } })
  })
  const unsigned: [string, string, (o: Record<string, unknown>) => void][] = [
    ['maxSlippageBps', 'not a whole number', (o) => void (o.maxSlippageBps = 2.5)],
    ['targetPrice', 'zero written another way', (o) => void (o.targetPrice = '0x0')],
    ['routerDataHash', 'null', (o) => void (o.routerDataHash = null)],
  ]
  it.each(unsigned)('%s %s (changed after signing): 400 naming it', async (field, _, change) => {
    const res = await refused((b) => change(orderOf(b, 1)))
    expect(res).toEqual({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 1, field }, written: { baskets: 0, orders: 0 } })
  })
  // the same value on the three legs, so the range itself answers (not the "same as leg 0" rule): mutants M9 to M11 of
  // the round 2 table (cap + 1, 0 allowed, fractions allowed) survived the one-leg tests above
  it.each([
    ['0, re-signed on the three legs', (b: BuiltBasket) => void b, { beforeSign: (o: Record<string, unknown>) => void (o.maxSlippageBps = 0) }],
    ['501 (the v3 cap + 1), re-signed on the three legs', (b: BuiltBasket) => void b, { beforeSign: (o: Record<string, unknown>) => void (o.maxSlippageBps = 501) }],
    ['2.5 on the three legs (changed after signing)', (b: BuiltBasket) => void [0, 1, 2].forEach((i) => (orderOf(b, i).maxSlippageBps = 2.5)), {}],
  ] as [string, (b: BuiltBasket) => void, BasketOptions][])('maxSlippageBps %s: 400 naming it at leg 0, nothing written', async (_, change, opts) => {
    const res = await refused(change, opts)
    expect(res).toEqual({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 0, field: 'maxSlippageBps' }, written: { baskets: 0, orders: 0 } })
  })
  it('routerData beside the zero hash: 400 naming it; the same orderData without it is accepted (the control)', async () => {
    const withRoute = await refused((b) => {
      const o = orderOf(b, 1)
      o.orderData = { ...v3MessageOf(o), routerData: '0x1234' }
    })
    expect(withRoute).toEqual({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 1, field: 'routerData' }, written: { baskets: 0, orders: 0 } })
    const b = await buildBasket(NOW_S, { nonceBase: 7100 })
    orderOf(b, 1).orderData = v3MessageOf(orderOf(b, 1))
    expect((await answer(b.body)).status).toBe(201)
  })
  it("the user's slippage, the same on the three legs, is accepted at both ends of the range (1 and 500), with the zero hash sent", async () => {
    for (const [k, bps] of [[1, 1], [2, 500]] as const) {
      const b = await buildBasket(NOW_S, { key: k, nonceBase: 7100 + k * 10, beforeSign: (o) => void Object.assign(o, { maxSlippageBps: bps, routerDataHash: zeroHash }) })
      const res = await answer(b.body)
      expect(res.status, JSON.stringify(res.body)).toBe(201)
    }
    expect(db.rows.map((r) => (r.order_data as Record<string, unknown>).maxSlippageBps)).toEqual([1, 1, 1, 500, 500, 500])
  })
  it('every stored leg carries the pinned values (the router the DCA forms sign, lower case)', async () => {
    expect((await answer((await buildBasket(NOW_S)).body)).status).toBe(201)
    const router = DCA_ROUTER.toLowerCase()
    expect(db.rows.map((r) => [r.router, r.price_feed, r.target_price, r.price_condition])).toEqual(Array(3).fill([router, ZERO_FEED, '0', 'above']))
    for (const r of db.rows) {
      expect(r.order_data).toMatchObject({ router, priceFeed: ZERO_FEED, targetPrice: '0', condition: 0, routerDataHash: zeroHash, maxSlippageBps: 300 })
      expect(r.order_data).not.toHaveProperty('routerData')
    }
  })

  // [goal 188b S-3] orders.nonce is a PostgreSQL INTEGER: a larger nonce passed every check and failed the insert (500)
  it.each([
    ['2^31 as a number', 2 ** 31],
    ['2^31 as text', String(2 ** 31)],
    ['2^53 - 1 as a number', Number.MAX_SAFE_INTEGER],
    ['a uint256 as text', String(2n ** 256n - 1n)],
  ] as [string, number | string][])('nonce %s, re-signed by the owner: 400 naming it, never a 500, nothing written', async (_, nonce) => {
    const res = await refused(() => {}, resign((o) => void (o.nonce = nonce)))
    expect(res).toEqual({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 1, field: 'nonce' }, written: { baskets: 0, orders: 0 } })
  })
  it('nonce 2^31 - 1 (the column\'s top value) and 0 are accepted (the controls)', async () => {
    for (const [k, nonce] of [[1, 2 ** 31 - 1], [2, 0]] as const) {
      const b = await buildBasket(NOW_S, { key: k, nonceBase: 9_000 + k * 10, beforeSign: (o, i) => void (i === 1 && (o.nonce = nonce)) })
      const res = await answer(b.body)
      expect(res.status, JSON.stringify(res.body)).toBe(201)
    }
    expect(db.rows.map((r) => r.nonce)).toContain(2 ** 31 - 1)
  })

  // minAmountOut (owner answer 2026-12-20): worth no more than the USDC the leg spends, valued as the dust check values it
  describe('minAmountOut: capped at what the leg spends', () => {
    const cbBtc = BASKET_TOKENS.legs[1]
    /** Leg 1's floor worth exactly its spend at the DefiLlama price `usd` (the default basket: leg 1 spends 250 USDC). */
    async function floorAtSpend(usd = CLIENT_PRICE_OUT_USD) {
      const { amounts } = await buildBasket(NOW_S)
      db.reset()
      return (amounts[1] * 10n ** BigInt(cbBtc.decimals)) / (10n ** BigInt(BASKET_TOKENS.tokenIn.decimals) * BigInt(usd))
    }
    it('one unit above the spend (only DefiLlama prices it), re-signed: 400 naming it; exactly the spend: accepted', async () => {
      prices({}, { [cbBtc.address]: null })
      const atSpend = await floorAtSpend()
      const over = await refused(() => {}, resign((o) => void (o.minAmountOut = String(atSpend + 1n))))
      expect(over).toEqual({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 1, field: 'minAmountOut' }, written: { baskets: 0, orders: 0 } })
      const at = await answer((await buildBasket(NOW_S, resign((o) => void (o.minAmountOut = String(atSpend)), 1, { nonceBase: 7100 }))).body)
      expect(at.status, JSON.stringify(at.body)).toBe(201)
    })
    it('the lower of the two estimates decides: DefiLlama above and Chainlink below is accepted; both above is refused', async () => {
      const twice = 2n * (await floorAtSpend())
      prices({}, { [cbBtc.address]: 100 })
      const lower = await answer((await buildBasket(NOW_S, resign((o) => void (o.minAmountOut = String(twice))))).body)
      expect(lower.status, JSON.stringify(lower.body)).toBe(201)
      prices({}, { [cbBtc.address]: 300 })
      const both = await refused(() => {}, resign((o) => void (o.minAmountOut = String(twice)), 1, { nonceBase: 7100 }))
      expect(both).toMatchObject({ status: 400, body: { error: BASKET_WORDS.mismatch, leg: 1, field: 'minAmountOut' } })
    })
    it('a leg no source prices keeps the single-DCA rule (a non-zero floor): a floor far above the spend is accepted', async () => {
      const huge = 1_000n * (await floorAtSpend())
      prices({ [cbBtc.address]: null, [USDC]: 1 }, { [cbBtc.address]: null })
      const res = await answer((await buildBasket(NOW_S, resign((o) => void (o.minAmountOut = String(huge))))).body)
      expect(res.status, JSON.stringify(res.body)).toBe(201)
    })
  })
})

// ── D ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('POST /api/baskets: each leg passes the checks of an ordinary v3 DCA order (D)', () => {
  const tokenOut1 = LEG[1]
  const words = (rule: keyof typeof LEG_CHECK_WORDS, leg = 1, extra: Record<string, unknown> = {}) => ({ error: LEG_CHECK_WORDS[rule], leg, ...extra })
  const ack = (b: BuiltBasket, at: number) => {
    for (const o of b.body.orders as Record<string, unknown>[]) o.floorAck = { tier: 'offchain-price', acknowledgedAt: new Date(at).toISOString() }
  }
  const cases: [string, number, Record<string, unknown>, (b: BuiltBasket) => void | Promise<void>, BasketOptions?][] = [
    ['signature_missing', 400, words('signature_missing'), (b) => void delete orderOf(b, 1).signature],
    ['signature_format', 400, words('signature_format'), (b) => void (orderOf(b, 1).signature = '0x1234')],
    ['signature_mismatch', 400, words('signature_mismatch'), (b) => signOrder(orderOf(b, 1), keyOf(9))],
    ['signature_failed', 400, words('signature_failed'), (b) => void (orderOf(b, 1).signature = `0x${'00'.repeat(64)}1b`)],
    ['order_data_mismatch', 400, words('order_data_mismatch'), (b) => void (orderOf(b, 1).orderData = { owner: tokenTag(0x7777) })],
    ['floor_ack_required', 409, words('floor_ack_required', 0, { requiredTier: 'offchain-price' }), () => void (h.tier = 'offchain-price')],
    ['floor_ack_time', 400, words('floor_ack_time', 0, { requiredTier: 'offchain-price' }), (b) => {
      h.tier = 'offchain-price'
      ack(b, NOW_MS - 2 * DAY_S * 1000)
    }],
    ['token_not_on_chain', 400, words('token_not_on_chain', 0, { field: 'tokenIn' }), () => void (h.onChain = false)],
    ['token_check_unavailable', 503, words('token_check_unavailable', 0, { field: 'tokenIn' }), () => void (h.onChain = null)],
    ['decimals_unreadable', 422, words('decimals_unreadable'), () => void (h.decimals = { [tokenOut1]: null })],
    ['decimals_mismatch', 422, words('decimals_mismatch'), () => void (h.decimals = { [tokenOut1]: 18 })],
    ['dust_min_out', 400, words('dust_min_out'), () => prices({}, { [tokenOut1]: 0.5 })],
    ['min_out_zero', 400, words('min_out_zero'), () => prices({ [tokenOut1]: null, [USDC]: 1 }, { [tokenOut1]: null }), { beforeSign: (o, i) => void (i === 1 && (o.minAmountOut = '0')) }],
    ['dust_input', 400, words('dust_input'), () => prices({ [tokenOut1]: null, [USDC]: 0.000001 }, { [tokenOut1]: null, [USDC]: 0.01 })],
    ['unpriceable_input_decimals', 422, words('unpriceable_input_decimals'), () => {
      prices({ [tokenOut1]: null, [USDC]: 1 }, { [tokenOut1]: null })
      h.decimals = { [USDC]: null }
    }],
    ['unpriceable_both', 422, words('unpriceable_both'), () => prices({ [tokenOut1]: null, [USDC]: null }, { [tokenOut1]: null, [USDC]: null })],
  ]
  it.each(cases)('%s: the shared check refuses the leg, with its status and fixed words', async (_, status, body, change, opts) => {
    const b = await buildBasket(NOW_S, opts ?? {})
    await change(b)
    const res = await answer(b.body)
    expect(res.status, JSON.stringify(res.body)).toBe(status)
    expect(res.body).toEqual(body)
    expect(db.baskets).toHaveLength(0)
    expect(db.rows).toHaveLength(0)
  })
  // [GOAL 188b S-1] EXPECTATION CHANGED: THESE TWO CASES WERE ROWS OF THE TABLE ABOVE ('price_condition': priceCondition
  // 'sideways'; 'slippage': maxSlippageBps 0, signed) AND EXPECTED THE SHARED CHECK'S WORDS (LEG_CHECK_WORDS.price_condition,
  // LEG_CHECK_WORDS.slippage). C.8 NOW PINS BOTH FIELDS BEFORE THE SHARED CHECKS RUN (condition 'above'; a whole number of
  // bps within 1 to 500, the same on the three legs), SO THE SAME LEGS ARE REFUSED THERE: 400, THE MISMATCH WORDS AND THE
  // FIELD'S NAME. Same status, nothing written, as before.
  it.each([
    ['price_condition', 'priceCondition', (b: BuiltBasket) => void (orderOf(b, 1).priceCondition = 'sideways'), {}],
    ['slippage', 'maxSlippageBps', () => {}, { beforeSign: (o: Record<string, unknown>, i: number) => void (i === 1 && (o.maxSlippageBps = 0)) }],
  ] as [string, string, (b: BuiltBasket) => void, BasketOptions][])('%s: refused by C.8 before the shared check, naming %s', async (_, field, change, opts) => {
    const b = await buildBasket(NOW_S, opts)
    change(b)
    const res = await answer(b.body)
    expect(res.status, JSON.stringify(res.body)).toBe(400)
    expect(res.body).toEqual({ error: BASKET_WORDS.mismatch, leg: 1, field })
    expect(db.baskets).toHaveLength(0)
    expect(db.rows).toHaveLength(0)
  })
  it('a floor acknowledgement from the last 24 hours that covers the tier passes', async () => {
    h.tier = 'offchain-price'
    const b = await buildBasket(NOW_S)
    ack(b, NOW_MS - 60_000)
    expect((await answer(b.body)).status).toBe(201)
  })
  it('the 20-per-hour active orders limit, the three legs counted together: 429', async () => {
    db.activeLimitAllowed = false
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(429)
    expect(res.body).toEqual({ error: BASKET_WORDS.activeOrders })
    expect(db.basketCreations).toEqual([])
  })
  it('the signature lookup cannot be made: 503', async () => {
    db.lookupError = { message: 'timeout' }
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: BASKET_WORDS.lookupUnavailable })
  })
  it('a leg whose signature an order already holds: 409, nothing written', async () => {
    const b = await buildBasket(NOW_S)
    seedLive(1, b.owner)
    db.rows[0].signature = orderOf(b, 1).signature
    const res = await answer(b.body)
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: BASKET_WORDS.exists })
    expect(db.baskets).toHaveLength(0)
    expect(db.rows).toHaveLength(1)
  })
})

// ── E ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('POST /api/baskets: the one write (E)', () => {
  it('the wallet ceiling counts the three legs together: 34 live do not pass, 33 do', async () => {
    const b = await buildBasket(NOW_S)
    seedLive(34, b.owner)
    const full = await answer(b.body)
    expect(full.status).toBe(409)
    expect(full.body).toEqual({ error: BASKET_WORDS.walletFull, code: 'wallet_order_limit' })
    db.rows.pop()
    expect((await answer(b.body)).status).toBe(201)
  })
  it('the untrusted pool: the class of each leg is asked once the chain is near 400 live, then refused', async () => {
    h.trust = 'untrusted'
    seedLive(398, tokenTag(0x0a0a))
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: UNTRUSTED_POOL_FULL_MESSAGE, code: 'untrusted_pool_full' })
    expect(db.basketCreations.map((c) => [c.trust, c.answer])).toEqual([[null, 'class_needed'], [['untrusted', 'untrusted', 'untrusted'], 'untrusted']])
  })
  it('the trusted pool: 1 998 live trusted orders leave no room for three more', async () => {
    const trustedToken = tokenTag(0x0c0c)
    h.countRegistry = new Map([[trustedToken, tokenTag(0x0f0f)]]) // a real feed: a zero one is never a registry entry (trust-class feedFor)
    seedLive(1_998, tokenTag(0x0a0a), { tokenIn: trustedToken })
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: TRUSTED_POOL_FULL_MESSAGE, code: 'trusted_pool_full' })
    expect(db.basketCreations.at(-1)).toMatchObject({ trust: ['trusted', 'trusted', 'trusted'], answer: 'trusted' })
  })
  it('a leg hash a basket already holds (in any case, no order row with it): 409 from the function, nothing written', async () => {
    const b = await buildBasket(NOW_S)
    db.baskets.push({ id: 'older', leg0_order_hash: `0x${b.hashes[2].slice(2).toUpperCase()}`, leg1_order_hash: 'x', leg2_order_hash: 'y' })
    const res = await answer(b.body)
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: BASKET_WORDS.exists })
    expect(db.basketCreations.at(-1)?.answer).toBe('exists')
    expect(db.rows).toHaveLength(0)
  })
  it.each([
    ['a unique violation (23505)', { code: '23505', message: 'duplicate key value violates unique constraint "orders_order_hash_key"' }, 409, BASKET_WORDS.exists],
    ['a constraint (23514)', { code: '23514', message: 'new row for relation "baskets" violates check constraint' }, 500, BASKET_WORDS.saveFailed],
    ['the function missing (PGRST202)', { code: 'PGRST202', message: 'Could not find the function public.create_basket_within_ceilings' }, 503, BASKET_WORDS.unavailable],
    ['a statement timeout (57014)', { code: '57014', message: 'canceling statement due to statement timeout' }, 503, BASKET_WORDS.unavailable],
    ['a malformed argument (22023)', { code: '22023', message: 'create_basket_within_ceilings: p_orders must be an array' }, 503, BASKET_WORDS.unavailable],
  ])('%s: fixed words, no database text', async (_, error, status, words) => {
    db.basketCreationError = error
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(status)
    expect(res.body).toEqual({ error: words })
  })
  it.each([['basket'], [0], [1], [2]] as const)('all or none: the insert of %s fails, nothing remains (500)', async (at) => {
    db.basketFailAt = at
    const res = await answer((await buildBasket(NOW_S)).body)
    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: BASKET_WORDS.saveFailed })
    expect(db.baskets).toHaveLength(0)
    expect(db.rows).toHaveLength(0)
  })
  it('a leg is never also an ordinary order: POST /api/orders with a stored leg is refused 409', async () => {
    const b = await buildBasket(NOW_S)
    expect((await answer(b.body)).status).toBe(201)
    const text = JSON.stringify(orderOf(b, 0))
    const res = await postOrder(new NextRequest('http://localhost/api/orders', {
      method: 'POST', body: text, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'x-forwarded-for': '203.0.113.7' },
    }))
    expect(res.status).toBe(409)
    expect(db.rows).toHaveLength(3)
  })
})

// ── G ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('GET /api/baskets', () => {
  const basketsOf = (res: { body: Record<string, unknown> }) => res.body.baskets as Record<string, unknown>[]
  async function created(opts: BasketOptions = {}) {
    const b = await buildBasket(NOW_S, opts)
    const res = await answer(b.body)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return { b, id: (res.body.basket as Record<string, unknown>).id }
  }

  it('200: the F shape plus per-leg state, progress on the keeper timeline and the journal; no signature or order_data', async () => {
    const { b, id } = await created()
    // a fill on leg 0; an unfunded miss on leg 1 later than its last fill; leg 2 cancelled
    const legOf = (i: number) => db.rows.find((r) => r.order_hash === b.hashes[i])!
    Object.assign(legOf(0), { dca_executed: 2, dca_last_exec: '2026-12-21T12:05:00.000Z' })
    Object.assign(legOf(1), { dca_executed: 1, dca_last_exec: '2026-12-20T12:05:00.000Z', last_infra_miss_reason: 'unfunded:allowance', last_infra_miss_at: '2026-12-21T12:04:00.000Z' })
    Object.assign(legOf(2), { status: 'cancelled' })
    db.ticks.splice(0, 0,
      tickRow(id, -1, '2026-12-19T12:00:00Z', [3000, 90000, null], ['chainlink', 'chainlink', null], null, null),
      tickRow(id, 1, '2026-12-21T12:00:00Z', [2990, 91000, 1.1], ['quorum', 'chainlink', 'quorum'], [{ leg: 0, kind: 'chunk', slot: 1 }], null),
      tickRow(id, 0, '2026-12-20T12:00:00Z', [3010, 90500, 1.2], ['quorum', 'chainlink', 'quorum'], [], 'cooldown'),
    )
    vi.setSystemTime((NOW_S + 2 * DAY_S + 3_600) * 1000) // inside tick 1 (reference mode: tick k starts at t0 + (k + 1) days)
    const res = await read({ wallet: b.owner, chainId: '8453' }, await readHeaders(1, NOW_S + 2 * DAY_S))
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.cache).toBe('private, no-store')
    expect(JSON.stringify(res.body)).not.toMatch(/signature|order_data|orderData/i)
    const [got] = basketsOf(res)
    const gotLegs = got.legs as Record<string, unknown>[]
    expect(gotLegs.map((l) => [l.executed, l.lastFillAt, l.stopped, l.unfunded])).toEqual([
      [2, '2026-12-21T12:05:00.000Z', false, null],
      [1, '2026-12-20T12:05:00.000Z', false, 'allowance'],
      [0, null, true, null],
    ])
    // cycles 8 + 3 grace ticks: ticks 0 … 10, the end at t0 + 12 days
    expect(got.progress).toEqual({ ticksDecided: 2, chunksBought: 3, chunksTotal: b.n[0] + b.n[1] + b.n[2], nextTickAt: NOW_S + 3 * DAY_S, endsAt: NOW_S + 12 * DAY_S })
    const journal = got.journal as Record<string, unknown>[]
    expect(journal.map((j) => j.tick)).toEqual([-1, 0, 1])
    expect(journal[2]).toEqual({ tick: 1, decidedAt: '2026-12-21T12:00:00Z', prices: [2990, 91000, 1.1], priceSources: ['quorum', 'chainlink', 'quorum'], picks: [{ leg: 0, kind: 'chunk', slot: 1 }], idleReason: null })
    expect(h.rateCalls.at(-1)).toEqual({ key: expect.stringMatching(/^baskets-read:/), limit: 60, windowMs: 60_000 })
    // every read names its columns; none names a signature or order_data
    expect(db.reads.map((r) => r.table)).toEqual(['baskets', 'orders', 'basket_ticks'])
    for (const r of db.reads) expect(r.columns).not.toMatch(/\*|signature|order_data/)
  })

  it('an unfunded mark ends with the next recorded fill', async () => {
    const { b } = await created()
    Object.assign(db.rows.find((r) => r.order_hash === b.hashes[0])!, { last_infra_miss_reason: 'unfunded:balance', last_infra_miss_at: '2026-12-20T12:00:00.000Z', dca_last_exec: '2026-12-20T12:00:00.000Z' })
    const res = await read({ wallet: b.owner, chainId: '8453' }, await readHeaders())
    expect((basketsOf(res)[0].legs as Record<string, unknown>[])[0].unfunded).toBeNull()
  })

  it('progress: the first tick before it starts; no next tick once the basket is not active; null for a row the timeline refuses', async () => {
    const { b, id } = await created({ firstBuy: 'now' })
    const next = async (issuedAt = NOW_S - 60) => basketsOf(await read({ wallet: b.owner, chainId: '8453' }, await readHeaders(1, issuedAt)))[0].progress as Record<string, unknown> | null
    expect((await next())?.nextTickAt).toBe(NOW_S + DAY_S)
    vi.setSystemTime(NOW_MS - 10_000)
    expect((await next(NOW_S - 600))?.nextTickAt).toBe(NOW_S)
    vi.setSystemTime(NOW_MS)
    const row = db.baskets.find((x) => x.id === id)!
    row.status = 'completed'
    expect((await next())?.nextTickAt).toBeNull()
    row.cadence_s = DAY_S + 1
    expect(await next()).toBeNull()
  })

  it('only the wallet\'s own baskets and legs; 20 newest first; the last 200 journal rows of each, one read per basket', async () => {
    const { b, id } = await created()
    await created({ key: 2, nonceBase: 8000 })
    const template = db.baskets.find((x) => x.id === id)!
    for (let k = 0; k < 21; k++) db.baskets.push({ ...template, id: `clone-${k + 1}`, created_at: `2026-11-${String(k + 1).padStart(2, '0')}T00:00:00.000Z` })
    for (let t = -1; t < 204; t++) db.ticks.push(tickRow(id, t, '2026-12-19T12:00:00Z', [1, 1, 1], ['q', 'q', 'q'], [], null))
    const res = await read({ wallet: b.owner, chainId: '8453' }, await readHeaders())
    const baskets = basketsOf(res)
    expect(baskets).toHaveLength(20)
    expect(baskets.map((x) => x.id)).toEqual([id, ...Array.from({ length: 19 }, (_, k) => `clone-${21 - k}`)])
    const legIds = baskets.flatMap((x) => (x.legs as Record<string, unknown>[]).map((l) => l.orderId)).filter((x) => x !== null)
    expect(legIds.length).toBeGreaterThan(0)
    expect(legIds.every((x) => db.rows.find((r) => r.id === x)?.wallet === b.owner)).toBe(true)
    const journal = baskets[0].journal as Record<string, unknown>[]
    expect(journal).toHaveLength(200)
    expect([journal[0].tick, journal[199].tick]).toEqual([4, 203])
    const tickReads = db.reads.filter((r) => r.table === 'basket_ticks')
    expect(tickReads).toHaveLength(20)
    expect(tickReads.every((r) => r.limit === 200 && r.order === 'tick desc' && r.eq.length === 1 && r.eq[0][0] === 'basket_id')).toBe(true)
    expect(db.reads.find((r) => r.table === 'baskets')).toMatchObject({ eq: [['wallet', b.owner], ['chain_id', 8453]], order: 'created_at desc', limit: 20 })
    expect(db.reads.find((r) => r.table === 'orders')).toMatchObject({ eq: [['wallet', b.owner]] })
  })

  it('no basket: 200 with an empty list, one read', async () => {
    const res = await read({ wallet: privateKeyToAccount(keyOf(1)).address, chainId: '8453' }, await readHeaders())
    expect(res).toEqual({ status: 200, body: { baskets: [] }, cache: 'private, no-store' })
    expect(db.reads.map((r) => r.table)).toEqual(['baskets'])
  })

  // [goal 193b] EXPECTATION CHANGED: GET WITH THE FLAG OFF ANSWERED 503; THE FLAG NOW GATES CREATION ONLY, SO THE OWNER READS THEIR BASKETS.
  describe.each([['unset', undefined], ['empty', ''], ['"false"', 'false'], ['"1"', '1'], ['"TRUE"', 'TRUE']])('the flag %s does not gate the read', (_, value) => {
    it("no proof, another wallet's or an old one: 401, nothing read; the owner's proof: their basket, never another wallet's", async () => {
      const mine = await created()
      const theirs = await created({ key: 2, nonceBase: 8000 })
      vi.stubEnv('BASKET_DCA_ENABLED', value)
      const mineQuery = { wallet: mine.b.owner, chainId: '8453' }
      for (const headers of [{}, await readHeaders(2), await readHeaders(1, NOW_S - 25 * 3_600)]) {
        expect(await read(mineQuery, headers)).toMatchObject({ status: 401, body: { code: 'READ_AUTH_REQUIRED' }, cache: 'private, no-store' })
      }
      expect(db.reads).toEqual([])
      const res = await read(mineQuery, await readHeaders())
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(basketsOf(res).map((x) => x.id)).toEqual([mine.id])
      expect(JSON.stringify(res.body)).not.toContain(String(theirs.id))
      expect(basketsOf(await read({ wallet: theirs.b.owner, chainId: '8453' }, await readHeaders(2))).map((x) => x.id)).toEqual([theirs.id])
    })

    it('every answer is the one the flag on gives: the basket, the empty list, and each refusal', async () => {
      const { b } = await created()
      const nobody = privateKeyToAccount(keyOf(3)).address
      const answers = async () => {
        h.rateCalls.length = 0
        const own = { wallet: b.owner, chainId: '8453' }
        const got = [
          await read(own, await readHeaders()), await read({ wallet: nobody, chainId: '8453' }, await readHeaders(3)), await read(own),
          await read({ ...own, chainId: '1' }, await readHeaders()), await read({ ...own, wallet: '0x12' }, await readHeaders()),
        ]
        h.rate = false
        got.push(await read(own, await readHeaders()))
        h.rate = true
        db.readError.baskets = { message: 'connection reset' }
        got.push(await read(own, await readHeaders()))
        db.readError = {}
        return { got, counted: h.rateCalls.map((c) => c.limit) }
      }
      const on = await answers()
      expect(on.got.map((r) => r.status)).toEqual([200, 200, 401, 400, 400, 429, 503])
      expect(on.got[1].body).toEqual({ baskets: [] })
      vi.stubEnv('BASKET_DCA_ENABLED', value)
      expect(await answers()).toEqual(on)
    })
  })
  it.each([[undefined], ['1'], ['8453.0'], [' 8453']])('A.2 the chain %s: 400', async (chainId) => {
    const res = await read({ wallet: tokenTag(0x1234), ...(chainId === undefined ? {} : { chainId }) })
    expect(res).toEqual({ status: 400, body: { error: 'Split DCA is available on Base only (chainId=8453)' }, cache: 'private, no-store' })
  })
  it('A.4 the limiter: 429', async () => {
    h.rate = false
    const res = await read({ wallet: tokenTag(0x1234), chainId: '8453' })
    expect(res).toEqual({ status: 429, body: { error: 'Rate limit exceeded. Try again in 60 seconds.' }, cache: 'private, no-store' })
    expect(db.reads).toEqual([])
  })
  it.each([[undefined], ['0x12'], ['wallet']])('the wallet %s: 400', async (wallet) => {
    const res = await read({ chainId: '8453', ...(wallet === undefined ? {} : { wallet }) })
    expect(res).toEqual({ status: 400, body: { error: BASKET_WORDS.invalidAddress, field: 'wallet' }, cache: 'private, no-store' })
  })
  it('G: no read without the wallet\'s read signature, whatever the status of its baskets', async () => {
    const { b, id } = await created()
    db.baskets.find((x) => x.id === id)!.status = 'cancelled'
    for (const r of db.rows) r.status = 'cancelled'
    const none = await read({ wallet: b.owner, chainId: '8453' })
    expect(none).toMatchObject({ status: 401, body: { code: 'READ_AUTH_REQUIRED' }, cache: 'private, no-store' })
    expect(String(none.body.error)).toMatch(/^Reading baskets requires a wallet signature: /)
    expect((await read({ wallet: b.owner, chainId: '8453' }, await readHeaders(2))).status).toBe(401)
    expect((await read({ wallet: b.owner, chainId: '8453' }, await readHeaders(1, NOW_S - 25 * 3_600))).status).toBe(401)
    expect(db.reads).toEqual([])
  })
  it.each([['baskets'], ['orders'], ['basket_ticks']])('a failed read of %s: 503 with fixed words', async (table) => {
    const { b } = await created()
    db.readError[table] = { message: 'connection reset by peer at 10.0.0.1' }
    const res = await read({ wallet: b.owner, chainId: '8453' }, await readHeaders())
    expect(res).toEqual({ status: 503, body: { error: BASKET_WORDS.readUnavailable }, cache: 'private, no-store' })
  })
})
