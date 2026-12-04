/**
 * [fix/server-builds-order-data] An in-memory `orders` table for POST /api/orders tests, standing in for
 * @supabase/supabase-js at the network edge (use: vi.mock('@supabase/supabase-js', () => import('@/test-utils/orders-memory-db'))).
 *
 * It answers exactly the calls the route makes, and refuses any other shape:
 *   rpc('check_order_rate_limit')                                       → true
 *   from('orders').select('id').eq('wallet', w).or('signature.ilike.<t>,…').limit(n).abortSignal(s)
 *                                                                       → rows with wallet === w AND any ilike term
 *   rpc('create_order_within_ceilings', { p_order, p_trust, p_trusted }).abortSignal(s)
 *       [goal 150b R2] the database function of supabase/migrations/20261201180000_add_create_order_within_ceilings.sql,
 *       modelled: the same three ceilings over the rows (36 live per wallet per chain; once the chain holds 400 live
 *       orders, `class_needed` without a class, else 400 live untrusted / 2,000 live trusted, the class of a stored
 *       row read from its token_in / price_feed against p_trusted), then the insert (UNIQUE order_hash as schema.sql:114,
 *       answered 23505). Calls are SERIALIZED per chain, as the function's advisory lock serializes them, so parallel
 *       requests see each other's rows. Every call is recorded in `creations`.
 * `creationError`, when set, answers every creation with that error (the function missing, a timeout).
 */
import { classifyOrderTrust } from '@/lib/order-engine/trust-class'

type Row = Record<string, unknown>
type Creation = { trust: unknown; trusted: unknown; answer: 'order' | string }

export const db = {
  rows: [] as Row[],
  /** Every lookup the route sent: its `or` filter, its wallet, how many rows it found. */
  lookups: [] as { filter: string; wallet: string; found: number }[],
  lookupError: null as null | { message: string },
  /** [goal 150b R2] Every call of the creation function: the class and trusted list it carried, and its answer. */
  creations: [] as Creation[],
  /** [goal 150b R2] When set, every creation call answers this error and inserts nothing. */
  creationError: null as null | { code?: string; message: string },
  reset() {
    this.rows.length = 0
    this.lookups.length = 0
    this.lookupError = null
    this.creations.length = 0
    this.creationError = null
    chainLocks.clear()
  },
}

/** PostgREST `ilike`: case-insensitive, whole value; `%` and `*` match any run, `_` one character. */
function ilike(value: unknown, pattern: string): boolean {
  if (typeof value !== 'string') return false
  const re = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/[%*]/g, '.*').replace(/_/g, '.')
  return new RegExp(`^${re}$`, 'is').test(value)
}

const LIVE = new Set(['active', 'executing'])
const chainLocks = new Map<string, Promise<unknown>>()

/** The function, modelled. One call at a time per chain (its advisory lock). */
async function createWithinCeilings(args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> {
  const order = args.p_order as Row
  const chain = String(order?.chain_id)
  const previous = chainLocks.get(chain) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((resolve) => (release = resolve))
  chainLocks.set(chain, previous.then(() => mine))
  await previous
  try {
    // a few turns of the microtask queue inside the lock: requests that arrived together really overlap here (no timer:
    // some suites freeze time with fake timers, and a timer would never fire there)
    for (let i = 0; i < 5; i++) await Promise.resolve()
    if (db.creationError) {
      db.creations.push({ trust: args.p_trust, trusted: args.p_trusted, answer: `error:${db.creationError.code ?? '?'}` })
      return { data: null, error: db.creationError }
    }
    const answer = (data: unknown) => {
      const d = data as { refused?: string }
      db.creations.push({ trust: args.p_trust, trusted: args.p_trusted, answer: d.refused ?? 'order' })
      return { data, error: null }
    }
    const live = db.rows.filter((r) => String(r.chain_id) === chain && LIVE.has(String(r.status)))
    const wallet = String(order.wallet).toLowerCase()
    if (live.filter((r) => r.wallet === wallet).length >= 36) return answer({ refused: 'wallet' })
    if (live.length >= 400) {
      if (args.p_trust === null || args.p_trust === undefined) return answer({ refused: 'class_needed' })
      const list = Array.isArray(args.p_trusted) ? (args.p_trusted as { token: string; feed: string }[]) : []
      const registry = new Map(list.map((t) => [t.token.toLowerCase(), t.feed.toLowerCase()]))
      const trusted = live.filter((r) => classifyOrderTrust({ tokenIn: r.token_in, priceFeed: r.price_feed }, registry) === 'trusted').length
      if (args.p_trust === 'untrusted' && live.length - trusted >= 400) return answer({ refused: 'untrusted' })
      if (args.p_trust === 'trusted' && trusted >= 2_000) return answer({ refused: 'trusted' })
    }
    if (db.rows.some((r) => r.order_hash === order.order_hash)) {
      db.creations.push({ trust: args.p_trust, trusted: args.p_trusted, answer: 'error:23505' })
      return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "unique_order_hash"' } }
    }
    // A JSONB round trip, as PostgREST stores and returns it; the function writes status 'active'.
    const stored = JSON.parse(JSON.stringify({ id: `row-${db.rows.length + 1}`, ...order, status: 'active' })) as Row
    db.rows.push(stored)
    return answer({ order: stored })
  } finally {
    release()
  }
}

/** What supabase-js's rpc() returns: awaitable, with `.abortSignal()`. */
function call<T>(work: () => Promise<T>) {
  let started: Promise<T> | null = null
  const run = () => (started ??= work())
  return {
    abortSignal(signal: AbortSignal) {
      if (!(signal instanceof AbortSignal)) throw new Error('the creation call must carry an AbortSignal')
      return run()
    },
    then<R1, R2>(onOk?: (v: T) => R1 | PromiseLike<R1>, onErr?: (e: unknown) => R2 | PromiseLike<R2>) {
      return run().then(onOk, onErr)
    },
  }
}

export function createClient() {
  return {
    rpc: (fn: string, args: Record<string, unknown> = {}) => {
      if (fn === 'check_order_rate_limit') return call(async () => ({ data: true, error: null }))
      if (fn === 'create_order_within_ceilings') return call(() => createWithinCeilings(args))
      throw new Error(`unexpected rpc ${fn}`)
    },
    from: (table: string) => {
      if (table !== 'orders') throw new Error(`unexpected table ${table}`)
      return {
        select: (cols: string) => ({
          eq: (column: string, wallet: string) => ({
            or: (filter: string) => ({
              limit: (n: number) => ({
                abortSignal: async (signal: AbortSignal) => {
                  if (!(signal instanceof AbortSignal)) throw new Error('every orders read must carry an AbortSignal')
                  if (cols !== 'id' || column !== 'wallet') throw new Error(`unexpected lookup ${cols} / ${column}`)
                  const terms = filter.split(',').map((term) => {
                    const m = /^signature\.ilike\.(.*)$/s.exec(term)
                    if (!m) throw new Error(`unexpected filter term ${term}`)
                    return m[1]
                  })
                  if (db.lookupError) return { data: null, error: db.lookupError }
                  const hits = db.rows.filter((r) => r.wallet === wallet && terms.some((t) => ilike(r.signature, t)))
                  db.lookups.push({ filter, wallet, found: hits.length })
                  return { data: hits.slice(0, n).map((r) => ({ id: r.id })), error: null }
                },
              }),
            }),
          }),
        }),
        // [goal 150b R2] The route inserts only through the function: a direct insert is a regression.
        insert: () => {
          throw new Error('POST /api/orders must insert through create_order_within_ceilings, never directly')
        },
      }
    },
  }
}
