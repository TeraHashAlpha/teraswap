// @vitest-environment node
/**
 * [goal 150b R2.3 / audit A114 S-3] The creation function's SQL, RUN on a real Postgres with parallel connections.
 *
 * Skipped unless ORDERS_SQL_TEST_DSN names a THROWAWAY local Postgres (a libpq connection string whose user may create
 * a database, e.g. `host=127.0.0.1 port=55432 user=postgres dbname=postgres`; the password through PGPASSWORD) and psql
 * is installed at one of the paths below. CI has neither, so CI skips it. Never point it at a real database: it
 * creates a scratch database, applies contracts/order-engine/schema.sql and the migration there, and drops it.
 * Run on 2026-12-01 against postgres:15 (Docker, image already on the Mac; the feedback file has the numbers).
 *
 * The three cases of goal 150b R2.3, each started by a barrier so the connections really arrive together:
 *   pool at 399 untrusted + 100 parallel creations  → exactly 1 inserted
 *   wallet at 35 + 20 parallel creations            → exactly 1 inserted
 *   trusted pool at 1,999 + 50 parallel creations   → exactly 1 inserted
 * Each case also runs the OLD shape (count, then insert, no lock) with the same barrier, as the control that shows the
 * race the function closes: more than one row passes. And: the browser's roles cannot call the function.
 *
 * [goal 150c R2-4 / audit A114b; owner answer 2026-12-03] The function's time bound, below the route's 3 s abort:
 *   the chain lock held for 3 s by another session  → the call errors 55P03 after ~2 s (lock_timeout), nothing inserted
 *   two lock waits of ~1.2 s and ~1.4 s (each < 2 s) → the call errors 57014 (the elapsed check), nothing inserted
 * These two were NOT run when written (goal 150c: no Postgres that round); like the others they need the DSN.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const DSN = process.env.ORDERS_SQL_TEST_DSN ?? ''
const PSQL = ['/opt/homebrew/opt/libpq/bin/psql', '/usr/local/opt/libpq/bin/psql', '/usr/bin/psql', '/usr/local/bin/psql'].find((p) => existsSync(p)) ?? ''
const RUN = DSN !== '' && PSQL !== ''

const SCHEMA = new URL('../../../contracts/order-engine/schema.sql', import.meta.url)
const MIGRATION = new URL('../../../supabase/migrations/20261201180000_add_create_order_within_ceilings.sql', import.meta.url)
const DBNAME = `ceilings_${process.pid}_${Date.now()}`
const ZERO = '0x0000000000000000000000000000000000000000'
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const USDC_FEED = '0x7e860098f58bbfc8648a4311b374b1d669a2bc6b'
const FAKE = '0x00000000000000000000000000000000000bad01'
const TRUSTED = JSON.stringify([{ token: USDC, feed: USDC_FEED }])
const hex = (n: number, width: number) => n.toString(16).padStart(width, '0')

/** psql with a connection string; resolves to stdout. Rejects on a non-zero exit (stderr in the message). */
function psql(dsn: string, args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(PSQL, ['-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-d', dsn, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`psql exited ${code}: ${err.slice(0, 300)}`))))
    child.stdin.end(stdin ?? '')
  })
}
const admin = (sql: string) => psql(DSN, ['-c', sql])
const inDb = () => `${DSN} dbname=${DBNAME}`
const sql = (text: string) => psql(inDb(), ['-c', text])

let seq = 0
/** The row POST /api/orders builds (the columns its insert writes), as the function reads it. */
function orderJson(wallet: string, tokenIn: string, priceFeed = ZERO) {
  const n = ++seq
  return JSON.stringify({
    wallet, order_type: 'dca', token_in: tokenIn, token_in_symbol: 'TKN', token_out: `0x${hex(0x3333, 40)}`, token_out_symbol: 'OUT',
    amount_in: '1000000000000000000', min_amount_out: '1', target_price: '0', price_feed: priceFeed, price_condition: 'above',
    expiry: 2_000_000_000, nonce: n, signature: `0x${hex(n, 130)}`, order_hash: `0x${hex(0xa0000000 + n, 64)}`, dca_interval: 3600,
    dca_total: 3, router: `0x${hex(0x4444, 40)}`, order_data: { nonce: String(n) }, token_in_decimals: 18, token_out_decimals: 18,
    chain_id: 8453, status: 'active',
  })
}

