/**
 * [goal 188] A THROWAWAY local Postgres for the Split DCA tests, through psql. Used only when ORDERS_SQL_TEST_DSN names
 * a libpq connection string whose user may create a database (the rule of create-order-within-ceilings.pg.test.ts), and
 * psql is installed; CI has neither, so CI skips every test that needs it. Never point it at a real database: a scratch
 * database is created, contracts/order-engine/schema.sql, the two creation migrations and [goal 193] the cancel
 * migration are applied there, and the database is dropped at the end.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

export const SCRATCH_DSN = process.env.ORDERS_SQL_TEST_DSN ?? ''
export const PSQL = ['/opt/homebrew/opt/libpq/bin/psql', '/usr/local/opt/libpq/bin/psql', '/usr/bin/psql', '/usr/local/bin/psql'].find((p) => existsSync(p)) ?? ''
export const PG_RUN = SCRATCH_DSN !== '' && PSQL !== ''

const SCHEMA = new URL('../../contracts/order-engine/schema.sql', import.meta.url)
const ORDERS_FN = new URL('../../supabase/migrations/20261201180000_add_create_order_within_ceilings.sql', import.meta.url)
export const BASKET_FN = new URL('../../supabase/migrations/20261220120000_add_create_basket_within_ceilings.sql', import.meta.url)
/** [goal 193] cancel_basket */
export const CANCEL_FN = new URL('../../supabase/migrations/20261221120000_add_cancel_basket.sql', import.meta.url)

export function psql(dsn: string, args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(PSQL, ['-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-d', dsn, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`psql exited ${code}: ${err.slice(0, 400)}`))))
    child.stdin.end(stdin ?? '')
  })
}

export interface Scratch {
  name: string
  /** the connection string of the scratch database */
  dsn: string
  sql(text: string): Promise<string>
  /** the last line psql printed */
  scalar(text: string): Promise<string>
  drop(): Promise<void>
}

const lastLine = (out: string) => out.trim().split('\n').filter(Boolean).pop() ?? ''

/** A new scratch database with the browser roles, the orders schema, the two creation functions and the cancel function. */
export async function createScratch(prefix: string): Promise<Scratch> {
  const name = `${prefix}_${process.pid}_${Date.now()}`
  await psql(SCRATCH_DSN, ['-c', `CREATE DATABASE ${name}`])
  const dsn = `${SCRATCH_DSN} dbname=${name}`
  const sql = (text: string) => psql(dsn, ['-c', text])
  await sql(
    "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; " +
      "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; " +
      "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END $$",
  )
  await psql(dsn, ['-f', '-'], readFileSync(SCHEMA, 'utf-8'))
  await psql(dsn, ['-f', '-'], readFileSync(ORDERS_FN, 'utf-8'))
  await psql(dsn, ['-f', '-'], readFileSync(BASKET_FN, 'utf-8'))
  await psql(dsn, ['-f', '-'], readFileSync(CANCEL_FN, 'utf-8'))
  return {
    name,
    dsn,
    sql,
    scalar: async (text) => lastLine(await sql(text)),
    drop: async () => void (await psql(SCRATCH_DSN, ['-c', `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`])),
  }
}
