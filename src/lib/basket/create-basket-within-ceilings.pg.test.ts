// @vitest-environment node
/**
 * [goal 188 E] create_basket_within_ceilings (supabase/migrations/20261220120000_add_create_basket_within_ceilings.sql)
 * RUN on a real Postgres.
 *
 * Skipped unless ORDERS_SQL_TEST_DSN names a THROWAWAY local Postgres (the same variable and rules as
 * src/lib/order-engine/create-order-within-ceilings.pg.test.ts: a libpq connection string whose user may create a
 * database) and psql is installed. CI has neither, so CI skips it. Never point it at a real database: it creates a
 * scratch database, applies contracts/order-engine/schema.sql and the two creation migrations there, and drops it.
 *
 * What it shows:
 *   - one call writes the basket and its three orders (each with basket_id, in leg order, status active);
 *   - ALL OR NONE: a failure injected at each of the four inserts (the basket, leg 0, leg 1, leg 2) leaves no basket
 *     row and no order row; the same call without the injection writes all four (the control);
 *   - the ceilings of create_order_within_ceilings with the three rows counted together, on both sides of each bound;
 *   - a leg hash an order (any letter case) or a basket already holds is refused, nothing written;
 *   - malformed arguments are refused (22023); the browser's roles cannot call it;
 *   - parallel baskets of one wallet: the lock lets exactly as many through as the wallet ceiling allows;
 *   - a held chain lock: the call gives up after the 2 s lock_timeout (55P03), nothing written.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { BASKET_FN, PG_RUN as RUN, SCRATCH_DSN as DSN, psql } from '@/test-utils/scratch-pg'
import { BASKET_TOKENS, tokenTag } from '@/test-utils/basket-request'

const SCHEMA = new URL('../../../contracts/order-engine/schema.sql', import.meta.url)
const ORDERS_FN = new URL('../../../supabase/migrations/20261201180000_add_create_order_within_ceilings.sql', import.meta.url)
const DBNAME = `baskets_${process.pid}_${Date.now()}`
// Generated addresses only (address hygiene): the function compares them, it never asks a chain what they are.
const hex = (n: number, width: number) => n.toString(16).padStart(width, '0')
const ZERO = `0x${hex(0, 40)}`
const USDC = BASKET_TOKENS.tokenIn.address
const USDC_FEED = tokenTag(0x3001)
const FAKE = `0x${hex(0xbad01, 40)}`
const TRUSTED = JSON.stringify([{ token: USDC, feed: USDC_FEED }])
const LEG_TOKENS = BASKET_TOKENS.legs.slice(0, 3).map((l) => l.address)

const admin = (text: string) => psql(DSN, ['-c', text])
const inDb = () => `${DSN} dbname=${DBNAME}`
const sql = (text: string) => psql(inDb(), ['-c', text])
const lastLine = (out: string) => out.trim().split('\n').filter(Boolean).pop() ?? ''
const scalar = async (text: string) => lastLine(await sql(text))

let seq = 0
interface Built { basket: Record<string, unknown>; orders: Record<string, unknown>[]; hashes: string[] }

/** A basket and its three leg orders as the route builds them (the columns the function reads). */
function built(wallet: string, { tokenIn = USDC, priceFeed = ZERO } = {}): Built {
  const n = [2, 2, 4]
  const hashes = n.map(() => `0x${hex(0xb0000000 + ++seq, 64)}`)
  const orders = LEG_TOKENS.map((tokenOut, i) => ({
    wallet, order_type: 'dca', token_in: tokenIn, token_in_symbol: 'USDC', token_out: tokenOut, token_out_symbol: `L${i}`,
    amount_in: String(25_000_000 * (i === 2 ? 2 : 1)), min_amount_out: '1000', target_price: '0', price_feed: priceFeed,
    price_condition: 'above', expiry: 2_000_000_000, nonce: seq * 10 + i, signature: `0x${hex(seq * 10 + i, 130)}`,
    order_hash: hashes[i], dca_interval: 43_200, dca_total: n[i], router: `0x${hex(0x4444, 40)}`,
    order_data: { nonce: String(seq * 10 + i) }, token_in_decimals: 6, token_out_decimals: 18, chain_id: 8453, status: 'active',
  }))
  const basket: Record<string, unknown> = {
    wallet, chain_id: 8453, token_in: tokenIn, capital: '100000000', cadence_s: 86_400, cycles: 8, t0: 1_900_000_000,
    first_buy: 'reference', mode: 'soft', threshold_bps: 2_500, stable_leg: null, band_bps: null, band_ack_at: null,
  }
  const weights = [[1, 4], [1, 4], [1, 2]]
  LEG_TOKENS.forEach((tokenOut, i) => {
    Object.assign(basket, {
      [`leg${i}_token_out`]: tokenOut, [`leg${i}_n`]: n[i], [`leg${i}_weight_num`]: weights[i][0],
      [`leg${i}_weight_den`]: weights[i][1], [`leg${i}_order_hash`]: hashes[i],
    })
  })
  return { basket, orders, hashes }
}

