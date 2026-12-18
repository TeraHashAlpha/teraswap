// @vitest-environment node
/**
 * [goal 183, commit 2] What the Analytics page adds for a confirmed swap, on the twelve latest rows of the owner's read of
 * 2026-12-18 (src/lib/__fixtures__/analytics-volume-twelve-rows.ts; everything but the owner's stored values is made up),
 * before and after the rule, and the two counters the API gains.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', () => ({
  getSupabase: () => null,
  getSupabaseLogger: () => null,
  isSupabaseEnabled: () => false,
}))

import { TWELVE_CONFIRMED, TWELVE_ROWS, T5086 } from '@/lib/__fixtures__/analytics-volume-twelve-rows'
import { NATIVE_ETH } from '@/lib/constants'
import { computeDashboard } from './route'

/** The rule BEFORE goal 183, copied from the route as it was on origin/main 1a2fd63f: only the sold side's stored value, else the table. */
function volumeBefore(row: Record<string, unknown>): number {
  const stored = Number(row.amount_in_usd) || 0
  if (stored > 0) return stored
  const withheld = row.verified_kind === 'router' && String(row.token_in ?? '').toLowerCase() === NATIVE_ETH.toLowerCase() && (row.amount_in_usd === null || row.amount_in_usd === undefined)
  if (withheld) return 0
  const prices: Record<string, number> = { ETH: 3500, UNI: 12, USDC: 1, USDT: 1 }
  const decimals: Record<string, number> = { ETH: 18, UNI: 18, USDC: 6, USDT: 6 }
  const symbol = String(row.token_in_symbol ?? '').toUpperCase()
  const human = Number(BigInt(String(row.amount_in).split('.')[0])) / Math.pow(10, decimals[symbol] ?? 18)
  return human * (prices[symbol] ?? 0)
}

const volumeOf = (row: Record<string, unknown>) => computeDashboard([row], []).allTime.totalVolume

const round2 = (n: number) => Math.round(n * 100) / 100

describe('the twelve rows of the details file: what the page adds, before and after', () => {
  it('the page reads only confirmed rows: 7 of the 12 (rows 1, 6, 7, 8 and 11 are pending)', () => {
    expect(TWELVE_ROWS).toHaveLength(12)
    expect(TWELVE_CONFIRMED.map((r) => r.id)).toEqual(['r2', 'r3', 'r4', 'r5', 'r9', 'r10', 'r12'])
    expect(T5086).toHaveLength(42)
  })

  it('BEFORE: 530.93 in all; rows 2, 5 and 10 add 0, row 3 adds the table\'s 21.67 for the UNI it sold', () => {
    const before = Object.fromEntries(TWELVE_CONFIRMED.map((r) => [r.id as string, round2(volumeBefore(r))]))
    expect(before).toEqual({ r2: 0, r3: 21.67, r4: 6.87, r5: 0, r9: 99.98, r10: 0, r12: 402.41 })
    expect(round2(Object.values(before).reduce((a, b) => a + b, 0))).toBe(530.93)
    // The old rule above is the page's old answer: the page now, with the sold side unpriced and the bought side priced, differs.
    expect(round2(volumeOf(TWELVE_CONFIRMED[1]))).not.toBe(21.67)
  })

  it('AFTER commit 2: row 3 adds the stored value of the ETH it received (6.30), not the table\'s 21.67; the others are as before', () => {
    const after = Object.fromEntries(TWELVE_CONFIRMED.map((r) => [r.id as string, round2(volumeOf(r))]))
    expect(after).toEqual({ r2: 0, r3: 6.3, r4: 6.87, r5: 0, r9: 99.98, r10: 0, r12: 402.41 })
    expect(round2(computeDashboard([...TWELVE_ROWS.filter((r) => r.status === 'confirmed')], []).allTime.totalVolume)).toBe(515.56)
  })

  it('the counters: 3 trades add nothing (rows 2, 5, 10), none is valued by the table, 7 are counted', () => {
    const d = computeDashboard([...TWELVE_CONFIRMED], [])
    expect(d.allTime.tradeCount).toBe(7)
    expect(d.unpricedTradeCount).toBe(3)
    expect(d.estimatedTradeCount).toBe(0)
  })

  it('AFTER the script and commit 3: once the unpriced rows carry a stored value on either side, all 7 add a real value and none is unpriced', () => {
    const filled = TWELVE_CONFIRMED.map((r) => (r.id === 'r2' ? { ...r, amount_in_usd: 1093.33, amount_out_usd: 1092.5 } : r.id === 'r5' ? { ...r, amount_out_usd: 116 } : r.id === 'r10' ? { ...r, amount_in_usd: 143.62, amount_out_usd: 140 } : r))
    const d = computeDashboard([...filled], [])
    expect(round2(d.allTime.totalVolume)).toBe(round2(1093.33 + 6.3 + 6.87 + 116 + 99.98 + 143.62 + 402.41))
    expect(d.unpricedTradeCount).toBe(0)
    expect(d.estimatedTradeCount).toBe(0)
  })
})

