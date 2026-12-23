// @vitest-environment jsdom
/** [goal 199 R2-5, R2-6] What the two dialogs say after a failed route, on both real cards over the real useSwap. */
import './swap-cards-mocks'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFailedSources } from '@/lib/failed-sources'
import { S, click, goButton, mount, openReview, question, resetRig, rigFetch, setQuote, type Ui } from './swap-cards-rig'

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

describe.each(['v2', 'v1'] as const)('%s', (ui) => {
  it('[R2-6] the question never says more than the route pays', async () => {
    setQuote(['velora', '2487000000'], ['kyberswap', '2433000000'])
    S().script = { kyberswap: { out: '2429999999' } }
    mount(ui)
    await press(ui)
    expect(question()).toBe('New route: KyberSwap. You receive 2 429.9999 USDC (2.19% less).')
  })
})