async function seed(count: number, { wallet = `0x${hex(0xa11ce, 40)}`, tokenIn = FAKE, priceFeed = ZERO } = {}) {
  const base = (seq += count) - count
  await sql(
    `INSERT INTO orders (wallet, order_type, token_in, token_in_symbol, token_out, token_out_symbol, amount_in, min_amount_out, target_price,
       price_feed, expiry, signature, order_hash, chain_id, status)
     SELECT '${wallet}', 'dca', '${tokenIn}', 'TKN', '0x${hex(0x3333, 40)}', 'OUT', '1', '1', '0', '${priceFeed}', 2000000000,
       '0x' || lpad(to_hex(${base} + g), 130, '0'), '0x' || lpad(to_hex(${0x50000000 + base} + g), 64, '0'), 8453, 'active'
       FROM generate_series(1, ${count}) AS g`,
  )
}

/**
 * Run `workers` at once: a gate connection holds an exclusive advisory lock, every worker first waits for a shared
 * one, then the gate lets go. Each worker is its own connection (its own transactions, as each POST is).
 */
async function together<T>(workers: (() => Promise<T>)[]): Promise<T[]> {
  const gate = psql(inDb(), ['-c', 'SELECT pg_advisory_lock(777)', '-c', 'SELECT pg_sleep(2)'])
  for (let i = 0; i < 100; i++) {
    const held = await sql("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = 777 AND granted")
    if (Number(held.trim()) > 0) break
    await new Promise((r) => setTimeout(r, 20))
  }
  const results = Promise.all(workers.map((w) => w()))
  await gate
  return results
}
const waitGate = ['-c', 'SELECT pg_advisory_lock_shared(777)', '-c', 'SELECT pg_advisory_unlock_shared(777)']
const lastLine = (out: string) => out.trim().split('\n').filter(Boolean).pop() ?? ''

/** One creation as the route makes it: without a class; again with the class when the function asks for it. */
async function createAsRoute(order: string, trust: 'trusted' | 'untrusted'): Promise<string> {
  const first = JSON.parse(lastLine(await psql(inDb(), [...waitGate, '-c', `SELECT create_order_within_ceilings($j$${order}$j$::jsonb)`])))
  if (first.refused !== 'class_needed') return first.order ? 'order' : first.refused
  const second = JSON.parse(lastLine(await sql(`SELECT create_order_within_ceilings($j$${order}$j$::jsonb, '${trust}', $t$${TRUSTED}$t$::jsonb)`)))
  return second.order ? 'order' : second.refused
}

/** The OLD shape, as the control: count the live rows, insert when under `limit`; no lock. */
async function countThenInsert(order: string, scope: 'wallet' | 'untrusted' | 'trusted', limit: number): Promise<string> {
  const o = JSON.parse(order)
  const where = {
    wallet: `wallet = '${o.wallet}' AND chain_id = 8453`,
    untrusted: `chain_id = 8453 AND NOT (token_in = '${USDC}' AND price_feed IN ('${ZERO}', '${USDC_FEED}'))`,
    trusted: `chain_id = 8453 AND token_in = '${USDC}' AND price_feed IN ('${ZERO}', '${USDC_FEED}')`,
  }[scope]
  const out = await psql(inDb(), [
    ...waitGate,
    '-c',
    `INSERT INTO orders (wallet, order_type, token_in, token_in_symbol, token_out, token_out_symbol, amount_in, min_amount_out, target_price,
       price_feed, expiry, signature, order_hash, chain_id, status)
     SELECT r.wallet, r.order_type, r.token_in, r.token_in_symbol, r.token_out, r.token_out_symbol, r.amount_in, r.min_amount_out, r.target_price,
       r.price_feed, r.expiry, r.signature, r.order_hash, r.chain_id, 'active'
       FROM jsonb_populate_record(NULL::orders, $j$${order}$j$::jsonb) AS r
      WHERE (SELECT count(*) FROM orders WHERE ${where} AND status IN ('active', 'executing')) < ${limit}
     RETURNING 'order'`,
  ])
  return lastLine(out) === 'order' ? 'order' : 'refused'
}

