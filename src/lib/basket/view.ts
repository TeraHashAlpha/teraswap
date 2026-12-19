/**
 * [goal 188 F] What POST /api/baskets answers about a basket, and what GET /api/baskets starts from: built from the
 * STORED rows (the baskets row and its leg orders), field by field. Never a signature, never `order_data`: the order
 * columns read here are named one by one.
 */
import { LEG_COUNT } from './params'

type Row = Record<string, unknown>

export interface BasketLegView {
  index: number
  tokenOut: unknown
  symbol: unknown
  n: unknown
  amountIn: unknown
  orderId: unknown
  orderHash: unknown
  status: unknown
}

export interface BasketView {
  id: unknown
  createdAt: unknown
  status: unknown
  chainId: unknown
  tokenIn: unknown
  capital: unknown
  split: [unknown, unknown][]
  cadenceS: unknown
  cycles: unknown
  t0: unknown
  firstBuy: unknown
  mode: unknown
  thresholdBps: unknown
  stableLeg: unknown
  bandBps: unknown
  legs: BasketLegView[]
}

const legIndexes = (): number[] => Array.from({ length: LEG_COUNT }, (_, i) => i)

/** The leg's order row, placed by the order hash the basket holds (compared lower case). */
export function legOrderOf(basket: Row, orders: Row[], index: number): Row | null {
  const hash = basket[`leg${index}_order_hash`]
  if (typeof hash !== 'string') return null
  return orders.find((o) => typeof o.order_hash === 'string' && o.order_hash.toLowerCase() === hash.toLowerCase()) ?? null
}

/** The F shape. A leg whose order row is missing keeps the basket's own columns and null for the order's. */
export function basketView(basket: Row, orders: Row[]): BasketView {
  return {
    id: basket.id,
    createdAt: basket.created_at,
    status: basket.status,
    chainId: basket.chain_id,
    tokenIn: basket.token_in,
    capital: basket.capital,
    split: legIndexes().map((i) => [basket[`leg${i}_weight_num`], basket[`leg${i}_weight_den`]]),
    cadenceS: basket.cadence_s,
    cycles: basket.cycles,
    t0: basket.t0,
    firstBuy: basket.first_buy,
    mode: basket.mode,
    thresholdBps: basket.threshold_bps,
    stableLeg: basket.stable_leg,
    bandBps: basket.band_bps,
    legs: legIndexes().map((i) => {
      const order = legOrderOf(basket, orders, i)
      return {
        index: i,
        tokenOut: basket[`leg${i}_token_out`],
        symbol: order?.token_out_symbol ?? null,
        n: basket[`leg${i}_n`],
        amountIn: order?.amount_in ?? null,
        orderId: order?.id ?? null,
        orderHash: basket[`leg${i}_order_hash`],
        status: order?.status ?? null,
      }
    }),
  }
}
