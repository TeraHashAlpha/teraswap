// @vitest-environment node
/**
 * [goal 193] POST /api/baskets/[id]/cancel: the REAL route, the REAL signature recovery and order hash, with the network
 * edges mocked as in the other basket route tests (src/test-utils/basket-route-mocks.ts). The baskets are created through
 * the real POST /api/baskets, signed as a client signs them. cancel_basket is the in-memory model
 * (src/test-utils/orders-memory-db.ts); the SQL itself runs in src/lib/basket/cancel-basket.pg.test.ts, and the property
 * test beside this file compares the two on every answer.
 *
 * One case per rule of the specification (goals/193-details.md A); each fails when its rule is removed (the mutants are in
 * the branch's FEEDBACK). `db.calls` holds every request sent to the database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', `0x${'a3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_DCA_MIN_CHUNK_USD', '')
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

import { getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { POST as cancelPOST } from './route'
import { GET as basketsGET, POST as createPOST } from '../../route'
import { PATCH as orderPATCH } from '../../../orders/[id]/route'
import { readBasketCapability } from '@/lib/basket/capability'
import { CANCEL_WORDS, cancelBasket, onChainOrderOf } from '@/lib/basket/cancel'
import { BASKET_WORDS } from '@/lib/basket/create'
import { getDcaFreezeState } from '@/lib/dca-freeze'
import {
  CANCEL_BASKET_TYPES, CANCEL_ORDER_TYPES, ORDER_EXECUTOR_V3_BY_CHAIN, getCancelOrderDomain, getOrderExecutor, getOrderExecutorV3, getOrderExecutorV3Domain,
} from '@/lib/order-engine/config'
import { computeOrderHash } from '@/lib/order-engine/order-hash'
import { ORDERS_READ_HEADER_ISSUED, ORDERS_READ_HEADER_SIGNATURE, buildOrdersReadTypedData } from '@/lib/order-engine/read-auth'
import { ORDER_V3_EIP712_TYPES } from '@/lib/order-engine/types'
import { db } from '@/test-utils/orders-memory-db'
import { basketRoute as h } from '@/test-utils/basket-route-mocks'
import { BASKET_TOKENS, buildBasket, keyOf, v3MessageOf, type BasketOptions, type BuiltBasket } from '@/test-utils/basket-request'

type Row = Record<string, unknown>

const NOW_MS = Date.UTC(2026, 11, 21, 12, 0, 0)
const NOW_S = Math.floor(NOW_MS / 1000)
const CHAIN = 8453
const UNKNOWN_ID = '00000000-0000-4000-8000-00000000dead'
const ownerOf = (key: number) => privateKeyToAccount(keyOf(key)).address.toLowerCase()

/** The owner's signature over the basket (`change` alters what is signed). */
function sign(id: string, key = 1, change: { types?: 'CancelBasket' | 'CancelOrder'; domain?: object; action?: string } = {}): Promise<Hex> {
  const primaryType = change.types ?? 'CancelBasket'
  return privateKeyToAccount(keyOf(key)).signTypedData({
    domain: change.domain ?? getCancelOrderDomain(CHAIN),
    types: primaryType === 'CancelBasket' ? CANCEL_BASKET_TYPES : CANCEL_ORDER_TYPES,
    primaryType,
    message: { id, action: change.action ?? 'cancel' },
  } as never)
}
function send(id: string, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const req = new NextRequest(`http://localhost/api/baskets/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: text,
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'x-forwarded-for': '203.0.113.7', ...headers },
  })
  return cancelPOST(req, { params: Promise.resolve({ id }) })
}
async function cancel(id: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await send(id, body, headers)
  return { status: res.status, headers: res.headers, body: (await res.json()) as Row }
}
/** The owner's own valid cancel of `id`. */
const ownCancel = async (id: string, key = 1) => cancel(id, { wallet: ownerOf(key), chainId: CHAIN, signature: await sign(id, key) })

interface Stored { b: BuiltBasket; id: string; legs: Row[] }
/** A basket created through POST /api/baskets; the database's request log starts after it. */
async function stored(opts: BasketOptions = {}): Promise<Stored> {
  const b = await buildBasket(NOW_S, opts)
  const text = JSON.stringify(b.body)
  const res = await createPOST(new NextRequest('http://localhost/api/baskets', {
    method: 'POST', body: text, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'x-forwarded-for': '203.0.113.7' },
  }))
  const body = (await res.json()) as { basket: Row }
  expect(res.status, JSON.stringify(body)).toBe(201)
  const id = String(body.basket.id)
  const legs = b.hashes.map((hash) => db.rows.find((r) => r.order_hash === hash)!)
  db.calls.length = 0
  h.rateCalls.length = 0
  vi.mocked(readBasketCapability).mockClear()
  vi.mocked(getDcaFreezeState).mockClear()
  return { b, id, legs }
}
const snapshot = () => JSON.stringify([db.baskets, db.rows, db.ticks])
const statuses = (s: Stored) => [db.baskets.find((x) => x.id === s.id)!.status, ...s.legs.map((l) => l.status)]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW_MS)
  vi.stubEnv('BASKET_DCA_ENABLED', 'true')
  db.reset()
  h.reset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('an active basket, cancelled by its owner (A.3, A.5)', () => {
  it('200: the basket and its three legs are cancelled; the answer has exactly the A.5 shape; one request to the database', async () => {
    const s = await stored()
    const res = await ownCancel(s.id)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(statuses(s)).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled'])
    expect(Object.keys(res.body)).toEqual(['basket', 'legs', 'executor'])
    expect(res.body.basket).toEqual({ id: s.id, status: 'cancelled' })
    expect(res.body.executor).toBe(getOrderExecutorV3(CHAIN))
    expect(res.body.executor).toBe(`0x${'a3'.repeat(20)}`)
    const legs = res.body.legs as Row[]
    expect(legs.map(({ onChain: _onChain, ...leg }) => leg)).toEqual(
      s.b.hashes.map((orderHash, i) => ({
        index: i, tokenOut: BASKET_TOKENS.legs[i].address, symbol: BASKET_TOKENS.legs[i].symbol, orderId: s.legs[i].id, orderHash,
        status: 'cancelled', executed: 0, n: s.b.n[i], wasExecuting: false,
      })),
    )
    // the function is the route's ONLY request, with the signer's wallet and the pinned chain
    expect(db.calls).toEqual(['rpc:cancel_basket'])
    expect(db.cancels).toEqual([{ args: { p_id: s.id, p_wallet: s.b.owner, p_chain_id: CHAIN }, answer: 'cancelled' }])
  })

  it('onChain is the sixteen fields the owner signed, no more: it hashes to the order hash the executor uses', async () => {
    const s = await stored()
    const legs = (await ownCancel(s.id)).body.legs as Row[]
    const signed = (s.b.body.orders as Row[]).map((o) => v3MessageOf(o))
    const names = ORDER_V3_EIP712_TYPES.Order.map((f) => f.name)
    expect(names).toHaveLength(16)
    legs.forEach((leg, i) => {
      const onChain = leg.onChain as Row
      expect(Object.keys(onChain)).toEqual(names)
      // field by field what was signed (addresses in any case, amounts as decimal text)
      for (const name of names) expect(String(onChain[name]).toLowerCase(), name).toBe(String(signed[i][name]).toLowerCase())
      expect(computeOrderHash({ types: ORDER_V3_EIP712_TYPES, message: onChain }).toLowerCase()).toBe(leg.orderHash)
    })
  })

  it('never a signature: not the orders\', not the cancel\'s, nor any field named so', async () => {
    const s = await stored()
    const signature = await sign(s.id)
    const res = await cancel(s.id, { wallet: s.b.owner, chainId: CHAIN, signature })
    const text = JSON.stringify(res.body).toLowerCase()
    expect(res.status).toBe(200)
    expect(text).not.toMatch(/signature|order_data|orderdata"/)
    for (const sig of [signature, ...s.legs.map((l) => String(l.signature))]) {
      expect(sig.length).toBe(132)
      expect(text).not.toContain(sig.slice(2).toLowerCase())
    }
  })

  it('an executing leg is cancelled too and the answer says so; a leg already finished or stopped keeps its status', async () => {
    const s = await stored()
    Object.assign(s.legs[0], { status: 'executing', dca_executed: 2 })
    Object.assign(s.legs[1], { status: 'executed', dca_executed: s.b.n[1] })
    const res = await ownCancel(s.id)
    const legs = res.body.legs as Row[]
    expect(legs.map((l) => [l.status, l.wasExecuting, l.executed])).toEqual([['cancelled', true, 2], ['executed', false, s.b.n[1]], ['cancelled', false, 0]])
    expect(statuses(s)).toEqual(['cancelled', 'cancelled', 'executed', 'cancelled'])
    for (const status of ['expired', 'failed', 'cancelled']) {
      const t = await stored({ key: 2, nonceBase: 9_000 + 10 * db.baskets.length })
      t.legs[1].status = status
      const got = ((await ownCancel(t.id, 2)).body.legs as Row[])[1]
      expect([got.status, got.wasExecuting], status).toEqual([status, false])
    }
  })

  it('only the basket named: another basket of the same wallet stays as it was', async () => {
    const s = await stored()
    const other = await stored({ nonceBase: 8_000 })
    expect((await ownCancel(s.id)).status).toBe(200)
    expect(statuses(other)).toEqual(['active', 'active', 'active', 'active'])
  })

  it('a checksummed wallet is the same wallet', async () => {
    const s = await stored()
    const res = await cancel(s.id, { wallet: getAddress(s.b.owner), chainId: CHAIN, signature: await sign(s.id) })
    expect(res.status).toBe(200)
    expect(db.cancels[0].args.p_wallet).toBe(s.b.owner)
  })

  it('a leg whose stored order is missing or does not hash to its order hash: onChain null (never another order), the cancel stands', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await stored()
    const od = (i: number) => s.legs[i].order_data as Row
    od(0).nonce = String(Number(od(0).nonce) + 1) // another order
    delete od(1).maxSlippageBps // not a whole order
    db.rows.splice(db.rows.indexOf(s.legs[2]), 1) // no row
    const res = await ownCancel(s.id)
    expect(res.status).toBe(200)
    const legs = res.body.legs as Row[]
    expect(legs.map((l) => [l.index, l.onChain, l.orderId, l.status])).toEqual([
      [0, null, s.legs[0].id, 'cancelled'], [1, null, s.legs[1].id, 'cancelled'], [2, null, null, null],
    ])
    expect(legs.map((l) => l.orderHash)).toEqual(s.b.hashes)
    expect(log.mock.calls.map((c) => c.join(' '))).toEqual([0, 1, 2].map((i) => `[baskets] cancel: leg ${i} has no signed order that hashes to its order hash`))
  })

  it('onChainOrderOf refuses what is not the signed order (its own cases)', async () => {
    const s = await stored()
    const { order_data: data, order_hash: hash } = s.legs[0]
    expect(onChainOrderOf(data, hash)).not.toBeNull()
    expect(onChainOrderOf(data, String(hash).toUpperCase().replace('0X', '0x'))).not.toBeNull()
    // an extra stored field never travels
    expect(Object.keys(onChainOrderOf({ ...(data as Row), signature: '0x12', routerData: '0x34' }, hash)!)).toHaveLength(16)
    for (const [what, od, oh] of [
      ['no data', null, hash], ['text', 'x', hash], ['another hash', data, s.legs[1].order_hash], ['no hash', data, null],
      ['a value that is not a field value', { ...(data as Row), router: { a: 1 } }, hash], ['an address that is not one', { ...(data as Row), router: '0x12' }, hash],
    ] as const) expect(onChainOrderOf(od, oh), what).toBeNull()
  })

  it('no v3 executor configured: executor null, and the cancel is done all the same (it is not a gate)', async () => {
    const s = await stored()
    const was = ORDER_EXECUTOR_V3_BY_CHAIN[CHAIN]
    ORDER_EXECUTOR_V3_BY_CHAIN[CHAIN] = null
    try {
      const res = await ownCancel(s.id)
      expect([res.status, res.body.executor]).toEqual([200, null])
      expect(statuses(s)[0]).toBe('cancelled')
    } finally {
      ORDER_EXECUTOR_V3_BY_CHAIN[CHAIN] = was
    }
  })
})

describe('the gates (A.1)', () => {
  it.each([[1], [42161], ['8453'], [null], [undefined], [8453.5]])('chainId %s: 400, nothing asked', async (chainId) => {
    const s = await stored()
    const res = await cancel(s.id, { wallet: s.b.owner, chainId, signature: await sign(s.id) })
    expect([res.status, res.body]).toEqual([400, { error: 'Split DCA is available on Base only (chainId=8453)' }])
    expect([db.calls, statuses(s)[0]]).toEqual([[], 'active'])
  })

  it('its own bucket, 20 a minute, keyed by the client and nothing else: 429 with its headers, nothing read', async () => {
    const s = await stored()
    expect((await ownCancel(s.id)).status).toBe(200)
    expect(h.rateCalls).toEqual([{ key: expect.stringMatching(/^baskets-cancel:/), limit: 20, windowMs: 60_000 }])
    expect(h.rateCalls[0].key).not.toMatch(/203\.0\.113\.7/)
    expect(h.rateCalls[0].key.toLowerCase()).not.toContain(s.b.owner.slice(2))
    h.rate = false
    db.calls.length = 0
    const res = await ownCancel(s.id)
    expect([res.status, res.body]).toEqual([429, { error: 'Rate limit exceeded. Try again in 60 seconds.' }])
    expect([res.headers.get('X-RateLimit-Remaining'), res.headers.get('X-RateLimit-Reset')]).toEqual(['0', '1900000060000'])
    expect(db.calls).toEqual([])
    // the limiter comes before the body: a body that is not JSON is not looked at
    expect((await cancel(s.id, '{not json')).status).toBe(429)
  })

  it('the body: 2 000 bytes pass, 2 001 are 413, declared or not; not JSON and not an object: 400', async () => {
    const s = await stored()
    const text = JSON.stringify({ wallet: s.b.owner, chainId: CHAIN, signature: await sign(s.id), pad: '' })
    const padded = (bytes: number) => text.replace('"pad":""', `"pad":"${'x'.repeat(bytes - text.length)}"`)
    expect(padded(2_001)).toHaveLength(2_001)
    const over = await cancel(s.id, padded(2_001))
    expect([over.status, over.body]).toEqual([413, { error: 'Request body too large' }])
    expect(h.rateCalls).toEqual([]) // a declared length is refused before the limiter
    const lying = await cancel(s.id, padded(2_001), { 'content-length': '10' })
    expect([lying.status, lying.body]).toEqual([413, { error: 'Request body too large' }])
    expect([db.calls, statuses(s)[0]]).toEqual([[], 'active'])
    expect((await cancel(s.id, padded(2_000))).status).toBe(200)
    expect([(await cancel(s.id, '{not json')).body, (await cancel(s.id, '[1]')).body, (await cancel(s.id, 'null')).body]).toEqual([
      { error: 'Invalid JSON body' }, { error: 'Request body must be a JSON object' }, { error: 'Request body must be a JSON object' },
    ])
  })
})

/** What a new basket (another wallet's) is answered now. */
async function creation(): Promise<number> {
  const b = await buildBasket(NOW_S, { key: 3, nonceBase: 9_500 })
  const text = JSON.stringify(b.body)
  const res = await createPOST(new NextRequest('http://localhost/api/baskets', { method: 'POST', body: text, headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' } }))
  return res.status
}

// [goal 193b] EXPECTATION CHANGED: A CANCEL WITH THE FLAG OFF ANSWERED 503; THE FLAG NOW GATES CREATION ONLY, SO THE OWNER CAN ALWAYS CANCEL.
describe.each([['unset', undefined], ['empty', ''], ['"false"', 'false'], ['"1"', '1'], ['"TRUE"', 'TRUE'], ['"true "', 'true ']])('the flag %s does not gate a cancel', (_, value) => {
  const flagOff = () => void vi.stubEnv('BASKET_DCA_ENABLED', value)

  it("the owner's signature cancels, while a new basket is refused; asked again: 200, nothing written, `wasExecuting` false", async () => {
    const s = await stored()
    s.legs[1].status = 'executing'
    flagOff()
    const first = await ownCancel(s.id)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(statuses(s)).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled'])
    expect([db.calls, h.rateCalls.map((c) => c.limit)]).toEqual([['rpc:cancel_basket'], [20]])
    expect((first.body.legs as Row[]).map((l) => l.wasExecuting)).toEqual([false, true, false])
    const before = snapshot()
    const again = await ownCancel(s.id)
    expect(again.status).toBe(200)
    expect((again.body.legs as Row[]).map((l) => l.wasExecuting)).toEqual([false, false, false])
    expect(snapshot()).toBe(before)
    expect(await creation()).toBe(503)
  })

  it("another wallet and an unknown id: 404; the owner's name on another key: 400; the function missing: 503; the basket as it was", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await stored()
    flagOff()
    const before = snapshot()
    for (const res of [await ownCancel(s.id, 2), await ownCancel(UNKNOWN_ID)]) expect([res.status, res.body]).toEqual([404, { error: 'Basket not found' }])
    const forged = await cancel(s.id, { wallet: s.b.owner, chainId: CHAIN, signature: await sign(s.id, 2) })
    expect([forged.status, forged.body]).toEqual([400, { error: 'Signature verification failed' }])
    db.cancelError = { code: 'PGRST202', message: 'Could not find the function public.cancel_basket in the schema cache' }
    const missing = await ownCancel(s.id)
    expect([missing.status, missing.body]).toEqual([503, { error: CANCEL_WORDS.unavailable }])
    expect(snapshot()).toBe(before)
  })

  it('its other gates stay: the body cap 413, the limiter 429, the chain 400, nothing asked', async () => {
    const s = await stored()
    flagOff()
    expect((await cancel(s.id, 'x'.repeat(2_001))).status).toBe(413)
    expect((await cancel(s.id, { wallet: s.b.owner, chainId: 1, signature: await sign(s.id) })).status).toBe(400)
    h.rate = false
    expect((await ownCancel(s.id)).status).toBe(429)
    expect([db.calls, statuses(s)[0]]).toEqual([[], 'active'])
  })
})

describe('what does NOT gate a cancel (A.1): each state refuses a new basket and lets a cancel through', () => {
  const states: [string, () => void, number][] = [
    ["the keeper's capability false", () => void (h.capability = { capable: false, reason: 'not_capable' }), 503],
    ['the capability stale (the keeper stopped)', () => void (h.capability = { capable: false, reason: 'stale' }), 503],
    ['`paused` set (the keeper\'s RPC refused)', () => void (h.capability = { capable: false, reason: 'paused' }), 503],
    ['the capability row unreadable', () => void (h.capability = { capable: false, reason: 'unreadable' }), 503],
    ['the DCA freeze flag on', () => void (h.frozen = true), 403],
  ]
  it.each(states)('%s', async (_, set, refusal) => {
    const s = await stored()
    set()
    const res = await ownCancel(s.id)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(statuses(s)).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled'])
    // not only ignored: never asked
    expect(readBasketCapability).not.toHaveBeenCalled()
    expect(getDcaFreezeState).not.toHaveBeenCalled()
    // the control: the same state refuses a new basket
    expect(await creation()).toBe(refusal)
  })
})

describe('the signature (A.2)', () => {
  /** Refused before the database is asked, with the basket untouched. */
  async function refused(s: Stored, body: Row, id = s.id) {
    const before = snapshot()
    const res = await cancel(id, body)
    expect(db.calls).toEqual([])
    expect(snapshot()).toBe(before)
    return [res.status, res.body]
  }

  it('a wallet or a signature that is not one: 400 with the field\'s name', async () => {
    const s = await stored()
    const signature = await sign(s.id)
    for (const wallet of [undefined, null, '', '0x12', 7, `${s.b.owner}00`, { a: 1 }, 'vitalik.eth']) {
      expect(await refused(s, { wallet, chainId: CHAIN, signature }), String(wallet)).toEqual([400, { error: 'Invalid address', field: 'wallet' }])
    }
    for (const bad of [undefined, null, '', '0x', 'abc', 7, `${signature}zz`, [signature]]) {
      expect(await refused(s, { wallet: s.b.owner, chainId: CHAIN, signature: bad }), String(bad)).toEqual([400, { error: 'Invalid value', field: 'signature' }])
    }
  })

  it('a CancelOrder signature over the same id does NOT pass (another primary type)', async () => {
    const s = await stored()
    const signature = await sign(s.id, 1, { types: 'CancelOrder' })
    expect(await refused(s, { wallet: s.b.owner, chainId: CHAIN, signature })).toEqual([400, { error: 'Signature verification failed' }])
    // the control: the same key, id, action and domain under CancelBasket
    expect((await ownCancel(s.id)).status).toBe(200)
  })

  it('nor does a CancelBasket signature cancel an order: PATCH /api/orders/[id] refuses it', async () => {
    const s = await stored()
    const orderId = String(s.legs[0].id)
    const text = JSON.stringify({ wallet: s.b.owner, chainId: CHAIN, signature: await sign(orderId) })
    const res = await orderPATCH(new NextRequest(`http://localhost/api/orders/${orderId}`, { method: 'PATCH', body: text, headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: orderId }) })
    expect([res.status, await res.json()]).toEqual([400, { error: 'Signature verification failed' }])
    expect([db.calls, statuses(s)]).toEqual([[], ['active', 'active', 'active', 'active']])
  })

  it('the domain is the one a single order\'s cancel signs under: another domain or chain is refused', async () => {
    const s = await stored()
    const domain = getCancelOrderDomain(CHAIN)
    expect(domain).toMatchObject({ version: '2', chainId: CHAIN, verifyingContract: getOrderExecutor(CHAIN) })
    for (const [what, other] of [
      ['the v3 executor\'s', getOrderExecutorV3Domain(CHAIN)], ['another chain id', { ...domain, chainId: 1 }],
      ['another contract', { ...domain, verifyingContract: `0x${'5e'.repeat(20)}` }], ['no contract', { ...domain, verifyingContract: undefined }],
    ] as const) {
      const [status, body] = await refused(s, { wallet: s.b.owner, chainId: CHAIN, signature: await sign(s.id, 1, { domain: other }) })
      expect([status, body], what).toEqual([400, { error: 'Signature verification failed' }])
    }
  })

  it('it covers the id and the action: over another basket, another action, or by another key it is refused', async () => {
    const s = await stored()
    const other = await stored({ nonceBase: 8_000 })
    const refusal = [400, { error: 'Signature verification failed' }]
    expect(await refused(s, { wallet: s.b.owner, chainId: CHAIN, signature: await sign(other.id) })).toEqual(refusal)
    expect(await refused(s, { wallet: s.b.owner, chainId: CHAIN, signature: await sign(s.id, 1, { action: 'Cancel' }) })).toEqual(refusal)
    // a stranger who declares the owner's wallet, whether the basket is there or not: one answer
    expect(await refused(s, { wallet: s.b.owner, chainId: CHAIN, signature: await sign(s.id, 2) })).toEqual(refusal)
    expect(await refused(s, { wallet: s.b.owner, chainId: CHAIN, signature: await sign(UNKNOWN_ID, 2) }, UNKNOWN_ID)).toEqual(refusal)
  })

  it('a text no signer can be recovered from: 400', async () => {
    const s = await stored()
    for (const signature of ['0x12', `0x${'00'.repeat(65)}`, `0x${'ff'.repeat(65)}`, `${await sign(s.id)}00`]) {
      expect(await refused(s, { wallet: s.b.owner, chainId: CHAIN, signature }), signature.slice(0, 12)).toEqual([400, { error: 'Invalid cancel signature' }])
    }
  })
})

