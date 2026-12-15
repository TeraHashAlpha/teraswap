/**
 * [fix/portfolio-limits-and-message, goal 171 commit 1] Requests a minute from the Portfolio page to /api/portfolio/tokens and
 * /api/portfolio/prices, v1 and v2, for the scenarios the owner named, and which of them the routes' limits refuse.
 *
 * Every scenario is ONE visitor (one browser context, one bucket) for 60 s from its first tab:
 *   open          the Portfolio page, Ethereum, 6 tokens
 *   switch        Ethereum, Arbitrum, Base and back to Ethereum, 4 s apart
 *   try-again     the prices route fails (500) until the page shows its failure; "Try again" three times, 3 s apart
 *   two-open      two tabs (the second 4 s later) open the page
 *   two-switch    two tabs both go through the switch above
 *   big-open      the page with a wallet of 150 tokens (two price requests per read)
 *   big-switch    the switch with a wallet of 150 tokens
 *   two-big-switch  two tabs on that switch with 150 tokens (the worst of them)
 *
 * This file measures; it asserts only that the page could be driven. The numbers go to RIG_OUT (one JSON per scenario) and to the
 * console, and are copied into docs/feedback/fix-portfolio-limits-and-message.md. See also limits.pw.ts (what the visitor sees).
 */
import { expect, test } from '@playwright/test'
import { SCENARIOS, runScenario } from './scenarios'

for (const ui of ['v1', 'v2'] as const) {
  for (const s of SCENARIOS) {
    test(`${ui} · ${s.name}: requests in the first minute`, async ({ browser }) => {
      const report = await runScenario(browser, ui, s)
      expect(report.pageErrors, 'the page threw').toEqual([])
      expect(report.tokens.sent, 'the page asked the tokens route at least once').toBeGreaterThan(0)
    })
  }
}
