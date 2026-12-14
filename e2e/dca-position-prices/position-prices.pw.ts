/**
 * [fix/dca-position-prices-one-read] The DCA Positions tab and /api/portfolio/prices, v1 and v2, this tree next to origin/main.
 *
 * Each card with fills used to ask the route for its own pair, and the route allows 10 requests a minute per client: the cards past the
 * tenth were refused and showed no value. Now the cards of a page share one read per chain.
 *
 *  - Counts: 1, 6, 20 and 50 positions on one chain and 50 over three, one tab then two. Requests in the first minute, in the second one
 *    (idle), and when the list is opened again in the third. Never more than the route's limit in any 60 s.
 *  - Values: every "Position summary" block equals origin/main's for the same fixtures (origin/main with the limit switched off, the only
 *    way its cards all get an answer).
 *  - 150 distinct tokens, a 429, a 500, a wallet switch and a chain switch.
 */
import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ARBITRUM, BASE, Client, ETHEREUM, ROUTE, WALLETS, positions, withValue, type Position } from './rig'
import type { Ui } from './playwright.config'

const report = (name: string, data: unknown) => {
  if (!process.env.RIG_OUT) return
  mkdirSync(process.env.RIG_OUT, { recursive: true })
  writeFileSync(join(process.env.RIG_OUT, `${name}.json`), `${JSON.stringify(data, null, 1)}\n`)
}
const UIS: Ui[] = ['v1', 'v2']
const CASES: Array<{ name: string; n: number; chains: number[] }> = [
  { name: '1', n: 1, chains: [BASE] },
  { name: '6', n: 6, chains: [BASE] },
  { name: '20', n: 20, chains: [BASE] },
  { name: '50', n: 50, chains: [BASE] },
  { name: '50-3chains', n: 50, chains: [BASE, ARBITRUM, ETHEREUM] },
]

/** Load `tabs` tabs, read their cards, idle to the end of the second minute, open the list again in the first tab. */
async function session(c: Client, n: number, tabs: number) {
  const shown: string[][] = []
  for (let i = 0; i < tabs; i++) shown.push(await c.settled(await c.openTab(), n))
  await c.waitUntil(120_000)
  const before = c.calls.length
  await c.showCreate(c.pages[0])
  await c.showPositions(c.pages[0])
  const reopened = await c.settled(c.pages[0], n)
  return {
    shown,
    reopened,
    counts: {
      minute1: c.sent(0, 60_000).length,
      minute2: c.sent(60_000, 120_000).length,
      reopen: c.calls.length - before,
      busiest60s: c.busiestMinute(),
      refused: c.calls.filter((x) => x.status === 429).length,
      mostTokens: Math.max(0, ...c.calls.map((x) => x.tokens)),
      cardsWithValue: shown.map(withValue),
    },
  }
}

