/**
 * [goal 193] What the KEEPER writes on a Split DCA leg, run from the keeper's own code (READ only), for the tests of a
 * cancelled basket:
 *   - lock(orderId): executor.js lockOrder, sliced from the shipped file (order-status.js lockAnswer reads its answer);
 *   - recordFill(row, txHash): the record of a confirmed DCA fill, sliced from the shipped file: the order patch
 *     (nextOrderStatus …), legRowFirst (a leg's execution row is written before its order patch), fillWrites,
 *     patchFillRow and patchOrderRow (the write of PR #796 that never moves a row out of `cancelled`), with
 *     record-execution.js and retry-policy.js imported.
 * executor.js runs main() on import, so it cannot be imported (as keeper-order-struct.ts). Each slice's start must occur
 * exactly once in the file, so a rewrite of a block fails here instead of testing stale text.
 *
 * Their one dependency on a database is `supabaseFetch(path, options)`. postgrest(store) is that function over a small
 * PostgREST double: only the request shapes these writes send (any other throws), answered by memoryStore (plain arrays)
 * or pgStore (a scratch Postgres, through psql).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createLegIndex } from '../../contracts/order-engine/executor/basket-legs.js'
import { lockAnswer } from '../../contracts/order-engine/executor/order-status.js'
import { buildExecutionRow, decodeOrderExecuted, nextOrderStatus, recordExecutionRow } from '../../contracts/order-engine/executor/record-execution.js'
import {
  createRetryStateAvailability, isInfraMissColumnRejection, resetRetryStateFields, stripInfraMissColumns, stripRetryStateColumns,
} from '../../contracts/order-engine/executor/retry-policy.js'
import { psql } from './scratch-pg'

export type Row = Record<string, unknown>
export type SupabaseFetch = (path: string, options?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Response>

// ── the keeper's code ───────────────────────────────────────────────────────────────────────────────────────────────

const SRC = readFileSync(resolve(__dirname, '../../contracts/order-engine/executor/executor.js'), 'utf8')
function slice(from: string, to: string, withEnd = false): string {
  const a = SRC.indexOf(from)
  if (a < 0 || SRC.indexOf(from, a + 1) >= 0) throw new Error(`executor.js must hold exactly one: ${from}`)
  const b = SRC.indexOf(to, a + from.length)
  if (b < 0) throw new Error(`executor.js: the end of the block is not where it was: ${from}`)
  return SRC.slice(a, withEnd ? b + to.length : b)
}
const FUNCTION_END = '\n}\n'
/** The blocks, as shipped. */
export const KEEPER_WRITE_BLOCKS = {
  lockOrder: slice('async function lockOrder(orderId) {', FUNCTION_END, true),
  fillWrites: slice('function fillWrites() {', FUNCTION_END, true),
  legRowFirst: slice('async function legRowFirst(', FUNCTION_END, true),
  // patchOrderRow, its sensor and its flag, then FILL_MAY_MOVE, FILL_KEEPS_STATUS and patchFillRow
  patches: slice('const retryStateAvailability = createRetryStateAvailability()', '// [chore/dca-resilience] Single failure handler'),
  // the DCA branch of the confirmed fill: the order patch and its write
  dcaFill: slice('          const next = nextOrderStatus(dbOrder)', '        } else {\n          // Limit / Stop-Loss: single execution'),
}

