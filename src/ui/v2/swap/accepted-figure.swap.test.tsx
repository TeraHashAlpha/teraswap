// @vitest-environment jsdom
/**
 * [goal 199 R2-1] THE AMOUNT LAST ACCEPTED IS THE NUMBER THE PERSON LAST PRESSED ON. Real cards, real useSwap, real buttons; the figure is
 * read off the page before every press and compared with what reaches the wallet. Reproduces audit A134's paths A and B, then generates
 * sequences of price moves, approvals, stops, retries, route failures and answers.
 */
import './swap-cards-mocks'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFailedSources } from '@/lib/failed-sources'
import { S, bodyText, click, dialog, figureOnScreen, goButton, inDialog, mount, openReview, question, resetRig, rigFetch, setQuote, settle, type Ui } from './swap-cards-rig'

beforeEach(() => {
  resetRig()
  resetFailedSources()
  vi.stubGlobal('fetch', rigFetch)
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const press = async (ui: Ui) => { await openReview(ui); await click(goButton(ui) as HTMLElement) }
/** What a quote of `shown` is worth to a wallet request through our FeeCollector: 0.1% less. */
const net = (shown: bigint) => (shown * 9990n) / 10_000n

describe('path A: the token is approved while the price falls, then the best route fails', () => {
  it('v2: the sheet still says 2 487, so 2 429 is asked about, and the percent is from 2 487', async () => {
    S().approved = false
    setQuote(['velora', '2487000000'], ['kyberswap', '2487000000'])
    S().script = { kyberswap: { out: '2429000000' } }
    const card = mount('v2')
    await press('v2')
    expect(S().approvals).toBe(1)
    S().approved = true
    setQuote(['velora', '2430000000'], ['kyberswap', '2430000000'])
    await card.again()
    expect(figureOnScreen()).toBe(2487000000n)
    await click(goButton('v2') as HTMLElement)
    expect(S().sent).toHaveLength(0)
    // 2 487 less our 0.1% is 2 484.513; 2 429 is 2.23% under it
    expect(question()).toBe('New route: KyberSwap. You receive 2 429.0000 USDC (2.23% less).')
    await click(inDialog('Continue') as HTMLElement)
    expect(S().requested.map((r) => r.amountOut)).toEqual(['2429000000'])
  })

  it('v1: the card shows the fallen price at the press, so there is nothing to ask', async () => {
    S().approved = false
    setQuote(['velora', '2487000000'], ['kyberswap', '2487000000'])
    S().script = { kyberswap: { out: '2429000000' } }
    const card = mount('v1')
    await press('v1')
    S().approved = true
    setQuote(['velora', '2430000000'], ['kyberswap', '2430000000'])
    await card.again()
    expect(figureOnScreen()).toBe(2430000000n)
    await press('v1')
    expect(question()).toBeNull()
    expect(S().requested.map((r) => r.amountOut)).toEqual(['2429000000'])
  })
})

describe('path B, no approval: a stop, then the next press', () => {
  const stopped = async (ui: Ui) => {
    setQuote(['velora', '2487000000'], ['0x', '2440000000'], ['kyberswap', '2445000000'])
    S().script = { '0x': { out: '2440000000' }, kyberswap: { out: '2441000000' } }
    S().sim = { '0x': { success: true, simulated: false } }
    mount(ui)
    await press(ui)
    expect(S().builds.map((b) => b.source)).toEqual(['velora', '0x'])
    S().script = { kyberswap: { out: '2441000000' } }
  }
  it('v2: the sheet left open at 2 487 is what the retry is compared with', async () => {
    await stopped('v2')
    expect(figureOnScreen()).toBe(2487000000n)
    await click(goButton('v2') as HTMLElement)
    expect(S().sent).toHaveLength(0)
    expect(question()).toBe('New route: KyberSwap. You receive 2 441.0000 USDC (1.75% less).')
  })
  it('v1: the retry is compared with the figure on the card', async () => {
    await stopped('v1')
    const shown = figureOnScreen()
    await press('v1')
    expect(shown).toBe(2440000000n) // 0x, a direct route: no FeeCollector fee
    expect(question()).toBeNull()
    expect(S().requested.map((r) => r.amountOut)).toEqual(['2441000000'])
  })
})

it('v2: the live best changed under the sheet; its build is shown on the Review again, never sent straight', async () => {
  S().approved = false
  setQuote(['velora', '2487000000'], ['kyberswap', '2480000000'])
  S().script = { kyberswap: { out: '2487500000' } }
  const card = mount('v2')
  await press('v2')
  S().approved = true
  setQuote(['kyberswap', '2490000000'], ['velora', '2470000000'])
  await card.again()
  await click(goButton('v2') as HTMLElement)
  expect(S().sent).toHaveLength(0)
  expect(question()).toBeNull()
  expect(figureOnScreen()).toBe(2487500000n)
  await click(goButton('v2') as HTMLElement)
  expect(S().requested.map((r) => r.amountOut)).toEqual(['2487500000'])
})

function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const SEEDS = Number(process.env.ACCEPTED_FIGURE_SEEDS ?? 60)
const FIRST = Number(process.env.ACCEPTED_FIGURE_FIRST_SEED ?? 1)
const ALL = ['velora', 'kyberswap', '1inch', 'uniswapv3', '0x'] as const
const viaFeeCollector = (source: string) => source !== '0x'
const LABELS: Record<string, string> = { Velora: 'velora', KyberSwap: 'kyberswap', '1inch': '1inch', 'Uniswap V3': 'uniswapv3', '0x': '0x' }

describe.each(['v2', 'v1'] as const)('%s: whatever happens in between, no wallet request is under the figure last pressed on', (ui) => {
  it(`${SEEDS} generated sequences`, async () => {
    const seen = { requests: 0, questions: 0, straight: 0, reviews: 0, stops: 0, smallestGap: 1 }
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const r = rng(seed)
      const pick = (n: number) => Math.floor(r() * n)
      resetRig()
      resetFailedSources()
      const sources = [...ALL].sort(() => r() - 0.5).slice(0, 2 + pick(4))
      let price = 1_000_000n * BigInt(20 + pick(50_000)) + BigInt(pick(1_000_000))
      const quotes = () => sources.map((s, i) => [s, price - (price * BigInt(i * pick(r() < 0.5 ? 3 : 60))) / 10_000n] as const).sort((a, b) => (b[1] > a[1] ? 1 : -1))
      /** New quotes, and what each source would build now: within the hook's own tolerance, or not at all. */
      const market = () => {
        const q = quotes()
        setQuote(...q)
        S().script = Object.fromEntries(q.filter(() => r() < 0.55).map(([s, out]) => {
          const basis = viaFeeCollector(s) ? net(out) : out
          return [s, { out: String(basis + (basis * BigInt(pick(60) - 40)) / 10_000n) }]
        }))
        S().sim = r() < 0.4 ? { '0x': { success: true, simulated: false } } : {}
      }
      market()
      S().approved = r() < 0.5
      const card = mount(ui)
      let trace: string[] = []
      /** The build waiting for an answer: its amount is already the wallet's basis. */
      let frozen: bigint | null = null
      for (let step = 0; step < 12; step++) {
        const dice = r()
        if (dice < 0.35) {
          price = (price * BigInt(9_700 + pick(500))) / 10_000n
          market()
          if (!S().approved && r() < 0.6) S().approved = true
          await card.again()
          trace = [...trace, `market ${price}`]
          continue
        }
        if (dice < 0.42 && inDialog('Cancel')) {
          await click(inDialog('Cancel') as HTMLElement)
          frozen = null
          trace = [...trace, 'cancel']
          continue
        }
        if (inDialog('OK')) { await click(inDialog('OK') as HTMLElement); continue }
        const asked = question()
        if (!asked) await openReview(ui)
        const button = asked ? inDialog('Continue') : goButton(ui)
        if (!button) continue
        const shown = figureOnScreen()
        const label = dialog()?.textContent?.match(/Source(Velora|KyberSwap|1inch|Uniswap V3|0x)/)?.[1]
        const before = { requests: S().requested.length, builds: S().builds.length }
        await click(button)
        const built = S().builds.slice(before.builds)
        const pressedSource = label ? LABELS[label] : built[0]?.source
        const floor = frozen !== null ? shown : pressedSource && viaFeeCollector(pressedSource) ? net(shown) : shown
        const wasFrozen = frozen
        trace = [...trace, `press ${asked ? 'Continue' : button.textContent} on ${shown} (${pressedSource}) built ${built.map((b) => b.source)}`]
        const why = `seed ${seed}: ${trace.join(' | ')}`
        const last = built.at(-1)
        const out = last && S().script[last.source] && 'out' in S().script[last.source] ? BigInt((S().script[last.source] as { out: string }).out) : null
        const request = S().requested[before.requests]
        expect(S().requested.length - before.requests, why).toBeLessThanOrEqual(1)
        if (request) {
          const amount = BigInt(request.amountOut)
          const gap = Number(amount - floor) / Number(floor)
          expect(gap, why).toBeGreaterThan(-0.0001)
          if (wasFrozen !== null) expect(amount, why).toBe(wasFrozen)
          else expect(built.length, why).toBeGreaterThan(0)
          seen.requests++
          if (wasFrozen === null) seen.straight++
          seen.smallestGap = Math.min(seen.smallestGap, gap)
          frozen = null
          // The wallet says no: the card is back, and the next press starts from what it shows.
          S().sendError = new Error('User rejected the request.')
          await card.again()
          continue
        }
        const nowAsked = question()
        if (nowAsked && !asked) {
          expect(out, why).not.toBeNull()
          const drop = (Number(floor - (out as bigint)) / Number(floor)) * 100
          expect(drop, why).toBeGreaterThanOrEqual(0.0099999)
          expect(Math.abs(Number(bodyText().match(/\(([\d.]+)% less\)/)?.[1]) - drop), why).toBeLessThan(0.0051)
          seen.questions++
          frozen = out
        } else if (built.length > 0 && out !== null && !(last?.source === '0x' && S().sim['0x']) && dialog() && !inDialog('OK') && !/below the quote|above the quote/.test(document.body.textContent ?? '')) {
          expect(figureOnScreen() - (out as bigint) < 100n && (out as bigint) - figureOnScreen() < 100n, why).toBe(true) // the Review, with the new figure
          seen.reviews++
          frozen = out
        } else if (built.length > 0) {
          seen.stops++
          frozen = null
        }
      }
      cleanup()
    }
    await settle(1)
    process.stdout.write(`R2-1 ${ui}: seeds ${FIRST}..${FIRST + SEEDS - 1} ${JSON.stringify(seen)}\n`)
    expect(seen.requests).toBeGreaterThan(SEEDS / 3)
    expect(seen.questions).toBeGreaterThan(0)
    expect(seen.straight).toBeGreaterThan(0)
  }, 240_000)
})
