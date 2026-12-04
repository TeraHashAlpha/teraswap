/**
 * [ADR-028 §4.4 / goal 150 details C, goal 150b R1-R2] The creation ceilings: one database function counts and inserts
 * (create_order_within_ceilings); this module calls it and reads its answer, failing CLOSED.
 *
 * Here: the call (its arguments, its time limit), every answer and error it maps, and the migration's text (the
 * numbers are the app's, the locks come in a fixed order, the function is closed to the browser). The SQL is RUN on
 * Postgres by create-order-within-ceilings.pg.test.ts; the route's behaviour is orders-ceilings.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  CREATE_ORDER_FN,
  MAX_LIVE_ORDERS_PER_WALLET,
  MAX_LIVE_TRUSTED_ORDERS,
  MAX_LIVE_UNTRUSTED_ORDERS,
  ORDER_CEILING_TIMEOUT_MS,
  createOrderWithinCeilings,
  trustedTokenList,
  type OrdersRpcDb,
} from './order-ceilings'

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`
const MIGRATION = readFileSync(new URL('../../../supabase/migrations/20261201180000_add_create_order_within_ceilings.sql', import.meta.url), 'utf-8')

/** A recording fake of `rpc(fn, args).abortSignal(signal)`. */
function fakeDb(answer: () => unknown) {
  const calls: { fn: string; args: Record<string, unknown>; signal: unknown }[] = []
  const db: OrdersRpcDb = {
    rpc: (fn, args) => ({
      abortSignal: async (signal: AbortSignal) => {
        calls.push({ fn, args, signal })
        return answer() as never
      },
    }),
  }
  return { db, calls }
}
const ROW = { wallet: addr(1), chain_id: 8453, token_in: addr(2), price_feed: addr(0) }

describe('the numbers are the owner decisions', () => {
  it('36 per wallet per chain, 400 untrusted per chain, 2,000 trusted per chain (goal 150b R1.1), 3 s for the call', () => {
    expect(MAX_LIVE_ORDERS_PER_WALLET).toBe(36)
    expect(MAX_LIVE_UNTRUSTED_ORDERS).toBe(400)
    expect(MAX_LIVE_TRUSTED_ORDERS).toBe(2_000)
    expect(ORDER_CEILING_TIMEOUT_MS).toBe(3_000)
  })
})

describe('createOrderWithinCeilings: the call', () => {
  it('without a class: the row, a null class and no trusted list, with a time limit', async () => {
    const { db, calls } = fakeDb(() => ({ data: { order: { id: 'r1' } }, error: null }))
    expect(await createOrderWithinCeilings(db, { row: ROW, trust: null, registry: new Map([[addr(5), addr(6)]]) })).toEqual({ kind: 'created', order: { id: 'r1' } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ fn: CREATE_ORDER_FN, args: { p_order: ROW, p_trust: null, p_trusted: null } })
    expect(calls[0].signal).toBeInstanceOf(AbortSignal)
  })

  it('with a class: the trusted tokens as [{ token, feed }], lower case and sorted', async () => {
    const { db, calls } = fakeDb(() => ({ data: { refused: 'trusted' }, error: null }))
    const registry = new Map([[addr(0xb).toUpperCase().replace('0X', '0x'), addr(0xfb)], [addr(0xa), addr(0xfa)]])
    expect(await createOrderWithinCeilings(db, { row: ROW, trust: 'trusted', registry })).toEqual({ kind: 'refused', ceiling: 'trusted' })
    expect(calls[0].args).toEqual({ p_order: ROW, p_trust: 'trusted', p_trusted: [{ token: addr(0xa), feed: addr(0xfa) }, { token: addr(0xb), feed: addr(0xfb) }] })
    expect(trustedTokenList(new Map())).toEqual([])
  })
})

describe('createOrderWithinCeilings: every answer', () => {
  const cases: [string, () => unknown, unknown][] = [
    ['the row', () => ({ data: { order: { id: 'x' } }, error: null }), { kind: 'created', order: { id: 'x' } }],
    ['refused: wallet', () => ({ data: { refused: 'wallet' }, error: null }), { kind: 'refused', ceiling: 'wallet' }],
    ['refused: untrusted', () => ({ data: { refused: 'untrusted' }, error: null }), { kind: 'refused', ceiling: 'untrusted' }],
    ['refused: trusted', () => ({ data: { refused: 'trusted' }, error: null }), { kind: 'refused', ceiling: 'trusted' }],
    ['class needed', () => ({ data: { refused: 'class_needed' }, error: null }), { kind: 'class_needed' }],
    ['a duplicate hash (23505)', () => ({ data: null, error: { code: '23505', message: 'dup' } }), { kind: 'duplicate' }],
    ['a NOT NULL violation of the insert (23502)', () => ({ data: null, error: { code: '23502', message: 'null value' } }), { kind: 'insert_error', message: 'null value' }],
    ['a value of the wrong type (22P02)', () => ({ data: null, error: { code: '22P02', message: 'bad int' } }), { kind: 'insert_error', message: 'bad int' }],
  ]
  for (const [name, answer, expected] of cases) {
    it(name, async () => {
      expect(await createOrderWithinCeilings(fakeDb(answer).db, { row: ROW, trust: null })).toEqual(expected)
    })
  }

  it('fails CLOSED (unavailable) on: the function missing, its own argument check, a timeout, any other error, a throw, an unknown shape', async () => {
    const answers: (() => unknown)[] = [
      () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }),
      () => ({ data: null, error: { code: '42883', message: 'function does not exist' } }),
      () => ({ data: null, error: { code: '22023', message: 'p_order must be a JSON object' } }),
      () => ({ data: null, error: { code: '57014', message: 'statement timeout' } }),
      // [goal 150c R2-4] the function's own bounds: a lock wait past 2 s, and more than 2 s since the call started
      () => ({ data: null, error: { code: '55P03', message: 'canceling statement due to lock timeout' } }),
      () => ({ data: null, error: { code: '57014', message: 'create_order_within_ceilings: 00:00:02.1 since the call started (bound 2 s), nothing inserted' } }),
      () => ({ data: null, error: { code: '40P01', message: 'deadlock' } }),
      () => ({ data: null, error: { message: 'fetch failed' } }),
      () => {
        throw new Error('aborted')
      },
      () => ({ data: null, error: null }),
      () => ({ data: true, error: null }),
      () => ({ data: [], error: null }),
      () => ({ data: { refused: 'something else' }, error: null }),
      () => ({ data: { order: 'not a row' }, error: null }),
      () => null,
    ]
    for (const answer of answers) {
      expect(await createOrderWithinCeilings(fakeDb(answer).db, { row: ROW, trust: null })).toEqual({ kind: 'unavailable' })
    }
  })
})

