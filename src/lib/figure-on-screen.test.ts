import { describe, expect, it } from 'vitest'
import { fmtToken } from './format'
import { shownAmount } from './figure-on-screen'

describe('[goal 199 R2-1] the figure on screen, back in base units', () => {
  it('reads what fmtToken writes, thin spaces and rounding included', () => {
    expect(shownAmount(fmtToken(2_487_431_907n, 6), 6)).toBe(2_487_431_900n) // shown 2 487.4319
    expect(shownAmount(fmtToken(1_234_567_890_123_456_789n, 18), 18)).toBe(1_234_600_000_000_000_000n)
    expect(shownAmount(fmtToken(1_234_960n, 8), 8)).toBe(1_235_000n) // 0.0123496 is shown as 0.01235: the number that was pressed on
  })
  it.each(['n/a', '<0.00000001', '0', '0.0', '', '~2 487.0000', '−1.0000'])('%s is not an accepted amount', (text) => {
    expect(shownAmount(text, 6)).toBeNull()
  })
})