const DEPS = [
  'supabaseFetch', 'CHAIN_ID', 'log', 'console', 'alertOps', 'redactError', 'basketLegs', 'basketCycle', 'lockAnswer', 'buildExecutionRow', 'decodeOrderExecuted',
  'nextOrderStatus', 'recordExecutionRow', 'createRetryStateAvailability', 'isInfraMissColumnRejection', 'resetRetryStateFields', 'stripInfraMissColumns',
  'stripRetryStateColumns', 'RETRY_STATE_COLUMNS_MISSING_ALERT', 'TIER_WARN_THRESHOLD',
]
const build = new Function(
  ...DEPS,
  `${KEEPER_WRITE_BLOCKS.lockOrder}
${KEEPER_WRITE_BLOCKS.fillWrites}
${KEEPER_WRITE_BLOCKS.patches}
${KEEPER_WRITE_BLOCKS.legRowFirst}
async function recordFill(dbOrder, { txHash, receipt, execAddress, now }) {
  const dcaNextBestOut = null
  const dcaNextBestSource = null
  const fill = fillWrites()
${KEEPER_WRITE_BLOCKS.dcaFill}
  return { ok: fill.ok(), rec: fill.legRec }
}
return { lockOrder, recordFill }`,
) as (...deps: unknown[]) => {
  lockOrder: (orderId: string) => Promise<{ locked: boolean; why: string | null }>
  recordFill: (row: Row, fill: { txHash: string; receipt: unknown; execAddress: string; now: string }) => Promise<{ ok: boolean; rec: { recorded: boolean; reason?: string } }>
}

export interface KeeperWrites {
  /** lockOrder: true only when the database moved this one row from `active` to `executing`. */
  lock(orderId: string): Promise<{ locked: boolean; why: string | null }>
  /** The keeper records the confirmed fill `txHash` of `row` (the row as it read it before the send). */
  recordFill(row: Row, txHash: string): Promise<{ ok: boolean; rec: { recorded: boolean; reason?: string } }>
}

export function keeperWrites(supabaseFetch: SupabaseFetch, chainId: number): KeeperWrites {
  const noAlert = async () => {
    throw new Error('the keeper alerted: a write was refused')
  }
  const errors = { error: (...text: unknown[]) => { throw new Error(`the keeper logged an error: ${text.join(' ')}`) } }
  const made = build(
    supabaseFetch, chainId, () => {}, errors, noAlert, (e: unknown) => String(e),
    createLegIndex({ orderHashOf: (row: object) => String((row as Row).order_hash).toLowerCase(), active: () => true }), null,
    lockAnswer, buildExecutionRow, decodeOrderExecuted, nextOrderStatus, recordExecutionRow, createRetryStateAvailability, isInfraMissColumnRejection,
    resetRetryStateFields, stripInfraMissColumns, stripRetryStateColumns, 'retry-state columns missing', 0,
  )
  return {
    lock: (orderId) => made.lockOrder(orderId),
    // no log in the receipt: buildExecutionRow falls back to the per-chunk amount, which no check here reads
    recordFill: (row, txHash) => made.recordFill(row, { txHash, receipt: { status: 'success', logs: [], gasUsed: 1n }, execAddress: `0x${'a3'.repeat(20)}`, now: new Date().toISOString() }),
  }
}

// ── the PostgREST double ────────────────────────────────────────────────────────────────────────────────────────────

/** One condition: the column is one of `values` (`not`: none of them). */
export interface Condition { column: string; not: boolean; values: string[] }
export interface Store {
  select(table: string, where: Condition[], limit: number | null): Promise<Row[]>
  update(table: string, where: Condition[], patch: Row): Promise<Row[]>
  insert(table: string, row: Row): Promise<Row[]>
}

const TABLES = ['orders', 'baskets', 'order_executions']
const NAME = /^[a-z0-9_]+$/

function conditionOf(column: string, text: string): Condition {
  const one = /^eq\.([^,()]+)$/.exec(text)
  if (one) return { column, not: false, values: [one[1]] }
  const many = /^(not\.)?in\.\(([^()]+)\)$/.exec(text)
  if (many) return { column, not: many[1] !== undefined, values: many[2].split(',') }
  throw new Error(`postgrest double: a filter it does not know: ${column}=${text}`)
}

