// @vitest-environment node
/**
 * [ADR-028 §4.4 / goal 150 details C] POST /api/orders: the two ceilings at creation.
 *   1. 409 when the wallet already has 36 live orders on that chain (any class).
 *   2. 409 when the order is UNTRUSTED and the chain already has 400 live UNTRUSTED orders. A TRUSTED order is
 *      never refused by it.
 *   3. Both after the signature and the existing gates, before the insert; a database error on a count = 503.
 * The real route, real signatures, the in-memory orders table (which evaluates each ceiling filter against its
 * rows) and a fake `tokenUsdFeeds` reader standing in for the chain.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { keccak256, toBytes, zeroAddress, zeroHash } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const BASE_V3 = '0x686b4f812291F4De238E59ED00BA6dD6129e60a0'
const MAINNET_V2 = '0xeFC31ADb5d10c51Ac4383bB770E2fdC65780f130'
vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', '0x686b4f812291F4De238E59ED00BA6dD6129e60a0')
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_ADDRESS', '0xeFC31ADb5d10c51Ac4383bB770E2fdC65780f130')
})
vi.mock('@supabase/supabase-js', () => import('@/test-utils/orders-memory-db'))
vi.mock('@/lib/kv-rate-limiter', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')
  return { ...actual, checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 })) }
})
vi.mock('@/lib/dca-freeze', () => ({ getDcaFreezeState: vi.fn(async () => ({ frozen: false })) }))
vi.mock('@/lib/order-engine/token-on-chain', () => ({
  checkTokenOnChain: vi.fn(async () => ({ onChain: true })),
  _clearTokenOnChainCache: vi.fn(),
}))
vi.mock('@/lib/order-engine/dca-floor-tier', () => ({ classifyDcaFloor: vi.fn(async () => 'onchain-feed') }))
vi.mock('@/lib/defillama', () => ({
  fetchDefiLlamaPrice: vi.fn(async () => ({ price: 1, symbol: 'USDC', timestamp: 0, confidence: 1 })),
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  validateSwapPrice: vi.fn(),
}))
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: vi.fn(async () => null),
  fetchErc20Decimals: vi.fn(async () => 18),
}))

// The chain: which tokens the executor's `tokenUsdFeeds` holds a feed for. `chainState.down` makes every read fail.
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' // nominated by src/config/dca-feed-registrations.json (Base)
const USDC_FEED = '0x7e860098f58bbfc8648a4311b374b1d669a2bc6b'
const WETH = '0x4200000000000000000000000000000000000006' // nominated too
const WETH_FEED = '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70'
const OFF_FILE = '0x00000000000000000000000000000000000c0ffe' // registered on-chain, NOT in the file
const OFF_FILE_FEED = '0x00000000000000000000000000000000000feed1'
const chainState = vi.hoisted(() => ({ down: false, reads: [] as string[], book: new Map<string, string>() }))
vi.mock('@/lib/chains/clients', () => ({
  getPublicClientForChain: () => ({
    readContract: async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      if (functionName !== 'tokenUsdFeeds') throw new Error(`unexpected read ${functionName}`)
      const token = String(args[0]).toLowerCase()
      chainState.reads.push(token)
      if (chainState.down) throw new Error('HTTP request failed. Status: 503')
      const feed = chainState.book.get(token)
      return [feed ?? zeroAddress, feed ? 8 : 0, feed ? 6 : 0, 0n, Boolean(feed)]
    },
  }),
  _clearClientCache: vi.fn(),
}))

import { POST } from './route'
import { db } from '@/test-utils/orders-memory-db'
import { ORDER_EIP712_TYPES, ORDER_V3_EIP712_TYPES } from '@/lib/order-engine/types'
import { resetTrustRegistryForTests } from '@/lib/order-engine/trust-class'
import { TRUSTED_POOL_FULL_MESSAGE, UNTRUSTED_POOL_FULL_MESSAGE, WALLET_ORDER_LIMIT_MESSAGE } from '@/lib/order-engine/order-ceilings'

const account = privateKeyToAccount(keccak256(toBytes('goal 150 ceilings test wallet')))
const WALLET = account.address.toLowerCase()
const FAKE_TOKEN = '0x00000000000000000000000000000000000bad01'
const OTHER_WALLET = '0x00000000000000000000000000000000000a11ce'
let salt = 0

/** A signed DCA order and its POST body. `chainId` 8453 signs under V3 (Base); 1 signs a v2 order (Mainnet). */
async function signedBody({ tokenIn = FAKE_TOKEN, priceFeed = zeroAddress, chainId = 8453 }: { tokenIn?: string; priceFeed?: string; chainId?: number } = {}) {
  const v3 = chainId !== 1
  const now = Math.floor(Date.now() / 1000)
  const base = {
    owner: account.address, tokenIn, tokenOut: '0x3333333333333333333333333333333333333333', amountIn: 10n ** 18n, minAmountOut: 100n * 10n ** 18n,
  }
  const tail = {
    orderType: 2, condition: 0, targetPrice: 0n, priceFeed, expiry: BigInt(now + 3600),
    nonce: BigInt(keccak256(toBytes(`nonce ${++salt}`))) % 2n ** 31n, router: '0x4444444444444444444444444444444444444444',
    routerDataHash: zeroHash, dcaInterval: 3600n, dcaTotal: 3n,
  }
  const message = v3 ? { ...base, maxSlippageBps: 300, ...tail } : { ...base, ...tail }
  // One call for both schemas (v2 and v3 differ in one field), so the argument is not typed per schema.
  const signature = await account.signTypedData({
    domain: { name: 'TeraSwapOrderExecutor', version: v3 ? '3' : '2', chainId, verifyingContract: (v3 ? BASE_V3 : MAINNET_V2) as `0x${string}` },
    types: v3 ? ORDER_V3_EIP712_TYPES : ORDER_EIP712_TYPES, primaryType: 'Order', message,
  } as never)
  return {
    wallet: account.address, chainId, tokenIn, tokenOut: base.tokenOut, router: tail.router, signature, orderHash: zeroHash,
    amountIn: String(base.amountIn), minAmountOut: String(base.minAmountOut), tokenOutDecimals: 18,
    orderType: 'dca', priceCondition: 'above', targetPrice: '0', priceFeed, expiry: Number(tail.expiry), nonce: Number(tail.nonce),
    routerDataHash: zeroHash, dcaInterval: 3600, dcaTotal: 3, ...(v3 ? { maxSlippageBps: 300 } : {}),
  }
}
async function post(body: unknown) {
  const res = await POST(new NextRequest('http://localhost/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
  return { status: res.status, json: (await res.json()) as { error?: string; code?: string; order?: Record<string, unknown> } }
}

let rowSeq = 0
/** Put `count` stored orders in the table. */
function seed(count: number, row: { wallet?: string; chain_id?: number; status?: string; token_in?: string; price_feed?: string } = {}) {
  for (let i = 0; i < count; i++) {
    const n = ++rowSeq
    db.rows.push({
      id: `seed-${n}`, wallet: OTHER_WALLET, chain_id: 8453, status: 'active', token_in: FAKE_TOKEN, price_feed: zeroAddress,
      signature: `0x${n.toString(16).padStart(130, '0')}`, order_hash: `0x${n.toString(16).padStart(64, '0')}`, ...row,
    })
  }
}
const inserted = () => db.rows.filter((r) => !String(r.id).startsWith('seed-'))

beforeEach(() => {
  db.reset()
  resetTrustRegistryForTests()
  rowSeq = 0
  chainState.down = false
  chainState.reads.length = 0
  chainState.book = new Map([[USDC, USDC_FEED], [WETH, WETH_FEED], [OFF_FILE, OFF_FILE_FEED]])
  vi.stubEnv('SUPABASE_URL', 'https://fake.supabase.co')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fake-service-role-key')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('ceiling 1: 36 live orders per wallet per chain, any class', () => {
  it('35 live orders: accepted. 36: refused with 409, the owner-approved message, nothing inserted', async () => {
    seed(35, { wallet: WALLET })
    expect((await post(await signedBody())).status).toBe(201)
    expect(inserted()).toHaveLength(1)
    // the wallet now has 36 live orders on Base
    const res = await post(await signedBody())
    expect(res.status).toBe(409)
    expect(res.json).toEqual({ error: WALLET_ORDER_LIMIT_MESSAGE, code: 'wallet_order_limit' })
    expect(inserted()).toHaveLength(1)
  })

  it('a TRUSTED order is refused too: this ceiling is for every class', async () => {
    seed(36, { wallet: WALLET, token_in: USDC })
    const res = await post(await signedBody({ tokenIn: USDC }))
    expect(res.status).toBe(409)
    expect(res.json.code).toBe('wallet_order_limit')
  })

  it('`executing` counts as live; executed, cancelled, expired and failed do not', async () => {
    seed(35, { wallet: WALLET })
    seed(1, { wallet: WALLET, status: 'executing' })
    for (const status of ['executed', 'cancelled', 'expired', 'failed']) seed(20, { wallet: WALLET, status })
    expect((await post(await signedBody())).status).toBe(409)
    db.rows.find((r) => r.status === 'executing')!.status = 'executed'
    expect((await post(await signedBody())).status).toBe(201)
  })

  it("another wallet's orders and the same wallet's orders on another chain do not count", async () => {
    seed(200, { wallet: OTHER_WALLET })
    seed(36, { wallet: WALLET, chain_id: 42161 })
    seed(35, { wallet: WALLET, chain_id: 8453 })
    expect((await post(await signedBody())).status).toBe(201)
  })

  it('the read is the wallet, the chain and the live statuses, 36 ids at most', async () => {
    await post(await signedBody())
    const read = db.ceilingReads[0]
    expect(read).toMatchObject({ column: 'wallet', value: WALLET, filter: 'and(chain_id.eq.8453,status.in.(active,executing))', limit: 36 })
  })
})

describe('ceiling 2: 400 live UNTRUSTED orders per chain', () => {
  it('399 live untrusted orders: an untrusted order is accepted, and the chain is not even asked for its class', async () => {
    seed(399)
    expect((await post(await signedBody())).status).toBe(201)
    expect(chainState.reads).toEqual([])
  })

  it('400 live untrusted orders: an untrusted order is refused with 409 and the owner-approved message; nothing inserted', async () => {
    seed(400)
    const res = await post(await signedBody())
    expect(res.status).toBe(409)
    expect(res.json).toEqual({ error: UNTRUSTED_POOL_FULL_MESSAGE, code: 'untrusted_pool_full' })
    expect(inserted()).toHaveLength(0)
  })

  it('a TRUSTED order is never refused by this ceiling, however full the pool is', async () => {
    seed(900)
    const res = await post(await signedBody({ tokenIn: USDC }))
    expect(res.status).toBe(201)
    const withOwnFeed = await post(await signedBody({ tokenIn: WETH, priceFeed: WETH_FEED }))
    expect(withOwnFeed.status).toBe(201)
  })

  it('a registered tokenIn with a priceFeed that is not its own feed is UNTRUSTED: refused when the pool is full', async () => {
    seed(400)
    for (const priceFeed of [WETH_FEED, '0x000000000000000000000000000000000000feed']) {
      const res = await post(await signedBody({ tokenIn: USDC, priceFeed }))
      expect(res.status, priceFeed).toBe(409)
      expect(res.json.code).toBe('untrusted_pool_full')
    }
  })

  it('a tokenIn registered on-chain but not in the file is asked on-chain and is TRUSTED', async () => {
    seed(400)
    const res = await post(await signedBody({ tokenIn: OFF_FILE }))
    expect(res.status).toBe(201)
    expect(chainState.reads).toContain(OFF_FILE)
  })

  it('only UNTRUSTED live orders fill the pool: 399 untrusted + 300 trusted leaves room for one more', async () => {
    seed(399)
    seed(200, { token_in: USDC })
    seed(100, { token_in: WETH, price_feed: WETH_FEED })
    expect((await post(await signedBody())).status).toBe(201)
    // that one was the 400th
    expect((await post(await signedBody())).status).toBe(409)
  })

  it('stored rows count by class: a registered token with a foreign or empty price_feed is untrusted, with zero or its own feed trusted', async () => {
    seed(100)
    seed(100, { token_in: USDC, price_feed: WETH_FEED }) // another token's feed
    seed(100, { token_in: USDC, price_feed: '' }) // a legacy empty value: counted as untrusted (stricter)
    seed(99, { token_in: WETH, price_feed: '0x000000000000000000000000000000000000feed' })
    seed(500, { token_in: USDC }) // trusted
    seed(500, { token_in: WETH, price_feed: WETH_FEED }) // trusted
    expect((await post(await signedBody())).status).toBe(201) // 399 untrusted before it
    expect((await post(await signedBody())).status).toBe(409)
  })

  it('orders that are not live, or on another chain, do not fill the pool', async () => {
    seed(399)
    seed(300, { status: 'failed' })
    seed(300, { status: 'expired' })
    seed(300, { chain_id: 42161 })
    expect((await post(await signedBody())).status).toBe(201)
  })

  it('a token registered on-chain but missing from the file is COUNTED as untrusted in the pool (stricter)', async () => {
    seed(400, { token_in: OFF_FILE })
    const res = await post(await signedBody())
    expect(res.status).toBe(409)
  })

  it('the registry cannot be read: every order is UNTRUSTED, so even a USDC order is refused once the chain holds 400 live orders', async () => {
    seed(400, { token_in: USDC })
    chainState.down = true
    const res = await post(await signedBody({ tokenIn: USDC }))
    expect(res.status).toBe(409)
    expect(res.json.code).toBe('untrusted_pool_full')
  })

  it('a chain with no V3 executor (Mainnet) has no registry: all its orders are untrusted and the ceiling counts all of them', async () => {
    seed(399, { chain_id: 1, token_in: USDC })
    expect((await post(await signedBody({ chainId: 1, tokenIn: USDC }))).status).toBe(201)
    const res = await post(await signedBody({ chainId: 1, tokenIn: USDC }))
    expect(res.status).toBe(409)
    expect(res.json.code).toBe('untrusted_pool_full')
    expect(chainState.reads).toEqual([])
  })
})

describe('[goal 150b R1.1] ceiling 3: 2,000 live TRUSTED orders per chain', () => {
  it('1,999 live trusted orders: a trusted order is accepted. 2,000: refused with 409, the owner-approved message, nothing inserted', async () => {
    seed(1_000, { token_in: USDC })
    seed(999, { token_in: WETH, price_feed: WETH_FEED })
    expect((await post(await signedBody({ tokenIn: USDC }))).status).toBe(201)
    expect(inserted()).toHaveLength(1)
    // that one was the 2,000th
    const res = await post(await signedBody({ tokenIn: WETH, priceFeed: WETH_FEED }))
    expect(res.status).toBe(409)
    expect(res.json).toEqual({ error: TRUSTED_POOL_FULL_MESSAGE, code: 'trusted_pool_full' })
    expect(inserted()).toHaveLength(1)
  })

  it('an UNTRUSTED order is never refused by it: 2,000 trusted + 399 untrusted leaves room for one untrusted', async () => {
    seed(2_000, { token_in: USDC })
    seed(399)
    expect((await post(await signedBody())).status).toBe(201)
    expect((await post(await signedBody())).json.code).toBe('untrusted_pool_full')
  })

  it('`executing` counts; orders that are not live, on another chain, or untrusted do not', async () => {
    seed(1_998, { token_in: USDC })
    seed(1, { token_in: USDC, status: 'executing' })
    for (const status of ['executed', 'cancelled', 'expired', 'failed']) seed(50, { token_in: USDC, status })
    seed(500, { token_in: USDC, chain_id: 42161 })
    seed(300, { token_in: USDC, price_feed: WETH_FEED }) // a foreign feed: untrusted
    expect((await post(await signedBody({ tokenIn: USDC }))).status).toBe(201)
    expect((await post(await signedBody({ tokenIn: USDC }))).json.code).toBe('trusted_pool_full')
  })

  it("a token registered on-chain but not in the file: its own rows count in the trusted pool when the new order names it", async () => {
    seed(1_999, { token_in: OFF_FILE })
    seed(1, { token_in: OFF_FILE, price_feed: OFF_FILE_FEED })
    const res = await post(await signedBody({ tokenIn: OFF_FILE }))
    expect(res.status).toBe(409)
    expect(res.json.code).toBe('trusted_pool_full')
  })

  it('the trusted-pool read fails: 503 order_limits_unavailable, nothing inserted', async () => {
    seed(2_000, { token_in: USDC })
    db.ceilingError = (r) => r.column === 'chain_id' && r.filter.startsWith('and(status.in.(active,executing),or(and(token_in.eq.')
    const res = await post(await signedBody({ tokenIn: USDC }))
    expect(res.status).toBe(503)
    expect(res.json.code).toBe('order_limits_unavailable')
    expect(inserted()).toHaveLength(0)
  })
})

describe('a count that cannot be read is a 503, never a pass', () => {
  const cases: [string, (read: { column: string; filter: string }) => boolean, number][] = [
    ['the wallet read', (r) => r.column === 'wallet', 0],
    ['the chain read', (r) => r.column === 'chain_id' && r.filter === 'status.in.(active,executing)', 0],
    ['an untrusted-pool read', (r) => r.column === 'chain_id' && r.filter.startsWith('and(status.in.(active,executing),'), 400],
  ]
  for (const [name, failing, seeded] of cases) {
    it(`${name} fails: 503 with code order_limits_unavailable, nothing inserted`, async () => {
      seed(seeded)
      db.ceilingError = failing
      const res = await post(await signedBody())
      expect(res.status).toBe(503)
      expect(res.json).toEqual({ error: 'Could not check for an existing order. Try again shortly.', code: 'order_limits_unavailable' })
      expect(inserted()).toHaveLength(0)
    })
  }
})

describe('where the ceilings sit: after the signature and the existing gates, before the insert', () => {
  it('a signature that does not match is refused before any ceiling read', async () => {
    seed(36, { wallet: WALLET })
    const body = await signedBody()
    const res = await post({ ...body, amountIn: '2000000000000000000' })
    expect(res.status).toBe(400)
    expect(res.json.error).toBe('Signature mismatch')
    expect(db.ceilingReads).toHaveLength(0)
  })

  it('an order that is already stored is answered "already exists", not with a ceiling message', async () => {
    const body = await signedBody()
    expect((await post(body)).status).toBe(201)
    seed(36, { wallet: WALLET })
    const res = await post(body)
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('Order already exists')
  })

  it('an accepted order: the lookup, then the wallet read, then the chain read, then the insert', async () => {
    const res = await post(await signedBody())
    expect(res.status).toBe(201)
    expect(db.lookups).toHaveLength(1)
    expect(db.ceilingReads.map((r) => [r.column, r.filter, r.limit])).toEqual([
      ['wallet', 'and(chain_id.eq.8453,status.in.(active,executing))', 36],
      ['chain_id', 'status.in.(active,executing)', 400],
    ])
  })
})

describe('the three messages', () => {
  it('fit the 120 characters the UI keeps and do not trip the text the UI treats specially', () => {
    expect(TRUSTED_POOL_FULL_MESSAGE).toBe('This network has too many open orders right now. Try again later.')
    for (const text of [WALLET_ORDER_LIMIT_MESSAGE, UNTRUSTED_POOL_FULL_MESSAGE, TRUSTED_POOL_FULL_MESSAGE]) {
      expect(text.length).toBeLessThanOrEqual(120)
      expect(text).not.toMatch(/^Acknowledgement required/)
      expect(text).not.toMatch(/temporarily paused/i)
      expect(text).not.toMatch(/—/)
    }
    expect(WALLET_ORDER_LIMIT_MESSAGE).toBe('This wallet already has 36 active orders on this network. Cancel one, or wait for one to finish, then try again.')
    expect(UNTRUSTED_POOL_FULL_MESSAGE).toBe('Orders for tokens without a registered price feed are full on this network right now. Try later or pick a listed token.')
  })
})
