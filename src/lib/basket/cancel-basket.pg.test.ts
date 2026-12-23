// @vitest-environment node
/**
 * [goal 193 A.3 / C] cancel_basket (supabase/migrations/20261221120000_add_cancel_basket.sql) RUN on a real Postgres.
 *
 * Skipped unless ORDERS_SQL_TEST_DSN names a THROWAWAY local Postgres and psql is installed (scratch-pg.ts; CI has
 * neither, so CI runs only the first block, which needs no database). Never point it at a real database.
 *
 * What it shows, always comparing whole rows (every column, and the row version xmin, so a write that changes nothing is
 * still seen):
 *   - one call: the basket and its live orders become `cancelled`; an order in each other status is untouched; nothing
 *     else of a row changes; another basket and another order of the wallet are untouched;
 *   - ALL OR NONE: a failure injected at each of the four row writes (the basket, leg 0, leg 1, leg 2) leaves the basket
 *     and every order as they were; the same call without the injection cancels them (the control);
 *   - not found (unknown id, another wallet, another chain) is one answer; not active; already cancelled writes nothing;
 *   - two cancels at once: one writes; a create and a cancel of one wallet wait for each other, both ways round;
 *   - the lock and time bounds: 55P03 and 57014, nothing written; the keeper's `completed` that lands first wins;
 *   - never a signature in the answer; the browser's roles cannot call it; the runbook's read gives the row it expects.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { CANCEL_FN, PG_RUN, SCRATCH_DSN, createScratch, psql, type Scratch } from '@/test-utils/scratch-pg'
import { BASKET_TOKENS } from '@/test-utils/basket-request'

type Row = Record<string, unknown>

const hex = (n: number, width: number) => n.toString(16).padStart(width, '0')
const ZERO = `0x${hex(0, 40)}`
const USDC = BASKET_TOKENS.tokenIn.address
const LEGS = BASKET_TOKENS.legs.slice(0, 3)
const N = [2, 2, 4]
const wallet = (k: number) => `0x${hex(0xcafe0000 + k, 40)}`
const NO_BASKET = '00000000-0000-4000-8000-00000000dead'

// ── the migration and the runbook (no database) ──

/** The function body as PostgreSQL stores it (pg_proc.prosrc): the text between the dollar quotes of `AS $$ … $$;`. */
function fileBodySha256(): { sha: string; length: number } {
  const body = /\nAS \$\$([\s\S]*?)\$\$;/.exec(readFileSync(CANCEL_FN, 'utf-8'))
  if (!body) throw new Error('the migration has no AS $$ … $$; body')
  return { sha: createHash('sha256').update(body[1], 'utf8').digest('hex'), length: body[1].length }
}
/** The runbook's "Split DCA: the cancel function" section (to the next section). */
function runbookSection(): string {
  const runbook = readFileSync(new URL('../../../docs/Runbooks/EXECUTOR-OPERATIONS.md', import.meta.url), 'utf-8')
  const from = runbook.indexOf('### Split DCA: the cancel function')
  if (from < 0) throw new Error('the runbook has no "Split DCA: the cancel function"')
  return runbook.slice(from, runbook.indexOf('\n### ', from + 1))
}
/** The confirming read as the runbook writes it (its step 3), to be run as it is. */
function runbookRead(): string {
  const section = runbookSection()
  const step = section.indexOf('3. **The read AFTER')
  const open = section.indexOf('```sql\n', step)
  const close = section.indexOf('```', open + 7)
  if (step < 0 || open < 0 || close < 0) throw new Error('the runbook has no step 3 read')
  return section.slice(open + 7, close).replace(/^ {3}/gm, '').trim()
}

