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
import {
  basketFunctionInsert, collectKeeperTableColumns, collectOrdersColumns, creationFunctionInsert, migrationTableColumns, repoSources, type Site, type SourceFile,
} from './orders-columns'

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

/**
 * Every place the repository names an `orders` column: the read list, the code's requests, the creation function, and
 * [goal 188] the leg INSERT of the basket creation function.
 */
function allSites(): { sites: Site[]; unresolved: string[] } {
  const { sites, unresolved } = collectOrdersColumns(SOURCES)
  const readList: Site = { file: 'src/app/api/orders/order-read-columns.ts', line: 0, op: 'select', columns: [...ORDER_READ_COLUMNS] }
  return { sites: [readList, creationFunctionInsert(ROOT), basketFunctionInsert(ROOT, 'orders'), ...sites], unresolved }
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
// [goal 188] Made ONCE per table and file run: the keeper's requests, the site's chains (GET /api/baskets), the row
// POST /api/baskets hands over, and the basket creation function's INSERT on that table.
const BASKET_INSERT = basketFunctionInsert(ROOT, 'baskets')
const BASKET_COLLECTED: Record<string, { sites: Site[]; unresolved: string[] }> = Object.fromEntries(BASKET_TABLES.map((table) => {
  const found = collectKeeperTableColumns(SOURCES, table)
  return [table, table === 'baskets' ? { ...found, sites: [BASKET_INSERT, ...found.sites] } : found]
}))

describe.each(BASKET_TABLES)('%s: the keeper and the site name only columns its snapshot has', (table) => {
  const snap = readSnapshot(`${table}.json`)
  const collected = BASKET_COLLECTED[table]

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
    // [GOAL 188] CHANGED: THIS TEST NOW LOOKS AT THE KEEPER'S SITES ONLY (THE COLLECTION ALSO HOLDS THE SITE'S READS AND
    // THE CREATION INSERT SINCE GOAL 188, WHICH WOULD OTHERWISE SATISFY IT); ITS EXPECTED COLUMNS ARE UNCHANGED. THE
    // SITE'S OWN REQUESTS ARE CHECKED IN THE GOAL 188 BLOCK BELOW.
    const keeperSites = collected.sites.filter((s) => s.file.startsWith(KEEPER_PREFIX))
    const columnsOf = (op: string) => new Set(keeperSites.filter((s) => s.op === op).flatMap((s) => s.columns))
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
    // [GOAL 188] EXPECTATION CHANGED: A SUPABASE-JS CHAIN ON baskets WITH A WRITTEN-OUT SELECT LIST IS NOW READ (ITS
    // COLUMNS ARE CHECKED AGAINST THE SNAPSHOT), NOT RETURNED AS "NOT READ BY THIS GUARD YET". THE CHAINS IT CANNOT READ
    // ARE STILL REFUSED: THE GOAL 188 BLOCK BELOW.
    const srcChain = collectKeeperTableColumns([{ file: 'src/lib/x.ts', text: "db.from('baskets').select('id')" }], 'baskets')
    expect(srcChain).toEqual({ sites: [{ file: 'src/lib/x.ts', line: 1, op: 'select', columns: ['id'] }], unresolved: [] })
    const got = collectKeeperTableColumns([keeperFile('supabaseFetch(`baskets?aa=eq.1&and=(or(bb.eq.2,cc.gte.3))&select=dd,ee&order=ff.asc`)')], 'baskets')
    expect([...new Set(got.sites.flatMap((s) => s.columns))].sort()).toEqual(['aa', 'bb', 'cc', 'dd', 'ee', 'ff'])
  })
})

