/**
 * [fix/portfolio-limits-and-message, goal 171] The per-visitor limits of the two Portfolio routes, in ONE place: the routes read them here (a Next
 * route file may export nothing but its handlers, so a test could not read a constant declared in the route), and
 * src/lib/portfolio-limits.test.ts pins them against the measurement. Bucket keys are unchanged: `portfolio-tokens:<keyed IP hash>` and
 * `portfolio-prices:<keyed IP hash>` (limiter-key.guard.test.ts).
 *
 * How the numbers were set (e2e/portfolio-limits, requests a minute the page SENDS, v1 and v2 alike, after the shared read of
 * portfolio-reads.ts / portfolio-prices-client.ts; the table is in docs/feedback/fix-portfolio-limits-and-message.md):
 *
 *   one tab, the worst scenario: tokens 3, prices 6   (Ethereum, Arbitrum, Base and back; 150 tokens = two price requests a read)
 *   two tabs, both on that tour inside the same minute: tokens 6, prices 6 (prices 12 with 150 tokens in each)
 *
 * Margin: the limit is at least 3 times the one-tab peak (the rule of route-limits.ts for the official client) and at least 1.5 times the
 * two-tab peak. Cost: a script that sits on the limit costs at most twice what one sitting on the old limit did (tokens 5, prices 10 a
 * minute, origin/main afc025c0): the tokens route is the paid token-discovery provider, so that cap is the binding one there.
 */
export interface PortfolioLimit {
  readonly limit: number
  readonly windowMs: number
}

/** GET /api/portfolio/tokens (wraps the paid token-discovery provider). Was 5 a minute. */
export const PORTFOLIO_TOKENS_LIMIT = { limit: 9, windowMs: 60_000 } as const satisfies PortfolioLimit

/** GET /api/portfolio/prices (DefiLlama behind a 2-minute cache). Was 10 a minute. */
export const PORTFOLIO_PRICES_LIMIT = { limit: 18, windowMs: 60_000 } as const satisfies PortfolioLimit