describe('one answer for a basket that is not the signer\'s (A.2)', () => {
  it("an unknown id, another wallet's basket, another chain's and an id that is no uuid: the same 404, nothing written", async () => {
    const s = await stored() // key 1's
    const elsewhere = await stored({ nonceBase: 8_000 })
    db.baskets.find((x) => x.id === elsewhere.id)!.chain_id = 42_161
    const before = snapshot()
    const answers: Record<string, unknown> = {
      unknown: await ownCancel(UNKNOWN_ID),
      'another wallet, its own valid signature': await ownCancel(s.id, 2),
      'another chain': await ownCancel(elsewhere.id),
      'not a uuid': await ownCancel('tokens'),
      'a number': await ownCancel('1'),
      'a uuid and more': await ownCancel(`${s.id}'`),
    }
    for (const [what, res] of Object.entries(answers)) {
      const { status, body } = res as { status: number; body: Row }
      expect([status, body], what).toEqual([404, { error: 'Basket not found' }])
    }
    expect(snapshot()).toBe(before)
    // the three uuids are asked with the SIGNER's wallet; what is no uuid is never sent to the database
    expect(db.cancels.map((c) => [c.args.p_id, c.args.p_wallet, c.answer])).toEqual([
      [UNKNOWN_ID, ownerOf(1), 'not_found'], [s.id, ownerOf(2), 'not_found'], [elsewhere.id, ownerOf(1), 'not_found'],
    ])
    expect(db.calls).toEqual(['rpc:cancel_basket', 'rpc:cancel_basket', 'rpc:cancel_basket'])
  })
})