describe('the migration of the cancel function and its runbook steps (no database needed)', () => {
  it("its prefix is its own, its first statement is SET lock_timeout = '3s', it is SECURITY INVOKER and service_role only", () => {
    const prefixes = readdirSync(new URL('../../../supabase/migrations/', import.meta.url)).map((f) => f.slice(0, 14))
    expect(CANCEL_FN.pathname.endsWith('/20261221120000_add_cancel_basket.sql')).toBe(true)
    expect(prefixes.filter((p) => p === '20261221120000')).toHaveLength(1)
    const statements = readFileSync(CANCEL_FN, 'utf-8').replace(/--[^\n]*/g, '').trim()
    expect(statements.split('\n')[0]).toBe("SET lock_timeout = '3s';")
    expect(statements).toContain('SECURITY INVOKER')
    expect(statements).not.toContain('SECURITY DEFINER')
    expect(statements.match(/GRANT [^;]*;/g)).toEqual(['GRANT EXECUTE ON FUNCTION public.cancel_basket(uuid, text, integer) TO service_role;'])
    expect(statements).toContain('REVOKE ALL ON FUNCTION public.cancel_basket(uuid, text, integer) FROM PUBLIC;')
    expect(statements).toContain('REVOKE ALL ON FUNCTION public.cancel_basket(uuid, text, integer) FROM anon, authenticated;')
  })

  it('the runbook names the file and expects the sha-256 of the body on this branch', () => {
    const section = runbookSection()
    expect(section).toContain('`supabase/migrations/20261221120000_add_cancel_basket.sql`')
    expect(section).toMatch(/1\. \*\*The read BEFORE\.\*\* Run the read of step 3 now[\s\S]*expect \*\*no row\*\*/)
    const expected = /expect exactly one row `f \| ([0-9a-f]{64}) \| f \| f \| t`/.exec(section)
    const { sha, length } = fileBodySha256()
    expect(length).toBeGreaterThan(1_000) // the length sentinel: a body cut short shows here
    expect(expected?.[1]).toBe(sha)
    // the negative control: one character more in the body is another hash
    expect(createHash('sha256').update(`${readFileSync(CANCEL_FN, 'utf-8')} `, 'utf8').digest('hex')).not.toBe(sha)
  })

  it('every column the function names is a column of production (supabase/production-columns)', () => {
    const production = (table: string) =>
      (JSON.parse(readFileSync(new URL(`../../../supabase/production-columns/${table}.json`, import.meta.url), 'utf-8')) as { columns: unknown[] }).columns
        .map((c) => (typeof c === 'string' ? c : (c as { name: string }).name))
    const body = /\nAS \$\$([\s\S]*?)\$\$;/.exec(readFileSync(CANCEL_FN, 'utf-8'))![1].replace(/--[^\n]*/g, '')
    const orders = [...new Set([...body.matchAll(/\bo\.([a-z_]+)/g)].map((m) => m[1]))].sort()
    const baskets = [...new Set([...body.matchAll(/\bv_basket\.([a-z0-9_]+)/g)].map((m) => m[1]))].sort()
    expect(orders).toEqual(['basket_id', 'dca_executed', 'id', 'order_data', 'order_hash', 'status', 'token_out_symbol'])
    expect(baskets).toEqual([
      'id', 'leg0_n', 'leg0_order_hash', 'leg0_token_out', 'leg1_n', 'leg1_order_hash', 'leg1_token_out', 'leg2_n', 'leg2_order_hash', 'leg2_token_out', 'status',
    ])
    expect(orders.filter((c) => !production('orders').includes(c))).toEqual([])
    expect([...baskets, 'wallet', 'chain_id'].filter((c) => !production('baskets').includes(c))).toEqual([])
  })
})

// ── the function on Postgres ──

let seq = 0
interface Fixture { id: string; wallet: string; hashes: string[]; orderIds: string[]; signatures: string[] }

