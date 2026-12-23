// @vitest-environment jsdom
/**
 * [goal 199 round 3] After every route has failed and the last screen offered CoW, on both real cards over the real useSwap: what the next
 * press asks for (R3-1), when the choice of CoW ends (R3-3), and what the audit could remove with every test green (R3-4, R3-5).
 */
import './swap-cards-mocks'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFailedSources } from '@/lib/failed-sources'
import { S, click, dialog, goButton, inDialog, mount, openReview, resetRig, rigFetch, setQuoteSellingUsdc, type Ui } from './swap-cards-rig'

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

const COW = '400000000000000000'
const FAILED = [['velora', '402000000000000000'], ['kyberswap', '401500000000000000']] as const
const title = () => dialog()?.querySelector('h2')?.textContent
const asked = () => S().builds.map((b) => b.source)
const press = async (ui: Ui) => { await openReview(ui); await click(goButton(ui) as HTMLElement) }

describe.each(['v2', 'v1'] as const)('%s', (ui) => {
  /** 1 000 USDC for ETH: Velora and KyberSwap cannot build, CoW has a quote and is offered. */
  const cowOffered = async () => {
    setQuoteSellingUsdc(...FAILED, ['cowswap', COW])
    mount(ui, 'USDC')
    await press(ui)
    expect(inDialog('Use CoW Swap')).not.toBeNull()
  }

  it('[R3-1] every route fails, then CoW fails: the next press says "No other route" and offers CoW no more', async () => {
    await cowOffered() // the rig answers 502 for CoW too
    await click(inDialog('Use CoW Swap') as HTMLElement)
    if (ui === 'v2') await click(goButton('v2') as HTMLElement)
    expect(asked()).toEqual(['velora', 'kyberswap', 'cowswap'])
    await press(ui)
    expect(title()).toMatch(/^No other route can do this trade right now/)
    expect(inDialog('Use CoW Swap')).toBeNull()
    expect(asked()).toHaveLength(3) // nobody is asked again
  })
})