describe('the two counters', () => {
  const swap = (over: Record<string, unknown>): Record<string, unknown> => ({
    id: 's', created_at: '2026-12-01T10:00:00.000Z', wallet: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', tx_hash: '0xs', chain_id: 1, status: 'confirmed', source: 'velora',
    token_in: '0x1', token_in_symbol: 'UNI', token_out: '0x2', token_out_symbol: 'USDC', amount_in: '1000000000000000000', amount_out: '1000000',
    amount_in_usd: null, amount_out_usd: null, fee_collected: false, ...over,
  })

  it('estimatedTradeCount counts the swaps the table still values; unpricedTradeCount those that add 0, a withheld ETH-in router row included', () => {
    const rows = [
      swap({ id: 'a', tx_hash: '0xa', amount_in_usd: 10 }), // stored in
      swap({ id: 'b', tx_hash: '0xb', amount_out_usd: 5 }), // stored out
      swap({ id: 'c', tx_hash: '0xc' }), // the table (UNI 12)
      swap({ id: 'd', tx_hash: '0xd', token_in_symbol: 'SKY' }), // nothing
      swap({ id: 'e', tx_hash: '0xe', verified_kind: 'router', token_in: NATIVE_ETH, token_in_symbol: 'ETH', amount_in: '2000000000000000000' }), // withheld
    ]
    const d = computeDashboard(rows, [])
    expect(d.allTime.tradeCount).toBe(5)
    expect(d.estimatedTradeCount).toBe(1)
    expect(d.unpricedTradeCount).toBe(2)
    expect(d.allTime.totalVolume).toBe(10 + 5 + 12)
  })

  it('an order execution is valued by the table only, and counts in the counters: priced symbol = estimated, unknown symbol = unpriced', () => {
    const execRow = (id: string, symbol: string): Record<string, unknown> => ({
      id, created_at: '2026-12-02T10:00:00.000Z', tx_hash: `0x${id}`, amount_in: '0', amount_out: '0', status: 'confirmed', order_id: 'o',
      orders: { wallet: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', order_type: 'dca', token_in: '0x1', token_in_symbol: symbol, token_out: '0x2', token_out_symbol: 'WETH', chain_id: 8453, router: '', dca_total: 2, amount_in: '200000000', status: 'executed' },
    })
    const d = computeDashboard([], [execRow('e1', 'USDC'), execRow('e2', 'SKY')])
    expect(d.estimatedTradeCount).toBe(1)
    expect(d.unpricedTradeCount).toBe(1)
  })

  it('a transaction in both tables is counted once, in the counters too (the swaps row wins)', () => {
    const dupExecution: Record<string, unknown> = {
      id: 'x', created_at: '2026-12-02T10:00:00.000Z', tx_hash: '0xdup', amount_in: '0', amount_out: '0', status: 'confirmed', order_id: 'o',
      orders: { wallet: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', order_type: 'dca', token_in: '0x1', token_in_symbol: 'SKY', token_out: '0x2', token_out_symbol: 'WETH', chain_id: 1, router: '', dca_total: 1, amount_in: '5', status: 'executed' },
    }
    const d = computeDashboard([swap({ tx_hash: '0xdup', amount_in_usd: 7 })], [dupExecution])
    expect(d.allTime.tradeCount).toBe(1)
    expect(d.unpricedTradeCount).toBe(0)
    expect(d.estimatedTradeCount).toBe(0)
  })

  it('the counters are not a field of any trade event (recentTrades keeps its shape)', () => {
    const d = computeDashboard([swap({ amount_in_usd: 10 })], [])
    expect(Object.keys(d.recentTrades[0]).sort()).toEqual(
      ['amountIn', 'amountOut', 'chainId', 'feeUsd', 'hour', 'id', 'source', 'timestamp', 'tokenIn', 'tokenInAddress', 'tokenOut', 'tokenOutAddress', 'txHash', 'type', 'volumeUsd', 'wallet'],
    )
  })
})

describe('the fee keeps its rule, on the new value', () => {
  it('0.1% of the volume of a swap that collected a fee, taken from the bought side\'s stored value when the sold side has none', () => {
    const row = { ...TWELVE_CONFIRMED[1], fee_collected: true } // row 3: sold UNI (no value), bought ETH (6.30)
    const d = computeDashboard([row], [])
    expect(d.allTime.totalVolume).toBe(6.3)
    expect(d.allTime.totalFees).toBeCloseTo(0.0063, 10)
  })

  it('no fee, no fee figure', () => {
    expect(computeDashboard([{ ...TWELVE_CONFIRMED[1], fee_collected: false }], []).allTime.totalFees).toBe(0)
  })
})