/** The arguments of a basket creation as the route builds them (the columns the creation function reads). */
function creationArgs(owner: string) {
  const s = ++seq
  const hashes = N.map((_, i) => `0x${hex(0xc0000000 + s * 10 + i, 64)}`)
  const signatures = N.map((_, i) => `0x${hex(0xd0000000 + s * 10 + i, 130)}`)
  const orders = LEGS.map((leg, i) => ({
    wallet: owner, order_type: 'dca', token_in: USDC, token_in_symbol: 'USDC', token_out: leg.address, token_out_symbol: leg.symbol,
    amount_in: String(25_000_000 * (i + 1)), min_amount_out: '1000', target_price: '0', price_feed: ZERO, price_condition: 'above',
    expiry: 2_000_000_000, nonce: s * 10 + i, signature: signatures[i], order_hash: hashes[i], dca_interval: 43_200, dca_total: N[i],
    router: `0x${hex(0x4444, 40)}`, order_data: { owner, nonce: String(s * 10 + i) }, token_in_decimals: 6, token_out_decimals: leg.decimals,
    chain_id: 8453, status: 'active',
  }))
  const weights = [[1, 4], [1, 4], [1, 2]]
  const basket: Row = {
    wallet: owner, chain_id: 8453, token_in: USDC, capital: '100000000', cadence_s: 86_400, cycles: 8, t0: 1_900_000_000,
    first_buy: 'reference', mode: 'soft', threshold_bps: 2_500, stable_leg: null, band_bps: null, band_ack_at: null,
    ...Object.fromEntries(LEGS.flatMap((leg, i) => [
      [`leg${i}_token_out`, leg.address], [`leg${i}_n`, N[i]], [`leg${i}_weight_num`, weights[i][0]],
      [`leg${i}_weight_den`, weights[i][1]], [`leg${i}_order_hash`, hashes[i]],
    ])),
  }
  return { basket, orders, hashes, signatures }
}
const creation = (a: { basket: Row; orders: Row[] }) =>
  `SELECT create_basket_within_ceilings($b$${JSON.stringify(a.basket)}$b$::jsonb, $o$${JSON.stringify(a.orders)}$o$::jsonb, NULL, NULL)`
const cancel = (id: string, owner: string, chain = 8453) => `SELECT cancel_basket('${id}'::uuid, '${owner}', ${chain})`

const measured: Record<string, unknown> = {}

