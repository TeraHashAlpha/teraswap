/**
 * [ADR-028 §4.4 / goal 150 details C, goal 150b R1] The three ceilings POST /api/orders enforces at creation.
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
 * No migration and no count(*) over the table: each check READS the ids up to its ceiling (36, or 400) and
 * counts them. The class of a stored row is read from its `token_in` and `price_feed` columns, the lower-case
 * copies of the signed fields the same request wrote (route.ts insert). A row whose `price_feed` is neither
 * the zero address nor its token's registered feed counts as untrusted, the empty string of a legacy row
 * included (stricter: the pool fills sooner, never later).
 *
 * The untrusted ceiling can only bite when the chain holds at least 400 live orders of ANY class, so the
 * route first counts those (countChainLiveOrders) and asks for the new order's class, an on-chain read, only
 * from there on.
 *
 * Every check fails CLOSED: a database error, a timeout or an answer that is not a list is "unknown" (null),
 * and the route answers 503.
 */

import { ZERO_ADDRESS, type TrustRegistry } from './trust-class'

export const MAX_LIVE_ORDERS_PER_WALLET = 36
export const MAX_LIVE_UNTRUSTED_ORDERS = 400
/**
 * [A114 S-2 / goal 150b R1.1] A chain holds at most 2,000 live TRUSTED orders. ADR-028 §5's bound for a trusted order
 * (1 cycle plus the queue) holds only while every trusted order is asked every cycle, and the keeper asks at most
 * 2,000 per cycle (order-scan.js TRUSTED_CEILING): this ceiling keeps honest growth under that number. The keeper's
 * turns above 2,000 stay, as a backstop.
 */
export const MAX_LIVE_TRUSTED_ORDERS = 2_000
/** Each ceiling read gives up after this long (fail closed). */
export const ORDER_CEILING_TIMEOUT_MS = 3_000
/** Registered tokens per untrusted-pool query (keeps each request line short as the registry grows). */
export const TRUSTED_PAIRS_PER_QUERY = 20

/** The two 409 messages (wording: owner, 2026-11-30). The UI shows an order error cut at 120 characters. */
export const WALLET_ORDER_LIMIT_MESSAGE =
  'This wallet already has 36 active orders on this network. Cancel one, or wait for one to finish, then try again.'
export const UNTRUSTED_POOL_FULL_MESSAGE =
  'Orders for tokens without a registered price feed are full on this network right now. Try later or pick a listed token.'
/** [goal 150b R1.3] The 409 for a full TRUSTED pool (wording: owner, 2026-12-01; the untrusted one is false for it). */
export const TRUSTED_POOL_FULL_MESSAGE = 'This network has too many open orders right now. Try again later.'

const LIVE = 'status.in.(active,executing)'

/** What one ceiling read answers: supabase-js's `{ data, error }`. */
interface ReadResult {
  data: unknown
  error: unknown
}
/** The slice of the supabase-js query builder these reads use. */
interface IdQuery {
  eq(column: string, value: string | number): {
    or(filter: string): {
      limit(count: number): {
        abortSignal(signal: AbortSignal): PromiseLike<ReadResult>
      }
    }
  }
}
export interface OrdersDb {
  from(table: 'orders'): { select(columns: string): IdQuery }
}

async function countIds(run: () => PromiseLike<ReadResult>): Promise<number | null> {
  try {
    const { data, error } = await run()
    if (error || !Array.isArray(data)) return null
    return data.length
  } catch {
    return null
  }
}

/**
 * How many live orders `wallet` holds on `chainId`, counted up to `cap`. null = unknown (fail closed).
 * `wallet` must be a validated address; the stored column is lower case.
 */
export async function countWalletLiveOrders(
  db: OrdersDb,
  p: { wallet: string; chainId: number; cap?: number; timeoutMs?: number },
): Promise<number | null> {
  const cap = p.cap ?? MAX_LIVE_ORDERS_PER_WALLET
  return countIds(() =>
    db
      .from('orders')
      .select('id')
      .eq('wallet', p.wallet.toLowerCase())
      .or(`and(chain_id.eq.${Number(p.chainId)},${LIVE})`)
      .limit(cap)
      .abortSignal(AbortSignal.timeout(p.timeoutMs ?? ORDER_CEILING_TIMEOUT_MS)),
  )
}

/**
 * How many live orders of ANY class `chainId` holds, counted up to `cap`. null = unknown (fail closed).
 * Below the untrusted ceiling the untrusted pool cannot be full, whatever the classes are.
 */