describe('the migration says what the app says', () => {
  it('the three ceilings are the app constants', () => {
    expect(MIGRATION).toMatch(new RegExp(`c_max_wallet\\s+CONSTANT integer := ${MAX_LIVE_ORDERS_PER_WALLET};`))
    expect(MIGRATION).toMatch(new RegExp(`c_max_untrusted CONSTANT integer := ${MAX_LIVE_UNTRUSTED_ORDERS};`))
    expect(MIGRATION).toMatch(new RegExp(`c_max_trusted\\s+CONSTANT integer := ${MAX_LIVE_TRUSTED_ORDERS};`))
    expect(MIGRATION).toContain(`CREATE OR REPLACE FUNCTION public.${CREATE_ORDER_FN}(`)
  })

  it('the locks: transaction-scoped, the chain first and then the wallet, both before the first count', () => {
    const body = MIGRATION.slice(MIGRATION.indexOf('BEGIN'))
    const chainLock = body.indexOf('PERFORM pg_advisory_xact_lock(28001, v_chain);')
    const walletLock = body.indexOf("PERFORM pg_advisory_xact_lock(28002, hashtext(v_chain::text || ':' || v_wallet));")
    const firstCount = body.indexOf('SELECT count(*)')
    expect(chainLock).toBeGreaterThan(0)
    expect(walletLock).toBeGreaterThan(chainLock)
    expect(firstCount).toBeGreaterThan(walletLock)
    expect(body).not.toMatch(/pg_advisory_lock\(|pg_try_advisory/) // never a session lock, never a try
  })

  it('live = active or executing, in every count; the insert writes status active', () => {
    const counts = MIGRATION.match(/status IN \('active', 'executing'\)/g) ?? []
    expect(counts).toHaveLength(3)
    expect(MIGRATION).toMatch(/r\.floor_tier, r\.floor_ack_at, 'active'\n/)
  })

  it('[goal 150c R2-4] its time bound, below the route\'s abort: lock_timeout 2 s first; no statement_timeout; past 2 s since the call started, 57014 before the insert', () => {
    const body = MIGRATION.slice(MIGRATION.indexOf('BEGIN'), MIGRATION.indexOf('$$;'))
    const code = body.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n') // the statements, not the comments
    // the first statement of the body, before the two locks: every lock wait of the call is bounded
    expect(code.split('\n')[1].trim()).toBe("SET LOCAL lock_timeout = '2s';")
    expect(code.indexOf("SET LOCAL lock_timeout = '2s';")).toBeLessThan(code.indexOf('PERFORM pg_advisory_xact_lock(28001'))
    expect(2_000).toBeLessThan(ORDER_CEILING_TIMEOUT_MS)
    // owner, 2026-12-03: no statement_timeout (a SET inside the function does not re-arm the running statement's timer)
    expect(code).not.toMatch(/statement_timeout/)
    // the call's start, and the check after the last refusal, before the insert, that nothing is inserted past 2 s
    expect(MIGRATION).toContain('v_started CONSTANT timestamptz := clock_timestamp();')
    const check = code.indexOf("IF clock_timestamp() - v_started > interval '2 seconds' THEN")
    expect(check).toBeGreaterThan(code.lastIndexOf("RETURN jsonb_build_object('refused'"))
    expect(code.indexOf("USING ERRCODE = 'query_canceled';", check)).toBeGreaterThan(check)
    expect(code.indexOf('INSERT INTO orders')).toBeGreaterThan(code.indexOf("USING ERRCODE = 'query_canceled';"))
  })

  it('closed to the browser: EXECUTE revoked from PUBLIC, anon and authenticated; granted to service_role; SECURITY INVOKER', () => {
    expect(MIGRATION).toContain('REVOKE ALL ON FUNCTION public.create_order_within_ceilings(jsonb, text, jsonb) FROM PUBLIC;')
    expect(MIGRATION).toContain('REVOKE ALL ON FUNCTION public.create_order_within_ceilings(jsonb, text, jsonb) FROM anon, authenticated;')
    expect(MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.create_order_within_ceilings(jsonb, text, jsonb) TO service_role;')
    expect(MIGRATION).toContain('SECURITY INVOKER')
    expect(MIGRATION).not.toContain('SECURITY DEFINER')
    expect(MIGRATION).toContain('SET search_path = public, pg_temp')
    expect(MIGRATION).toMatch(/-- ROLLBACK/)
  })
})
