// @vitest-environment node
/**
 * [goal 183, commit 2] swapVolume: the USD a confirmed swap adds to the volume, in one function. Each case names the
 * line of the rule it pins (see the header of volume.ts); the mutants run against them are listed in the feedback file.
 */
import { describe, it, expect } from 'vitest'
import { NATIVE_ETH } from '@/lib/constants'
import { estimateUsdValue, executionVolume, swapVolume } from './volume'

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  status: 'confirmed',
  token_in: '0x1111111111111111111111111111111111111111',
  token_in_symbol: 'UNI',
  amount_in: '2000000000000000000',
  amount_in_usd: null,
  amount_out_usd: null,
  verified_kind: 'fee_collector',
  ...over,
})

describe('swapVolume: the stored value of what was SOLD, else the table, else 0; what was bought is never read', () => {
  it('1. the stored value of what was sold wins over the bought side and over the table', () => {
    expect(swapVolume(row({ amount_in_usd: 21.5, amount_out_usd: 99 }))).toEqual({ usd: 21.5, basis: 'in' })
  })

  it('2. CHANGED (goal 183b): no value for what was sold: the stored value of what was bought is NOT used; the table values the sold amount, as before goal 183', () => {
    // 2 UNI at the table's 12 is 24; the ETH received was stored as 6.3 and no longer matters.
    expect(estimateUsdValue('2000000000000000000', 'UNI')).toBe(24)
    expect(swapVolume(row({ amount_out_usd: 6.3 }))).toEqual({ usd: 24, basis: 'estimate' })
  })

  it('2b. A126 S-1: the sold side is null, 0.00 or text and the bought side is 13 680 000: the row adds 0 and is unpriced', () => {
    for (const sold of [null, 0, 0.0, '0.00', '', 'abc', -1]) {
      expect(swapVolume(row({ token_in_symbol: null, amount_in_usd: sold, amount_out_usd: 13_680_000 })), String(sold)).toEqual({ usd: 0, basis: 'none' })
    }
  })

  it('2c. A126 S-2: a row written before ADR-029 whose only stored value is the bought side\'s adds what main added (the table, or 0), never that value', () => {
    const old = row({ verified_kind: null, amount_in_usd: null, amount_out_usd: 1_000_000_000 })
    expect(swapVolume(old)).toEqual({ usd: 24, basis: 'estimate' })
    expect(swapVolume({ ...old, token_in_symbol: 'SKY' })).toEqual({ usd: 0, basis: 'none' })
  })

  it('3. neither side has a value: the typed table, marked as an estimate (until the owner has run the script)', () => {
    expect(swapVolume(row())).toEqual({ usd: 24, basis: 'estimate' })
  })

  it('4. neither side has a value and the symbol is not in the table: 0, a trade that adds nothing', () => {
    expect(swapVolume(row({ token_in_symbol: 'SKY' }))).toEqual({ usd: 0, basis: 'none' })
    expect(swapVolume(row({ token_in_symbol: null }))).toEqual({ usd: 0, basis: 'none' })
  })

  it('5. an ETH-in router row whose USD was withheld adds 0 and nothing else is tried: not the bought side, not the table', () => {
    const withheld = row({ verified_kind: 'router', token_in: NATIVE_ETH, token_in_symbol: 'ETH', amount_in: '10000000000000000000' })
    expect(swapVolume(withheld)).toEqual({ usd: 0, basis: 'none' })
    // Even with a bought-side value somehow stored (the confirmation never writes one), the withheld rule is first.
    expect(swapVolume({ ...withheld, amount_out_usd: 500 })).toEqual({ usd: 0, basis: 'none' })
  })

  it('6. the same row through the FeeCollector (not a router row) is not withheld: the table applies', () => {
    const viaFeeCollector = row({ verified_kind: 'fee_collector', token_in: NATIVE_ETH, token_in_symbol: 'ETH', amount_in: '1000000000000000000' })
    expect(swapVolume(viaFeeCollector)).toEqual({ usd: 3500, basis: 'estimate' })
  })

  it('7. a router row that paid ETH in and HAS a stored value counts it', () => {
    expect(swapVolume(row({ verified_kind: 'router', token_in: NATIVE_ETH, token_in_symbol: 'ETH', amount_in_usd: 10.36, amount_out_usd: 10.36 }))).toEqual({ usd: 10.36, basis: 'in' })
  })

  it('8. a stored value that is not a finite number above 0 is "no value"', () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 'abc', '', {}]) {
      expect(swapVolume(row({ amount_in_usd: bad, amount_out_usd: bad })), String(bad)).toEqual({ usd: 24, basis: 'estimate' })
    }
    // A numeric string (the database may return numeric as text) is read as the number.
    expect(swapVolume(row({ amount_in_usd: '12.5' }))).toEqual({ usd: 12.5, basis: 'in' })
  })
})

describe('executionVolume: an order execution stores no USD, so only the table values it', () => {
  it('the estimate of the sold chunk, or 0', () => {
    expect(executionVolume('100000000', 'USDC')).toEqual({ usd: 100, basis: 'estimate' })
    expect(executionVolume('100000000', 'SKY')).toEqual({ usd: 0, basis: 'none' })
  })
})
