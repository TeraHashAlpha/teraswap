/**
 * [chore/production-schema-drift-guard] The code may only name `orders` columns that PRODUCTION has.
 *
 * Why: on 2026-12-04 the owner found that production's `orders` had no `error` column, although
 * contracts/order-engine/schema.sql declares it. The order reads name it (PR #709), so both attempts failed with
 * 42703 and the site could not read orders from the server. Every test and audit ran against a database built from
 * schema.sql, which has the column.
 *
 * supabase/production-columns/orders.json is the column list READ FROM PRODUCTION (date and SQL inside the file).
 * The names the code uses are collected from the code (orders-columns.ts), never listed here by hand.
 * When this fails: refresh the snapshot (docs/Runbooks/EXECUTOR-OPERATIONS.md § 10), do not add the name by hand.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { ORDER_READ_COLUMNS } from '../../src/app/api/orders/order-read-columns'
import { collectOrdersColumns, creationFunctionInsert, repoSources, type Site, type SourceFile } from './orders-columns'

const ROOT = path.resolve(__dirname, '../..')
const snapshot = JSON.parse(fs.readFileSync(path.join(ROOT, 'supabase/production-columns/orders.json'), 'utf8')) as {
  table: string
  readOn: string
  sql: string
  columns: string[]
}

/** Every place the repository names an `orders` column: the read list, the code's requests, the creation function. */
function allSites(): { sites: Site[]; unresolved: string[] } {
  const { sites, unresolved } = collectOrdersColumns(repoSources(ROOT))
  const readList: Site = { file: 'src/app/api/orders/order-read-columns.ts', line: 0, op: 'select', columns: [...ORDER_READ_COLUMNS] }
  return { sites: [readList, creationFunctionInsert(ROOT), ...sites], unresolved }
}

const notInProduction = (sites: Site[], columns: readonly string[]): string[] =>
  sites.flatMap((s) => s.columns.filter((c) => !columns.includes(c)).map((c) => `${c} (${s.op}, ${s.file}:${s.line})`))

