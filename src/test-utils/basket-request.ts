/**
 * [goal 188] A valid POST /api/baskets body, built the way a client must build it: the server's own derivation
 * (src/lib/basket/params.ts: legAmounts, chooseN, dcaIntervalOf, legExpiry), three v3 DCA orders signed by one key
 * under the real EIP-712 domain of the chain's V3 executor, and each order's hash as the server computes it.
 *
 * Every token address here is generated (`tokenTag`), never typed: the token registry the route reads is mocked with
 * BASKET_TOKENS. The V3 executor's address must be stubbed in the test (NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE).
 *
 * [goal 188b S-1] Each leg signs what a single-token DCA v3 order on Base signs today: the router the DCA forms sign
 * (getDefaultRouter, read from config, never typed), and a floor derived the way the forms derive it
 * (deriveSigningMinAmountOut at the client's prices below, the default slippage).
 */
import { keccak256, toHex, zeroHash, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { BasketTokens } from '@/lib/basket/legs'
import { CADENCES_S, MIN_CYCLES, MIN_FILL_USD, SPLITS, chooseN, dcaIntervalOf, legAmounts, legExpiry, type FirstBuy } from '@/lib/basket/params'
import { getDefaultRouter, getOrderExecutorV3Domain } from '@/lib/order-engine/config'
import { computeOrderHash } from '@/lib/order-engine/order-hash'
import { DEFAULT_MAX_SLIPPAGE_BPS, ORDER_V3_EIP712_TYPES } from '@/lib/order-engine/types'
import { deriveSigningMinAmountOut } from '@/lib/order-engine/v3-min-derivation'

export const BASE_CHAIN = 8453
/** A generated address: the 4-hex tag ten times, lower case. */
export const tokenTag = (tag: number) => `0x${tag.toString(16).padStart(4, '0').repeat(10)}`
export const ZERO_ADDRESS = `0x${'0'.repeat(40)}`
/** [goal 188b S-1] The router a DCA order on Base signs (the forms read the same function), as config writes it. */
export const DCA_ROUTER: string = (() => {
  const router = getDefaultRouter(BASE_CHAIN)
  if (!router) throw new Error('no default router for Base in config')
  return router.address
})()
/**
 * [goal 188b S-1] The USD prices the client signs its floors at: USDC at 1 (the basket counts capital at $1) and every
 * leg at the route mocks' DefiLlama default (basket-route-mocks.ts), so the server values an honest floor below the spend.
 */
export const CLIENT_PRICE_IN_USD = 1
export const CLIENT_PRICE_OUT_USD = 2_000
/** [goal 188b S-1] The floor the DCA forms sign for `amountIn` of USDC into a token of `decimals` (deriveSigningMinAmountOut). */
export function clientFloor(amountIn: bigint, decimals: number, maxSlippageBps = DEFAULT_MAX_SLIPPAGE_BPS): string {
  return deriveSigningMinAmountOut({
    amountIn, srcDecimals: BASKET_TOKENS.tokenIn.decimals, dstDecimals: decimals, maxSlippageBps,
    chainlinkPriceIn: CLIENT_PRICE_IN_USD, chainlinkPriceOut: CLIENT_PRICE_OUT_USD, defiLlamaPriceIn: null, defiLlamaPriceOut: null,
  }).minAmountOut.toString()
}

/** The registry the tests serve (readBasketTokens mocked): USDC sold; six legs, two of them stables. */
export const BASKET_TOKENS: BasketTokens = {
  tokenIn: { address: tokenTag(0x1111), symbol: 'USDC', decimals: 6 },
  legs: [
    { address: tokenTag(0x2001), symbol: 'WETH', decimals: 18, peg: null },
    { address: tokenTag(0x2002), symbol: 'cbBTC', decimals: 8, peg: null },
    { address: tokenTag(0x2003), symbol: 'AERO', decimals: 18, peg: null },
    { address: tokenTag(0x2004), symbol: 'VVV', decimals: 18, peg: null },
    { address: tokenTag(0x2005), symbol: 'USDT', decimals: 6, peg: 'usd' },
    { address: tokenTag(0x2006), symbol: 'EURC', decimals: 6, peg: 'eur' },
  ],
}
export const NOT_IN_REGISTRY = tokenTag(0x2999)

export const keyOf = (i: number) => keccak256(toHex(`basket-request-key-${i}`)) as Hex

export interface BasketOptions {
  key?: number
  split?: number
  cadence?: number
  cycles?: number
  firstBuy?: FirstBuy
  /** indexes into BASKET_TOKENS.legs, in leg order */
  legs?: number[]
  capital?: string
  /** t0 = nowS + this */
  t0Offset?: number
  nonceBase?: number
  bandBps?: number
  bandAck?: boolean
  thresholdBps?: number
  mode?: 'soft' | 'rigid'
  /** change each order BEFORE it is signed (the signature covers the change) */
  beforeSign?: (order: Record<string, unknown>, leg: number) => void
}

export interface BuiltBasket {
  body: Record<string, unknown>
  owner: string
  /** the server's hash of each leg, lower case */
  hashes: string[]
  amounts: bigint[]
  n: number[]
}

/** The message the route assembles from an order body (v3). */
export function v3MessageOf(o: Record<string, unknown>) {
  return {
    owner: o.wallet, tokenIn: o.tokenIn, tokenOut: o.tokenOut, amountIn: o.amountIn, minAmountOut: o.minAmountOut,
    maxSlippageBps: o.maxSlippageBps, orderType: 2, condition: o.priceCondition === 'below' ? 1 : 0, targetPrice: o.targetPrice,
    priceFeed: o.priceFeed, expiry: o.expiry, nonce: o.nonce, router: o.router, routerDataHash: o.routerDataHash ?? zeroHash,
    dcaInterval: o.dcaInterval, dcaTotal: o.dcaTotal,
  } as Record<string, unknown>
}

/** Sign one order body in place (signature + the server's orderHash). */
export async function signOrder(o: Record<string, unknown>, key: Hex): Promise<void> {
  const account = privateKeyToAccount(key)
  const message = v3MessageOf(o)
  o.signature = await account.signTypedData({
    domain: getOrderExecutorV3Domain(BASE_CHAIN),
    types: ORDER_V3_EIP712_TYPES,
    primaryType: 'Order',
    message: message as never,
  })
  o.orderHash = computeOrderHash({ types: ORDER_V3_EIP712_TYPES, message: message as never }).toLowerCase()
}

export async function buildBasket(nowS: number, opts: BasketOptions = {}): Promise<BuiltBasket> {
  const key = keyOf(opts.key ?? 1)
  const owner = privateKeyToAccount(key).address.toLowerCase()
  const split = SPLITS[opts.split ?? 0]
  const cadenceS = opts.cadence ?? CADENCES_S[0]
  const cycles = opts.cycles ?? MIN_CYCLES + 2
  const firstBuy = opts.firstBuy ?? 'reference'
  const legIdx = opts.legs ?? [0, 1, 2]
  const legs = legIdx.map((i) => BASKET_TOKENS.legs[i])
  const capital = opts.capital ?? '1000000000' // 1 000 USDC
  const t0 = nowS + (opts.t0Offset ?? 0)
  const amounts = legAmounts(BigInt(capital), split)
  const n = chooseN(split, Number(capital) / 10 ** BASKET_TOKENS.tokenIn.decimals, cycles, MIN_FILL_USD.otherRoute)
  const expiry = legExpiry(t0, cycles, cadenceS, firstBuy)
  const stableIdx = legs.findIndex((l) => l.peg !== null)
  const orders: Record<string, unknown>[] = []
  for (const [i, leg] of legs.entries()) {
    const o: Record<string, unknown> = {
      wallet: owner, chainId: BASE_CHAIN, orderType: 'dca', priceCondition: 'above', tokenIn: BASKET_TOKENS.tokenIn.address,
      tokenOut: leg.address, amountIn: amounts[i].toString(), minAmountOut: clientFloor(amounts[i], leg.decimals), maxSlippageBps: DEFAULT_MAX_SLIPPAGE_BPS,
      targetPrice: '0', priceFeed: ZERO_ADDRESS, expiry, nonce: (opts.nonceBase ?? 7000) + i, router: DCA_ROUTER,
      dcaInterval: dcaIntervalOf(cadenceS), dcaTotal: n[i],
    }
    opts.beforeSign?.(o, i)
    await signOrder(o, key)
    orders.push(o)
  }
  const body: Record<string, unknown> = {
    chainId: BASE_CHAIN, wallet: owner, tokenIn: BASKET_TOKENS.tokenIn.address, capital, split: split.map((w) => [...w]),
    cadenceS, cycles, t0, firstBuy, legs: legs.map((l) => ({ tokenOut: l.address })), orders,
    ...(firstBuy === 'now' ? { firstLeg: 0 } : {}),
    ...(opts.thresholdBps !== undefined ? { thresholdBps: opts.thresholdBps } : {}),
    ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    ...(stableIdx >= 0 ? { stableLeg: stableIdx } : {}),
    ...(stableIdx >= 0 && opts.bandBps !== undefined ? { bandBps: opts.bandBps } : {}),
    ...(stableIdx >= 0 && opts.bandAck !== undefined ? { bandAck: opts.bandAck } : {}),
  }
  return { body, owner, hashes: orders.map((o) => String(o.orderHash)), amounts, n }
}
