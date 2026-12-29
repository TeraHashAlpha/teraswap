// @vitest-environment node
/**
 * [goal 188 D, commit 1] POST /api/orders answers EXACTLY as on origin/main after its checks moved into shared functions
 * (src/lib/order-engine/order-create-checks.ts), which POST /api/baskets calls for each leg.
 *
 * CASES generated requests, each signed by its own key against the real EIP-712 domain, are posted to the REAL route with
 * every dependency of the route answering from the case (rate limit, database configured or not, the active-orders RPC,
 * the signature lookup, the creation function's answer, the freeze flag, the token-on-chain read, the floor tier, the
 * on-chain decimals, both price sources, the trust class). The kinds:
 *   valid        each template (v3 DCA on Base and Arbitrum, v3 Limit and Take-Profit, v3 Stop-Loss, v2 Limit on
 *                Mainnet, v2 DCA on Base, v3 DCA on a chain with no v3 executor) under every dependency state;
 *   corruption   one field of a valid request changed (deleted, null, a number, text, an array, an object, other
 *                casing, another address, the native sentinel), signed before or after the change;
 *   limit        each bound on both sides (amountIn, expiry, dcaInterval, dcaTotal, the chunk, maxSlippageBps, the
 *                floor acknowledgement's age, the dust floor).
 * Every response's status and JSON body, every database call the route made with its arguments (the row it sends to
 * create_order_within_ceilings included) and every line it logged are compared with the record origin/main produced for
 * the same case (route.create-differential.golden.json: the status, two sha-256 digests, the `error` text). 0 differences.
 *
 * The golden file was written by running THIS file with ORDERS_DIFFERENTIAL_WRITE=1 on a tree whose route.ts was
 * origin/main 3db4a653's, byte for byte (the branch's first state; the feedback file has the check). Regenerate it the
 * same way, never from a changed route.
 *
 * [GOAL 188b S-2] EXPECTATION CHANGED: THE GOLDEN WAS RE-RECORDED, THE SAME WAY, ON origin/main f689ad6d (A DETACHED TREE AT
 * THAT COMMIT, THIS FILE COPIED IN; its route.ts, kv-rate-limiter.ts, body-limit.ts and client-ip-key.ts are 3db4a653's,
 * no change between the two). EACH CASE NOW ALSO KEEPS `limiter`: THE LIMITER CALLS WITH THEIR ARGUMENTS IN CLEAR, COMPARED
 * ONE BY ONE. Status, body, the calls digest and the logs are recorded and compared as before.
 *
 * [GOAL 201 R1] EXPECTATION CHANGED FOR 20 CASES, THE GOLDEN IS NOT RE-RECORDED: the route now stores the chain's decimals.
 * CHAIN_DECIMALS lists each case whose answer differs from main's, with the new one; every other case must still equal
 * main's record, and every listed one must differ in exactly that way.
 *
 * [GOAL 204 A] EXPECTATION CHANGED: THE LOGGED LINES ARE COMPARED WITH viem'S VERSION REPLACED BY `x.y.z`, AND THE GOLDEN WAS
 * RE-RECORDED ON origin/main f689ad6d AS ABOVE. 51 CASES' `calls` DIGEST CHANGED (THE ONES WHOSE LOG HOLDS A viem ERROR);
 * NO STATUS, BODY DIGEST, ERROR TEXT OR LIMITER CALL DID. What the route logs is unchanged.
 *
 * [GOAL 204 S-4] EXPECTATION CHANGED FOR CASES 1912 AND 1913 (tokenOutDecimals [18]), THE GOLDEN IS NOT RE-RECORDED: A CLAIM
 * THAT IS NOT A NUMBER OR A NUMERIC TEXT IS NOW 422 (BOTH WERE 201 UNDER goal 201 R1).
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { keccak256, toHex, zeroHash, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', `0x${'a3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM', `0x${'a4'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS', '')
  vi.stubEnv('NEXT_PUBLIC_DCA_MIN_CHUNK_USD', '')
})

// ── The case every mock answers from ────────────────────────────────────────────────────────────────────────────────
type Price = number | null | 'throw'
interface Deps {
  supabase: boolean
  rate: boolean
  frozen: null | { reason?: string }
  onChain: true | false | null
  tier: 'onchain-feed' | 'offchain-price' | 'unpriced'
  decimalsOut: number | null
  decimalsIn: number | null
  llamaOut: Price
  linkOut: Price
  llamaIn: Price
  linkIn: Price
  canCreate: true | false | 'error'
  lookup: 'none' | 'found' | 'error'
  creation: 'created' | 'wallet' | 'untrusted' | 'trusted' | 'class_then_created' | 'class_twice' | 'duplicate' | 'insert_error' | 'unavailable' | 'throw' | 'odd'
  trust: 'trusted' | 'untrusted'
}
const DEFAULT_DEPS: Deps = {
  supabase: true, rate: true, frozen: null, onChain: true, tier: 'onchain-feed', decimalsOut: 18, decimalsIn: 6,
  llamaOut: 2_000, linkOut: 50, llamaIn: 1, linkIn: 1, canCreate: true, lookup: 'none', creation: 'created', trust: 'trusted',
}
const h = vi.hoisted(() => ({ deps: null as unknown as Record<string, unknown>, tokenIn: '', calls: [] as string[], limiter: [] as string[] }))

// [goal 200] The accept table (site-orders.ts) is held open here: this suite is about the checks and the write around it, on
// orders of every kind and version. The table itself, never held open: orders-accept-*.test.ts.
vi.mock('@/lib/order-engine/site-orders', () => ({ siteOrderRefusal: () => null }))
vi.mock('@/lib/kv-rate-limiter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/kv-rate-limiter')>()
  // [goal 188b S-2] Every limiter call is recorded with its arguments, IN CLEAR in the golden (A129: a mock that ignored
  // them let a 60 times longer window pass). The key's client part is an HMAC under a per-process random salt
  // (client-ip-key.ts), so it is recorded as its shape: the bucket prefix, then the length of its hex.
  const answer = (fn: string) => async (key: unknown, limit: unknown, windowMs: unknown) => {
    const shape = String(key).replace(/^([a-z][a-z-]*:)([0-9a-f]+)$/, (_m, prefix: string, hex: string) => `${prefix}<${hex.length} hex>`)
    h.limiter.push(JSON.stringify([fn, shape, limit, windowMs]))
    return (h.deps as { rate: boolean }).rate
      ? { allowed: true, remaining: 7, resetAt: 1_900_000_000_000 }
      : { allowed: false, remaining: 0, resetAt: 1_900_000_060_000 }
  }
  return { ...actual, checkRateLimit: vi.fn(answer('checkRateLimit')), checkRateLimitWithin: vi.fn(answer('checkRateLimitWithin')) }
})
vi.mock('@/lib/dca-freeze', () => ({
  getDcaFreezeState: vi.fn(async () => {
    const f = (h.deps as { frozen: null | { reason?: string } }).frozen
    return f ? { frozen: true, ...(f.reason !== undefined ? { reason: f.reason } : {}) } : { frozen: false }
  }),
}))
vi.mock('@/lib/order-engine/token-on-chain', () => ({
  checkTokenOnChain: vi.fn(async () => {
    const v = (h.deps as { onChain: boolean | null }).onChain
    return v === true ? { onChain: true } : v === false ? { onChain: false, reason: 'no_code' } : { onChain: null }
  }),
  _clearTokenOnChainCache: vi.fn(),
}))
vi.mock('@/lib/order-engine/dca-floor-tier', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/order-engine/dca-floor-tier')>()
  return { ...actual, classifyDcaFloor: vi.fn(async () => (h.deps as { tier: string }).tier) }
})
vi.mock('@/lib/order-engine/trust-class', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/order-engine/trust-class')>()
  return { ...actual, classifyNewOrder: vi.fn(async () => ({ trust: (h.deps as { trust: string }).trust, countRegistry: new Map([[h.tokenIn, zeroHash.slice(0, 42)]]) })) }
})
const priced = (v: unknown) => {
  if (v === 'throw') throw new Error('price source down')
  return v
}
vi.mock('@/lib/defillama', () => ({
  HIGH_VALUE_THRESHOLD_USD: 10_000,
  validateSwapPrice: vi.fn(),
  fetchDefiLlamaPrice: vi.fn(async (token: string) => {
    const d = h.deps as { llamaIn: unknown; llamaOut: unknown }
    const v = priced(token.toLowerCase() === h.tokenIn ? d.llamaIn : d.llamaOut)
    return v === null ? null : { price: v, symbol: 'X', timestamp: 0, confidence: 1 }
  }),
}))
vi.mock('@/lib/chainlink', () => ({
  computeTokenAmountUsd: vi.fn(async (token: string) => {
    const d = h.deps as { linkIn: unknown; linkOut: unknown }
    const v = priced(token.toLowerCase() === h.tokenIn ? d.linkIn : d.linkOut)
    return v === null ? null : { usd: v, price: v, decimals: 18 }
  }),
  fetchErc20Decimals: vi.fn(async (token: string) => {
    const d = h.deps as { decimalsIn: number | null; decimalsOut: number | null }
    const v = token.toLowerCase() === h.tokenIn ? d.decimalsIn : d.decimalsOut
    if (v === null) throw new Error('rpc down')
    return v
  }),
}))

/** supabase-js at the network edge: the three calls the route makes, each answering from the case. */
vi.mock('@supabase/supabase-js', () => {
  const thenable = <T,>(work: () => Promise<T>) => ({
    abortSignal: () => work(),
    then: <R1, R2>(ok?: (v: T) => R1, bad?: (e: unknown) => R2) => work().then(ok, bad),
  })
  return {
    createClient: () => ({
      rpc: (fn: string, args: Record<string, unknown>) => {
        const d = h.deps as unknown as Deps
        // the call and its arguments (the row the route sends included), in the order they came
        h.calls.push(`${fn}(${JSON.stringify(args)})`)
        if (fn === 'check_order_rate_limit') {
          return thenable(async () => (d.canCreate === 'error' ? { data: null, error: { message: 'boom' } } : { data: d.canCreate, error: null }))
        }
        if (fn === 'create_order_within_ceilings') {
          return thenable(async () => {
            const order = args.p_order as Record<string, unknown>
            const stored = () => ({ data: { order: JSON.parse(JSON.stringify({ id: 'row-1', ...order, status: 'active' })) }, error: null })
            switch (d.creation) {
              case 'created': return stored()
              case 'wallet': case 'untrusted': case 'trusted': return { data: { refused: d.creation }, error: null }
              case 'class_then_created': return args.p_trust === null ? { data: { refused: 'class_needed' }, error: null } : stored()
              case 'class_twice': return { data: { refused: 'class_needed' }, error: null }
              case 'duplicate': return { data: null, error: { code: '23505', message: 'duplicate key' } }
              case 'insert_error': return { data: null, error: { code: '23514', message: 'violates check constraint "orders_x"' } }
              case 'unavailable': return { data: null, error: { code: 'PGRST202', message: 'function not found' } }
              case 'odd': return { data: { something: 1 }, error: null }
              default: throw new Error('connection reset')
            }
          })
        }
        throw new Error(`unexpected rpc ${fn}`)
      },
      from: (table: string) => {
        h.calls.push(`from:${table}`)
        if (table !== 'orders') throw new Error(`unexpected table ${table}`)
        const step = (name: string) => (...a: unknown[]) => { h.calls.push(`${name}(${JSON.stringify(a)})`); return chain }
        const chain = {
          select: step('select'), eq: step('eq'), or: step('or'), limit: step('limit'),
          abortSignal: async () => {
            const d = h.deps as unknown as Deps
            h.calls.push('lookup')
            if (d.lookup === 'error') return { data: null, error: { message: 'timeout' } }
            return { data: d.lookup === 'found' ? [{ id: 'old' }] : [], error: null }
          },
        }
        return chain
      },
    }),
  }
})

