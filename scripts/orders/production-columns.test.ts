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
import { collectKeeperTableColumns, collectOrdersColumns, creationFunctionInsert, migrationTableColumns, repoSources, type Site, type SourceFile } from './orders-columns'

const ROOT = path.resolve(__dirname, '../..')
// [goal 158b §6] The sources are read ONCE per file run and shared by every test of this file. Before, the file read
// them four times, and the basket_id test read and parsed all of them again inside its own body: 576 files, over 5 s
// on the CI runner (CI / full-suite on e3b7a76b, "Test timed out in 5000ms"). That test is given the keeper folder only.
const SOURCES = repoSources(ROOT)
const KEEPER_PREFIX = 'contracts/order-engine/executor/'
const KEEPER_SOURCES = SOURCES.filter((f) => f.file.startsWith(KEEPER_PREFIX))
const snapshot = JSON.parse(fs.readFileSync(path.join(ROOT, 'supabase/production-columns/orders.json'), 'utf8')) as {
  table: string
  readOn: string
  sql: string
  columns: string[]
}

/** Every place the repository names an `orders` column: the read list, the code's requests, the creation function. */
function allSites(): { sites: Site[]; unresolved: string[] } {
  const { sites, unresolved } = collectOrdersColumns(SOURCES)
  const readList: Site = { file: 'src/app/api/orders/order-read-columns.ts', line: 0, op: 'select', columns: [...ORDER_READ_COLUMNS] }
  return { sites: [readList, creationFunctionInsert(ROOT), ...sites], unresolved }
}

const notInProduction = (sites: Site[], columns: readonly string[]): string[] =>
  sites.flatMap((s) => s.columns.filter((c) => !columns.includes(c)).map((c) => `${c} (${s.op}, ${s.file}:${s.line})`))

const ALL_SITES = allSites()
// [goal 187 round 1b] The keeper folder's own collection, also made ONCE per file run. Two tests below each made it inside
// their own body, against the 5 s limit of a test ("Test timed out in 5000ms" in CI / full-suite on 529c7d05).
const KEEPER_COLLECTED = collectOrdersColumns(KEEPER_SOURCES)

describe('orders: the code names only columns production has', () => {
  const collected = ALL_SITES
  const keeper = collected.sites.filter((s) => s.file.startsWith(KEEPER_PREFIX))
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
    // [goal 184 C2] CHANGED EXPECTATION: 7 KEEPER PATCH SITES, NOT 8. updateOrderStatus NO LONGER SENDS ITS OWN PATCH: ITS BODY
    // REACHES patchOrderRow'S SITE THROUGH moveOrderStatus (executor.js), WHERE THE COLUMNS ABOVE ARE STILL EACH FOUND.
    expect(keeper.filter((s) => s.op === 'update').length).toBeGreaterThanOrEqual(7)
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

// ── [goal 158 details C.4] The Split DCA tables ──────────────────────────────────────────────────────────────────
// Every column the keeper reads or writes on `baskets` and `basket_ticks` is named where the collector reads it, and
// must be in that table's snapshot. Migration 20261116120000 is applied in production and both snapshots are reads of
// it (the owner's reads of 2026-12-16, goal 180); the guard would still accept the not-in-production state, for these
// two tables ONLY. The keeper never names `orders.basket_id` (owner answer 3, 2026-12-08: it is read from `select=*`
// rows only).
const BASKET_TABLES = ['baskets', 'basket_ticks']
const NOT_IN_PRODUCTION = 'NOT in production yet (migration 20261116120000 not applied)'
const BASKETS_MIGRATION = 'supabase/migrations/20261116120000_baskets_split_dca.sql'
type TableSnapshot = { table: string; inProduction?: boolean; status?: string; readOn: string | null; sql: string; columns: string[] }
const readSnapshot = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, 'supabase/production-columns', file), 'utf8')) as TableSnapshot