describe('a basket that is no longer active (A.4)', () => {
  it('already cancelled: 200 with the same shape, one request, nothing written', async () => {
    const s = await stored()
    s.legs[1].status = 'executing'
    const first = await ownCancel(s.id)
    db.calls.length = 0
    const before = snapshot()
    const second = await ownCancel(s.id)
    expect(second.status).toBe(200)
    expect(snapshot()).toBe(before)
    expect(db.calls).toEqual(['rpc:cancel_basket'])
    expect(db.cancels.map((c) => c.answer)).toEqual(['cancelled', 'unchanged'])
    // the same answer, but for the leg the FIRST call found executing: the second one found it cancelled
    const legs = (first.body.legs as Row[]).map((l) => ({ ...l, wasExecuting: false }))
    expect(second.body).toEqual({ ...first.body, legs })
    expect((first.body.legs as Row[]).map((l) => l.wasExecuting)).toEqual([false, true, false])
  })

  it.each(['completed', 'expired'])('%s: 409 with its status, nothing written', async (status) => {
    const s = await stored()
    db.baskets.find((x) => x.id === s.id)!.status = status
    const before = snapshot()
    const res = await ownCancel(s.id)
    expect([res.status, res.body]).toEqual([409, { error: 'Basket is not active', status }])
    expect(snapshot()).toBe(before)
  })
})