import { POST } from './route'
import { getCanonicalRouteRouter, getOrderExecutorDomain, getOrderExecutorV3Domain } from '@/lib/order-engine/config'
import { ORDER_EIP712_TYPES, ORDER_V3_EIP712_TYPES } from '@/lib/order-engine/types'
import { computeOrderHash } from '@/lib/order-engine/order-hash'
import { NATIVE_ETH } from '@/lib/constants'

// ── Deterministic inputs ────────────────────────────────────────────────────────────────────────────────────────────
const NOW_MS = Date.UTC(2026, 11, 19, 12, 0, 0)
const NOW_S = Math.floor(NOW_MS / 1000)
const DAY = 86_400
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const addr = (tag: number) => `0x${tag.toString(16).padStart(4, '0').repeat(10)}`
const TOKEN_IN = addr(0x1111)
const TOKEN_OUT = addr(0x2222)
const FEED = addr(0x3333)
const DCA_ROUTER = addr(0x4444)
const keyOf = (i: number) => keccak256(toHex(`orders-differential-key-${i}`)) as Hex

type Template = 'v3-dca-base' | 'v3-dca-arb' | 'v3-limit-base' | 'v3-tp-base' | 'v3-sl-base' | 'v2-limit-mainnet' | 'v2-dca-base' | 'v3-dca-mainnet'
const TEMPLATES: Template[] = ['v3-dca-base', 'v3-dca-arb', 'v3-limit-base', 'v3-tp-base', 'v3-sl-base', 'v2-limit-mainnet', 'v2-dca-base', 'v3-dca-mainnet']
const ORDER_TYPE_ENUM: Record<string, number> = { limit: 0, stop_loss: 1, dca: 2 }
const CONDITION_ENUM: Record<string, number> = { above: 0, below: 1 }

