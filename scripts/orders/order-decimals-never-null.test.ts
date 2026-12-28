/**
 * [goal 201 R3] The keeper falls back to 18 when an order row has no decimals (executor.js: the swap route, the new-DCA
 * alert, the basket alert). No row without them can exist, so that fallback is never taken and the keeper is unchanged:
 *   the columns are NOT NULL (schema.sql) and no migration relaxes that;
 *   the two functions that insert orders write both columns, so a null is refused by the database, not defaulted to 18;
 *   nothing else writes them.
 * Measured on postgres:15 with schema.sql and the migrations (docs/feedback/fix-orders-store-chain-decimals.md).
 * If one of these fails, the keeper needs a classified skip instead of the fallback before the change ships.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { basketFunctionInsert, collectOrdersColumns, creationFunctionInsert, repoSources } from './orders-columns'

const ROOT = path.resolve(__dirname, '../..')
const DECIMALS = ['token_in_decimals', 'token_out_decimals']
const MIGRATIONS = path.join(ROOT, 'supabase/migrations')
const SITES = collectOrdersColumns(repoSources(ROOT)).sites

describe('an order row always has both decimals [goal 201 R3]', () => {
  it.each(DECIMALS)('%s is NOT NULL in schema.sql, and no migration alters it', (column) => {
    const schema = fs.readFileSync(path.join(ROOT, 'contracts/order-engine/schema.sql'), 'utf8')
    expect(schema).toMatch(new RegExp(`^\\s*${column}\\s+INTEGER NOT NULL DEFAULT 18,$`, 'm'))
    const sql = [schema, ...fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).map((f) => fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'))]
    expect(sql.filter((text) => new RegExp(`(ALTER|DROP|ADD)\\s+(COLUMN\\s+)?(IF\\s+(NOT\\s+)?EXISTS\\s+)?${column}`, 'i').test(text))).toEqual([])
  })

  it('both creation functions write both columns', () => {
    expect(creationFunctionInsert(ROOT).columns).toEqual(expect.arrayContaining(DECIMALS))
    expect(basketFunctionInsert(ROOT, 'orders').columns).toEqual(expect.arrayContaining(DECIMALS))
  })

  it('no update, the keeper\'s included, writes either', () => {
    const updates = SITES.filter((s) => s.op === 'update')
    expect(updates.length).toBeGreaterThan(7)
    expect(updates.filter((s) => s.columns.some((c) => DECIMALS.includes(c)))).toEqual([])
  })
})
