/**
 * [goal 180] readBasketCapability: the readers' rule of migration 20261116120000, on the server's clock. Capable only
 * with a row, `basket_capable` true, a stamp at most 300 s old and at most 60 s ahead, and no `paused`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
// the keeper's own freshness figure: the two sides must not part
import { CAPABLE_FRESH_MS as KEEPER_FRESH_MS } from '../../../contracts/order-engine/executor/basket-capability.js'

const db = vi.hoisted(() => ({
  client: true,
  answer: { data: null as unknown, error: null as unknown },
  throws: false,
  calls: [] as unknown[][],
}))

vi.mock('@/lib/supabase', () => ({
  getSupabase: () =>
    !db.client
      ? null
      : {
          from: (table: string) => ({
            select: (columns: string) => ({
              eq: (column: string, value: unknown) => ({
                maybeSingle: async () => {
                  db.calls.push([table, columns, column, value])
                  if (db.throws) throw new Error('fetch failed: https://project.example/rest/v1/secret')
                  return db.answer
                },
              }),
            }),
          }),
        },
}))

import { readBasketCapability, CAPABLE_FRESH_MS, CAPABLE_FUTURE_MS } from './capability'

const NOW = Date.parse('2026-12-16T18:47:00.000Z')
const stamp = (agoMs: number) => new Date(NOW - agoMs).toISOString()
const row = (over: Record<string, unknown> = {}) => ({ basket_capable: true, basket_capable_at: stamp(1_000), paused: null, ...over })
const answerWith = (data: unknown) => { db.answer = { data, error: null } }

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  db.client = true
  db.throws = false
  db.calls = []
  answerWith(row())
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('readBasketCapability', () => {
  it('capable with a fresh stamp, and reads only that chain\'s row', async () => {
    expect(await readBasketCapability(8453)).toEqual({ capable: true, reason: null })
    expect(db.calls).toEqual([['keeper_runtime_config', 'basket_capable, basket_capable_at, paused', 'chain_id', 8453]])
  })

  it('no row: no-row', async () => {
    answerWith(null)
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'no-row' })
  })

  it.each([false, null, undefined, 'true', 1])('basket_capable %p: not-capable', async (value) => {
    answerWith(row({ basket_capable: value }))
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'not-capable' })
  })

  it('the 300 s boundary: exactly 300 s old is capable, one millisecond older is stale', async () => {
    answerWith(row({ basket_capable_at: stamp(300_000) }))
    expect(await readBasketCapability(8453)).toEqual({ capable: true, reason: null })
    answerWith(row({ basket_capable_at: stamp(300_001) }))
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'stale' })
  })

  it('the 60 s boundary: exactly 60 s ahead is capable, one millisecond further is future', async () => {
    answerWith(row({ basket_capable_at: stamp(-60_000) }))
    expect(await readBasketCapability(8453)).toEqual({ capable: true, reason: null })
    answerWith(row({ basket_capable_at: stamp(-60_001) }))
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'future' })
  })

  it.each([null, undefined, '', 'not a date', 1_800_000_000])('a capable flag with stamp %p is not fresh: stale', async (value) => {
    answerWith(row({ basket_capable_at: value }))
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'stale' })
  })

  it('reads the database\'s own timestamp text', async () => {
    answerWith(row({ basket_capable_at: '2026-12-16T18:46:00.123456+00:00' }))
    expect(await readBasketCapability(8453)).toEqual({ capable: true, reason: null })
  })

  it.each(['rpc-auth', ''])('paused %p: paused', async (value) => {
    answerWith(row({ paused: value }))
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'paused' })
  })

  it('a query error, a throw and no client are each read-failed, and nothing of the error is logged but its code', async () => {
    db.answer = { data: row(), error: { code: '42703', message: 'column https://project.example/secret does not exist' } }
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'read-failed' })
    answerWith(row())
    db.throws = true
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'read-failed' })
    db.client = false
    expect(await readBasketCapability(8453)).toEqual({ capable: false, reason: 'read-failed' })
    const logged = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(' ')
    expect(logged).toContain('42703')
    expect(logged).not.toContain('project.example')
  })

  it('the freshness figure is the keeper\'s own', () => {
    expect(CAPABLE_FRESH_MS).toBe(KEEPER_FRESH_MS)
    expect(CAPABLE_FUTURE_MS).toBe(60_000)
  })
})