type Body = Record<string, unknown>
/** Keys a case uses to send raw text, or a body with no declared length; never part of the JSON sent. */
const RAW = '__raw_text__'
const RAW_NO_LENGTH = '__no_length__'

function template(t: Template, i: number): Body {
  const chainId = t.endsWith('arb') ? 42161 : t.endsWith('mainnet') ? 1 : 8453
  const v3 = t.startsWith('v3')
  const dca = t.includes('dca')
  const owner = privateKeyToAccount(keyOf(i)).address
  const routerData = dca ? undefined : (`0x04e45aaf${'00'.repeat(32)}${(i % 251).toString(16).padStart(2, '0')}` as Hex)
  const canonical = chainId === 8453 ? getCanonicalRouteRouter(8453)?.address ?? DCA_ROUTER : DCA_ROUTER
  const body: Body = {
    wallet: i % 3 === 0 ? owner.toLowerCase() : owner,
    chainId,
    tokenIn: TOKEN_IN,
    tokenOut: TOKEN_OUT,
    router: dca ? DCA_ROUTER : canonical,
    orderType: dca ? 'dca' : t.includes('sl') || t.includes('tp') ? 'stop_loss' : 'limit',
    priceCondition: t.includes('sl') ? 'below' : 'above',
    amountIn: dca ? '10000000' : '50000000',
    minAmountOut: '5000000000000000',
    targetPrice: dca ? '0' : '250000000000',
    priceFeed: dca ? zeroHash.slice(0, 42) : FEED,
    expiry: NOW_S + 30 * DAY,
    nonce: 1000 + i,
    tokenInSymbol: 'TIN', tokenOutSymbol: 'TOUT', tokenInDecimals: 6, tokenOutDecimals: 18,
    ...(v3 ? { maxSlippageBps: 300 } : {}),
    ...(dca ? { dcaInterval: 3600, dcaTotal: 10 } : { routerDataHash: keccak256(routerData!) }),
  }
  body.orderData = officialOrderData(body, routerData)
  return body
}