// ── [goal 188] The site's requests on the Split DCA tables: GET /api/baskets' reads, POST /api/baskets' one write ──
describe('[goal 188] the site on baskets, basket_ticks and orders', () => {
  const READ_FILE = 'src/lib/basket/read.ts'
  const CREATE_FILE = 'src/lib/basket/create.ts'
  const ORDERS_INSERT = basketFunctionInsert(ROOT, 'orders')
  const columnsAt = (sites: Site[], file: string, op: string) => new Set(sites.filter((s) => s.file === file && s.op === op).flatMap((s) => s.columns))
  const srcFile = (text: string): SourceFile => ({ file: 'src/lib/x.ts', text })
  const unread = (table: string, text: string) => collectKeeperTableColumns([srcFile(text)], table).unresolved

  it('GET /api/baskets: its three reads were reached and every column they name is in production', () => {
    const baskets = columnsAt(BASKET_COLLECTED.baskets.sites, READ_FILE, 'select')
    for (const c of ['id', 'wallet', 'chain_id', 'created_at', 'status', 't0', 'cadence_s', 'cycles', 'first_buy', 'leg0_order_hash', 'leg2_n']) {
      expect(baskets, c).toContain(c)
    }
    const ticks = columnsAt(BASKET_COLLECTED.basket_ticks.sites, READ_FILE, 'select')
    for (const c of ['basket_id', 'tick', 'decided_at', 'leg0_price', 'leg2_price_source', 'picks', 'idle_reason']) expect(ticks, c).toContain(c)
    const legs = columnsAt(ALL_SITES.sites, READ_FILE, 'select')
    for (const c of ['basket_id', 'wallet', 'order_hash', 'status', 'dca_executed', 'dca_last_exec', 'last_infra_miss_reason', 'last_infra_miss_at']) {
      expect(legs, c).toContain(c)
    }
    // never a signature or order_data
    expect([...legs].filter((c) => c === 'signature' || c === 'order_data')).toEqual([])
    expect(notInProduction(BASKET_COLLECTED.baskets.sites, readSnapshot('baskets.json').columns)).toEqual([])
    expect(notInProduction(BASKET_COLLECTED.basket_ticks.sites, readSnapshot('basket_ticks.json').columns)).toEqual([])
    expect(notInProduction(ALL_SITES.sites, snapshot.columns)).toEqual([])
  })

  it('POST /api/baskets: the rows the route hands over are exactly the columns the function inserts, all in production', () => {
    // the basket row: every column of the INSERT but status (the function writes 'active'), and nothing else
    const basketRow = columnsAt(BASKET_COLLECTED.baskets.sites, CREATE_FILE, 'insert')
    expect([...basketRow].sort()).toEqual(BASKET_INSERT.columns.filter((c) => c !== 'status').sort())
    // the leg rows: orderRow's columns (status 'active' included; the function writes 'active' itself) are every column
    // of the INSERT but basket_id (the function writes the new basket's id), and nothing else
    const legRows = columnsAt(ALL_SITES.sites, CREATE_FILE, 'insert')
    expect([...legRows].sort()).toEqual(ORDERS_INSERT.columns.filter((c) => c !== 'basket_id').sort())
    // the leg INSERT writes what POST /api/orders' creation function writes, plus basket_id
    expect([...ORDERS_INSERT.columns].sort()).toEqual([...creationFunctionInsert(ROOT).columns, 'basket_id'].sort())
    expect(BASKET_INSERT.columns.length).toBeGreaterThanOrEqual(25)
    expect(notInProduction([BASKET_INSERT], readSnapshot('baskets.json').columns)).toEqual([])
    expect(notInProduction([ORDERS_INSERT], snapshot.columns)).toEqual([])
  })

  it('the negative control: a column production lacks, in each new place, is reported', () => {
    expect(notInProduction([BASKET_INSERT], readSnapshot('baskets.json').columns.filter((c) => c !== 'leg1_n'))).toEqual([
      `leg1_n (insert, ${BASKET_INSERT.file}:${BASKET_INSERT.line})`,
    ])
    expect(notInProduction([ORDERS_INSERT], snapshot.columns.filter((c) => c !== 'basket_id'))).toEqual([
      `basket_id (insert, ${ORDERS_INSERT.file}:${ORDERS_INSERT.line})`,
    ])
    const ticks = BASKET_COLLECTED.basket_ticks.sites.filter((s) => s.file === READ_FILE)
    expect(notInProduction(ticks, readSnapshot('basket_ticks.json').columns.filter((c) => c !== 'idle_reason'))).toHaveLength(1)
  })

  it('reads a site chain on a basket table, and refuses one it cannot read', () => {
    const got = collectKeeperTableColumns([srcFile(
      "const T = 'basket_ticks'\n" +
        "db.from(T).select('aa, bb').eq('cc', 1).order('dd', { ascending: false }).limit(2)\n" +
        "db.from('orders').select('ee, basket_ticks(ff)').eq('basket_ticks.gg', 1)\n",
    )], 'basket_ticks')
    expect({ columns: [...new Set(got.sites.flatMap((s) => s.columns))].sort(), unresolved: got.unresolved }).toEqual({
      columns: ['aa', 'bb', 'cc', 'dd', 'ff', 'gg'], unresolved: [],
    })
    expect(unread('baskets', "db.from('baskets').select(cols)")).toHaveLength(1)
    expect(unread('baskets', "db.from('baskets').select('id').eq(col, 1)")).toHaveLength(1)
    expect(unread('baskets', "db.from('baskets').update(body)")).toHaveLength(1)
    expect(unread('baskets', "db.from('baskets').select('id').somethingNew('x')")).toHaveLength(1)
    expect(unread('baskets', "db.from(tableFor(k)).select('id')")).toHaveLength(1)
    // the row handed to the creation function: a computed key, or no row at all
    expect(unread('baskets', "const basket = {}\nbasket[`leg${i}_n`] = 1\ncreateBasketWithinCeilings(db, { basket, orders })")).toHaveLength(1)
    expect(unread('baskets', 'createBasketWithinCeilings(db)')).toHaveLength(1)
    expect(unread('baskets', 'createBasketWithinCeilings(db, { basket: {}, orders })')).toHaveLength(1)
    // the leg rows, through a .map callback, and refused when the callback cannot be read
    const legs = collectOrdersColumns([srcFile('const orders = xs.map((x) => ({ aa: x, bb: 1 }))\ncreateBasketWithinCeilings(db, { basket: {}, orders })')])
    expect(legs).toEqual({ sites: [{ file: 'src/lib/x.ts', line: 2, op: 'insert', columns: ['aa', 'bb'] }], unresolved: [] })
    expect(collectOrdersColumns([srcFile('const orders = xs.map(build)\ncreateBasketWithinCeilings(db, { basket: {}, orders })')]).unresolved).toHaveLength(1)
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
