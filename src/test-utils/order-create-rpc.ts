/**
 * [goal 150b R2] POST /api/orders inserts through the database function `create_order_within_ceilings`
 * (supabase/migrations/20261201180000_add_create_order_within_ceilings.sql), never with `from('orders').insert()`.
 *
 * For a route test whose supabase stub already models the insert as `insert(row).select().single()` (and asserts on
 * the row it was given), `createOrderRpc(insert, args)` answers the function's rpc with that same insert: the row the
 * route built (`args.p_order`) goes to `insert`, and its `{ data, error }` comes back as the function's
 * `{ data: { order: data } }` or its error. No ceiling is reached in such a test (the ceilings have their own tests:
 * orders-ceilings.test.ts, order-ceilings.test.ts and the Postgres one).
 *
 * The result is what supabase-js's `rpc()` returns: awaitable, with `.abortSignal()`.
 */
type InsertResult = { data: unknown; error: unknown }
type InsertStub = (row: Record<string, unknown>) => { select: () => { single: () => PromiseLike<InsertResult> | InsertResult } }

export const CREATE_ORDER_RPC = 'create_order_within_ceilings'

export function rpcResult<T>(work: () => PromiseLike<T> | T) {
  let started: Promise<T> | null = null
  const run = () => (started ??= Promise.resolve().then(work))
  return {
    abortSignal: (_signal: AbortSignal) => run(),
    then<R1, R2>(onOk?: (v: T) => R1 | PromiseLike<R1>, onErr?: (e: unknown) => R2 | PromiseLike<R2>) {
      return run().then(onOk, onErr)
    },
  }
}

export function createOrderRpc(insert: InsertStub, args: Record<string, unknown>) {
  return rpcResult(async () => {
    const { data, error } = await insert(args.p_order as Record<string, unknown>).select().single()
    return error ? { data: null, error } : { data: { order: data }, error: null }
  })
}
