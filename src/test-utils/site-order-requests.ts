/**
 * [goal 200] Requests to POST /api/orders for the accept-table suites (src/app/api/orders/orders-accept-*.test.ts):
 *   signedOrder()   a correctly signed order of any (chain, executor version, kind), with every field open to change
 *                   BEFORE signing, in the body src/lib/order-engine/supabase.ts posts;
 *   dec22Orders()   the four orders of 2026-12-22 as the owner read them in production (three v2 LIMIT, one v2 DCA, Base);
 *   memoryDb()      supabase-js at the network edge: what the route sends to the creation function is a stored row.
 * Keys are derived from fixed text, so signatures and rows are the same on every run.
 */
import { NextRequest } from 'next/server'
import { keccak256, toHex, zeroAddress, zeroHash, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  getCanonicalRouteRouter, getDefaultRouter, getOrderExecutorDomain, getOrderExecutorV3, getOrderExecutorV3Domain,
} from '@/lib/order-engine/config'
import { buildCanonicalRoute } from '@/lib/order-engine/canonical-route'
import { computeOrderHash } from '@/lib/order-engine/order-hash'
import { ORDER_EIP712_TYPES, ORDER_V3_EIP712_TYPES } from '@/lib/order-engine/types'
import { getCanonicalUsdc } from '@/lib/chains/tokens'
import { getWrappedNative } from '@/lib/chains/registry'

export const CHAINS = [1, 8453, 42161] as const
export const VERSIONS = [2, 3] as const
export const KINDS = ['limit', 'take-profit', 'stop-loss', 'dca'] as const
export type Version = (typeof VERSIONS)[number]
export type Kind = (typeof KINDS)[number]

export const NOW_MS = Date.UTC(2026, 11, 22, 22, 0, 0)
export const NOW_S = Math.floor(NOW_MS / 1000)
/** Any address that is not a router, a feed or a token the site knows. */
export const OTHER_ADDRESS = `0x${'5a'.repeat(20)}` as const
export const SOME_FEED = `0x${'fe'.repeat(20)}` as const

export const account = (label: string) => privateKeyToAccount(keccak256(toHex(`goal-200-${label}`)))

const LABELS: Record<Kind, { orderType: string; priceCondition: string }> = {
  limit: { orderType: 'limit', priceCondition: 'above' },
  // the contract has one enum value for both; the condition tells them apart (ConditionalOrderPanel.tsx)
  'take-profit': { orderType: 'stop_loss', priceCondition: 'above' },
  'stop-loss': { orderType: 'stop_loss', priceCondition: 'below' },
  dca: { orderType: 'dca', priceCondition: 'above' },
}
const TYPE_ENUM: Record<string, number> = { limit: 0, stop_loss: 1, dca: 2 }

export type Body = Record<string, unknown>

/** `over` changes signed fields before the signature; `over.routerData` is the calldata beside the signed hash. */
export async function signedOrder(chainId: number, version: Version, kind: Kind, over: Body = {}, label = 'wallet'): Promise<Body> {
  const signer = account(label)
  const dca = kind === 'dca'
  const tokenIn = getWrappedNative(chainId)
  const tokenOut = getCanonicalUsdc(chainId)!.address as Hex
  const amountIn = '1000000000000000000'
  const minAmountOut = version === 3 ? '2900000000' : '1'
  // a pinned order commits to the canonical route the panels build; its recipient is the executor
  const route = dca
    ? null
    : buildCanonicalRoute({
        tokenIn,
        tokenOut,
        amountIn: BigInt(amountIn),
        minAmountOut: BigInt(minAmountOut),
        feeTier: 500,
        router: (getCanonicalRouteRouter(chainId) ?? getDefaultRouter(chainId)!).address,
        recipient: (version === 3 ? getOrderExecutorV3(chainId) : null) ?? OTHER_ADDRESS,
      })
  const { routerData = route?.routerData, ...fields } = over
  const b: Body = {
    wallet: signer.address, chainId, tokenIn, tokenOut, tokenInSymbol: 'WETH', tokenOutSymbol: 'USDC', amountIn, minAmountOut,
    ...LABELS[kind],
    targetPrice: dca ? '0' : '250000000000',
    priceFeed: dca ? zeroAddress : SOME_FEED,
    expiry: NOW_S + 30 * 86_400,
    nonce: 5,
    router: dca ? getDefaultRouter(chainId)!.address : route!.router,
    dcaInterval: dca ? 86_400 : 0,
    dcaTotal: dca ? 10 : 1,
    tokenInDecimals: 18,
    tokenOutDecimals: 6,
    ...(version === 3 ? { maxSlippageBps: 300 } : {}),
    routerDataHash: dca ? zeroHash : route!.routerDataHash,
    ...fields,
  }
  const v3 = version === 3
  const message = {
    owner: b.wallet, tokenIn: b.tokenIn, tokenOut: b.tokenOut, amountIn: b.amountIn, minAmountOut: b.minAmountOut,
    ...(v3 ? { maxSlippageBps: b.maxSlippageBps } : {}),
    orderType: TYPE_ENUM[b.orderType as string], condition: b.priceCondition === 'above' ? 0 : 1,
    targetPrice: b.targetPrice, priceFeed: b.priceFeed, expiry: b.expiry, nonce: b.nonce, router: b.router,
    routerDataHash: b.routerDataHash, dcaInterval: b.dcaInterval, dcaTotal: b.dcaTotal,
  } as Record<string, unknown>
  const types = v3 ? ORDER_V3_EIP712_TYPES : ORDER_EIP712_TYPES
  b.signature = await signer.signTypedData({ domain: domainOf(chainId, version), types, primaryType: 'Order', message: message as never })
  b.orderHash = computeOrderHash({ types, message })
  b.orderData = { ...message, ...(routerData !== undefined ? { routerData } : {}) }
  return b
}

