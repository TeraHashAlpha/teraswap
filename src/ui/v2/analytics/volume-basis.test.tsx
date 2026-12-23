// @vitest-environment jsdom
/**
 * [goal 186, commit 5] The Analytics page says what its volume counts: one quiet line under the total volume, from the API's own
 * fields (`allTime.tradeCount`, `estimatedTradeCount`, `unpricedTradeCount`), no new request. The hooks' reads are mocked as in
 * analytics.test.tsx; nothing here hits a network.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardData } from '@/lib/analytics-types'
import { DASHBOARD, NOW, STATS } from './analytics-fixtures'
import { volumeBasis, volumeBasisText } from './analytics-model'

const h = vi.hoisted(() => ({ analytics: { dashboard: null as unknown, loading: false } }))

vi.mock('@/hooks/useAnalytics', () => ({ useAnalytics: () => h.analytics }))
vi.mock('@/hooks/usePersonalAnalytics', () => ({ usePersonalAnalytics: () => ({ data: null, isLoading: false, error: null }) }))
vi.mock('wagmi', () => ({ useAccount: () => ({ address: undefined, isConnected: false }) }))
vi.mock('@rainbow-me/rainbowkit', () => ({ ConnectButton: () => null }))

import { AnalyticsTab } from './AnalyticsTab'

const fetchMock = vi.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => STATS }) as Response)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
const withCounts = (estimatedTradeCount?: number, unpricedTradeCount?: number): DashboardData => ({ ...DASHBOARD, estimatedTradeCount, unpricedTradeCount })

async function show(dashboard: DashboardData) {
  h.analytics = { dashboard, loading: false }
  const view = render(<AnalyticsTab />)
  await settle()
  return view
}

describe('[goal 186, commit 5] volumeBasis / volumeBasisText (pure)', () => {
  it('priced is what is left of the all-time trades after the estimated and the unpriced', () => {
    expect(volumeBasis(withCounts(12, 7), 'all')).toEqual({ priced: 50, total: 69, estimated: 12, unpriced: 7 })
    expect(volumeBasis(withCounts(0, 0), 'all')).toEqual({ priced: 69, total: 69, estimated: 0, unpriced: 0 })
  })

  it('no line for another period (the server counts all time only), for an answer without the fields, for no trade, or for a bad count', () => {
    for (const p of ['24h', '7d', '30d'] as const) expect(volumeBasis(withCounts(12, 7), p)).toBeNull()
    expect(volumeBasis(withCounts(undefined, undefined), 'all')).toBeNull()
    expect(volumeBasis(withCounts(12, undefined), 'all')).toBeNull()
    expect(volumeBasis({ ...withCounts(0, 0), allTime: { ...DASHBOARD.allTime, tradeCount: 0 } }, 'all')).toBeNull()
    expect(volumeBasis(withCounts(-1, 0), 'all')).toBeNull()
    expect(volumeBasis(withCounts(1.5, 0), 'all')).toBeNull()
    expect(volumeBasis(withCounts(Number.NaN, 0), 'all')).toBeNull()
  })

  it('counts that exceed the total never print a negative number of priced trades', () => {
    expect(volumeBasis(withCounts(60, 60), 'all')?.priced).toBe(0)
  })

  it('the words: the first part always, "estimated" and "without a price" only above 0', () => {
    expect(volumeBasisText({ priced: 50, total: 69, estimated: 12, unpriced: 7 })).toBe(
      '50 of 69 trades counted at a real price · 12 estimated · 7 without a price (count as a trade, add 0)',
    )
    expect(volumeBasisText({ priced: 62, total: 69, estimated: 0, unpriced: 7 })).toBe(
      '62 of 69 trades counted at a real price · 7 without a price (count as a trade, add 0)',
    )
    expect(volumeBasisText({ priced: 57, total: 69, estimated: 12, unpriced: 0 })).toBe('57 of 69 trades counted at a real price · 12 estimated')
    expect(volumeBasisText({ priced: 69, total: 69, estimated: 0, unpriced: 0 })).toBe('69 of 69 trades counted at a real price')
  })
})

describe('[goal 186, commit 5] the line on the page', () => {
  it('under the Protocol Volume figure, after "N trades", in the same secondary style, with the exact words', async () => {
    const view = await show(withCounts(12, 7))
    const line = within(view.container).getByTestId('analytics-volume-basis')
    expect(line.textContent).toBe('50 of 69 trades counted at a real price · 12 estimated · 7 without a price (count as a trade, add 0)')
    expect(line.className).toBe('ts-an-sub mt-1')
    const cell = line.parentElement as HTMLElement
    const sub = Array.from(cell.children).map((c) => c.textContent)
    expect(sub[0]).toBe('Protocol Volume')
    expect(sub[2]).toBe('69 trades')
    expect(sub[3]).toBe(line.textContent)
    // the sibling secondary text has the same class
    expect((cell.children[2] as HTMLElement).className).toBe(line.className)
  })

  it('nothing that is on the page today moves or disappears: the same KPIs, in the same order, with the line added', async () => {
    const before = await show(DASHBOARD)
    const kpisBefore = within(before.container).getByTestId('analytics-kpis')
    const textBefore = Array.from(kpisBefore.querySelectorAll('.ts-an-cap, .ts-an-value, .ts-an-sub')).map((n) => n.textContent)
    expect(within(before.container).queryByTestId('analytics-volume-basis')).toBeNull()
    cleanup()
    const after = await show(withCounts(12, 7))
    const kpisAfter = within(after.container).getByTestId('analytics-kpis')
    const textAfter = Array.from(kpisAfter.querySelectorAll('.ts-an-cap, .ts-an-value, .ts-an-sub')).map((n) => n.textContent)
    expect(textAfter.filter((t) => t !== within(after.container).getByTestId('analytics-volume-basis').textContent)).toEqual(textBefore)
  })

  it('NEGATIVE CONTROL: an answer without the fields (an older server) prints no line and no placeholder', async () => {
    const view = await show(DASHBOARD)
    expect(view.container.textContent).not.toMatch(/counted at a real price/)
  })

  it('only above 0: no estimated and no unpriced trade is the first part alone', async () => {
    const view = await show(withCounts(0, 0))
    expect(within(view.container).getByTestId('analytics-volume-basis').textContent).toBe('69 of 69 trades counted at a real price')
  })

  it('[goal 191] the server never reports an estimate now: the production shape (7 of 144 without a price) reads with no "estimated" word, by itself', async () => {
    const view = await show({ ...withCounts(0, 7), allTime: { ...DASHBOARD.allTime, tradeCount: 144 } })
    const text = within(view.container).getByTestId('analytics-volume-basis').textContent
    expect(text).toBe('137 of 144 trades counted at a real price · 7 without a price (count as a trade, add 0)')
    expect(text).not.toMatch(/estimated/)
  })

  it('another period has no line (its figure is not described by all-time counts), and All Time brings it back', async () => {
    const view = await show(withCounts(12, 7))
    for (const label of ['24H', '7D', '30D']) {
      fireEvent.click(within(view.container).getByRole('tab', { name: label }))
      expect(within(view.container).queryByTestId('analytics-volume-basis'), label).toBeNull()
    }
    fireEvent.click(within(view.container).getByRole('tab', { name: 'All Time' }))
    expect(within(view.container).getByTestId('analytics-volume-basis')).toBeTruthy()
  })

  it('no new request: only the stats read the tab already made', async () => {
    await show(withCounts(12, 7))
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/stats'])
    expect(screen.queryAllByText(/counted at a real price/)).toHaveLength(1)
  })
})
