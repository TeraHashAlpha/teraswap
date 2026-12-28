/**
 * [goal 201 R4] The logic of check-order-decimals.ts, with the database read and the chain read handed in.
 */
import { NATIVE_ETH } from '@/lib/constants'

/** The statuses of an order the keeper can still execute (it also moves an `executing` row back to `active`). */
export const EXECUTABLE_STATUSES = ['active', 'executing'] as const
export const ROW_COLUMNS = 'id,chain_id,token_in,token_out,token_in_decimals,token_out_decimals'
export const PAGE_SIZE = 500
export const REQUIRED_ENV = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'RPC_URL_1', 'RPC_URL_8453', 'RPC_URL_42161'] as const

export interface OrderRow {
  id: string
  chain_id: number
  token_in: string
  token_out: string
  token_in_decimals: number | null
  token_out_decimals: number | null
}

/** The required names that are unset or empty. */
export const missingEnv = (env: Record<string, string | undefined>): string[] => REQUIRED_ENV.filter((name) => !env[name])

/** The part of supabase-js this script uses: one read, no write. */
export interface OrdersReadDb {
  from(table: 'orders'): {
    select(columns: string): {
      in(column: 'status', values: readonly string[]): {
        gt(column: 'id', value: string): {
          order(column: 'id', o: { ascending: true }): { limit(n: number): PromiseLike<{ data: unknown[] | null; error: unknown }> }
        }
      }
    }
  }
}

/** Every executable order, by id. Pages until an empty one, so a server that caps a page lower cannot cut the list. */
export async function readExecutableOrders(db: OrdersReadDb): Promise<OrderRow[] | null> {
  let rows: OrderRow[] = []
  let after = '00000000-0000-0000-0000-000000000000'
  for (;;) {
    const { data, error } = await db.from('orders').select(ROW_COLUMNS).in('status', EXECUTABLE_STATUSES).gt('id', after).order('id', { ascending: true }).limit(PAGE_SIZE)
    if (error || !data) return null
    if (data.length === 0) return rows
    rows = [...rows, ...(data as OrderRow[])]
    after = rows[rows.length - 1].id
  }
}

export interface Deps {
  db: OrdersReadDb
  chainIds: readonly number[]
  /** The token's decimals() on that chain, or null when it could not be read. */
  readDecimals: (token: string, chainId: number) => Promise<number | null>
  out: (line: string) => Promise<void>
  err: (line: string) => void
}

/** 0: every row checked and equal. 1: a row differs, or one could not be checked. 2: the orders could not be read. */
export async function run({ db, chainIds, readDecimals, out, err }: Deps): Promise<0 | 1 | 2> {
  const rows = await readExecutableOrders(db)
  if (rows === null) {
    err('check-order-decimals: the orders could not be read')
    return 2
  }
  const known = new Map<string, number | null>()
  const onChain = async (token: string, chainId: number): Promise<number | null> => {
    const address = token.toLowerCase()
    if (address === NATIVE_ETH.toLowerCase()) return 18 // not a contract; an old v2 row may name it as its output
    const key = `${chainId}:${address}`
    if (!known.has(key)) known.set(key, chainIds.includes(chainId) ? await readDecimals(address, chainId) : null)
    return known.get(key) ?? null
  }
  let differ = 0
  let unchecked = 0
  for (const row of rows) {
    const stored = [row.token_in_decimals, row.token_out_decimals]
    const chain = [await onChain(row.token_in, row.chain_id), await onChain(row.token_out, row.chain_id)]
    if (chain.includes(null)) unchecked += 1
    if (chain.every((value, leg) => value === null || value === stored[leg])) continue
    differ += 1
    await out(JSON.stringify({ order: row.id.slice(0, 8), chain: row.chain_id, tokenIn: row.token_in, tokenOut: row.token_out, stored, onChain: chain }))
  }
  for (const [key, value] of known) if (value === null) err(`unreadable: decimals() of ${key} (chain:token)`)
  err(`checked ${rows.length} executable orders: ${differ} differ, ${unchecked} not fully checked`)
  return differ + unchecked > 0 ? 1 : 0
}
