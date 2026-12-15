/**
 * [fix/portfolio-limits-and-message, goal 171] What the visitor sees, v1 and v2, against a production build, with the routes' REAL limits
 * replayed (read from the source of the tree under test, per visitor). LOCAL ONLY (see playwright.config.ts). Must FAIL on origin/main
 * (APP_DIR=<its build>) and pass on this branch.
 *
 *  1. Every scenario of measure.pw.ts is served: no refusal of either route, and the page ends without a failure line. On origin/main the
 *     chain tour sends 11 price requests against a limit of 10, and the page ends on "Failed to load portfolio.".
 *  2. A visitor whose minute is used up is told how long to wait, in the same words in v1 and v2: "Too many requests. Try again in N
 *     seconds.", N within what the route said, no dash; "Try again" is disabled and sends nothing until then, and works after.
 *  3. Any other failure keeps "Failed to load portfolio." and an enabled button.
 */
import { expect, test } from '@playwright/test'
import { SCENARIOS, runScenario } from './scenarios'
import { Visitor } from './rig'

for (const ui of ['v1', 'v2'] as const) {
  for (const s of SCENARIOS) {
    test(`${ui} · ${s.name}: served, no refusal, no failure line`, async ({ browser }) => {
      const report = await runScenario(browser, ui, s)
      expect(report.pageErrors, 'the page threw').toEqual([])
      expect(report.tokens.refused, 'tokens route refused the page').toBe(0)
      expect(report.prices.refused, 'prices route refused the page').toBe(0)
      const last = report.seen[report.seen.length - 1]
      expect(last.failed, `the page ends on "${last.message}"`).toBe(false)
    })
  }

  test(`${ui} · a refused visitor is told to wait N seconds, "Try again" waits with them`, async ({ browser }) => {
    const v = await Visitor.open(browser, { ui, held: 6 })
    v.refuseFor(24)
    try {
      const page = await v.openTab()
      // wait for the CONDITION (the page says something about the failure), not for a time
      await expect(page.getByText(/Too many requests|Failed to load portfolio/).first()).toBeVisible({ timeout: 30_000 })
      const first = await v.look(page, 'refused')
      expect(first.message).toMatch(/^Too many requests\. Try again in (\d+) seconds?\.$/)
      const n = Number(/in (\d+) second/.exec(first.message)?.[1])
      expect(n).toBeGreaterThan(0)
      expect(n).toBeLessThanOrEqual(24)
      expect(first.message).not.toMatch(/[–—]/)
      const button = page.getByRole('button', { name: /^try again$/i }).first()
      await expect(button).toBeDisabled()
      const sentBefore = v.calls.length
      await button.click({ force: true, timeout: 2_000 }).catch(() => {})
      await page.waitForTimeout(3_000)
      expect(v.calls.length, 'the page sent a request while it was told to wait').toBe(sentBefore)
      const later = await v.look(page, 'counting down')
      expect(Number(/in (\d+) second/.exec(later.message)?.[1] ?? n)).toBeLessThan(n)
      // the wait is over: the old sentence, an enabled button, and a press that works
      await expect(page.getByRole('button', { name: /^try again$/i }).first()).toBeEnabled({ timeout: 30_000 })
      await v.askAgain(page)
      await page.waitForTimeout(4_000)
      expect((await v.look(page, 'after the wait')).failed).toBe(false)
    } finally {
      await v.close()
    }
  })

  test(`${ui} · any other failure keeps "Failed to load portfolio." and an enabled button`, async ({ browser }) => {
    const v = await Visitor.open(browser, { ui, held: 6, failPrices: true })
    try {
      const page = await v.openTab()
      await expect(page.getByText(/Too many requests|Failed to load portfolio/).first()).toBeVisible({ timeout: 30_000 })
      const snap = await v.look(page, 'prices fail')
      expect(snap.message).toBe('Failed to load portfolio.')
      await expect(page.getByRole('button', { name: /^try again$/i }).first()).toBeEnabled()
    } finally {
      await v.close()
    }
  })
}