/** `supabaseFetch` over `store`: GET, PATCH and POST with eq / in / not.in filters, `select`, `limit`, and the Prefer values of these writes. */
export function postgrest(store: Store): SupabaseFetch {
  return async (path, options = {}) => {
    const url = new URL(path, 'http://postgrest.test/')
    const table = url.pathname.slice(1)
    if (!TABLES.includes(table)) throw new Error(`postgrest double: a table it does not know: ${table}`)
    const where: Condition[] = []
    let columns: string[] | null = null
    let limit: number | null = null
    for (const [key, value] of url.searchParams) {
      if (!NAME.test(key)) throw new Error(`postgrest double: a parameter it does not know: ${key}`)
      if (key === 'select') columns = value === '*' ? null : value.split(',')
      else if (key === 'limit') limit = Number(value)
      else where.push(conditionOf(key, value))
    }
    const prefer = (options.headers?.Prefer ?? '').split(',').filter(Boolean)
    for (const p of prefer) if (!['return=minimal', 'return=representation', 'return=headers-only', 'count=exact'].includes(p)) throw new Error(`postgrest double: ${p}`)
    const method = options.method ?? 'GET'
    const body = options.body === undefined ? null : (JSON.parse(options.body) as Row)
    if (method !== 'POST' && where.length === 0) throw new Error(`postgrest double: ${method} ${table} with no filter`)
    const rows =
      method === 'GET' ? await store.select(table, where, limit)
        : method === 'PATCH' ? await store.update(table, where, body as Row)
          : method === 'POST' ? await store.insert(table, body as Row)
            : null
    if (rows === null) throw new Error(`postgrest double: ${method}`)
    const shown = rows.map((r) => (columns === null ? r : Object.fromEntries(columns.map((c) => [c, r[c] ?? null]))))
    const range = `${rows.length === 0 ? '*' : `0-${rows.length - 1}`}/${prefer.includes('count=exact') ? rows.length : '*'}`
    const headers = { 'content-range': range }
    if (method === 'GET' || prefer.includes('return=representation')) return new Response(JSON.stringify(shown), { status: method === 'POST' ? 201 : 200, headers })
    return new Response(null, { status: method === 'POST' ? 201 : 204, headers })
  }
}

/** Plain arrays, changed in place. */
export function memoryStore(tables: Record<string, Row[]>): Store {
  const of = (table: string) => tables[table] ?? (tables[table] = [])
  const matching = (table: string, where: Condition[]) => of(table).filter((r) => where.every((c) => c.values.includes(String(r[c.column])) !== c.not))
  return {
    select: async (table, where, limit) => matching(table, where).slice(0, limit ?? undefined),
    update: async (table, where, patch) => matching(table, where).map((r) => Object.assign(r, patch)),
    insert: async (table, row) => {
      const stored = { id: `${table}-${of(table).length + 1}`, ...row }
      of(table).push(stored)
      return [stored]
    },
  }
}

const text = (value: string) => `'${value.replace(/'/g, "''")}'`
const name = (id: string) => {
  if (!NAME.test(id)) throw new Error(`not a column or table name: ${id}`)
  return `"${id}"`
}
/** A scratch Postgres. The statements are the ones PostgREST builds: the body through json_populate_record, the rows returned. */
export function pgStore(dsn: string): Store {
  const run = async (statement: string) => JSON.parse(await psql(dsn, ['-f', '-'], statement)) as Row[]
  const cond = (where: Condition[]) => where.map((c) => `${name(c.column)}::text ${c.not ? 'NOT ' : ''}IN (${c.values.map(text).join(', ')})`).join(' AND ')
  const columnsOf = (row: Row) => Object.keys(row).map(name).join(', ')
  const record = (table: string, row: Row) => `jsonb_populate_record(NULL::${name(table)}, ${text(JSON.stringify(row))}::jsonb)`
  const returned = (change: string) => `WITH changed AS (${change} RETURNING *) SELECT coalesce(jsonb_agg(to_jsonb(changed)), '[]'::jsonb) FROM changed;`
  return {
    select: (table, where, limit) =>
      run(`SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) FROM (SELECT * FROM ${name(table)} WHERE ${cond(where)}${limit === null ? '' : ` LIMIT ${Number(limit)}`}) AS t;`),
    update: (table, where, patch) =>
      run(returned(`UPDATE ${name(table)} SET (${columnsOf(patch)}) = ROW(${Object.keys(patch).map((k) => `(${record(table, patch)}).${name(k)}`).join(', ')}) WHERE ${cond(where)}`)),
    insert: (table, row) => run(returned(`INSERT INTO ${name(table)} (${columnsOf(row)}) SELECT ${columnsOf(row)} FROM ${record(table, row)}`)),
  }
}