const call = (b: Built, trust: string | null = null, trusted: string | null = null) =>
  `SELECT create_basket_within_ceilings($b$${JSON.stringify(b.basket)}$b$::jsonb, $o$${JSON.stringify(b.orders)}$o$::jsonb, ` +
  `${trust === null ? 'NULL' : `$t$${trust}$t$::jsonb`}, ${trusted === null ? 'NULL' : `$r$${trusted}$r$::jsonb`})`
const run = async (b: Built, trust: string | null = null, trusted: string | null = null) => JSON.parse(await scalar(call(b, trust, trusted)))
/** The call's error (SQLSTATE in it, verbose), or 'no error'. */
const failure = (b: Built | string, setup: string[] = []) =>
  psql(inDb(), ['-v', 'VERBOSITY=verbose', ...setup.flatMap((s) => ['-c', s]), '-c', typeof b === 'string' ? b : call(b)]).then(
    () => 'no error',
    (err: Error) => err.message,
  )
const rows = async () => ({ baskets: Number(await scalar('SELECT count(*) FROM baskets')), legs: Number(await scalar('SELECT count(*) FROM orders WHERE basket_id IS NOT NULL')) })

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
const reset = () => sql('TRUNCATE orders, baskets, basket_ticks CASCADE')
const wallet = (k: number) => `0x${hex(0xbeef0000 + k, 40)}`
const measured: Record<string, unknown> = {}

/** The function body as PostgreSQL stores it (pg_proc.prosrc): the text between the dollar quotes of `AS $$ … $$;`. */
function fileBodySha256(): { sha: string; length: number } {
  const body = /\nAS \$\$([\s\S]*?)\$\$;/.exec(readFileSync(BASKET_FN, 'utf-8'))
  if (!body) throw new Error('the migration has no AS $$ … $$; body')
  return { sha: createHash('sha256').update(body[1], 'utf8').digest('hex'), length: body[1].length }
}

/** The runbook's "Split DCA: before the flag" section (to the next section). */
function runbookSection(): string {
  const runbook = readFileSync(new URL('../../../docs/Runbooks/EXECUTOR-OPERATIONS.md', import.meta.url), 'utf-8')
  const from = runbook.indexOf('### Split DCA: before the flag')
  return runbook.slice(from, runbook.indexOf('\n### ', from + 1))
}
/** [goal 188b] The confirming read as the runbook writes it (step 4's sql block), to be run as it is. */
function runbookRead(): string {
  const section = runbookSection()
  const step = section.indexOf('4. **The read AFTER')
  const open = section.indexOf('```sql\n', step)
  const close = section.indexOf('```', open + 7)
  if (step < 0 || open < 0 || close < 0) throw new Error('the runbook has no step 4 read')
  return section.slice(open + 7, close).replace(/^ {3}/gm, '').trim()
}