function officialOrderData(b: Body, routerData?: string): Body {
  return {
    owner: b.wallet, tokenIn: b.tokenIn, tokenOut: b.tokenOut, amountIn: b.amountIn, minAmountOut: b.minAmountOut,
    ...(b.maxSlippageBps !== undefined ? { maxSlippageBps: b.maxSlippageBps } : {}),
    router: b.router, ...(b.routerDataHash ? { routerDataHash: b.routerDataHash } : {}), ...(routerData ? { routerData } : {}),
  }
}

/** The message as the route assembles it, from a body. */
function messageOf(b: Body) {
  const v3 = typeof b.maxSlippageBps === 'number'
  return {
    v3,
    message: {
      owner: b.wallet, tokenIn: b.tokenIn, tokenOut: b.tokenOut, amountIn: b.amountIn, minAmountOut: b.minAmountOut,
      ...(v3 ? { maxSlippageBps: b.maxSlippageBps } : {}),
      orderType: ORDER_TYPE_ENUM[String(b.orderType)] ?? 2, condition: CONDITION_ENUM[String(b.priceCondition)] ?? 1,
      targetPrice: b.targetPrice, priceFeed: b.priceFeed, expiry: b.expiry, nonce: b.nonce, router: b.router,
      routerDataHash: b.routerDataHash ?? zeroHash, dcaInterval: b.dcaInterval ?? 0, dcaTotal: b.dcaTotal ?? 1,
    } as Record<string, unknown>,
  }
}

/** Sign the body as the client does; when the body cannot be signed (an invalid field) it keeps what it had. */
async function sign(b: Body, key: Hex): Promise<void> {
  try {
    const chainId = b.chainId as number
    const { v3, message } = messageOf(b)
    const domain = v3 ? getOrderExecutorV3Domain(chainId) : getOrderExecutorDomain(chainId)
    const types = v3 ? ORDER_V3_EIP712_TYPES : ORDER_EIP712_TYPES
    b.signature = await privateKeyToAccount(key).signTypedData({ domain, types, primaryType: 'Order', message: message as never })
    b.orderHash = computeOrderHash({ types, message })
  } catch {
    if (b.signature === undefined) b.signature = `0x${'11'.repeat(65)}`
    if (b.orderHash === undefined) b.orderHash = `0x${'ab'.repeat(32)}`
  }
}

// ── The cases ───────────────────────────────────────────────────────────────────────────────────────────────────────
interface Case { label: string; body: Body; deps: Deps }