describe('the write cannot be made (A.3, A.6): 503, nothing written another way, no database text', () => {
  it.each([
    ['the function missing', { code: 'PGRST202', message: 'Could not find the function public.cancel_basket in the schema cache' }],
    ['a lock timeout', { code: '55P03', message: 'canceling statement due to lock timeout' }],
    ['the time bound', { code: '57014', message: 'cancel_basket: 00:00:02.1 since the call started, nothing cancelled' }],
    ['a constraint', { code: '23514', message: 'new row violates check constraint "secret_name"' }],
    ['an error with no code', { message: 'fetch failed' }],
  ])('%s', async (_, error) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await stored()
    const before = snapshot()
    db.cancelError = error
    const res = await ownCancel(s.id)
    expect([res.status, res.body]).toEqual([503, { error: CANCEL_WORDS.unavailable }])
    expect(snapshot()).toBe(before)
    expect(db.calls).toEqual(['rpc:cancel_basket'])
    // the detail is in the server's log only
    expect(log.mock.calls.flat().join(' ')).toContain(error.message.slice(0, 20))
  })

  it('no answer in time, an answer of an unknown shape: 503', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await stored()
    db.cancelVia = async () => { throw new DOMException('The operation timed out', 'TimeoutError') }
    expect((await ownCancel(s.id)).status).toBe(503)
    const leg = { index: 0 }
    for (const data of [
      null, [], 'ok', {}, { refused: 'other' }, { refused: 'not_active' }, { basket: { id: s.id, status: 'active' }, legs: [leg, leg, leg] },
      { basket: { id: s.id, status: 'cancelled' }, legs: [leg, leg] }, { basket: { status: 'cancelled' }, legs: [leg, leg, leg] }, { basket: { id: s.id, status: 'cancelled' }, legs: [leg, leg, null] },
    ]) {
      db.cancelVia = async () => ({ data, error: null })
      const res = await ownCancel(s.id)
      expect([res.status, res.body], JSON.stringify(data)).toEqual([503, { error: CANCEL_WORDS.unavailable }])
    }
  })

  it('no database configured: 503', async () => {
    const got = await cancelBasket(UNKNOWN_ID, { wallet: ownerOf(1), signature: await sign(UNKNOWN_ID) }, CHAIN, { db: null })
    expect(got).toEqual({ status: 503, body: { error: CANCEL_WORDS.unavailable } })
  })
})