describe('the runbook names the body of the migration on this branch (no database needed)', () => {
  it('[goal 188b] the migration is 20261220120000 (no other migration has its prefix) and its first statement is SET lock_timeout = \'3s\'', async () => {
    const { readdirSync } = await import('node:fs')
    const prefixes = readdirSync(new URL('../../../supabase/migrations/', import.meta.url)).map((f) => f.slice(0, 14))
    expect(BASKET_FN.pathname.endsWith('/20261220120000_add_create_basket_within_ceilings.sql')).toBe(true)
    expect(prefixes.filter((p) => p === '20261220120000')).toHaveLength(1)
    expect(prefixes.filter((p, i) => prefixes.indexOf(p) !== i)).toEqual([]) // no prefix twice in the folder
    const statements = readFileSync(BASKET_FN, 'utf-8').replace(/--[^\n]*/g, '').trim()
    expect(statements.split('\n')[0]).toBe("SET lock_timeout = '3s';")
    expect(statements.indexOf("SET lock_timeout = '3s';")).toBeLessThan(statements.indexOf('CREATE OR REPLACE FUNCTION'))
    // the runbook says so, and asks for the read before as well as after
    const section = runbookSection()
    expect(section).toContain("Its first statement is `SET lock_timeout = '3s';`")
    expect(section).toMatch(/2\. \*\*The read BEFORE\.\*\* Run the read of step 4 now, before anything is created, and expect \*\*no row\*\*/)
    expect(section).toContain('`supabase/migrations/20261220120000_add_create_basket_within_ceilings.sql`')
    expect(section).not.toContain('20261219120000')
  })

  it('docs/Runbooks/EXECUTOR-OPERATIONS.md "Split DCA: before the flag" step 4 expects the file body sha256', () => {
    const section = runbookSection()
    const expected = /expect exactly one row `f \| ([0-9a-f]{64}) \| f \| f \| t`/.exec(section)
    const { sha, length } = fileBodySha256()
    expect(length).toBeGreaterThan(1_000) // the length sentinel: a body cut short shows here
    expect(expected?.[1]).toBe(sha)
    // the negative control: one character more in the body is another hash
    expect(createHash('sha256').update(`${readFileSync(BASKET_FN, 'utf-8')} `, 'utf8').digest('hex')).not.toBe(sha)
  })
})