const FIELDS = [
  'wallet', 'chainId', 'tokenIn', 'tokenOut', 'router', 'orderType', 'priceCondition', 'signature', 'orderHash', 'amountIn',
  'minAmountOut', 'targetPrice', 'priceFeed', 'expiry', 'nonce', 'maxSlippageBps', 'dcaInterval', 'dcaTotal', 'routerDataHash',
  'orderData', 'orderData.owner', 'orderData.tokenIn', 'orderData.amountIn', 'orderData.maxSlippageBps', 'orderData.routerData',
  'orderData.routerDataHash', 'floorAck', 'tokenOutDecimals', 'tokenInSymbol',
] as const
const CORRUPTIONS: [string, (v: unknown) => unknown][] = [
  ['deleted', () => undefined],
  ['null', () => null],
  ['zero', () => 0],
  ['negative', () => -1],
  ['float', () => 1.5],
  ['empty text', () => ''],
  ['text', () => 'abc'],
  ['true', () => true],
  ['array', (v) => [v]],
  ['object', () => ({ a: 1 })],
  ['upper case', (v) => (typeof v === 'string' ? v.toUpperCase().replace(/^0X/, '0x') : v)],
  ['other address', () => addr(0x5555)],
  ['native', () => NATIVE_ETH],
  ['as text', (v) => (typeof v === 'number' ? String(v) : typeof v === 'string' && /^[0-9]+$/.test(v) ? Number(v) : v)],
  ['huge', () => '9'.repeat(80)],
  ['bad hex', () => `0x${'g'.repeat(40)}`],
]

function setPath(b: Body, path: string, value: unknown) {
  const [head, tail] = path.split('.')
  if (tail) {
    const inner = b[head] && typeof b[head] === 'object' ? { ...(b[head] as Body) } : {}
    if (value === undefined) delete inner[tail]
    else inner[tail] = value
    b[head] = inner
  } else if (value === undefined) delete b[head]
  else b[head] = value
}
const getPath = (b: Body, path: string) => {
  const [head, tail] = path.split('.')
  return tail ? (b[head] as Body | undefined)?.[tail] : b[head]
}

const DEP_STATES: [string, Partial<Deps>][] = [
  ['default', {}],
  ['rate limited', { rate: false }],
  ['no database', { supabase: false }],
  ['frozen', { frozen: {} }],
  ['frozen with reason', { frozen: { reason: 'maintenance' } }],
  ['token not on chain', { onChain: false }],
  ['token check down', { onChain: null }],
  ['tier offchain', { tier: 'offchain-price' }],
  ['tier unpriced', { tier: 'unpriced' }],
  ['decimals unreadable', { decimalsOut: null }],
  ['decimals 6', { decimalsOut: 6 }],
  ['out unpriced', { llamaOut: null, linkOut: null }],
  ['out throws', { llamaOut: 'throw', linkOut: 'throw' }],
  ['out llama only', { linkOut: null }],
  ['out link only', { llamaOut: null }],
  ['out below dust', { llamaOut: 0.0000001, linkOut: 0.001 }],
  ['out unpriced in unpriced', { llamaOut: null, linkOut: null, llamaIn: null, linkIn: null }],
  ['out unpriced in decimals down', { llamaOut: null, linkOut: null, decimalsIn: null }],
  ['out unpriced in dust', { llamaOut: null, linkOut: null, llamaIn: 0.00000001, linkIn: 0.0001 }],
  ['out unpriced in ok', { llamaOut: null, linkOut: null, llamaIn: 1, linkIn: 5 }],
  ['active limit', { canCreate: false }],
  ['active limit rpc error', { canCreate: 'error' }],
  ['lookup found', { lookup: 'found' }],
  ['lookup error', { lookup: 'error' }],
  ['wallet ceiling', { creation: 'wallet' }],
  ['untrusted ceiling', { creation: 'untrusted' }],
  ['trusted ceiling', { creation: 'trusted' }],
  ['class then created', { creation: 'class_then_created' }],
  ['class twice', { creation: 'class_twice' }],
  ['duplicate', { creation: 'duplicate' }],
  ['insert error', { creation: 'insert_error' }],
  ['unavailable', { creation: 'unavailable' }],
  ['creation throws', { creation: 'throw' }],
  ['odd answer', { creation: 'odd' }],
  ['untrusted class', { creation: 'class_then_created', trust: 'untrusted' }],
]