describe.skipIf(!PG_RUN)('cancel_basket on Postgres', () => {
  let s: Scratch
  const sql = (text: string) => s.sql(text)
  const scalar = (text: string) => s.scalar(text)
  const run = async (text: string) => JSON.parse(await scalar(text)) as Row
  const failure = (text: string, setup: string[] = []) =>
    psql(s.dsn, ['-v', 'VERBOSITY=verbose', ...setup.flatMap((x) => ['-c', x]), '-c', text]).then(() => 'no error', (err: Error) => err.message)

  /** Creates a basket through the creation function, then puts each of its orders in a status. */
  async function basket(owner: string, statuses: string[] = ['active', 'active', 'active']): Promise<Fixture> {
    const args = creationArgs(owner)
    const got = (await run(creation(args))) as { basket: Row; orders: Row[] }
    const orderIds = got.orders.map((o) => String(o.id))
    for (const [i, status] of statuses.entries()) {
      if (status !== 'active') await sql(`UPDATE orders SET status = '${status}', dca_executed = ${i + 1} WHERE id = '${orderIds[i]}'`)
    }
    return { id: String(got.basket.id), wallet: owner, hashes: args.hashes, orderIds, signatures: args.signatures }
  }
  /** Every row of both tables, whole, with its version: equal before and after = nothing was written. */
  const state = async () => ({
    baskets: JSON.parse(await scalar("SELECT coalesce(jsonb_object_agg(b.id, to_jsonb(b) || jsonb_build_object('xmin', b.xmin::text)), '{}') FROM baskets b")) as Record<string, Row>,
    orders: JSON.parse(await scalar("SELECT coalesce(jsonb_object_agg(o.id, to_jsonb(o) || jsonb_build_object('xmin', o.xmin::text)), '{}') FROM orders o")) as Record<string, Row>,
  })
  const statusesOf = async (f: Fixture) => [
    await scalar(`SELECT status FROM baskets WHERE id = '${f.id}'`),
    ...(await Promise.all(f.orderIds.map((id) => scalar(`SELECT status FROM orders WHERE id = '${id}'`)))),
  ]
  /** Waits until `count` advisory locks of a class are held (another session is inside its transaction). */
  const waitFor = async (query: string) => {
    for (let i = 0; i < 250; i++) {
      if ((await scalar(query)) === 't') return
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error(`never true: ${query}`)
  }
  const walletLockHeld = "SELECT count(*) > 0 FROM pg_locks WHERE locktype = 'advisory' AND classid = 28002 AND granted"

  beforeAll(async () => {
    s = await createScratch('cancel_basket')
    // The failure injection: the row write whose id the session names raises.
    await sql(`CREATE FUNCTION inject_cancel_failure() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF current_setting('test.fail_at', true) = NEW.id::text THEN
          RAISE EXCEPTION 'injected failure at the write of a row' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $f$`)
    // AFTER: the row has been written when it raises, so only the transaction can take it back.
    await sql('CREATE TRIGGER inject_cancel_basket AFTER UPDATE ON baskets FOR EACH ROW EXECUTE FUNCTION inject_cancel_failure()')
    await sql('CREATE TRIGGER inject_cancel_order AFTER UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION inject_cancel_failure()')
    // Every row write, counted.
    await sql('CREATE TABLE row_writes (n bigserial, tab text, id uuid, status text)')
    await sql(`CREATE FUNCTION count_row_write() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN INSERT INTO row_writes (tab, id, status) VALUES (TG_TABLE_NAME, NEW.id, NEW.status); RETURN NEW; END $f$`)
    await sql('CREATE TRIGGER count_basket_write AFTER UPDATE ON baskets FOR EACH ROW EXECUTE FUNCTION count_row_write()')
    await sql('CREATE TRIGGER count_order_write AFTER UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION count_row_write()')
    measured.server = await scalar('SHOW server_version')
  }, 120_000)
  afterAll(async () => {
    console.info(`PG-CANCEL ${JSON.stringify(measured)}`)
    await s.drop()
  })
  beforeEach(async () => void (await sql('TRUNCATE orders, baskets, basket_ticks, row_writes CASCADE')))
  const writes = async () => JSON.parse(await scalar("SELECT coalesce(json_agg(tab || ':' || status ORDER BY n), '[]') FROM row_writes")) as string[]

  it('an active basket: the basket and its live orders become cancelled, and nothing else of any row changes', async () => {
    const f = await basket(wallet(1), ['active', 'executing', 'active'])
    const other = await basket(wallet(1))
    await sql(`INSERT INTO orders (wallet, order_type, token_in, token_in_symbol, token_out, token_out_symbol, amount_in, min_amount_out, target_price,
      price_feed, expiry, signature, order_hash, chain_id, status) VALUES ('${wallet(1)}', 'dca', '${USDC}', 'USDC', '${LEGS[0].address}', 'OUT', '1', '1',
      '0', '${ZERO}', 2000000000, '0x${hex(0xfeed, 130)}', '0x${hex(0xfeed, 64)}', 8453, 'active')`)
    await sql('TRUNCATE row_writes')
    const before = await state()
    const got = await run(cancel(f.id, f.wallet))
    expect(got).toEqual({
      basket: { id: f.id, status: 'cancelled' },
      changed: true,
      legs: LEGS.map((leg, i) => ({
        index: i, token_out: leg.address, n: N[i], order_hash: f.hashes[i], order_id: f.orderIds[i], symbol: leg.symbol,
        status: 'cancelled', executed: i === 1 ? 2 : 0, was_executing: i === 1, order_data: before.orders[f.orderIds[i]].order_data,
      })),
    })
    const after = await state()
    const mine = new Set([f.id, ...f.orderIds])
    for (const table of ['baskets', 'orders'] as const) {
      expect(Object.keys(after[table])).toEqual(Object.keys(before[table]))
      for (const [id, row] of Object.entries(after[table])) {
        const was = before[table][id]
        if (!mine.has(id)) expect(row, id).toEqual(was) // the other basket, its legs, the ordinary order: not one byte
        else expect({ ...row, xmin: 0, updated_at: 0 }, id).toEqual({ ...was, status: 'cancelled', xmin: 0, updated_at: 0 })
      }
    }
    expect(await statusesOf(other)).toEqual(['active', 'active', 'active', 'active'])
    expect(await writes()).toEqual(['baskets:cancelled', 'orders:cancelled', 'orders:cancelled', 'orders:cancelled'])
    // never a signature, whatever the row holds
    const text = JSON.stringify(got)
    expect(text).not.toContain('signature')
    for (const sig of f.signatures) expect(text).not.toContain(sig.slice(2))
  }, 60_000)

  it('an order in each status: active and executing are cancelled, executed, expired, failed and cancelled are untouched', async () => {
    const outcome: Row = {}
    for (const status of ['active', 'executing', 'executed', 'expired', 'failed', 'cancelled']) {
      const f = await basket(wallet(2), ['active', status, 'active'])
      const before = await state()
      const got = await run(cancel(f.id, f.wallet))
      const after = await state()
      const live = status === 'active' || status === 'executing'
      expect((await statusesOf(f))[2], status).toBe(live ? 'cancelled' : status)
      if (!live) expect(after.orders[f.orderIds[1]], status).toEqual(before.orders[f.orderIds[1]]) // not even rewritten (xmin)
      const leg = (got.legs as Row[])[1]
      expect([leg.status, leg.was_executing, leg.executed], status).toEqual([live ? 'cancelled' : status, status === 'executing', status === 'active' ? 0 : 2])
      expect([(await statusesOf(f))[0], (await statusesOf(f))[1], (await statusesOf(f))[3]], status).toEqual(['cancelled', 'cancelled', 'cancelled'])
      outcome[status] = leg.status
    }
    measured.statuses = outcome
  }, 60_000)

  it('ALL OR NONE: a failure injected at each of the four row writes leaves the basket and every order as they were', async () => {
    const outcome: Row = {}
    for (const at of ['basket', 'leg 0', 'leg 1', 'leg 2']) {
      await sql('TRUNCATE orders, baskets, basket_ticks, row_writes CASCADE')
      const f = await basket(wallet(3), ['active', 'executing', 'active'])
      const id = at === 'basket' ? f.id : f.orderIds[Number(at.slice(-1))]
      const before = await state()
      const err = await failure(cancel(f.id, f.wallet), [`SET test.fail_at = '${id}'`])
      expect(err, at).toMatch(/P0001/)
      expect(err, at).toMatch(/injected failure/)
      expect(await state(), at).toEqual(before) // every column and every row version
      // the control: the same call, no injection, cancels all four
      const got = await run(cancel(f.id, f.wallet))
      expect(got.changed, at).toBe(true)
      expect(await statusesOf(f), at).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled'])
      outcome[at] = { injected: 'unchanged', control: await statusesOf(f) }
    }
    measured.allOrNone = outcome
  }, 120_000)

  it('an unknown id, another wallet and another chain are ONE answer, and write nothing', async () => {
    const f = await basket(wallet(4))
    const before = await state()
    const answers = [
      await scalar(cancel(NO_BASKET, f.wallet)),
      await scalar(cancel(f.id, wallet(5))),
      await scalar(cancel(f.id, f.wallet, 42_161)),
    ]
    expect(answers).toEqual(Array(3).fill('{"refused": "not_found"}'))
    expect(await state()).toEqual(before)
    // the wallet compares lower case (the control: the owner's own, in capitals, is the owner)
    expect((await run(cancel(f.id, `0x${f.wallet.slice(2).toUpperCase()}`))).changed).toBe(true)
  }, 60_000)

  it('a completed and an expired basket are refused with their status, and nothing is written, its live legs included', async () => {
    for (const status of ['completed', 'expired']) {
      const f = await basket(wallet(6), ['executed', 'active', 'executing'])
      await sql(`UPDATE baskets SET status = '${status}' WHERE id = '${f.id}'`)
      const before = await state()
      expect(await run(cancel(f.id, f.wallet))).toEqual({ refused: 'not_active', status })
      expect(await state(), status).toEqual(before)
    }
  }, 60_000)

  it('a basket already cancelled: the same shape, `changed` false, and not one row written (the row versions are the same)', async () => {
    const f = await basket(wallet(7), ['active', 'executing', 'executed'])
    const first = await run(cancel(f.id, f.wallet))
    await sql('TRUNCATE row_writes')
    const before = await state()
    const second = await run(cancel(f.id, f.wallet))
    expect(await state()).toEqual(before)
    expect(await writes()).toEqual([])
    expect(second.changed).toBe(false)
    expect(second.basket).toEqual(first.basket)
    expect((second.legs as Row[]).map((l) => l.status)).toEqual(['cancelled', 'cancelled', 'executed'])
    // was_executing says what THIS call found: the second one found no order executing
    expect((first.legs as Row[]).map((l) => l.was_executing)).toEqual([false, true, false])
    expect((second.legs as Row[]).map((l) => l.was_executing)).toEqual([false, false, false])
  }, 60_000)

  it('a leg whose order row is missing or belongs to another basket: the others are cancelled, that leg has null, no other row is touched', async () => {
    const f = await basket(wallet(8))
    const g = await basket(wallet(8))
    await sql(`UPDATE orders SET basket_id = '${g.id}' WHERE id = '${f.orderIds[1]}'`)
    const before = await state()
    const got = await run(cancel(f.id, f.wallet))
    expect((got.legs as Row[]).map((l) => [l.index, l.order_id, l.status, l.was_executing])).toEqual([
      [0, f.orderIds[0], 'cancelled', false], [1, null, null, false], [2, f.orderIds[2], 'cancelled', false],
    ])
    expect((await state()).orders[f.orderIds[1]]).toEqual(before.orders[f.orderIds[1]])
  }, 60_000)

  it('two cancels at the same moment: one writes (four row writes in all), the other answers the cancelled basket', async () => {
    const outcomes: number[] = []
    for (let round = 0; round < 5; round++) {
      await sql('TRUNCATE orders, baskets, basket_ticks, row_writes CASCADE')
      const f = await basket(wallet(9), ['active', 'active', 'active'])
      await sql('TRUNCATE row_writes')
      const gate = psql(s.dsn, ['-c', 'SELECT pg_advisory_lock(777)', '-c', 'SELECT pg_sleep(0.5)'])
      await waitFor("SELECT count(*) > 0 FROM pg_locks WHERE locktype = 'advisory' AND objid = 777 AND granted")
      const answers = await Promise.all(Array.from({ length: 4 }, () =>
        psql(s.dsn, ['-c', 'SELECT pg_advisory_lock_shared(777)', '-c', 'SELECT pg_advisory_unlock_shared(777)', '-c', cancel(f.id, f.wallet)])
          .then((out) => JSON.parse(out.trim().split('\n').pop()!) as Row)))
      await gate
      expect(answers.map((a) => (a.basket as Row).status)).toEqual(Array(4).fill('cancelled'))
      expect(answers.filter((a) => a.changed === true)).toHaveLength(1)
      expect(await writes()).toHaveLength(4)
      outcomes.push((await writes()).length)
    }
    measured.parallelCancels = { rounds: outcomes.length, callsPerRound: 4, rowWritesPerRound: outcomes }
  }, 120_000)

  /** Leaves `count` live ordinary orders of the wallet, so that a basket more passes its ceiling of 36. */
  const seedOrders = (owner: string, count: number) =>
    sql(`INSERT INTO orders (wallet, order_type, token_in, token_in_symbol, token_out, token_out_symbol, amount_in, min_amount_out, target_price,
       price_feed, expiry, signature, order_hash, chain_id, status)
     SELECT '${owner}', 'dca', '${USDC}', 'USDC', '${LEGS[0].address}', 'OUT', '1', '1', '0', '${ZERO}', 2000000000,
       '0x' || lpad(to_hex(${(seq += count) - count} + g), 130, 'a'), '0x' || lpad(to_hex(${seq - count} + g), 64, 'a'), 8453, 'active'
       FROM generate_series(1, ${count}) AS g`)

  it('a create waits for a cancel of the same wallet, and then counts the three freed orders', async () => {
    const f = await basket(wallet(10))
    await seedOrders(f.wallet, 33) // 36 live: the wallet is full
    expect(await run(creation(creationArgs(f.wallet)))).toEqual({ refused: 'wallet' })
    const next = creationArgs(f.wallet)
    // the cancel runs and stays uncommitted for 1 s
    const canceller = psql(s.dsn, ['-c', 'BEGIN', '-c', cancel(f.id, f.wallet), '-c', 'SELECT pg_sleep(1)', '-c', 'COMMIT'])
    await waitFor(walletLockHeld)
    const started = Date.now()
    const created = await run(creation(next))
    const waited = Date.now() - started
    await canceller
    expect(created.refused, 'without the shared lock the creation would count the uncommitted cancel as 36 live and refuse').toBeUndefined()
    expect((created.orders as Row[])).toHaveLength(3)
    expect(waited).toBeGreaterThan(300)
    expect(await scalar(`SELECT count(*) FROM orders WHERE wallet = '${f.wallet}' AND status IN ('active', 'executing')`)).toBe('36')
    measured.createAfterCancel = { waited }
  }, 60_000)

  it("a cancel waits for a create of the same wallet; another wallet's cancel does not", async () => {
    const f = await basket(wallet(11))
    const g = await basket(wallet(12))
    const creator = psql(s.dsn, ['-c', 'BEGIN', '-c', creation(creationArgs(f.wallet)), '-c', 'SELECT pg_sleep(1)', '-c', 'COMMIT'])
    await waitFor(walletLockHeld)
    const time = async (text: string) => {
      const t = Date.now()
      const got = await run(text)
      return { ms: Date.now() - t, changed: got.changed }
    }
    const theirs = await time(cancel(g.id, g.wallet))
    const mine = await time(cancel(f.id, f.wallet))
    await creator
    expect([theirs.changed, mine.changed]).toEqual([true, true])
    expect(theirs.ms).toBeLessThan(600)
    expect(theirs.ms + mine.ms).toBeGreaterThan(600)
    // the basket created meanwhile is not the one cancelled
    expect(await scalar(`SELECT count(*) FROM baskets WHERE wallet = '${f.wallet}' AND status = 'active'`)).toBe('1')
    measured.cancelAfterCreate = { mine: mine.ms, theirs: theirs.ms }
  }, 60_000)

  it("the keeper's completed that lands first wins: the cancel waits for that row, then refuses, nothing written", async () => {
    const f = await basket(wallet(13), ['executed', 'executed', 'executed'])
    const keeper = psql(s.dsn, ['-c', 'BEGIN', '-c', `UPDATE baskets SET status = 'completed' WHERE id = '${f.id}' AND status = 'active'`,
      '-c', 'SELECT pg_advisory_xact_lock(778)', '-c', 'SELECT pg_sleep(0.7)', '-c', 'COMMIT'])
    await waitFor("SELECT count(*) > 0 FROM pg_locks WHERE locktype = 'advisory' AND objid = 778 AND granted")
    expect(await run(cancel(f.id, f.wallet))).toEqual({ refused: 'not_active', status: 'completed' })
    await keeper
    expect(await statusesOf(f)).toEqual(['completed', 'executed', 'executed', 'executed'])
  }, 60_000)

  it('a lock held longer than 2 s, the wallet\'s or a leg row\'s: 55P03, nothing written', async () => {
    const took: Row = {}
    for (const [what, hold] of [
      ['the wallet lock', (f: Fixture) => `SELECT pg_advisory_xact_lock(28002, hashtext('8453:${f.wallet}'))`],
      ['a leg row', (f: Fixture) => `SELECT id FROM orders WHERE id = '${f.orderIds[2]}' FOR UPDATE`],
    ] as const) {
      const f = await basket(wallet(14))
      const before = await state()
      const holder = psql(s.dsn, ['-c', 'BEGIN', '-c', hold(f), '-c', 'SELECT pg_advisory_xact_lock(779)', '-c', 'SELECT pg_sleep(3)', '-c', 'COMMIT'])
      await waitFor("SELECT count(*) > 0 FROM pg_locks WHERE locktype = 'advisory' AND objid = 779 AND granted")
      const started = Date.now()
      const err = await failure(cancel(f.id, f.wallet))
      took[what] = Date.now() - started
      expect(err, what).toMatch(/55P03/)
      expect(await state(), what).toEqual(before)
      await holder
    }
    for (const ms of Object.values(took)) {
      expect(ms).toBeGreaterThanOrEqual(1_900)
      expect(ms).toBeLessThan(2_900)
    }
    measured.lockTimeouts = took
  }, 60_000)

  it('two waits that together pass 2 s: 57014, nothing written', async () => {
    const f = await basket(wallet(15))
    const before = await state()
    // the wallet lock is held for about 1.4 s, the leg's row for about 2.6 s: no single wait reaches 2 s
    const first = psql(s.dsn, ['-c', 'BEGIN', '-c', `SELECT pg_advisory_xact_lock(28002, hashtext('8453:${f.wallet}'))`, '-c', 'SELECT pg_sleep(1.4)', '-c', 'COMMIT'])
    const second = psql(s.dsn, ['-c', 'BEGIN', '-c', `SELECT id FROM orders WHERE id = '${f.orderIds[0]}' FOR UPDATE`, '-c', 'SELECT pg_advisory_xact_lock(780)', '-c', 'SELECT pg_sleep(2.6)', '-c', 'COMMIT'])
    await waitFor("SELECT count(*) > 0 FROM pg_locks WHERE locktype = 'advisory' AND objid = 780 AND granted")
    await waitFor(walletLockHeld)
    const err = await failure(cancel(f.id, f.wallet))
    expect(err).toMatch(/57014/)
    expect(err).toMatch(/nothing cancelled/)
    expect(await state()).toEqual(before)
    await Promise.all([first, second])
    // the control: with nobody holding anything the same call cancels
    expect((await run(cancel(f.id, f.wallet))).changed).toBe(true)
  }, 60_000)

  it('a missing argument is refused (22023), nothing written', async () => {
    const f = await basket(wallet(16))
    const before = await state()
    for (const args of [`NULL, '${f.wallet}', 8453`, `'${f.id}', NULL, 8453`, `'${f.id}', '${f.wallet}', NULL`]) {
      expect(await failure(`SELECT cancel_basket(${args})`), args).toMatch(/22023/)
    }
    expect(await state()).toEqual(before)
  }, 60_000)

  it("the browser's roles cannot call it, service_role can; and as service_role it cancels", async () => {
    const can = (role: string) => scalar(`SELECT has_function_privilege('${role}', 'cancel_basket(uuid, text, integer)', 'execute')`)
    expect([await can('anon'), await can('authenticated'), await can('service_role')]).toEqual(['f', 'f', 't'])
    const f = await basket(wallet(17))
    for (const role of ['anon', 'authenticated']) expect(await failure(cancel(f.id, f.wallet), [`SET ROLE ${role}`]), role).toMatch(/42501/)
    expect(await statusesOf(f)).toEqual(['active', 'active', 'active', 'active'])
    // SECURITY INVOKER: it runs with the caller's own rights. SELECT and UPDATE on the two tables are all it needs (row_writes
    // is this test's own counter).
    await sql('GRANT SELECT, UPDATE ON orders, baskets TO service_role; GRANT INSERT ON row_writes TO service_role; GRANT USAGE ON SEQUENCE row_writes_n_seq TO service_role')
    const out = await psql(s.dsn, ['-c', 'SET ROLE service_role', '-c', cancel(f.id, f.wallet)])
    expect((JSON.parse(out.trim().split('\n').pop()!) as Row).changed).toBe(true)
    expect(await statusesOf(f)).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled'])
  }, 60_000)

  it("the runbook's read, its own text: no row BEFORE the function (a database without it), the expected row AFTER", async () => {
    const read = runbookRead()
    expect(read).toMatch(/to_regprocedure\('public\.cancel_basket\(uuid, text, integer\)'\);$/)
    expect((await psql(SCRATCH_DSN, ['-c', read])).trim()).toBe('')
    expect((await sql(read)).trim()).toBe(`f|${fileBodySha256().sha}|f|f|t`)
    measured.confirmingRead = (await sql(read)).trim()
  })
})