describe.each(BASKET_TABLES)('%s: the keeper names only columns its snapshot has', (table) => {
  const snap = readSnapshot(`${table}.json`)
  const collected = collectKeeperTableColumns(SOURCES, table)

  it('the snapshot is a dated read of production, or marked not in production with the migration\'s own columns', () => {
    expect(snap.table).toBe(table)
    expect(snap.sql).toMatch(new RegExp(`^select .*information_schema\\.columns.*table_name = '${table}'.*;$`))
    expect(new Set(snap.columns).size).toBe(snap.columns.length)
    if (snap.inProduction === false) {
      expect(snap.status).toBe(NOT_IN_PRODUCTION)
      expect(snap.readOn).toBeNull()
      expect(snap.columns).toEqual(migrationTableColumns(ROOT, BASKETS_MIGRATION, table))
    } else {
      expect(snap.inProduction).toBe(true)
      expect(snap.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })

  it('every column the keeper names on it is in the snapshot', () => {
    expect(notInProduction(collected.sites, snap.columns)).toEqual([])
  })

  it('every request on it could be read from the code (an unreadable one is a failure, never skipped)', () => {
    expect(collected.unresolved).toEqual([])
  })

  it('not vacuous: the keeper\'s reads and writes on it were reached', () => {
    const columnsOf = (op: string) => new Set(collected.sites.filter((s) => s.op === op).flatMap((s) => s.columns))
    if (table === 'baskets') {
      for (const c of ['id', 'created_at', 'chain_id', 'status', 't0', 'cadence_s', 'stable_leg', 'leg0_order_hash', 'leg2_n']) expect(columnsOf('select'), c).toContain(c)
      expect([...columnsOf('update')].sort()).toEqual(['chain_id', 'id', 'status'])
    } else {
      for (const c of ['basket_id', 'tick', 'picks', 'next_state', 'leg1_price']) expect(columnsOf('select'), c).toContain(c)
      expect([...columnsOf('insert')].sort()).toEqual(
        ['band_add', 'basket_id', 'decided_at', 'idle_reason', 'leg0_price', 'leg0_price_source', 'leg1_price', 'leg1_price_source',
          'leg2_price', 'leg2_price_source', 'next_state', 'per_leg', 'picks', 'tick'].sort(),
      )
    }
  })
})

// [goal 180] The owner read the three tables from the live database on 2026-12-16: the Split DCA migration is applied.
// A record that still says otherwise is stale.
describe('migration 20261116120000 is recorded as applied in production', () => {
  it.each(BASKET_TABLES)('%s is a read of production holding every column the migration creates', (table) => {
    const snap = readSnapshot(`${table}.json`)
    const created = migrationTableColumns(ROOT, BASKETS_MIGRATION, table)
    expect(created.length).toBeGreaterThan(10)
    expect(snap.inProduction).toBe(true)
    expect(snap.readOn! >= '2026-12-16').toBe(true)
    expect(snap.columns).toEqual(expect.arrayContaining(created))
  })

  it('orders has basket_id, the column that migration adds to it', () => {
    expect(snapshot.readOn >= '2026-12-16').toBe(true)
    expect(snapshot.columns).toContain('basket_id')
  })
})

describe('the not-in-production state is for the two Split DCA tables only', () => {
  it('orders.json is a read of production (no inProduction marker), and only baskets and basket_ticks carry one', () => {
    expect(Object.hasOwn(snapshot, 'inProduction')).toBe(false)
    for (const file of fs.readdirSync(path.join(ROOT, 'supabase/production-columns'))) {
      const s = readSnapshot(file)
      if (Object.hasOwn(s, 'inProduction') && s.inProduction !== true) expect(BASKET_TABLES).toContain(s.table)
    }
  })

  it('the keeper never names orders.basket_id (owner answer 3: it reads it from select=* rows only)', () => {
    // [goal 158b §6] only what it needs: the keeper folder's files, read and collected once, above
    const keeper = KEEPER_COLLECTED.sites
    expect(keeper.flatMap((s) => s.columns)).not.toContain('basket_id')
  })

  it('[158b §6] that test reads the keeper folder only and loses nothing by it; the file reads the sources once', () => {
    expect(KEEPER_SOURCES.length).toBeGreaterThan(0)
    expect(KEEPER_SOURCES.length).toBeLessThan(SOURCES.length)
    expect(KEEPER_SOURCES.every((f) => f.file.startsWith(KEEPER_PREFIX))).toBe(true)
    // the keeper folder alone gives exactly the keeper's sites of the whole collection (the keeper imports nothing
    // outside its folder), so the narrower input checks the same requests
    const own = KEEPER_COLLECTED
    expect(own.unresolved).toEqual([])
    expect(own.sites).toEqual(ALL_SITES.sites.filter((s) => s.file.startsWith(KEEPER_PREFIX)))
    expect(own.sites.length).toBeGreaterThan(0)
    // one read of the sources in this file (the import line names the function without a call)
    const self = fs.readFileSync(path.join(ROOT, 'scripts/orders/production-columns.test.ts'), 'utf8')
    expect(self.match(/repoSources\(/g)).toHaveLength(1)
  })

  it('the basket collector refuses what it cannot read, as the orders one does', () => {
    const keeperFile = (text: string): SourceFile => ({ file: 'contracts/order-engine/executor/x.js', text })
    expect(collectKeeperTableColumns([keeperFile('supabaseFetch(`baskets?${filter}`)')], 'baskets').unresolved).toHaveLength(1)
    expect(collectKeeperTableColumns([keeperFile('send(`baskets?select=id`)')], 'baskets').unresolved).toHaveLength(1)
    expect(collectKeeperTableColumns([keeperFile('supabaseFetch("basket_ticks", { method: "POST", body: JSON.stringify(row) })')], 'basket_ticks').unresolved).toHaveLength(1)
    expect(collectKeeperTableColumns([{ file: 'src/lib/x.ts', text: "db.from('baskets').select('id')" }], 'baskets').unresolved).toHaveLength(1)
    const got = collectKeeperTableColumns([keeperFile('supabaseFetch(`baskets?aa=eq.1&and=(or(bb.eq.2,cc.gte.3))&select=dd,ee&order=ff.asc`)')], 'baskets')
    expect([...new Set(got.sites.flatMap((s) => s.columns))].sort()).toEqual(['aa', 'bb', 'cc', 'dd', 'ee', 'ff'])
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