const LIMITS: [string, (b: Body) => void][] = [
  ['amountIn min-1', (b) => { b.amountIn = '9999' }],
  ['amountIn min', (b) => { b.amountIn = '10000'; if (b.dcaTotal) b.dcaTotal = 1 }],
  ['amountIn 0 text', (b) => { b.amountIn = '0' }],
  ['expiry now', (b) => { b.expiry = NOW_S }],
  ['expiry now+1', (b) => { b.expiry = NOW_S + 1 }],
  ['expiry 90 days', (b) => { b.expiry = NOW_S + 90 * DAY }],
  ['expiry 90 days+1', (b) => { b.expiry = NOW_S + 90 * DAY + 1 }],
  ['dcaInterval 59', (b) => { b.dcaInterval = 59 }],
  ['dcaInterval 60', (b) => { b.dcaInterval = 60 }],
  ['dcaTotal 1', (b) => { b.dcaTotal = 1 }],
  ['dcaTotal 2', (b) => { b.dcaTotal = 2 }],
  ['dcaTotal 365', (b) => { b.dcaTotal = 365; b.amountIn = String(365 * 10_000) }],
  ['dcaTotal 366', (b) => { b.dcaTotal = 366; b.amountIn = String(366 * 10_000) }],
  ['chunk min-1', (b) => { b.dcaTotal = 10; b.amountIn = '99999' }],
  ['chunk min', (b) => { b.dcaTotal = 10; b.amountIn = '100000' }],
  ['slippage 0', (b) => { b.maxSlippageBps = 0 }],
  ['slippage 1', (b) => { b.maxSlippageBps = 1 }],
  ['slippage 500', (b) => { b.maxSlippageBps = 500 }],
  ['slippage 501', (b) => { b.maxSlippageBps = 501 }],
  ['slippage 499.5', (b) => { b.maxSlippageBps = 499.5 }],
  ['minAmountOut 0', (b) => { b.minAmountOut = '0' }],
  ['minAmountOut 1', (b) => { b.minAmountOut = '1' }],
]
const ACK_TIMES: [string, number | string][] = [
  ['ack now', NOW_MS], ['ack +5 min', NOW_MS + 5 * 60_000], ['ack +5 min +1 ms', NOW_MS + 5 * 60_000 + 1],
  ['ack -24 h', NOW_MS - 24 * 3_600_000], ['ack -24 h -1 ms', NOW_MS - 24 * 3_600_000 - 1], ['ack text', 'yesterday'],
]

async function buildCases(): Promise<Case[]> {
  const out: Case[] = []
  let k = 0
  const add = async (label: string, t: Template, deps: Partial<Deps>, edit: (b: Body) => void, signAfterEdit: boolean) => {
    const i = k++
    const body = template(t, i)
    const key = keyOf(i)
    if (signAfterEdit) {
      edit(body)
      await sign(body, key)
    } else {
      await sign(body, key)
      edit(body)
    }
    out.push({ label: `${i} ${t} ${label}`, body, deps: { ...DEFAULT_DEPS, ...deps } })
  }
  for (const t of TEMPLATES) {
    for (const [name, deps] of DEP_STATES) await add(`valid / ${name}`, t, deps, () => {}, true)
    for (const [name, edit] of LIMITS) {
      await add(`limit ${name} (signed)`, t, {}, edit, true)
      await add(`limit ${name} (unsigned)`, t, {}, edit, false)
    }
    for (const tier of ['offchain-price', 'unpriced'] as const) {
      for (const [name, at] of ACK_TIMES) {
        for (const ackTier of ['offchain-price', 'unpriced', 'onchain-feed', 'bogus']) {
          await add(`floorAck ${ackTier} ${name} for ${tier}`, t, { tier }, (b) => { b.floorAck = { tier: ackTier, acknowledgedAt: typeof at === 'number' ? new Date(at).toISOString() : at } }, true)
        }
      }
      await add(`floorAck not an object for ${tier}`, t, { tier }, (b) => { b.floorAck = 'unpriced' }, true)
    }
  }
  // every field x every corruption, twice: each pair on a template (round robin) and signed after the change, then on
  // another template and signed before it
  let pair = 0
  for (const field of FIELDS) {
    for (const [name, corrupt] of CORRUPTIONS) {
      const edit = (b: Body) => setPath(b, field, corrupt(getPath(b, field)))
      await add(`${field} ${name} (signed after)`, TEMPLATES[pair % TEMPLATES.length], {}, edit, true)
      await add(`${field} ${name} (signed before)`, TEMPLATES[(pair + 3) % TEMPLATES.length], {}, edit, false)
      pair += 1
    }
  }
  // the body itself: its size on both sides of the 10 000-byte cap (declared and streamed), text that is not JSON, JSON
  // that is not an object
  for (const t of TEMPLATES) {
    const pad = (target: number) => (b: Body) => {
      const base = JSON.stringify({ ...b, tokenInSymbol: '' }).length
      b.tokenInSymbol = 'x'.repeat(Math.max(0, target - base))
    }
    // padded after signing (the symbol is not signed), so the size counts the signature and hash
    await add('body 10 000 bytes', t, {}, pad(10_000), false)
    await add('body 10 001 bytes', t, {}, pad(10_001), false)
    await add('body 10 001 bytes, no length header', t, {}, (b) => { pad(10_001)(b); b[RAW_NO_LENGTH] = true }, false)
    for (const raw of ['not json', '[]', 'null', '"text"', '7', '{"wallet":']) {
      await add(`raw body ${raw}`, t, {}, (b) => { b[RAW] = raw }, true)
    }
  }
  // seeded mixes: two changes and a dependency state at once
  const r = rng(188)
  for (let n = 0; n < 300; n++) {
    const t = TEMPLATES[Math.floor(r() * TEMPLATES.length)]
    const [, deps] = DEP_STATES[Math.floor(r() * DEP_STATES.length)]
    const [, limit] = LIMITS[Math.floor(r() * LIMITS.length)]
    const field = FIELDS[Math.floor(r() * FIELDS.length)]
    const [, corrupt] = CORRUPTIONS[Math.floor(r() * CORRUPTIONS.length)]
    const before = r() < 0.5
    await add(`mix ${n}`, t, deps, (b) => { limit(b); setPath(b, field, corrupt(getPath(b, field))) }, !before)
  }
  return out
}