for (const ui of UIS) {
  for (const { name, n, chains } of CASES) {
    for (const tabs of [1, 2]) {
      test(`${ui} · ${name} positions · ${tabs} tab(s): within the limit, and every card as on origin/main`, async ({ browser }) => {
        const byWallet = { [WALLETS.A]: positions(n, chains, WALLETS.A) }
        const head = await Client.open(browser, { tree: 'head', ui, byWallet })
        const base = await Client.open(browser, { tree: 'base', ui, byWallet })
        const truth = await Client.open(browser, { tree: 'base', ui, byWallet, limited: false })
        const [h, b, want] = await Promise.all([session(head, n, tabs), session(base, n, tabs), truth.openTab().then((p) => truth.settled(p, n))])
        report(`count-${ui}-${name}-${tabs}tab`, { ui, positions: name, tabs, head: h.counts, base: b.counts, truthWithValue: withValue(want), values: want })
        const errors = [...head.pageErrors]
        await Promise.all([head.close(), base.close(), truth.close()])

        expect(withValue(want), 'the fixtures price most cards, and leave some without a price').toBe(byWallet[WALLETS.A].filter((p) => p.priced).length)
        for (const s of h.shown) expect(s, 'every card reads as on origin/main').toEqual(want)
        expect(h.reopened, 'the same after opening the list again').toEqual(want)
        expect(h.counts.refused, 'nothing is refused').toBe(0)
        expect(h.counts.busiest60s, 'requests in the busiest 60 s').toBeLessThanOrEqual(ROUTE.limit)
        expect(h.counts.minute1, 'one request per chain and tab').toBe(chains.length * tabs)
        expect(h.counts.minute2, 'an idle page asks nothing, as on origin/main').toBe(b.counts.minute2)
        expect(errors).toEqual([])
      })
    }
  }

  test(`${ui} · 150 distinct tokens: two requests, none over the route's cap`, async ({ browser }) => {
    const list = positions(75, [BASE], WALLETS.A, { ownInput: true })
    const byWallet = { [WALLETS.A]: list }
    const head = await Client.open(browser, { tree: 'head', ui, byWallet })
    const truth = await Client.open(browser, { tree: 'base', ui, byWallet, limited: false })
    const [got, want] = await Promise.all([head, truth].map(async (c) => c.settled(await c.openTab(), 75)))
    const calls = head.calls.map((c) => ({ tokens: c.tokens, status: c.status }))
    const asked = new Set(head.calls.flatMap((c) => c.list.map((a) => a.toLowerCase())))
    report(`tokens150-${ui}`, { ui, head: calls, distinct: asked.size, baseRequests: truth.calls.length })
    await Promise.all([head.close(), truth.close()])
    expect(new Set(list.flatMap((p) => [p.tokenIn.address, p.tokenOut.address])).size).toBe(150)
    expect(calls).toHaveLength(2)
    expect(Math.max(...calls.map((c) => c.tokens))).toBeLessThanOrEqual(ROUTE.cap)
    expect(asked.size).toBe(150)
    expect(got).toEqual(want)
  })

  for (const status of [429, 500] as const) {
    test(`${ui} · the route answers ${status}: cards as on origin/main, and no second request before 60 s`, async ({ browser }) => {
      const byWallet = { [WALLETS.A]: positions(6, [BASE], WALLETS.A) }
      const [head, base] = await Promise.all((['head', 'base'] as const).map((tree) => Client.open(browser, { tree, ui, byWallet, limited: false })))
      const run = async (c: Client) => {
        c.route = status
        const page = await c.openTab()
        const refused = await c.settled(page, 6)
        const first = c.calls.length
        const firstAt = c.calls[0].t
        c.route = 'ok'
        await c.showCreate(page)
        await c.showPositions(page)
        const soon = await c.settled(page, 6)
        const within = { at: Date.now() - firstAt, requests: c.calls.length - first }
        await page.waitForTimeout(Math.max(0, firstAt + 62_000 - Date.now()))
        const beforeLate = c.calls.length
        await c.showCreate(page)
        await c.showPositions(page)
        const late = await c.settled(page, 6)
        return { refused, soon, late, first, within, lateRequests: c.calls.length - beforeLate, idleRequests: beforeLate - first - within.requests }
      }
      const [h, b] = await Promise.all([run(head), run(base)])
      report(`refused-${status}-${ui}`, { ui, status, head: h, base: b })
      await Promise.all([head.close(), base.close()])
      expect(withValue(h.refused)).toBe(0)
      expect(h.refused, 'the card under an error is the card origin/main shows').toEqual(b.refused)
      expect(h.first).toBe(1)
      expect(h.within.at, 'the second look really was inside the 60 s').toBeLessThan(60_000)
      expect(h.within.requests, 'not asked again inside 60 s').toBe(0)
      expect(h.idleRequests).toBe(0)
      expect(h.lateRequests, 'asked once after 60 s').toBe(1)
      expect(h.late, 'and the cards then read as on origin/main').toEqual(b.late)
      expect(withValue(h.late)).toBeGreaterThan(0)
    })
  }

  test(`${ui} · wallet switch and chain switch: never a price of another chain`, async ({ browser }) => {
    // B holds the same output token address as A's first position, on the OTHER chain, where its price differs.
    const a: Position[] = positions(3, [BASE], WALLETS.A)
    const b: Position[] = positions(3, [ARBITRUM], WALLETS.B)
    expect(a[0].tokenOut.address.toLowerCase()).toBe(b[0].tokenOut.address.toLowerCase())
    const byWallet = { [WALLETS.A]: a, [WALLETS.B]: b }
    const [head, truth] = await Promise.all((['head', 'base'] as const).map((tree) => Client.open(browser, { tree, ui, byWallet, limited: false })))
    const run = async (c: Client) => {
      const page = await c.openTab()
      const onBase = await c.settled(page, 3)
      await page.evaluate(() => (window as unknown as { __rigChain: (x: string) => void }).__rigChain('0xa4b1'))
      await page.waitForTimeout(3_000)
      await c.showPositions(page)
      const afterChain = await c.settled(page, 3)
      // every text the cards show while the wallet changes, sampled every animation frame
      await page.evaluate((v) => {
        const w = window as unknown as { __seen: Set<string> }
        w.__seen = new Set()
        const read = () => {
          const blocks = v === 'v2' ? [...document.querySelectorAll('[data-testid="position-summary"]')] : [...document.querySelectorAll('p')].filter((p) => p.textContent === 'Position summary').map((p) => p.parentElement!)
          for (const x of blocks) w.__seen.add((x as HTMLElement).innerText.replace(/\s+/g, ' ').trim())
          requestAnimationFrame(read)
        }
        read()
      }, c.o.ui)
      await page.evaluate((x) => (window as unknown as { __rigAccount: (y: string) => void }).__rigAccount(x), WALLETS.B)
      await page.waitForTimeout(4_000)
      await c.showPositions(page)
      const onB = await c.settled(page, 3)
      const seen = await page.evaluate(() => [...(window as unknown as { __seen: Set<string> }).__seen])
      return { onBase, afterChain, onB, seen }
    }
    const [h, t] = await Promise.all([run(head), run(truth)])
    report(`switch-${ui}`, { ui, head: h, base: t, calls: head.calls.map((c) => ({ chainId: c.chainId, tokens: c.tokens })) })
    await Promise.all([head.close(), truth.close()])
    expect(h.onBase).toEqual(t.onBase)
    expect(h.afterChain, 'a position keeps the prices of its own chain').toEqual(h.onBase)
    expect(h.onB).toEqual(t.onB)
    expect(h.onB).not.toEqual(h.onBase)
    const withoutPnl = (s: string) => s.replace(/ P&L vs spot.*$/i, '')
    const allowed = new Set([...h.onBase, ...h.onB].flatMap((s) => [s, withoutPnl(s)]))
    expect(h.seen.filter((s) => !allowed.has(s)), 'a value that belongs to neither wallet was on screen').toEqual([])
  })
}
