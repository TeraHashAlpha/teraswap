// @vitest-environment node
/**
 * [goal 191, owner decision of 2026-12-21: "I want transparency"] The Analytics volume never values a trade by its SYMBOL.
 * A symbol is text the caller typed (`POST /api/orders` stores `token_in_symbol` straight from the request body), so the typed
 * price table is gone from the volume path: a swap or an execution counts by its STORED sold-side value, else it adds 0 and is
 * counted in `unpricedTradeCount`; `estimatedTradeCount` stays in the answer, always 0. One case per rule; each fails if the rule
 * is removed (the mutants run against them are listed in docs/feedback/fix-analytics-volume-no-typed-prices.md).
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', () => ({
  getSupabase: () => null,
  getSupabaseLogger: () => null,
  isSupabaseEnabled: () => false,
}))

import { computeDashboard } from './route'

const WALLET = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

/** One fill of an order whose parent says it sells `orderAmountIn` raw units of a token labelled `symbol`, in `dcaTotal` fills. */
function fill(symbol: string, orderAmountIn: string, dcaTotal: number, storedUsd?: unknown, id = 'e1'): Record<string, unknown> {
  return {
    id, created_at: '2026-12-10T10:00:00.000Z', tx_hash: `0x${id}`, amount_in: orderAmountIn, amount_out: '0', status: 'confirmed', order_id: `o-${id}`,
    ...(storedUsd === undefined ? {} : { amount_in_usd: storedUsd }),
    orders: {
      wallet: WALLET, order_type: 'dca', token_in: '0x1', token_in_symbol: symbol, token_out: '0x2', token_out_symbol: 'WETH',
      chain_id: 8453, router: '', dca_total: dcaTotal, amount_in: orderAmountIn, status: 'executed',
    },
  }
}

const swap = (id: string, symbol: string, amountIn: string, storedUsd: unknown): Record<string, unknown> => ({
  id, created_at: '2026-12-01T10:00:00.000Z', wallet: WALLET, tx_hash: `0xs${id}`, chain_id: 1, status: 'confirmed', source: 'velora',
  token_in: '0x1', token_in_symbol: symbol, token_out: '0x2', token_out_symbol: 'WETH', amount_in: amountIn, amount_out: '0',
  amount_in_usd: storedUsd, amount_out_usd: null, fee_collected: false, verified_kind: 'fee_collector',
})

describe('A130: the attack row (10 000 USDC sold by an order that calls its token "WBTC", nothing bought)', () => {
  // 10 000 USDC is 10 000 * 10^6 raw units; read with WBTC's 8 decimals that is 100 WBTC, which the typed table priced at 95 000 each.
  const TEN_THOUSAND_USDC = '10000000000'

  it('with no stored value it adds 0 (origin/main added 9 500 000), is counted as a trade and as unpriced, never as estimated', () => {
    const d = computeDashboard([], [fill('WBTC', TEN_THOUSAND_USDC, 1)])
    expect(d.allTime.totalVolume).toBe(0)
    expect(d.allTime.tradeCount).toBe(1)
    expect(d.unpricedTradeCount).toBe(1)
    expect(d.estimatedTradeCount).toBe(0)
    expect(d.recentTrades[0].volumeUsd).toBe(0)
  })

  it('with a stored value of 10 000 it adds 10 000, whatever the label says (origin/main added the same)', () => {
    for (const label of ['WBTC', 'USDC', 'SKY', '']) {
      const d = computeDashboard([], [fill(label, TEN_THOUSAND_USDC, 1, 10_000)])
      expect(d.allTime.totalVolume, label).toBe(10_000)
      expect(d.unpricedTradeCount, label).toBe(0)
    }
  })

  it('the same lie on a swap row: no stored value, adds 0, whatever symbol and amount it carries', () => {
    for (const label of ['WBTC', 'ETH', 'USDC', 'LINK']) {
      const d = computeDashboard([swap('a', label, TEN_THOUSAND_USDC, null)], [])
      expect(d.allTime.totalVolume, label).toBe(0)
      expect(d.unpricedTradeCount, label).toBe(1)
      expect(d.estimatedTradeCount, label).toBe(0)
    }
  })
})

describe('the owner\'s production shape: 144 confirmed swaps, 137 with a stored value and 7 without', () => {
  const SYMBOLS = ['ETH', 'USDC', 'WBTC', 'UNI', 'SKY', 'EURCV', 'LINK', '']
  const rows = Array.from({ length: 144 }, (_, i) => swap(String(i), SYMBOLS[i % SYMBOLS.length], String(10n ** BigInt(8 + (i % 11))), i % 20 === 19 ? null : 5 + i * 1.25))
  const stored = rows.map((r) => r.amount_in_usd).filter((v): v is number => typeof v === 'number')

  it('the fixture is the shape named: 144 rows, 137 with a value, 7 without', () => {
    expect(rows).toHaveLength(144)
    expect(stored).toHaveLength(137)
  })

  it('the total is the sum of the 137 stored values, 7 are unpriced, 0 are estimated, 144 are counted', () => {
    const d = computeDashboard(rows, [])
    expect(d.allTime.totalVolume).toBeCloseTo(stored.reduce((a, b) => a + b, 0), 6)
    expect(d.allTime.tradeCount).toBe(144)
    expect(d.unpricedTradeCount).toBe(7)
    expect(d.estimatedTradeCount).toBe(0)
  })
})