describe.skipIf(!RUN)('create_basket_within_ceilings on Postgres', () => {
  beforeAll(async () => {
    await admin(`CREATE DATABASE ${DBNAME}`)
    await sql(
      "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; " +
        "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; " +
        "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END $$",
    )
    await psql(inDb(), ['-f', '-'], readFileSync(SCHEMA, 'utf-8'))
    await psql(inDb(), ['-f', '-'], readFileSync(ORDERS_FN, 'utf-8'))
    await psql(inDb(), ['-f', '-'], readFileSync(BASKET_FN, 'utf-8'))
    // The failure injection: a trigger on each table raises when the session names that insert.
    await sql(`CREATE FUNCTION inject_basket_failure() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF current_setting('test.fail_at', true) = 'basket' THEN
          RAISE EXCEPTION 'injected failure at the basket insert' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $f$`)
    await sql(`CREATE FUNCTION inject_order_failure() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF current_setting('test.fail_at', true) = NEW.order_hash THEN
          RAISE EXCEPTION 'injected failure at a leg insert' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $f$`)
    await sql('CREATE TRIGGER inject_basket BEFORE INSERT ON baskets FOR EACH ROW EXECUTE FUNCTION inject_basket_failure()')
    await sql('CREATE TRIGGER inject_order BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION inject_order_failure()')
    measured.server = await scalar('SHOW server_version')
  }, 120_000)
  afterAll(async () => {
    console.info(`PG-BASKETS ${JSON.stringify(measured)}`)
    await admin(`DROP DATABASE IF EXISTS ${DBNAME} WITH (FORCE)`)
  })

  it('writes the basket and its three orders: basket_id on each, leg order, status active', async () => {
    await reset()
    const b = built(wallet(1))
    const got = await run(b)
    expect(Object.keys(got).sort()).toEqual(['basket', 'orders'])
    expect(got.basket.status).toBe('active')
    expect(got.basket.leg0_order_hash).toBe(b.hashes[0])
    expect(got.orders.map((o: Record<string, unknown>) => o.order_hash)).toEqual(b.hashes)
    expect(got.orders.every((o: Record<string, unknown>) => o.basket_id === got.basket.id && o.status === 'active')).toBe(true)
    expect(await rows()).toEqual({ baskets: 1, legs: 3 })
    expect(await scalar(`SELECT count(*) FROM orders WHERE basket_id = '${got.basket.id}' AND dca_executed = 0`)).toBe('3')
  }, 60_000)

  it('ALL OR NONE: a failure injected at each of the four inserts leaves no basket and no order; without it, all four are written', async () => {
    const outcome: Record<string, unknown> = {}
    for (const at of ['basket', 'leg 0', 'leg 1', 'leg 2'] as const) {
      await reset()
      const b = built(wallet(2))
      const failAt = at === 'basket' ? 'basket' : b.hashes[Number(at.slice(-1))]
      const err = await failure(b, [`SET test.fail_at = '${failAt}'`])
      expect(err, at).toMatch(/P0001/)
      expect(err, at).toMatch(/injected failure/)
      const after = await rows()
      expect(after, at).toEqual({ baskets: 0, legs: 0 })
      expect(await scalar('SELECT count(*) FROM orders'), at).toBe('0')
      // the control: the same basket, no injection, is written whole
      const control = await run(b)
      expect(control.orders, at).toHaveLength(3)
      expect(await rows(), at).toEqual({ baskets: 1, legs: 3 })
      outcome[at] = { injected: after, control: await rows() }
    }
    // and a failure the table itself raises at the last insert (a NOT NULL column of leg 2) undoes the first three
    await reset()
    const b = built(wallet(3))
    b.orders[2] = { ...b.orders[2], signature: null }
    const err = await failure(b)
    expect(err).toMatch(/23502/)
    expect(await rows()).toEqual({ baskets: 0, legs: 0 })
    outcome.notNullAtLeg2 = await rows()
    measured.allOrNone = outcome
  }, 120_000)

  it('the wallet ceiling counts the three legs together: 33 live + 3 = 36 is written, 34 live + 3 is refused', async () => {
    await reset()
    await seed(33, { wallet: wallet(4) })
    expect((await run(built(wallet(4)))).orders).toHaveLength(3)
    expect(await scalar(`SELECT count(*) FROM orders WHERE wallet = '${wallet(4)}'`)).toBe('36')

    await reset()
    await seed(34, { wallet: wallet(5) })
    expect(await run(built(wallet(5)))).toEqual({ refused: 'wallet' })
    expect(await rows()).toEqual({ baskets: 0, legs: 0 })
    // only live orders count: one of the 34 cancelled leaves 33 live, and 33 + 3 = 36 is written
    await sql(`UPDATE orders SET status = 'cancelled' WHERE ctid IN (SELECT ctid FROM orders WHERE wallet = '${wallet(5)}' LIMIT 1)`)
    expect((await run(built(wallet(5)))).orders).toHaveLength(3)
  }, 60_000)

  it('the pools: no class needed while live + 3 <= 400; then the class per leg decides, on both sides of 400 and 2,000', async () => {
    await reset()
    await seed(397)
    expect((await run(built(wallet(6)))).orders).toHaveLength(3) // 400 live: no pool can be over

    await reset()
    await seed(398)
    expect(await run(built(wallet(7)))).toEqual({ refused: 'class_needed' })
    // 398 untrusted live: three untrusted legs make 401 (refused); three trusted legs do not touch that pool (written)
    const allUntrusted = JSON.stringify(['untrusted', 'untrusted', 'untrusted'])
    expect(await run(built(wallet(7), { tokenIn: FAKE }), allUntrusted, TRUSTED)).toEqual({ refused: 'untrusted' })
    expect(await rows()).toEqual({ baskets: 0, legs: 0 })
    expect((await run(built(wallet(7)), JSON.stringify(['trusted', 'trusted', 'trusted']), TRUSTED)).orders).toHaveLength(3)
    // now 398 untrusted + 3 trusted live (USDC, zero feed: p_trusted counts them trusted). Untrusted legs (FAKE token):
    // three make 401 (refused); two, beside one trusted leg, make exactly 400 (written: the bound is inclusive)
    expect(await run(built(wallet(8), { tokenIn: FAKE }), allUntrusted, TRUSTED)).toEqual({ refused: 'untrusted' })
    expect((await run(built(wallet(8), { tokenIn: FAKE }), JSON.stringify(['untrusted', 'untrusted', 'trusted']), TRUSTED)).orders).toHaveLength(3)
    expect(await scalar("SELECT count(*) FROM orders WHERE status = 'active'")).toBe('404')

    await reset()
    await seed(1_997, { tokenIn: USDC, priceFeed: USDC_FEED })
    expect((await run(built(wallet(9), { tokenIn: USDC }), JSON.stringify(['trusted', 'trusted', 'trusted']), TRUSTED)).orders).toHaveLength(3)
    expect(await run(built(wallet(10), { tokenIn: USDC }), JSON.stringify(['trusted', 'trusted', 'trusted']), TRUSTED)).toEqual({ refused: 'trusted' })
    expect(await scalar("SELECT count(*) FROM orders WHERE status = 'active'")).toBe('2000')
  }, 120_000)

  it('a leg hash an order or a basket already holds, in any letter case, is refused; nothing is written', async () => {
    const answers: Record<string, unknown> = {}
    for (const where of ['order', 'order upper case', 'basket leg 1', 'basket leg 2 upper case'] as const) {
      await reset()
      const b = built(wallet(11))
      const held = where.startsWith('order') ? b.hashes[1] : where.includes('leg 1') ? b.hashes[1] : b.hashes[2]
      const text = where.includes('upper') ? `0x${held.slice(2).toUpperCase()}` : held
      if (where.startsWith('order')) {
        await sql(`INSERT INTO orders (wallet, order_type, token_in, token_in_symbol, token_out, token_out_symbol, amount_in, min_amount_out,
          target_price, price_feed, expiry, signature, order_hash, chain_id, status) VALUES ('${wallet(99)}', 'dca', '${FAKE}', 'TKN',
          '0x${hex(0x3333, 40)}', 'OUT', '1', '1', '0', '${ZERO}', 2000000000, '0x${hex(0xfeed, 130)}', '${text}', 8453, 'cancelled')`)
      } else {
        const other = built(wallet(98))
        other.basket[where.includes('leg 1') ? 'leg1_order_hash' : 'leg2_order_hash'] = text
        await sql(`INSERT INTO baskets SELECT * FROM jsonb_populate_record(NULL::baskets, $b$${JSON.stringify({ ...other.basket, id: '00000000-0000-4000-8000-000000000001', created_at: '2026-12-19T00:00:00Z', status: 'cancelled' })}$b$::jsonb)`)
      }
      const before = await rows()
      answers[where] = await run(b)
      expect(answers[where], where).toEqual({ refused: 'exists' })
      expect(await rows(), where).toEqual(before)
    }
    measured.exists = answers
  }, 60_000)

  it('malformed arguments are refused (22023), nothing written', async () => {
    await reset()
    const cases: Record<string, string> = {}
    const b = built(wallet(12))
    const upper = built(wallet(12))
    upper.basket.leg0_order_hash = `0x${upper.hashes[0].slice(2).toUpperCase()}`
    upper.orders[0].order_hash = upper.basket.leg0_order_hash
    cases.upperCaseLegHash = await failure(upper)
    const swapped = built(wallet(12))
    swapped.orders = [swapped.orders[1], swapped.orders[0], swapped.orders[2]]
    cases.legsOutOfOrder = await failure(swapped)
    const otherWallet = built(wallet(12))
    otherWallet.orders[2] = { ...otherWallet.orders[2], wallet: wallet(13) }
    cases.otherWallet = await failure(otherWallet)
    const wrongN = built(wallet(12))
    wrongN.orders[1] = { ...wrongN.orders[1], dca_total: 3 }
    cases.dcaTotalNotN = await failure(wrongN)
    const notDca = built(wallet(12))
    notDca.orders[0] = { ...notDca.orders[0], order_type: 'limit' }
    cases.notDca = await failure(notDca)
    cases.twoOrders = await failure(`SELECT create_basket_within_ceilings($b$${JSON.stringify(b.basket)}$b$::jsonb, $o$${JSON.stringify(b.orders.slice(0, 2))}$o$::jsonb)`)
    cases.badTrust = await failure(call(b, JSON.stringify(['trusted', 'maybe', 'trusted']), TRUSTED))
    for (const [k, v] of Object.entries(cases)) expect(v, k).toMatch(/22023/)
    expect(await rows()).toEqual({ baskets: 0, legs: 0 })
    expect((await run(b)).orders).toHaveLength(3) // the control: the well-formed basket is written
  }, 60_000)

  it('[goal 188b S-3] the nonce bound POST /api/baskets keeps (0 to 2^31 - 1) is the column\'s: the top value is stored, one more fails the insert (22003)', async () => {
    await reset()
    const top = built(wallet(31))
    top.orders[0].nonce = 2 ** 31 - 1
    expect((await run(top)).orders).toHaveLength(3) // the control: the top value is written
    const over = built(wallet(32))
    over.orders[0].nonce = 2 ** 31
    expect(await failure(over)).toMatch(/22003/)
    expect(await rows()).toEqual({ baskets: 1, legs: 3 })
  })

  it("the browser's roles cannot call it; service_role can", async () => {
    const can = (role: string) => scalar(`SELECT has_function_privilege('${role}', 'create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb)', 'execute')`)
    expect(await can('anon')).toBe('f')
    expect(await can('authenticated')).toBe('f')
    expect(await can('service_role')).toBe('t')
    expect(await scalar("SELECT prosecdef FROM pg_proc WHERE proname = 'create_basket_within_ceilings'")).toBe('f') // SECURITY INVOKER
  })

  it("[goal 188b] the runbook's read, its own text: no row BEFORE the function (a database without it), the expected row AFTER", async () => {
    const read = runbookRead()
    expect(read).toMatch(/^SELECT p\.prosecdef AS security_definer,[\s\S]*to_regprocedure\('public\.create_basket_within_ceilings\(jsonb, jsonb, jsonb, jsonb\)'\);$/)
    // before: the scratch server's own database, where the function was never created
    expect((await psql(DSN, ['-c', read])).trim()).toBe('')
    // after: this test's database, where beforeAll applied the file
    expect((await sql(read)).trim()).toBe(`f|${fileBodySha256().sha}|f|f|t`)
  })

  it("the runbook's confirming read, run here, gives the row it expects (the body hash the database computes = the file's)", async () => {
    const row = await scalar(`SELECT p.prosecdef || ' | ' || encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') || ' | ' ||
        has_function_privilege('anon', p.oid, 'execute') || ' | ' || has_function_privilege('authenticated', p.oid, 'execute') || ' | ' ||
        has_function_privilege('service_role', p.oid, 'execute')
      FROM pg_proc p WHERE p.oid = to_regprocedure('public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb)')`)
    measured.confirmingRead = row
    expect(row).toBe(`false | ${fileBodySha256().sha} | false | false | true`)
  })

  it('parallel baskets of one wallet at 30 live: exactly 2 of 6 are written (36), the rest refused by the wallet ceiling', async () => {
    await reset()
    await seed(30, { wallet: wallet(14) })
    const gate = psql(inDb(), ['-c', 'SELECT pg_advisory_lock(777)', '-c', 'SELECT pg_sleep(2)'])
    for (let i = 0; i < 100 && Number(await scalar("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = 777 AND granted")) === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const answers = await Promise.all(Array.from({ length: 6 }, () => {
      const b = built(wallet(14))
      return psql(inDb(), ['-c', 'SELECT pg_advisory_lock_shared(777)', '-c', 'SELECT pg_advisory_unlock_shared(777)', '-c', call(b)])
        .then((out) => (JSON.parse(lastLine(out)).orders ? 'basket' : JSON.parse(lastLine(out)).refused))
    }))
    await gate
    measured.parallel = answers
    expect(answers.filter((a) => a === 'basket')).toHaveLength(2)
    expect(answers.filter((a) => a === 'wallet')).toHaveLength(4)
    expect(await scalar(`SELECT count(*) FROM orders WHERE wallet = '${wallet(14)}'`)).toBe('36')
  }, 60_000)

  it('a chain lock held by another session: the call gives up after the 2 s lock_timeout (55P03), nothing written', async () => {
    await reset()
    const holder = psql(inDb(), ['-c', 'BEGIN', '-c', 'SELECT pg_advisory_xact_lock(28001, 8453)', '-c', 'SELECT pg_sleep(3.5)', '-c', 'COMMIT'])
    for (let i = 0; i < 100 && Number(await scalar("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = 28001 AND granted")) === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const started = Date.now()
    const err = await failure(built(wallet(15)))
    const took = Date.now() - started
    await holder
    measured.lockTimeout = { took }
    expect(err).toMatch(/55P03/)
    expect(took).toBeGreaterThanOrEqual(1_900)
    expect(took).toBeLessThan(3_400)
    expect(await rows()).toEqual({ baskets: 0, legs: 0 })
  }, 60_000)

  it('the leg-hash lookup over 20 000 orders and 2 000 baskets (measured, not a bound)', async () => {
    await reset()
    await seed(20_000, { wallet: wallet(16) })
    await sql(`UPDATE orders SET status = 'cancelled' WHERE wallet = '${wallet(16)}'`)
    await sql(`INSERT INTO baskets (wallet, chain_id, token_in, capital, cadence_s, cycles, t0, mode, threshold_bps,
        leg0_token_out, leg0_n, leg0_weight_num, leg0_weight_den, leg0_order_hash,
        leg1_token_out, leg1_n, leg1_weight_num, leg1_weight_den, leg1_order_hash,
        leg2_token_out, leg2_n, leg2_weight_num, leg2_weight_den, leg2_order_hash, status)
      SELECT '${wallet(16)}', 8453, '${USDC}', '100000000', 86400, 8, 1900000000, 'soft', 2500,
        '${LEG_TOKENS[0]}', 2, 1, 4, '0x' || lpad(to_hex(${0x70000000} + g * 3), 64, '0'),
        '${LEG_TOKENS[1]}', 2, 1, 4, '0x' || lpad(to_hex(${0x70000001} + g * 3), 64, '0'),
        '${LEG_TOKENS[2]}', 4, 1, 2, '0x' || lpad(to_hex(${0x70000002} + g * 3), 64, '0'), 'cancelled'
        FROM generate_series(1, 2000) AS g`)
    await sql('ANALYZE orders; ANALYZE baskets')
    // the function's step 3, run alone under EXPLAIN ANALYZE (its two lookups), five times
    const timings: number[] = []
    for (let i = 0; i < 5; i++) {
      const hashes = built(wallet(17 + i)).hashes.map((x) => `'${x}'`).join(',')
      const out = await sql(`EXPLAIN ANALYZE SELECT EXISTS (SELECT 1 FROM orders WHERE lower(order_hash) = ANY (ARRAY[${hashes}]))
        OR EXISTS (SELECT 1 FROM baskets WHERE lower(leg0_order_hash) = ANY (ARRAY[${hashes}]) OR lower(leg1_order_hash) = ANY (ARRAY[${hashes}])
        OR lower(leg2_order_hash) = ANY (ARRAY[${hashes}]))`)
      const ms = /Execution Time: ([\d.]+) ms/.exec(out)
      timings.push(ms ? Number(ms[1]) : NaN)
    }
    measured.lookupMs = timings
    expect(timings.every((t) => Number.isFinite(t))).toBe(true)
    // and the whole call, on that table, still writes
    expect((await run(built(wallet(30)))).orders).toHaveLength(3)
  }, 120_000)
})