export async function countChainLiveOrders(
  db: OrdersDb,
  p: { chainId: number; cap?: number; timeoutMs?: number },
): Promise<number | null> {
  const cap = p.cap ?? MAX_LIVE_UNTRUSTED_ORDERS
  return countIds(() =>
    db
      .from('orders')
      .select('id')
      .eq('chain_id', Number(p.chainId))
      .or(LIVE)
      .limit(cap)
      .abortSignal(AbortSignal.timeout(p.timeoutMs ?? ORDER_CEILING_TIMEOUT_MS)),
  )
}

/**
 * The PostgREST filters that, together, select every live UNTRUSTED order of a chain (each row matches at
 * most one of them):
 *   [0]    tokenIn is not a registered token;
 *   [1..]  tokenIn is registered and price_feed is neither the zero address nor that token's feed
 *          (TRUSTED_PAIRS_PER_QUERY tokens per filter).
 * With an empty registry there is one filter and it selects every live order.
 */
export function untrustedPoolFilters(registry: TrustRegistry): string[] {
  const pairs = [...registry].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  if (pairs.length === 0) return [LIVE]
  const filters = [`and(${LIVE},token_in.not.in.(${pairs.map(([token]) => token).join(',')}))`]
  for (let i = 0; i < pairs.length; i += TRUSTED_PAIRS_PER_QUERY) {
    const group = pairs
      .slice(i, i + TRUSTED_PAIRS_PER_QUERY)
      .map(([token, feed]) => `and(token_in.eq.${token},price_feed.not.in.(${ZERO_ADDRESS},${feed}))`)
    filters.push(`and(${LIVE},or(${group.join(',')}))`)
  }
  return filters
}

/**
 * [goal 150b R1.1] The PostgREST filters that, together, select every live TRUSTED order of a chain: tokenIn is
 * registered and price_feed is the zero address or that token's feed (TRUSTED_PAIRS_PER_QUERY tokens per filter;
 * each row matches at most one). With an empty registry no row can be trusted: no filter.
 */
export function trustedPoolFilters(registry: TrustRegistry): string[] {
  const pairs = [...registry].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const filters: string[] = []
  for (let i = 0; i < pairs.length; i += TRUSTED_PAIRS_PER_QUERY) {
    const group = pairs
      .slice(i, i + TRUSTED_PAIRS_PER_QUERY)
      .map(([token, feed]) => `and(token_in.eq.${token},price_feed.in.(${ZERO_ADDRESS},${feed}))`)
    filters.push(`and(${LIVE},or(${group.join(',')}))`)
  }
  return filters
}

/** How many live TRUSTED orders `chainId` holds, counted up to `cap`. null = unknown (fail closed). */
export async function countTrustedLiveOrders(
  db: OrdersDb,
  p: { chainId: number; registry: TrustRegistry; cap?: number; timeoutMs?: number },
): Promise<number | null> {
  const cap = p.cap ?? MAX_LIVE_TRUSTED_ORDERS
  const counts = await Promise.all(
    trustedPoolFilters(p.registry).map((filter) =>
      countIds(() =>
        db
          .from('orders')
          .select('id')
          .eq('chain_id', Number(p.chainId))
          .or(filter)
          .limit(cap)
          .abortSignal(AbortSignal.timeout(p.timeoutMs ?? ORDER_CEILING_TIMEOUT_MS)),
      ),
    ),
  )
  let total = 0
  for (const n of counts) {
    if (n === null) return null
    total += n
  }
  return Math.min(total, cap)
}

/**
 * How many live UNTRUSTED orders `chainId` holds, counted up to `cap`. null = unknown (fail closed): one
 * failed read makes the whole count unknown.
 */
export async function countUntrustedLiveOrders(
  db: OrdersDb,
  p: { chainId: number; registry: TrustRegistry; cap?: number; timeoutMs?: number },
): Promise<number | null> {
  const cap = p.cap ?? MAX_LIVE_UNTRUSTED_ORDERS
  const counts = await Promise.all(
    untrustedPoolFilters(p.registry).map((filter) =>
      countIds(() =>
        db
          .from('orders')
          .select('id')
          .eq('chain_id', Number(p.chainId))
          .or(filter)
          .limit(cap)
          .abortSignal(AbortSignal.timeout(p.timeoutMs ?? ORDER_CEILING_TIMEOUT_MS)),
      ),
    ),
  )
  let total = 0
  for (const n of counts) {
    if (n === null) return null
    total += n
  }
  return Math.min(total, cap)
}
