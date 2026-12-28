import { describe, expect, it } from 'vitest'
import { approvalNeededText, priceGuardText, PRICE_NOT_CHECKED_TEXT, WALLET_DECLINED_TEXT } from './swap-stop-texts'
import { SIMULATION_STOPPED_MESSAGE } from './swap-simulation-gate'
import { StaleOrTamperedSwapError } from './minimum-output'
import { NO_OTHER_ROUTE_MESSAGE, PRICE_GUARD_STOPPED_MESSAGE } from './swap-fallback'

describe('[goal 199 R5] every stop says the next step', () => {
  it.each([
    WALLET_DECLINED_TEXT, approvalNeededText('USDC'), priceGuardText(-0.12), PRICE_NOT_CHECKED_TEXT, PRICE_GUARD_STOPPED_MESSAGE, NO_OTHER_ROUTE_MESSAGE, SIMULATION_STOPPED_MESSAGE,
    new StaleOrTamperedSwapError(3).message, new StaleOrTamperedSwapError(3, 'above').message, new StaleOrTamperedSwapError(null).message, new StaleOrTamperedSwapError(null, 'pair-mismatch').message,
  ])('%s', (text) => {
    expect(text).toMatch(/try (again|a smaller)|approve it, then swap again/i)
    expect(text).not.toMatch(/FeeCollector|DefiLlama|oracle|server-side|\u2014/i)
  })

  it('a price that could not be checked is never called a price below the market', () => {
    expect(priceGuardText(0)).toBe(PRICE_NOT_CHECKED_TEXT)
    expect(priceGuardText(-0.123)).toContain('12.3% less')
  })
})
