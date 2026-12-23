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
 *
 * [goal 188] Split DCA baskets, in the same `orders` table (so a leg's hash refuses a later POST /api/orders):
 *   rpc('create_basket_within_ceilings', { p_basket, p_orders, p_trust, p_trusted }).abortSignal(s)
 *       the function of supabase/migrations/20261220120000_add_create_basket_within_ceilings.sql, modelled: its argument
 *       checks (22023), the same ceilings with the three legs counted together (wallet live + 3 within 36; once live + 3
 *       is over 400, `class_needed` without classes, else the untrusted legs within 400 and the trusted within 2,000), a
 *       leg hash any order or basket holds (lower case) → { refused: 'exists' }, then the basket and its three orders
 *       (basket_id, status 'active', dca_executed 0), all or none; serialized per chain with the orders function.
 *       `basketCreationError` answers every call with that error; `basketFailAt` ('basket' | 0 | 1 | 2) makes that insert
 *       fail (23502) after the earlier ones, and nothing remains (the transaction).
 *   from('baskets' | 'basket_ticks' | 'orders').select(cols)[.eq(c, v)…][.in(c, vs)][.order(c, o)][.limit(n)].abortSignal(s)
 *       GET /api/baskets' reads: the rows, filtered and ordered, with only the named columns. `readError[table]` answers
 *       that table's reads with an error.
 *
 * [goal 193] rpc('cancel_basket', { p_id, p_wallet, p_chain_id }).abortSignal(s)
 *       the function of supabase/migrations/20261221120000_add_cancel_basket.sql, modelled: the basket of that wallet and
 *       chain or { refused: 'not_found' }; completed / expired → { refused: 'not_active', status }; already cancelled →
 *       its legs, nothing written; active → the basket and its active / executing orders become 'cancelled'. The property
 *       test (src/app/api/baskets/[id]/cancel/route.property.test.ts) compares every answer with the SQL's. Recorded in
 *       `cancels`; `cancelError` answers every call with that error; `cancelVia` answers them instead (the real function).
 * `calls` names every request sent to the database, in order: `rpc:<function>` and `from:<table>`.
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
  /** [goal 188] The baskets table and its journal. */
  baskets: [] as Row[],
  ticks: [] as Row[],
  /** [goal 188] Every call of the basket function: the classes it carried, and its answer. */
  basketCreations: [] as Creation[],
  basketCreationError: null as null | { code?: string; message: string },
  basketFailAt: null as null | 'basket' | number,
  /** [goal 188] Every read of the generic builder: table, columns, filters. */
  reads: [] as { table: string; columns: string; eq: [string, unknown][]; in: [string, unknown[]][]; order: string | null; limit: number | null }[],
  readError: {} as Record<string, { message: string }>,
  /** [goal 188] The arguments of every basket call that wrote (replayed on Postgres by the property test). */
  basketArgs: [] as Record<string, unknown>[],
  /** [goal 193] Every call of cancel_basket: its arguments and its answer; an error or another answerer, when set. */
  cancels: [] as { args: Row; answer: string }[],
  cancelError: null as null | { code?: string; message: string },
  cancelVia: null as null | ((args: Row) => Promise<{ data: unknown; error: unknown }>),
  /** [goal 193] Every request to the database, by name. */
  calls: [] as string[],
  /** [goal 188] What check_order_rate_limit answers (the 20-per-hour active-orders limit). */
  activeLimitAllowed: true,
  reset() {
    this.rows.length = 0
    this.lookups.length = 0
    this.lookupError = null
    this.creations.length = 0
    this.creationError = null
    this.baskets.length = 0
    this.ticks.length = 0
    this.basketCreations.length = 0
    this.basketCreationError = null
    this.basketFailAt = null
    this.reads.length = 0
    this.readError = {}
    this.basketArgs.length = 0
    this.activeLimitAllowed = true
    this.cancels.length = 0
    this.cancelError = null
    this.cancelVia = null
    this.calls.length = 0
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

const LEGS = [0, 1, 2]
const uuid = (prefix: number, n: number) => `${prefix.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

/** [goal 188] create_basket_within_ceilings, modelled (the SQL is the reference; the pg test runs the SQL itself). */
async function createBasketWithinCeilings(args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> {
  const basket = args.p_basket as Row
  const orders = args.p_orders as Row[]
  const bad = (what: string) => ({ data: null, error: { code: '22023', message: `create_basket_within_ceilings: ${what}` } })
  if (!basket || typeof basket !== 'object' || Array.isArray(basket)) return bad('p_basket must be a JSON object')
  if (!Array.isArray(orders) || orders.length !== LEGS.length) return bad('p_orders must be an array of the three leg orders')
  const trust = args.p_trust
  if (trust !== null && trust !== undefined && (!Array.isArray(trust) || trust.length !== LEGS.length || !trust.every((t) => t === 'trusted' || t === 'untrusted'))) {
    return bad('p_trust must be null or one class per leg')
  }
  const chain = String(basket.chain_id)
  const wallet = String(basket.wallet).toLowerCase()
  const tokenIn = String(basket.token_in).toLowerCase()
  for (const i of LEGS) {
    const o = orders[i]
    const hash = basket[`leg${i}_order_hash`]
    if (
      typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(hash) || o.order_hash !== hash || o.order_type !== 'dca' ||
      String(o.chain_id) !== chain || String(o.wallet).toLowerCase() !== wallet || String(o.token_in).toLowerCase() !== tokenIn ||
      String(o.token_out).toLowerCase() !== String(basket[`leg${i}_token_out`]).toLowerCase() || o.dca_total !== basket[`leg${i}_n`]
    ) {
      return bad(`order ${i} is not leg ${i} of the basket`)
    }
  }
  const previous = chainLocks.get(chain) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((resolve) => (release = resolve))
  chainLocks.set(chain, previous.then(() => mine))
  await previous
  try {
    for (let i = 0; i < 5; i++) await Promise.resolve()
    const answer = (data: unknown) => {
      const d = data as { refused?: string }
      db.basketCreations.push({ trust, trusted: args.p_trusted, answer: d.refused ?? 'basket' })
      return { data, error: null }
    }
    if (db.basketCreationError) {
      db.basketCreations.push({ trust, trusted: args.p_trusted, answer: `error:${db.basketCreationError.code ?? '?'}` })
      return { data: null, error: db.basketCreationError }
    }
    const live = db.rows.filter((r) => String(r.chain_id) === chain && LIVE.has(String(r.status)))
    if (live.filter((r) => r.wallet === wallet).length + LEGS.length > 36) return answer({ refused: 'wallet' })
    if (live.length + LEGS.length > 400) {
      if (trust === null || trust === undefined) return answer({ refused: 'class_needed' })
      const list = Array.isArray(args.p_trusted) ? (args.p_trusted as { token: string; feed: string }[]) : []
      const registry = new Map(list.map((t) => [t.token.toLowerCase(), t.feed.toLowerCase()]))
      const trusted = live.filter((r) => classifyOrderTrust({ tokenIn: r.token_in, priceFeed: r.price_feed }, registry) === 'trusted').length
      const classes = trust as string[]
      const untrustedLegs = classes.filter((c) => c === 'untrusted').length
      const trustedLegs = classes.length - untrustedLegs
      if (untrustedLegs > 0 && live.length - trusted + untrustedLegs > 400) return answer({ refused: 'untrusted' })
      if (trustedLegs > 0 && trusted + trustedLegs > 2_000) return answer({ refused: 'trusted' })
    }
    const hashes = LEGS.map((i) => String(basket[`leg${i}_order_hash`]).toLowerCase())
    const held = (h: unknown) => typeof h === 'string' && hashes.includes(h.toLowerCase())
    if (db.rows.some((r) => held(r.order_hash)) || db.baskets.some((b) => LEGS.some((i) => held(b[`leg${i}_order_hash`])))) {
      return answer({ refused: 'exists' })
    }
    // the four inserts, all or none (a failure leaves nothing: the rows are added only once all four are built)
    const insertFailed = { data: null, error: { code: '23502', message: 'null value in column violates not-null constraint' } }
    if (db.basketFailAt === 'basket') return (db.basketCreations.push({ trust, trusted: args.p_trusted, answer: 'error:23502' }), insertFailed)
    const n = db.baskets.length + 1
    const storedBasket = JSON.parse(JSON.stringify({
      id: uuid(0xba5e, n), created_at: new Date().toISOString(), first_buy: 'reference', stable_leg: null, band_bps: null,
      band_ack_at: null, ...basket, status: 'active',
    })) as Row
    const storedOrders: Row[] = []
    for (const i of LEGS) {
      if (db.basketFailAt === i) return (db.basketCreations.push({ trust, trusted: args.p_trusted, answer: 'error:23502' }), insertFailed)
      storedOrders.push(JSON.parse(JSON.stringify({
        id: uuid(0x0de1, db.rows.length + storedOrders.length + 1), ...orders[i], basket_id: storedBasket.id, status: 'active',
        dca_executed: 0, dca_last_exec: null, last_infra_miss_reason: null, last_infra_miss_at: null, created_at: storedBasket.created_at,
      })) as Row)
    }
    db.baskets.push(storedBasket)
    db.basketArgs.push(JSON.parse(JSON.stringify(args)) as Record<string, unknown>)
    db.rows.push(...storedOrders)
    return answer({ basket: storedBasket, orders: storedOrders })
  } finally {
    release()
  }
}

/** [goal 193] cancel_basket, modelled (the SQL is the reference). Nothing is awaited between its read and its writes. */
async function cancelBasket(args: Row): Promise<{ data: unknown; error: unknown }> {
  const record = (answer: string) => void db.cancels.push({ args: { ...args }, answer })
  if (db.cancelVia) {
    const via = await db.cancelVia(args)
    record(via.error ? 'error' : 'via')
    return via
  }
  if (db.cancelError) {
    record(`error:${db.cancelError.code ?? '?'}`)
    return { data: null, error: db.cancelError }
  }
  if (typeof args.p_id !== 'string' || typeof args.p_wallet !== 'string' || typeof args.p_chain_id !== 'number') {
    record('error:22023')
    return { data: null, error: { code: '22023', message: 'cancel_basket: p_id, p_wallet and p_chain_id are required' } }
  }
  const id = args.p_id.toLowerCase()
  const wallet = args.p_wallet.toLowerCase()
  const basket = db.baskets.find((b) => b.id === id && b.wallet === wallet && b.chain_id === args.p_chain_id)
  if (!basket) {
    record('not_found')
    return { data: { refused: 'not_found' }, error: null }
  }
  if (basket.status !== 'active' && basket.status !== 'cancelled') {
    record('not_active')
    return { data: { refused: 'not_active', status: basket.status }, error: null }
  }
  const legs = LEGS.map((i) => db.rows.find((r) => r.order_hash === basket[`leg${i}_order_hash`] && r.basket_id === basket.id) ?? null)
  const changed = basket.status === 'active'
  const executing = legs.map((o) => changed && o?.status === 'executing')
  if (changed) {
    basket.status = 'cancelled'
    for (const o of legs) if (o && LIVE.has(String(o.status))) o.status = 'cancelled'
  }
  record(changed ? 'cancelled' : 'unchanged')
  const data = {
    basket: { id: basket.id, status: 'cancelled' },
    changed,
    legs: LEGS.map((i) => ({
      index: i, token_out: basket[`leg${i}_token_out`], n: basket[`leg${i}_n`], order_hash: basket[`leg${i}_order_hash`],
      order_id: legs[i]?.id ?? null, symbol: legs[i]?.token_out_symbol ?? null, status: legs[i]?.status ?? null,
      executed: legs[i]?.dca_executed ?? null, was_executing: executing[i], order_data: legs[i]?.order_data ?? null,
    })),
  }
  return { data: JSON.parse(JSON.stringify(data)), error: null }
}

/** [goal 188] A read of GET /api/baskets: filter, order, limit, then only the named columns (null for one not set). */
function readRows(table: string, q: { columns: string; eq: [string, unknown][]; in: [string, unknown[]][]; order: { column: string; ascending: boolean } | null; limit: number | null }) {
  db.reads.push({ table, columns: q.columns, eq: q.eq, in: q.in, order: q.order ? `${q.order.column} ${q.order.ascending ? 'asc' : 'desc'}` : null, limit: q.limit })
  if (db.readError[table]) return { data: null, error: db.readError[table] }
  const source = table === 'baskets' ? db.baskets : table === 'basket_ticks' ? db.ticks : db.rows
  let rows = source.filter((r) => q.eq.every(([c, v]) => r[c] === v) && q.in.every(([c, vs]) => vs.includes(r[c])))
  if (q.order) {
    const { column, ascending } = q.order
    rows = [...rows].sort((a, b) => {
      const x = a[column] as string | number
      const y = b[column] as string | number
      return (x < y ? -1 : x > y ? 1 : 0) * (ascending ? 1 : -1)
    })
  }
  if (q.limit !== null) rows = rows.slice(0, q.limit)
  const columns = q.columns.split(',').map((c) => c.trim()).filter(Boolean)
  return { data: JSON.parse(JSON.stringify(rows.map((r) => Object.fromEntries(columns.map((c) => [c, r[c] ?? null]))))), error: null }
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

/** [goal 188] select(cols)[.eq]…[.in][.order][.limit].abortSignal(s): the read shapes of GET /api/baskets. */
function readBuilder(table: string, columns = '') {
  const q = { columns, eq: [] as [string, unknown][], in: [] as [string, unknown[]][], order: null as { column: string; ascending: boolean } | null, limit: null as number | null }
  const chain = {
    select(cols: string) {
      q.columns = cols
      return chain
    },
    eq(column: string, value: unknown) {
      q.eq.push([column, value])
      return chain
    },
    in(column: string, values: unknown[]) {
      q.in.push([column, values])
      return chain
    },
    order(column: string, opts: { ascending?: boolean } = {}) {
      q.order = { column, ascending: opts.ascending !== false }
      return chain
    },
    limit(n: number) {
      q.limit = n
      return chain
    },
    async abortSignal(signal: AbortSignal) {
      if (!(signal instanceof AbortSignal)) throw new Error(`every ${table} read must carry an AbortSignal`)
      return readRows(table, q)
    },
    insert() {
      throw new Error(`${table} is written only through create_basket_within_ceilings`)
    },
  }
  return chain
}

export function createClient() {
  return {
    rpc: (fn: string, args: Record<string, unknown> = {}) => {
      db.calls.push(`rpc:${fn}`)
      if (fn === 'check_order_rate_limit') return call(async () => ({ data: db.activeLimitAllowed, error: null }))
      if (fn === 'create_order_within_ceilings') return call(() => createWithinCeilings(args))
      if (fn === 'create_basket_within_ceilings') return call(() => createBasketWithinCeilings(args))
      if (fn === 'cancel_basket') return call(() => cancelBasket(args))
      throw new Error(`unexpected rpc ${fn}`)
    },
    from: (table: string) => {
      db.calls.push(`from:${table}`)
      if (table === 'baskets' || table === 'basket_ticks') return readBuilder(table)
      if (table !== 'orders') throw new Error(`unexpected table ${table}`)
      return {
        select: (cols: string) => ({
          // [goal 188] GET /api/baskets reads the legs by basket_id
          in: (column: string, values: unknown[]) => readBuilder('orders', cols).in(column, values),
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
