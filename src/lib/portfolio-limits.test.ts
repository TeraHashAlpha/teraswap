/**
 * [goal 171] The two Portfolio limits against the measurement they were set from (e2e/portfolio-limits, requests a minute the page SENDS, after
 * the shared read; docs/feedback/fix-portfolio-limits-and-message.md, evidence 1 and 2). The numbers below are the measurement, the limits are
 * read from the same constants the routes use. A limit that drifts below its margin, or above the cost bound, fails here.
 */
import { describe, expect, it } from 'vitest'
import { PORTFOLIO_PRICES_LIMIT, PORTFOLIO_TOKENS_LIMIT } from './portfolio-limits'

/** origin/main afc025c0: tokens 5, prices 10, a minute each. */
const OLD = { tokens: 5, prices: 10 } as const
/** Measured demand a minute, v1 and v2 alike. One tab: the Ethereum, Arbitrum, Base, Ethereum tour (150 tokens = two price requests a read). */
const ONE_TAB = { tokens: 3, prices: 6 } as const
/** Two tabs of the same visitor on that tour inside the same minute (prices: 12 with 150 tokens in each). */
const TWO_TABS = { tokens: 6, prices: 12 } as const

describe('portfolio limits [goal 171]', () => {
  it('both are a count a minute', () => {
    expect(PORTFOLIO_TOKENS_LIMIT.windowMs).toBe(60_000)
    expect(PORTFOLIO_PRICES_LIMIT.windowMs).toBe(60_000)
  })

  it('serve the worst one-tab scenario with a margin of at least 3x (the rule of route-limits.ts)', () => {
    expect(PORTFOLIO_TOKENS_LIMIT.limit).toBeGreaterThanOrEqual(3 * ONE_TAB.tokens)
    expect(PORTFOLIO_PRICES_LIMIT.limit).toBeGreaterThanOrEqual(3 * ONE_TAB.prices)
  })

  it('serve two tabs of one visitor on the tour inside a minute', () => {
    expect(PORTFOLIO_TOKENS_LIMIT.limit).toBeGreaterThanOrEqual(TWO_TABS.tokens)
    expect(PORTFOLIO_PRICES_LIMIT.limit).toBeGreaterThanOrEqual(TWO_TABS.prices)
  })

  it('are no higher than needed: 1.5x the two-tab demand at most (tokens), 1.5x (prices)', () => {
    expect(PORTFOLIO_TOKENS_LIMIT.limit).toBeLessThanOrEqual(Math.ceil(1.5 * TWO_TABS.tokens))
    expect(PORTFOLIO_PRICES_LIMIT.limit).toBeLessThanOrEqual(Math.ceil(1.5 * TWO_TABS.prices))
  })

  it('a script sitting on the limit costs at most 2x one sitting on the old limit', () => {
    expect(PORTFOLIO_TOKENS_LIMIT.limit).toBeLessThanOrEqual(2 * OLD.tokens)
    expect(PORTFOLIO_PRICES_LIMIT.limit).toBeLessThanOrEqual(2 * OLD.prices)
  })

  it('are above the old ones (the old ones refused ordinary use)', () => {
    expect(PORTFOLIO_TOKENS_LIMIT.limit).toBeGreaterThan(OLD.tokens)
    expect(PORTFOLIO_PRICES_LIMIT.limit).toBeGreaterThan(OLD.prices)
  })
})
