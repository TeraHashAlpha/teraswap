/**
 * [goal 188 E] The one write of POST /api/baskets: create_basket_within_ceilings
 * (supabase/migrations/20261220120000_add_create_basket_within_ceilings.sql), the basket and its three leg orders in one
 * transaction under the ceilings of create_order_within_ceilings. Fail closed: a missing function, an error, a timeout
 * or an answer of an unknown shape is `unavailable` (503); nothing is ever written another way.
 */
import {
  CEILINGS,
  ORDER_CEILING_TIMEOUT_MS,
  creationErrorOutcome,
  trustedTokenList,
  type CeilingName,
  type OrdersRpcDb,
} from '@/lib/order-engine/order-ceilings'
import type { TrustClass, TrustRegistry } from '@/lib/order-engine/trust-class'
import { LEG_COUNT } from './params'

/** The database function that counts and inserts (the migration's name for it). */
export const CREATE_BASKET_FN = 'create_basket_within_ceilings'

type Row = Record<string, unknown>

export type CreateBasketOutcome =
  | { kind: 'created'; basket: Row; orders: Row[] }
  | { kind: 'refused'; ceiling: CeilingName }
  /** A leg hash an order or a basket already holds (the function's own lookup). */
  | { kind: 'exists' }
  | { kind: 'class_needed' }
  /** unique_order_hash (23505): a concurrent request stored one of the legs first. */
  | { kind: 'duplicate' }
  | { kind: 'insert_error'; message: string }
  | { kind: 'unavailable' }

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * One call. `basket` is the baskets row, `orders` the three leg rows in leg order (orderRow's columns); `trust` one class
 * per leg, or null while the function has not asked for it; `registry` the chain's trusted tokens (only with classes).
 */
export async function createBasketWithinCeilings(
  db: OrdersRpcDb,
  p: { basket: Row; orders: Row[]; trust: TrustClass[] | null; registry?: TrustRegistry | null; timeoutMs?: number },
): Promise<CreateBasketOutcome> {
  let answer: { data: unknown; error: { code?: string; message?: string } | null }
  try {
    answer = await db
      .rpc(CREATE_BASKET_FN, {
        p_basket: p.basket,
        p_orders: p.orders,
        p_trust: p.trust,
        p_trusted: p.trust === null || !p.registry ? null : trustedTokenList(p.registry),
      })
      .abortSignal(AbortSignal.timeout(p.timeoutMs ?? ORDER_CEILING_TIMEOUT_MS))
  } catch {
    return { kind: 'unavailable' }
  }
  if (!answer || typeof answer !== 'object') return { kind: 'unavailable' }
  const { data, error } = answer
  if (error) return creationErrorOutcome(error)
  if (!isRow(data)) return { kind: 'unavailable' }
  const { basket, orders, refused } = data as { basket?: unknown; orders?: unknown; refused?: unknown }
  if (isRow(basket) && Array.isArray(orders) && orders.length === LEG_COUNT && orders.every(isRow)) {
    return { kind: 'created', basket, orders }
  }
  if (refused === 'class_needed') return { kind: 'class_needed' }
  if (refused === 'exists') return { kind: 'exists' }
  if (typeof refused === 'string' && CEILINGS.has(refused)) return { kind: 'refused', ceiling: refused as CeilingName }
  return { kind: 'unavailable' }
}
