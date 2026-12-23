// @vitest-environment node
/**
 * [goal 189, commit 2; goal 191] What the Analytics page adds for an order execution (DCA, limit, stop-loss fill): the stored USD of
 * what the fill sold (`order_executions.amount_in_usd`) when it is a JSON NUMBER, finite and from 0 to 10 000, counted as real; above
 * 10 000 it counts 10 000 and one fixed-word warn line says how many (audit A130 S-1); else 0, counted as unpriced (no typed
 * estimate). A column that does not exist yet behaves as null. Each case names its rule.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/route-limits', async (importOriginal) =>
  (await import('@/test-utils/route-limits-off')).routeLimitsOff(await importOriginal<typeof import('@/lib/route-limits')>()))

const state = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase', () => ({
  getSupabase: () => state.client,
  getSupabaseLogger: () => null,
  isSupabaseEnabled: () => true,
}))

import { createFakeSwapsDb } from '@/test-utils/fake-swaps-db'
import { makeOrdersDb } from '@/test-utils/orders-db-fixture'
import { computeDashboard, GET } from './route'

const WALLET = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

/** One fill of a 4-chunk DCA that sells 400 USDC: the chunk is 100 USDC, the symbol is only a label (goal 191). */
function fill(over: Record<string, unknown> = {}, order: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'e1', created_at: '2026-12-10T10:00:00.000Z', tx_hash: '0xe1', amount_in: '100000000', amount_out: '40000000000000000', status: 'confirmed', order_id: 'o1',
    orders: {
      wallet: WALLET, order_type: 'dca', token_in: '0x1', token_in_symbol: 'USDC', token_out: '0x2', token_out_symbol: 'WETH',
      chain_id: 8453, router: '', dca_total: 4, amount_in: '400000000', status: 'executed', ...order,
    },
    ...over,
  }
}

const totals = (rows: Array<Record<string, unknown>>) => {
  const d = computeDashboard([], rows)
  return { usd: d.allTime.totalVolume, trades: d.allTime.tradeCount, estimated: d.estimatedTradeCount, unpriced: d.unpricedTradeCount }
}

describe('rule 1: a stored value of what was sold is what the fill adds, counted as real', () => {
  it('the stored value is what the fill adds, as a JSON number', () => {
    expect(totals([fill({ amount_in_usd: 97.31 })])).toEqual({ usd: 97.31, trades: 1, estimated: 0, unpriced: 0 })
  })

  it('CHANGED (GOAL 191, A130 S-1; was: the text of a number counted): text is not a JSON number, so it is unpriced, never the number it spells', () => {
    for (const text of ['97.31', '0.00', ' 5 ', '1e3']) {
      expect(totals([fill({ amount_in_usd: text })]), text).toEqual({ usd: 0, trades: 1, estimated: 0, unpriced: 1 })
    }
  })

  it('a token the table does not know counts its stored value: no longer unpriced', () => {
    expect(totals([fill({ amount_in_usd: 12.5 }, { token_in_symbol: 'SKY' })])).toEqual({ usd: 12.5, trades: 1, estimated: 0, unpriced: 0 })
  })

  it('a stored 0 is a value (unlike a swap\'s 0.00): adds 0, neither estimated nor unpriced', () => {
    expect(totals([fill({ amount_in_usd: 0 })])).toEqual({ usd: 0, trades: 1, estimated: 0, unpriced: 0 })
  })

  it('CHANGED (GOAL 191, A130 S-1; was: anything under 1e15 counted as stored): 10 000 counts as stored, above it counts 10 000 (boundary pair)', () => {
    expect(totals([fill({ amount_in_usd: 10_000 })])).toMatchObject({ usd: 10_000, unpriced: 0 })
    expect(totals([fill({ amount_in_usd: 10_000.01 })])).toMatchObject({ usd: 10_000, unpriced: 0 })
    expect(totals([fill({ amount_in_usd: 999_999_999_999_999 })])).toMatchObject({ usd: 10_000, unpriced: 0 })
    expect(totals([fill({ amount_in_usd: 1e15 })])).toMatchObject({ usd: 10_000, unpriced: 0 })
  })
})