/** A chain with no executor of this version has no domain: signed under a made-up one, which is all a caller could do. */
function domainOf(chainId: number, version: Version) {
  try {
    return version === 3 ? getOrderExecutorV3Domain(chainId) : getOrderExecutorDomain(chainId)
  } catch {
    return { name: 'TeraSwapOrderExecutor', version: String(version), chainId, verifyingContract: OTHER_ADDRESS } as const
  }
}

/**
 * The four orders of 22 Dec 2026 (goal 200 details): one wallet, Base, executor v2. The three LIMIT orders sign
 * targetPrice 1 ($1e-8), condition ABOVE, and ONE pinned route for three pairs with different feeds; the DCA signs two
 * buys. The production route bytes are not in the record (only the first 4 bytes of their hash), so these are others.
 */
export async function dec22Orders(): Promise<{ name: string; body: Body }[]> {
  const pinned = `0x04e45aaf${'22'.repeat(224)}` as Hex
  const limit = (n: number, tokenIn: string) =>
    signedOrder(8453, 2, 'limit', {
      targetPrice: '1', priceFeed: `0x${`f${n}`.repeat(20)}`, tokenIn, nonce: n,
      router: getDefaultRouter(8453)!.address, routerDataHash: keccak256(pinned), routerData: pinned,
    }, 'dec22')
  return [
    { name: 'LIMIT 1 (ETH feed)', body: await limit(1, getWrappedNative(8453)) },
    { name: 'LIMIT 2 (a feed near $49k)', body: await limit(2, `0x${'b1'.repeat(20)}`) },
    { name: 'LIMIT 3 (another feed near $49k)', body: await limit(3, `0x${'b2'.repeat(20)}`) },
    { name: 'DCA of two buys', body: await signedOrder(8453, 2, 'dca', { dcaTotal: 2, nonce: 4 }, 'dec22') },
  ]
}

export function orderRequest(body: Body) {
  return new NextRequest('http://localhost/api/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
    body: JSON.stringify(body),
  })
}

/** Every row the route asked the database to store, and every call it made. */
export const memory = { rows: [] as Record<string, unknown>[], calls: [] as string[] }
export function resetMemory() {
  memory.rows = []
  memory.calls = []
}
export function memoryDb() {
  const answer = <T,>(value: T) => ({
    abortSignal: async () => value,
    then: (ok: (v: T) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(value).then(ok, bad),
  })
  const chain: Record<string, unknown> = {}
  for (const step of ['select', 'eq', 'or', 'limit']) chain[step] = () => chain
  chain.abortSignal = async () => ({ data: [], error: null })
  return {
    rpc: (fn: string, args: Record<string, unknown>) => {
      memory.calls = [...memory.calls, fn]
      if (fn === 'check_order_rate_limit') return answer({ data: true, error: null })
      if (fn !== 'create_order_within_ceilings') throw new Error(`unexpected rpc ${fn}`)
      const row = JSON.parse(JSON.stringify(args.p_order)) as Record<string, unknown>
      memory.rows = [...memory.rows, row]
      return answer({ data: { order: { id: 'row-1', ...row } }, error: null })
    },
    from: (table: string) => {
      memory.calls = [...memory.calls, `from ${table}`]
      return chain
    },
  }
}