/** [goal 150c R2-4] Wait until some session holds the two-key advisory lock (key1, …) the function takes. */
async function lockTaken(key1: number) {
  for (let i = 0; i < 100; i++) {
    const held = await sql(`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = ${key1} AND objsubid = 2 AND granted`)
    if (Number(held.trim()) > 0) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`advisory lock ${key1} was never taken`)
}
/** [goal 150c R2-4] One call, its SQLSTATE in the error text (VERBOSITY verbose): 'inserted' or the error, and how long it took. */
async function timedCall(order: string): Promise<{ answer: string; took: number }> {
  const started = Date.now()
  const answer = await psql(inDb(), ['-v', 'VERBOSITY=verbose', '-c', `SELECT create_order_within_ceilings($j$${order}$j$::jsonb)`]).then(
    (out) => (JSON.parse(lastLine(out)).order ? 'inserted' : lastLine(out)),
    (err: Error) => err.message,
  )
  return { answer, took: Date.now() - started }
}

const wallets = (label: number, n: number) => Array.from({ length: n }, (_, i) => `0x${hex(label * 0x100 + i, 40)}`)
const count = (answers: string[], what: string) => answers.filter((a) => a === what).length
const measured: Record<string, unknown> = {}

describe.skipIf(!RUN)('create_order_within_ceilings on Postgres: parallel creations', () => {
  beforeAll(async () => {
    await admin(`CREATE DATABASE ${DBNAME}`)
    await sql(
      "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; " +
        "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; " +
        "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END $$",
    )
    await psql(inDb(), ['-f', '-'], readFileSync(SCHEMA, 'utf-8'))
    await psql(inDb(), ['-f', '-'], readFileSync(MIGRATION, 'utf-8'))
    measured.server = lastLine(await sql('SHOW server_version'))
  }, 120_000)
  afterAll(async () => {
    console.info(`PG-CEILINGS ${JSON.stringify(measured)}`)
    await admin(`DROP DATABASE IF EXISTS ${DBNAME} WITH (FORCE)`)
  })

  it('untrusted pool at 399 + 100 parallel creations (4 wallets x 25): exactly 1 inserted; the control (count, then insert) lets more through', async () => {
    await sql('TRUNCATE orders CASCADE')
    await seed(399)
    const answers = await together(wallets(1, 4).flatMap((w) => Array.from({ length: 25 }, () => () => createAsRoute(orderJson(w, FAKE), 'untrusted'))))
    measured.pool = { order: count(answers, 'order'), untrusted: count(answers, 'untrusted') }
    expect(count(answers, 'order')).toBe(1)
    expect(count(answers, 'untrusted')).toBe(99)
    expect(lastLine(await sql("SELECT count(*) FROM orders WHERE chain_id = 8453 AND status IN ('active','executing')"))).toBe('400')

    await sql('TRUNCATE orders CASCADE')
    await seed(399)
    const control = await together(wallets(2, 4).flatMap((w) => Array.from({ length: 25 }, () => () => countThenInsert(orderJson(w, FAKE), 'untrusted', 400))))
    measured.poolControl = { inserted: count(control, 'order'), live: Number(lastLine(await sql("SELECT count(*) FROM orders WHERE status = 'active'"))) }
    expect(count(control, 'order')).toBeGreaterThan(1)
  }, 120_000)

  it('wallet at 35 + 20 parallel creations: exactly 1 inserted; the control lets more through', async () => {
    const [w] = wallets(3, 1)
    await sql('TRUNCATE orders CASCADE')
    await seed(35, { wallet: w })
    const answers = await together(Array.from({ length: 20 }, () => () => createAsRoute(orderJson(w, FAKE), 'untrusted')))
    measured.wallet = { order: count(answers, 'order'), wallet: count(answers, 'wallet') }
    expect(count(answers, 'order')).toBe(1)
    expect(count(answers, 'wallet')).toBe(19)
    expect(lastLine(await sql(`SELECT count(*) FROM orders WHERE wallet = '${w}'`))).toBe('36')

    await sql('TRUNCATE orders CASCADE')
    await seed(35, { wallet: w })
    const control = await together(Array.from({ length: 20 }, () => () => countThenInsert(orderJson(w, FAKE), 'wallet', 36)))
    measured.walletControl = { inserted: count(control, 'order') }
    expect(count(control, 'order')).toBeGreaterThan(1)
  }, 120_000)

  it('trusted pool at 1,999 + 50 parallel creations (2 wallets x 25): exactly 1 inserted; the control lets more through', async () => {
    await sql('TRUNCATE orders CASCADE')
    await seed(1_999, { tokenIn: USDC })
    const answers = await together(wallets(4, 2).flatMap((w) => Array.from({ length: 25 }, () => () => createAsRoute(orderJson(w, USDC), 'trusted'))))
    measured.trusted = { order: count(answers, 'order'), trusted: count(answers, 'trusted') }
    expect(count(answers, 'order')).toBe(1)
    expect(count(answers, 'trusted')).toBe(49)

    await sql('TRUNCATE orders CASCADE')
    await seed(1_999, { tokenIn: USDC })
    const control = await together(wallets(5, 2).flatMap((w) => Array.from({ length: 25 }, () => () => countThenInsert(orderJson(w, USDC), 'trusted', 2_000))))
    measured.trustedControl = { inserted: count(control, 'order') }
    expect(count(control, 'order')).toBeGreaterThan(1)
  }, 120_000)

  it('the classes as the function counts them: an untrusted order is not refused by a full TRUSTED pool, nor a trusted one by a full untrusted pool', async () => {
    await sql('TRUNCATE orders CASCADE')
    await seed(2_000, { tokenIn: USDC })
    await seed(100, { tokenIn: USDC, priceFeed: '' }) // a legacy empty price_feed: untrusted
    await seed(299, { tokenIn: USDC, priceFeed: '0x000000000000000000000000000000000000feed' }) // a foreign feed: untrusted
    expect(await createAsRoute(orderJson(wallets(6, 1)[0], FAKE), 'untrusted')).toBe('order') // the 400th untrusted
    expect(await createAsRoute(orderJson(wallets(6, 1)[0], FAKE), 'untrusted')).toBe('untrusted')
    expect(await createAsRoute(orderJson(wallets(6, 1)[0], USDC), 'trusted')).toBe('trusted')
  }, 60_000)

  it('[goal 150c R2-4] the chain lock held for 3 s by another session: the call errors 55P03 after about 2 s and inserts nothing', async () => {
    await sql('TRUNCATE orders CASCADE')
    const holder = psql(inDb(), ['-c', 'SELECT pg_advisory_lock(28001, 8453)', '-c', 'SELECT pg_sleep(3)'])
    await lockTaken(28001)
    const order = orderJson(wallets(7, 1)[0], FAKE)
    const { answer, took } = await timedCall(order)
    await holder
    measured.lockTimeout = { took, answer: answer.slice(0, 120) }
    expect(answer).toMatch(/ERROR:\s+55P03: canceling statement due to lock timeout/)
    expect(took).toBeGreaterThanOrEqual(1_900)
    expect(took).toBeLessThan(3_000)
    expect(lastLine(await sql(`SELECT count(*) FROM orders WHERE order_hash = '${JSON.parse(order).order_hash}'`))).toBe('0')
  }, 30_000)

  it('[goal 150c R2-4] two lock waits under 2 s each that add up past 2 s: the call errors 57014 before the insert and inserts nothing', async () => {
    await sql('TRUNCATE orders CASCADE')
    const wallet = wallets(8, 1)[0]
    const chainHolder = psql(inDb(), ['-c', 'SELECT pg_advisory_lock(28001, 8453)', '-c', 'SELECT pg_sleep(1.2)'])
    const walletHolder = psql(inDb(), ['-c', `SELECT pg_advisory_lock(28002, hashtext('8453:${wallet}'))`, '-c', 'SELECT pg_sleep(2.6)'])
    await lockTaken(28001)
    await lockTaken(28002)
    const order = orderJson(wallet, FAKE)
    const { answer, took } = await timedCall(order)
    await Promise.all([chainHolder, walletHolder])
    measured.elapsedCheck = { took, answer: answer.slice(0, 160) }
    expect(answer).toMatch(/ERROR:\s+57014: create_order_within_ceilings: .* since the call started \(bound 2 s\), nothing inserted/)
    expect(took).toBeGreaterThan(2_000)
    expect(lastLine(await sql(`SELECT count(*) FROM orders WHERE order_hash = '${JSON.parse(order).order_hash}'`))).toBe('0')
  }, 30_000)

  it("the browser's roles cannot call it; service_role can", async () => {
    for (const role of ['anon', 'authenticated']) {
      await expect(sql(`SET ROLE ${role}; SELECT create_order_within_ceilings('{}'::jsonb)`)).rejects.toThrow(/permission denied for function create_order_within_ceilings/)
    }
    await expect(sql(`SET ROLE service_role; SELECT create_order_within_ceilings('{}'::jsonb)`)).rejects.toThrow(/chain_id and wallet are required/)
  })
})