describe('rule 1b (A130 S-1): above the ceiling, ONE fixed-word warn line per request, with the count and never an id', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('3 fills above the ceiling and 2 at or under it: one line, count 3; the line carries no id, wallet or hash', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rows = [
      fill({ id: 'a1', tx_hash: '0xa1', amount_in_usd: 10_000.01 }),
      fill({ id: 'a2', tx_hash: '0xa2', amount_in_usd: 5e9 }),
      fill({ id: 'a3', tx_hash: '0xa3', amount_in_usd: 10_000.5 }),
      fill({ id: 'b1', tx_hash: '0xb1', amount_in_usd: 10_000 }),
      fill({ id: 'b2', tx_hash: '0xb2', amount_in_usd: 12 }),
    ]
    expect(totals(rows)).toMatchObject({ usd: 10_000 * 4 + 12, trades: 5 })
    const lines = warn.mock.calls.filter((c) => String(c[0]).includes('above the ceiling'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toEqual(['[analytics] execution value above the ceiling', { count: 3 }])
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/a1|a2|a3|0x|bbbb/)
  })

  it('NEGATIVE CONTROL: at the ceiling, text, negative, null: no line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    totals([fill({ amount_in_usd: 10_000 }), fill({ id: 'e2', tx_hash: '0xe2', amount_in_usd: '99999' }), fill({ id: 'e3', tx_hash: '0xe3', amount_in_usd: -5 }), fill({ id: 'e4', tx_hash: '0xe4', amount_in_usd: null })])
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('above the ceiling'))).toHaveLength(0)
  })

  it('a swap above 10 000 is NOT clamped and logs nothing (a first-source swap can count above it, A126c)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const swap = { id: 's', created_at: '2026-12-01T10:00:00.000Z', wallet: WALLET, tx_hash: '0xs', chain_id: 1, status: 'confirmed', source: 'velora', token_in_symbol: 'ETH', token_out_symbol: 'USDC', amount_in: '1', amount_out: '1', amount_in_usd: 250_000, fee_collected: false }
    expect(computeDashboard([swap], []).allTime.totalVolume).toBe(250_000)
    expect(warn).not.toHaveBeenCalled()
  })

  it('a clamped fill whose transaction a swap row already counts is not counted, so it is not in the line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const swap = { id: 's', created_at: '2026-12-01T10:00:00.000Z', wallet: WALLET, tx_hash: '0xe1', chain_id: 1, status: 'confirmed', source: 'velora', token_in_symbol: 'ETH', token_out_symbol: 'USDC', amount_in: '1', amount_out: '1', amount_in_usd: 7, fee_collected: false }
    const d = computeDashboard([swap], [fill({ amount_in_usd: 5e9 })])
    expect(d.allTime).toMatchObject({ totalVolume: 7, tradeCount: 1 })
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('rule 2: CHANGED (GOAL 191, was: the typed estimate, 100): null, or anything that is not a usable value, adds 0 and is unpriced', () => {
  it('null and undefined', () => {
    expect(totals([fill({ amount_in_usd: null })])).toEqual({ usd: 0, trades: 1, estimated: 0, unpriced: 1 })
    expect(totals([fill()])).toEqual({ usd: 0, trades: 1, estimated: 0, unpriced: 1 })
  })

  it('negative, NaN, Infinity, text, blank, a boolean, an array: unpriced, never that value', () => {
    for (const bad of [-1, -0.01, Number.NaN, 'NaN', Number.POSITIVE_INFINITY, 'abc', '', '  ', true, false, [], {}]) {
      expect(totals([fill({ amount_in_usd: bad })]), JSON.stringify(bad) ?? String(bad)).toEqual({ usd: 0, trades: 1, estimated: 0, unpriced: 1 })
    }
  })

  it('whatever the symbol, with nothing stored: adds 0 and is unpriced', () => {
    expect(totals([fill({ amount_in_usd: null }, { token_in_symbol: 'SKY' })])).toEqual({ usd: 0, trades: 1, estimated: 0, unpriced: 1 })
  })
})

describe('rule 3: the route reads the column when it is there, and does not fail when it is not', () => {
  const ORDER = { id: 'o1', ...(fill().orders as Record<string, unknown>) }
  const EXECUTION = Object.fromEntries(Object.entries(fill()).filter(([k]) => k !== 'orders'))
  const dashboard = async () => {
    const res = await GET(new Request('http://localhost/api/analytics'))
    expect(res.status).toBe(200)
    return ((await res.json()) as { dashboard: { allTime: { totalVolume: number; tradeCount: number }; estimatedTradeCount: number } }).dashboard
  }

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('THE COLUMN NOT IN PRODUCTION YET: a database whose order_executions has no amount_in_usd answers, with the fill counted as unpriced (CHANGED (GOAL 191): was 100 by the estimate)', async () => {
    // The fake's order_executions has schema.sql's columns, so NAMING amount_in_usd in the select would be error 42703,
    // and the route's fail-soft branch would drop every execution from the page.
    state.client = makeOrdersDb({ orders: [ORDER], order_executions: [EXECUTION], swaps: [] }).client
    const d = await dashboard()
    expect(d.allTime).toMatchObject({ totalVolume: 0, tradeCount: 1 })
    expect(d.estimatedTradeCount).toBe(0)
  })

  it('with the column there, the route reads the stored value and counts it as real', async () => {
    state.client = createFakeSwapsDb({ swaps: [], tables: { order_executions: [fill({ amount_in_usd: 97.31 })] } }).service
    const d = await dashboard()
    expect(d.allTime).toMatchObject({ totalVolume: 97.31, tradeCount: 1 })
    expect(d.estimatedTradeCount).toBe(0)
  })
})
