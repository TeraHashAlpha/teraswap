/**
 * [goal 193 A.3] The one write of POST /api/baskets/[id]/cancel: cancel_basket
 * (supabase/migrations/20261221120000_add_cancel_basket.sql), the basket and its live leg orders `cancelled` in one
 * transaction. Fail closed: a missing function, an error, a timeout or an answer of an unknown shape is `unavailable`
 * (503); a basket or a leg is never cancelled another way here.
 */
import { ORDER_CEILING_TIMEOUT_MS, type OrdersRpcDb } from '@/lib/order-engine/order-ceilings'
import { LEG_COUNT } from './params'

/** The database function (the migration's name for it). */
export const CANCEL_BASKET_FN = 'cancel_basket'

type Row = Record<string, unknown>

export type CancelBasketOutcome =
  /** Cancelled now, or already cancelled (the function wrote nothing then): the three legs in leg order, as they are. */
  | { kind: 'cancelled'; id: string; legs: Row[] }
  /** No such basket of this wallet on this chain. */
  | { kind: 'not_found' }
  /** `completed` or `expired`. */
  | { kind: 'not_active'; status: string }
  | { kind: 'unavailable'; error: { code?: string; message?: string } | null }

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One call. `id` is a UUID (the caller checked its shape), `wallet` the signer, lower case. */
export async function cancelBasketAndLegs(
  db: OrdersRpcDb,
  p: { id: string; wallet: string; chainId: number; timeoutMs?: number },
): Promise<CancelBasketOutcome> {
  let answer: { data: unknown; error: { code?: string; message?: string } | null }
  try {
    answer = await db
      .rpc(CANCEL_BASKET_FN, { p_id: p.id, p_wallet: p.wallet, p_chain_id: p.chainId })
      .abortSignal(AbortSignal.timeout(p.timeoutMs ?? ORDER_CEILING_TIMEOUT_MS))
  } catch {
    return { kind: 'unavailable', error: null }
  }
  if (!answer || typeof answer !== 'object') return { kind: 'unavailable', error: null }
  const { data, error } = answer
  if (error) return { kind: 'unavailable', error }
  if (!isRow(data)) return { kind: 'unavailable', error: null }
  const { basket, legs, refused, status } = data as { basket?: unknown; legs?: unknown; refused?: unknown; status?: unknown }
  if (refused === 'not_found') return { kind: 'not_found' }
  if (refused === 'not_active' && typeof status === 'string') return { kind: 'not_active', status }
  if (isRow(basket) && typeof basket.id === 'string' && basket.status === 'cancelled' && Array.isArray(legs) && legs.length === LEG_COUNT && legs.every(isRow)) {
    return { kind: 'cancelled', id: basket.id, legs }
  }
  return { kind: 'unavailable', error: null }
}