describe('orders: the code names only columns production has', () => {
  const collected = allSites()
  const keeper = collected.sites.filter((s) => s.file.startsWith('contracts/order-engine/executor/'))
  const columnsOf = (sites: Site[]) => new Set(sites.flatMap((s) => s.columns))

  it('the snapshot is a dated read of production with the SQL that produces it', () => {
    expect(snapshot.table).toBe('orders')
    expect(snapshot.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(snapshot.sql).toMatch(/^select .*information_schema\.columns.*table_name = 'orders'.*;$/)
    expect(new Set(snapshot.columns).size).toBe(snapshot.columns.length)
  })

  it('every column the code names is in the production snapshot', () => {
    expect(notInProduction(collected.sites, snapshot.columns)).toEqual([])
  })

  it('every request on orders could be read from the code (an unreadable one is a failure, never skipped)', () => {
    expect(collected.unresolved).toEqual([])
  })

  it('not vacuous: the read list, the keeper PATCHes, the creation insert and the cancel PATCH were all reached', () => {
    // Keeper: each of these is written by a different patch builder or call chain, so each proves one was followed.
    const patched = columnsOf(keeper.filter((s) => s.op === 'update'))
    for (const c of [
      'status', 'error', 'consecutive_failures', 'last_attempt_at', 'last_infra_miss_at', 'last_infra_miss_reason',
      'dca_executed', 'dca_last_exec', 'tx_hash', 'executed_at', 'updated_at',
    ]) expect(patched, c).toContain(c)
    expect(keeper.filter((s) => s.op === 'update').length).toBeGreaterThanOrEqual(8)
    // The keeper inserts no order.
    expect(keeper.filter((s) => s.op === 'insert')).toEqual([])

    const route = collected.sites.filter((s) => s.file === 'src/app/api/orders/route.ts')
    const newRow = route.find((s) => s.op === 'insert')
    expect(newRow?.columns).toEqual(expect.arrayContaining(['signature', 'order_data', 'floor_tier', 'floor_ack_at', 'chain_id']))
    const fn = collected.sites.find((s) => s.file.startsWith('supabase/migrations/'))
    expect(fn?.op).toBe('insert')
    expect(fn?.columns.length).toBeGreaterThanOrEqual(25)

    const cancel = collected.sites.filter((s) => s.file === 'src/app/api/orders/[id]/route.ts' && s.op === 'update')
    expect(cancel).toHaveLength(1)
    expect(cancel[0].columns.sort()).toEqual(['chain_id', 'id', 'status', 'wallet'])

    // Reads outside the orders routes: an embed from order_executions and a filter on a query kept in a variable.
    const history = collected.sites.filter((s) => s.file === 'src/app/api/history/route.ts')
    expect(columnsOf(history)).toContain('token_in_decimals')
    const stats = collected.sites.filter((s) => s.file === 'src/app/api/orders/stats/route.ts')
    expect(columnsOf(stats)).toContain('status')
    expect(columnsOf(keeper.filter((s) => s.op === 'select'))).toContain('order_hash')
  })
})

// ── The collector itself: what it must catch, and what it must refuse to skip ────────────────────────────────────
describe('the collector', () => {
  const keeperFile = (text: string, name = 'x.js'): SourceFile => ({ file: `contracts/order-engine/executor/${name}`, text })
  const srcFile = (text: string, name = 'x.ts'): SourceFile => ({ file: `src/lib/${name}`, text })
  const named = (...files: SourceFile[]) => {
    const got = collectOrdersColumns(files)
    return { columns: [...new Set(got.sites.flatMap((s) => s.columns))].sort(), unresolved: got.unresolved }
  }

  it('follows a keeper PATCH through a builder in another file, a parameter, a spread and a later assignment', () => {
    const got = named(
      keeperFile(
        'import { build } from "./b.js"\n' +
          'async function patchRow(id, patch) { await supabaseFetch(`orders?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(patch) }) }\n' +
          'async function a(id) { await patchRow(id, build(1)) }\n' +
          'async function b(id) { const p = { two: 2, ...(id ? { three: 3 } : {}) }; p.four = 4; await patchRow(id, p) }\n',
      ),
      keeperFile('export function build(n) { return { one: n } }', 'b.js'),
    )
    expect(got).toEqual({ columns: ['four', 'id', 'one', 'three', 'two'], unresolved: [] })
  })

  it('reads the columns of a keeper query string, its conditional fragments included', () => {
    const got = named(keeperFile('supabaseFetch(`orders?aa=eq.${x}&or=(bb.gt.${y},and(cc.eq.1,dd.lt.2))&order=ee.asc&select=ff,gg${z ? `&hh=is.null` : ""}`)'))
    expect(got).toEqual({ columns: ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh'], unresolved: [] })
  })

  it('refuses a keeper write whose body or table it cannot read', () => {
    expect(named(keeperFile('supabaseFetch("orders?id=eq.1", { method: "PATCH", body: JSON.stringify(makeIt()) })')).unresolved).toHaveLength(1)
    expect(named(keeperFile('supabaseFetch("orders?id=eq.1", { method: "PATCH", body: JSON.stringify({ [k]: 1 }) })')).unresolved).toHaveLength(1)
    expect(named(keeperFile('supabaseFetch("orders?id=eq.1", opts)')).unresolved).toHaveLength(1)
    expect(named(keeperFile('supabaseFetch(path)')).unresolved).toHaveLength(1)
    expect(named(keeperFile('supabaseFetch(`orders?${filter}`)')).unresolved).toHaveLength(1)
    expect(named(keeperFile('send(`orders?select=aa`)')).unresolved).toHaveLength(1)
  })

  it('reads a src chain: select, filters, writes, an embed, and filters added to a query kept in a variable', () => {
    const got = named(
      srcFile(
        "const T = 'orders'\n" +
          "function q() { let s = db.from(T).select('aa, bb'); if (w) s = s.eq('cc', w); return s }\n" +
          "q().in('dd', [1]).then((r) => r)\n" +
          "db.from('orders').update({ ee: 1 }).eq('ff', 1).select('gg')\n" +
          "db.from('order_executions').select('id, orders!inner(hh,ii)').eq('orders.jj', 1)\n" +
          "const sig = list.map((t) => `kk.ilike.${t}`).join(',')\n" +
          "db.from('orders').select('id').or(sig)\n",
      ),
    )
    expect(got).toEqual({ columns: ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh', 'id', 'ii', 'jj', 'kk'], unresolved: [] })
  })

  it('refuses a src chain it cannot read, and a method it does not know', () => {
    expect(named(srcFile("db.from('orders').select(cols)")).unresolved).toHaveLength(1)
    expect(named(srcFile("db.from('orders').update(body)")).unresolved).toHaveLength(1)
    expect(named(srcFile("db.from(tableFor(k)).update({ a: 1 })")).unresolved).toHaveLength(1)
    expect(named(srcFile("db.from('orders').select('id').somethingNew('x')")).unresolved).toHaveLength(1)
  })

  it('a column production lacks is reported with its file and line', () => {
    const got = collectOrdersColumns([keeperFile('\nsupabaseFetch("orders?id=eq.1", { method: "PATCH", body: JSON.stringify({ nope: 1 }) })')])
    expect(notInProduction(got.sites, ['id'])).toEqual(['nope (update, contracts/order-engine/executor/x.js:2)'])
  })
})