// ── Running a case ──────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * One case's record: the status, a digest of the status and JSON body, the error text (to read a difference), and a
 * digest of what the route did on the way: every database call with its arguments (the row it sends to the creation
 * function included), in order, then every line it logged (console.warn / console.error).
 */
/** [goal 188b S-2] `limiter`: each limiter call of the case, its arguments in clear (not only inside the `calls` digest). */
interface Answer { status: number; digest: string; error: string | null; calls: string; limiter: string[] }

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
/** [goal 204 A] viem ends its error texts with its own version: replaced, so a viem bump alone changes no digest. */
const unversioned = (line: string) => line.replace(/\bviem@\d+\.\d+\.\d+/g, 'viem@x.y.z')
const logged = () => [console.warn, console.error].flatMap((f, n) =>
  vi.mocked(f).mock.calls.map((args) => unversioned(`${n}:${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`)))

async function run(c: Case): Promise<Answer> {
  h.deps = c.deps as unknown as Record<string, unknown>
  h.tokenIn = String(c.body.tokenIn ?? '').toLowerCase()
  h.calls.length = 0
  h.limiter.length = 0
  vi.mocked(console.warn).mockClear()
  vi.mocked(console.error).mockClear()
  if (c.deps.supabase) {
    vi.stubEnv('SUPABASE_URL', 'https://db.example.invalid')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-for-tests')
  } else {
    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '')
  }
  const { [RAW]: raw, [RAW_NO_LENGTH]: noLength, ...fields } = c.body as Body & { [RAW]?: string; [RAW_NO_LENGTH]?: boolean }
  const text = raw ?? JSON.stringify(fields)
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' }
  if (!noLength) headers['content-length'] = String(Buffer.byteLength(text))
  const req = new NextRequest('http://localhost/api/orders', {
    method: 'POST',
    headers,
    // a stream when no length is declared, so the route's reader meets the cap while reading
    body: noLength ? new Blob([text]).stream() : text,
    ...(noLength ? { duplex: 'half' } : {}),
  } as ConstructorParameters<typeof NextRequest>[1])
  const res = await POST(req)
  const body = (await res.json()) as Record<string, unknown>
  const answer = JSON.stringify({ status: res.status, body })
  return {
    status: res.status,
    digest: sha(answer),
    error: typeof body.error === 'string' ? body.error : null,
    calls: sha(JSON.stringify({ calls: h.calls, logs: logged() })),
    limiter: [...h.limiter],
  }
}

const GOLDEN = join(__dirname, 'route.create-differential.golden.json')
const UNREADABLE = (leg: string) => `422 Order value cannot be verified: could not read ${leg} decimals on-chain. Unpriceable v3 orders are blocked.`
const MISMATCH = (claimed: unknown, onChain = 18) => `422 tokenOutDecimals mismatch: client claimed ${claimed}, on-chain reports ${onChain}`
/** [goal 201 R1] Case number: the answer now. */
const CHAIN_DECIMALS: Record<number, string> = {
  // v3, tokenIn's decimals unreadable: main refused these four too, later and in other words
  17: UNREADABLE('tokenIn'), 146: UNREADABLE('tokenIn'), 275: UNREADABLE('tokenIn'), 404: UNREADABLE('tokenIn'),
  // v2 orders (this suite holds the accept table open; the real one refuses them): their decimals were never read
  654: UNREADABLE('tokenOut'), 655: MISMATCH(18, 6), 662: UNREADABLE('tokenIn'),
  783: UNREADABLE('tokenOut'), 784: MISMATCH(18, 6), 791: UNREADABLE('tokenIn'),
  1901: MISMATCH(0), 1903: MISMATCH(-1), 1906: MISMATCH(''), 1908: MISMATCH('abc'), 1919: MISMATCH(addr(0x5555)), 1924: MISMATCH('9'.repeat(80)),
  // [goal 204 S-4] the claim was [18]: not a number or a numeric text, refused
  1912: MISMATCH('a value that is not a number'), 1913: MISMATCH('a value that is not a number'),
  // the claim was the chain's value as text ("18"): still stored, now as the number
  1922: '201 ', 1923: '201 ',
}

