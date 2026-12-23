import { describe, expect, it } from 'vitest'
import { fmtToken, fmtTokenDown } from './format'

const plain = (s: string) => s.replace(/\s/g, ' ')

describe('[goal 199 R2-6] an amount the person is asked to accept is rounded down', () => {
  it.each<[bigint, number, string]>([
    [2_429_999_999n, 6, '2 429.9999'], // to the nearest it was 2 430.0000
    [2_429_000_000n, 6, '2 429.0000'],
    [1_999_999n, 6, '1.9999'],
    [999_999n, 6, '0.9999'],
    [12_349_999_999_999_999n, 18, '0.01234'],
    [123_456_789n, 18, '<0.00000001'],
    [19_999_999_999n, 18, '0.00000001'],
    [0n, 18, '0'],
    [99n, 2, '0.99'],
    [150n, 2, '1.5000'],
    [7n, 0, '7.0000'],
    [123_456_789_012_345_678_999_999n, 6, '123 456 789 012 345 678.9999'],
  ])('%s with %s decimals is %s', (raw, decimals, text) => {
    expect(plain(fmtTokenDown(raw, decimals))).toBe(text)
  })

  it('is fmtToken wherever nothing has to be rounded, and never more than the amount', () => {
    for (const raw of [1_000_000n, 2_487_684_200n, 50_000n, 1_230_000_000_000n]) expect(fmtTokenDown(raw, 6)).toBe(fmtToken(raw, 6))
    for (let i = 1n; i < 3_000_000n; i += 997n) expect(Number(plain(fmtTokenDown(i, 6)).replace(/ /g, ''))).toBeLessThanOrEqual(Number(i) / 1e6)
  })
})