describe('the words (A.6)', () => {
  it('are fixed, and the ones the basket and the order routes already use are the same text', () => {
    expect(CANCEL_WORDS).toEqual({
      invalidAddress: BASKET_WORDS.invalidAddress, invalidValue: BASKET_WORDS.invalidValue, badSignature: 'Invalid cancel signature', wrongSigner: 'Signature verification failed',
      notFound: 'Basket not found', notActive: 'Basket is not active', unavailable: 'Could not cancel the basket right now. Try again shortly.',
    })
  })
  it('the typed data is its own type with the two fields of a single order\'s cancel', () => {
    expect(CANCEL_BASKET_TYPES).toEqual({ CancelBasket: [{ name: 'id', type: 'string' }, { name: 'action', type: 'string' }] })
    expect(Object.keys(CANCEL_ORDER_TYPES)).toEqual(['CancelOrder'])
  })
})

describe("GET /api/baskets shows a cancelled basket (B: the route is unchanged)", () => {
  it('status cancelled, every leg stopped, no next tick, its fills and journal kept', async () => {
    const s = await stored()
    Object.assign(s.legs[0], { dca_executed: 1, dca_last_exec: '2026-12-21T11:00:00.000Z' })
    db.ticks.splice(0, 0, {
      basket_id: s.id, tick: -1, decided_at: '2026-12-21T12:00:00Z', leg0_price: 1, leg0_price_source: 'q', leg1_price: 1, leg1_price_source: 'q', leg2_price: 1, leg2_price_source: 'q',
      picks: null, idle_reason: null,
    })
    const read = async () => {
      const account = privateKeyToAccount(keyOf(1))
      const issuedAt = NOW_S - 60
      const headers = { [ORDERS_READ_HEADER_ISSUED]: String(issuedAt), [ORDERS_READ_HEADER_SIGNATURE]: await account.signTypedData(buildOrdersReadTypedData(account.address, issuedAt)) }
      const res = await basketsGET(new NextRequest(`http://localhost/api/baskets?wallet=${s.b.owner}&chainId=8453`, { headers }))
      expect(res.status).toBe(200)
      return ((await res.json()) as { baskets: Row[] }).baskets[0]
    }
    const before = await read()
    expect([(before.legs as Row[]).map((l) => l.stopped), (before.progress as Row).nextTickAt !== null]).toEqual([[false, false, false], true])
    expect((await ownCancel(s.id)).status).toBe(200)
    const after = await read()
    expect(after.status).toBe('cancelled')
    expect((after.legs as Row[]).map((l) => [l.status, l.stopped, l.executed])).toEqual([['cancelled', true, 1], ['cancelled', true, 0], ['cancelled', true, 0]])
    // nothing else of the view changes
    expect(after).toEqual({
      ...before, status: 'cancelled',
      legs: (before.legs as Row[]).map((l) => ({ ...l, status: 'cancelled', stopped: true })),
      progress: { ...(before.progress as Row), nextTickAt: null },
    })
    expect((after.progress as Row).chunksBought).toBe(1)
    expect(after.journal).toHaveLength(1)
  })
})