const WRITE = process.env.ORDERS_DIFFERENTIAL_WRITE === '1'
const CHUNK = 250
/** The test blocks are declared before the cases exist: this bounds them, and the first test checks it holds. */
const MAX_CASES = 2_500
let cases: Case[] = []
const answers: Answer[] = []

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW_MS)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  cases = await buildCases()
}, 120_000)

afterAll(() => {
  vi.useRealTimers()
  if (WRITE) {
    writeFileSync(GOLDEN, `${JSON.stringify({ base: 'origin/main f689ad6d', cases: answers.length, answers: answers.map((a, i) => ({ i, label: cases[i].label, ...a })) }, null, 0)}\n`)
  }
})

describe('POST /api/orders answers as on origin/main (goal 188 D)', () => {
  it('generates at least 2 000 requests, every kind present', () => {
    expect(cases.length).toBeGreaterThanOrEqual(2_000)
    expect(cases.length).toBeLessThanOrEqual(MAX_CASES)
    for (const kind of ['valid /', 'limit ', 'floorAck ', ' (signed after)', ' (signed before)', 'mix ']) {
      expect(cases.some((c) => c.label.includes(kind)), kind).toBe(true)
    }
  })

  for (let start = 0; start < MAX_CASES; start += CHUNK) {
    it(`cases ${start} to ${start + CHUNK - 1}: same status, body, database calls and log lines`, async () => {
      const golden = WRITE ? null : (JSON.parse(readFileSync(GOLDEN, 'utf8')) as { cases: number; answers: (Answer & { i: number })[] })
      if (golden) expect(golden.cases).toBe(cases.length)
      const differences: string[] = []
      const changed: number[] = []
      for (let i = start; i < Math.min(start + CHUNK, cases.length); i++) {
        const got = await run(cases[i])
        answers[i] = got
        const want = golden?.answers[i]
        const limiterDiffers = want !== undefined && JSON.stringify(want.limiter) !== JSON.stringify(got.limiter)
        if (want && (want.status !== got.status || want.digest !== got.digest || want.calls !== got.calls || limiterDiffers)) {
          const what = [
            want.status !== got.status && 'status', want.digest !== got.digest && 'body', want.calls !== got.calls && 'calls or logs',
            limiterDiffers && `limiter arguments (main ${JSON.stringify(want.limiter)} / now ${JSON.stringify(got.limiter)})`,
          ].filter(Boolean).join(', ')
          if (`${got.status} ${got.error ?? ''}` === CHAIN_DECIMALS[i] && !limiterDiffers) {
            changed.push(i)
            continue
          }
          differences.push(`${cases[i].label}: ${what} differ (main ${want.status} ${want.error ?? ''} / now ${got.status} ${got.error ?? ''})`)
        }
      }
      expect(differences).toEqual([])
      if (golden) expect(changed).toEqual(Object.keys(CHAIN_DECIMALS).map(Number).filter((i) => i >= start && i < start + CHUNK))
    }, 180_000)
  }

  it('not vacuous: the answers cover every status the route gives, and most cases reach the signature', () => {
    if (cases.length === 0) return
    const statuses = new Set(answers.filter(Boolean).map((a) => a.status))
    for (const s of [201, 400, 403, 409, 413, 422, 429, 500, 503]) expect(statuses, String(s)).toContain(s)
    expect(answers.filter((a) => a?.status === 201).length).toBeGreaterThan(100)
    // [goal 188b S-2] the limiter's arguments were recorded (and compared) for nearly every case, all on the route's bucket
    const recorded = answers.flatMap((a) => a?.limiter ?? [])
    expect(recorded.length).toBeGreaterThan(cases.length * 0.9)
    expect(new Set(recorded.map((r) => String((JSON.parse(r) as unknown[])[1]).split(':')[0]))).toEqual(new Set(['orders']))
  })
})
