/**
 * [ADR-028 §4.4 / goal 150 details C, goal 150b R1 and R2] The three ceilings POST /api/orders enforces at creation.
 *
 *   1. A wallet holds at most 36 live orders per chain, whatever their class (owner decision 6.b).
 *   2. A chain holds at most 400 live UNTRUSTED orders (owner decision 6.a). The keeper asks untrusted orders
 *      one at a time, 25 per cycle, so this bounds how long an honest one waits for its turn: 16 cycles.
 *      A TRUSTED order is never refused by it.
 *   3. A chain holds at most 2,000 live TRUSTED orders (goal 150b R1.1, audit A114 S-2): the keeper asks 2,000
 *      trusted orders per cycle, so every one of them is asked every cycle (ADR-028 §4.2). An UNTRUSTED order is
 *      never refused by it.
 *
 * "Live" is status `active` or `executing` (owner answer 4c, 2026-11-30): an `executing` row is an active order
 * the keeper holds locked for a moment; leaving it out would let a ceiling be passed while rows are locked.
 *
 * [goal 150b R2 / audit A114 S-3] ATOMIC. The route used to count, then insert, in separate requests: requests that
 * arrived together all read the same count and all inserted (A114: pool 399 + 100 parallel POSTs ended at 499;
 * wallet 35 + 20 parallel at 55). The counts and the insert are now ONE database function,
 * `create_order_within_ceilings` (supabase/migrations/20261201180000_add_create_order_within_ceilings.sql), run in
 * one transaction under advisory locks per chain and per wallet. It returns the row, or which ceiling refused.
 *
 * The class of the new order is still decided here, in the app (trust-class.ts), from the signed tokenIn and
 * priceFeed: the function never reads the chain. It is asked for only when it can matter: below 400 live orders of
 * any class on the chain no pool can be full, so the first call carries no class; at 400 or more the function
 * answers `class_needed` without inserting, and the route calls again with the class and the chain's trusted
 * tokens (each call decides under its own locks).
 *
 * Fails CLOSED: the function missing, an error, a timeout or an answer of an unknown shape is `unavailable` (the
 * route answers 503); nothing is ever inserted without the ceilings.
 */

import type { TrustClass, TrustRegistry } from './trust-class'

export const MAX_LIVE_ORDERS_PER_WALLET = 36
export const MAX_LIVE_UNTRUSTED_ORDERS = 400
/**
 * [A114 S-2 / goal 150b R1.1] A chain holds at most 2,000 live TRUSTED orders. ADR-028 §5's bound for a trusted order
 * (1 cycle plus the queue) holds only while every trusted order is asked every cycle, and the keeper asks at most
 * 2,000 per cycle (order-scan.js TRUSTED_CEILING): this ceiling keeps honest growth under that number. The keeper's
 * turns above 2,000 stay, as a backstop.
 */
export const MAX_LIVE_TRUSTED_ORDERS = 2_000
/** The creation call gives up after this long (fail closed: 503). Under contention each creation waits its turn. */
export const ORDER_CEILING_TIMEOUT_MS = 3_000
/** The database function that counts and inserts (the migration's name for it). */
export const CREATE_ORDER_FN = 'create_order_within_ceilings'

/** The 409 messages (wording: owner, 2026-11-30 and 2026-12-01). The UI shows an order error cut at 120 characters. */
export const WALLET_ORDER_LIMIT_MESSAGE =
  'This wallet already has 36 active orders on this network. Cancel one, or wait for one to finish, then try again.'
export const UNTRUSTED_POOL_FULL_MESSAGE =
  'Orders for tokens without a registered price feed are full on this network right now. Try later or pick a listed token.'
/** [goal 150b R1.3] The 409 for a full TRUSTED pool (wording: owner, 2026-12-01; the untrusted one is false for it). */
export const TRUSTED_POOL_FULL_MESSAGE = 'This network has too many open orders right now. Try again later.'

/** supabase-js's answer: `{ data, error }`. */
interface RpcResult {
  data: unknown
  error: { code?: string; message?: string } | null
}
/** The slice of supabase-js the creation uses: `rpc(fn, args).abortSignal(signal)`. */
export interface OrdersRpcDb {
  rpc(fn: string, args: Record<string, unknown>): { abortSignal(signal: AbortSignal): PromiseLike<RpcResult> }
}

export type CeilingName = 'wallet' | 'untrusted' | 'trusted'
export type CreateOrderOutcome =
  | { kind: 'created'; order: Record<string, unknown> }
  | { kind: 'refused'; ceiling: CeilingName }
  | { kind: 'class_needed' }
  /** The order's hash is already stored (unique_order_hash, SQLSTATE 23505): the existing 409. */
  | { kind: 'duplicate' }
  /** The insert itself refused the row's data (SQLSTATE class 22 or 23): the existing 500 with its message. */
  | { kind: 'insert_error'; message: string }
  /** Missing function, any other error, a timeout, an answer of an unknown shape: 503. Nothing was inserted. */
  | { kind: 'unavailable' }

export const CEILINGS = new Set<string>(['wallet', 'untrusted', 'trusted'])

/**
 * What a creation function's error means (create_order_within_ceilings, and [goal 188] create_basket_within_ceilings):
 * a held order hash (23505), the insert refusing the row's own data, or anything else (unavailable: 503).
 */
export function creationErrorOutcome(error: { code?: string; message?: string }):
  | { kind: 'duplicate' }
  | { kind: 'insert_error'; message: string }
  | { kind: 'unavailable' } {
  const code = typeof error.code === 'string' ? error.code : ''
  if (code === '23505') return { kind: 'duplicate' }
  // An insert that refused the row's own data (a NOT NULL, a CHECK, a value of the wrong type): as before the
  // function, a 500 with the database's message. Every other error (the function missing: PGRST202 / 42883,
  // a lock or statement timeout, a connection error) is unavailable.
  if (/^2[23][0-9A-Z]{3}$/.test(code) && code !== '22023') return { kind: 'insert_error', message: String(error.message ?? 'insert failed') }
  return { kind: 'unavailable' }
}

/** The chain's trusted tokens as the function reads them: `[{ token, feed }]`, lower case, sorted. */
export function trustedTokenList(registry: TrustRegistry): { token: string; feed: string }[] {
  return [...registry]
    .map(([token, feed]) => ({ token: token.toLowerCase(), feed: feed.toLowerCase() }))
    .sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0))
}

/**
 * One call of the database function. `row` is the orders row the route builds (its columns, as the insert wrote them);
 * `trust` the class, or null while it is not needed; `registry` the chain's trusted tokens (only with a class).
 */
export async function createOrderWithinCeilings(
  db: OrdersRpcDb,
  p: { row: Record<string, unknown>; trust: TrustClass | null; registry?: TrustRegistry | null; timeoutMs?: number },
): Promise<CreateOrderOutcome> {
  let answer: RpcResult
  try {
    answer = await db
      .rpc(CREATE_ORDER_FN, {
        p_order: p.row,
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
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { kind: 'unavailable' }
  const d = data as { order?: unknown; refused?: unknown }
  if (d.order && typeof d.order === 'object' && !Array.isArray(d.order)) return { kind: 'created', order: d.order as Record<string, unknown> }
  if (d.refused === 'class_needed') return { kind: 'class_needed' }
  if (typeof d.refused === 'string' && CEILINGS.has(d.refused)) return { kind: 'refused', ceiling: d.refused as CeilingName }
  return { kind: 'unavailable' }
}
