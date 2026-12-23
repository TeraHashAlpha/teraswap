// @vitest-environment jsdom
/**
 * [goal 199 round 3] After every route has failed and the last screen offered CoW, on both real cards over the real useSwap: what the next
 * press asks for (R3-1), when the choice of CoW ends (R3-3), and what the audit could remove with every test green (R3-4, R3-5).
 */
import './swap-cards-mocks'
import { cleanup, fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFailedSources } from '@/lib/failed-sources'
import { S, click, dialog, goButton, inDialog, mount, openReview, resetRig, rigFetch, setQuoteSellingUsdc, settle, type Ui } from './swap-cards-rig'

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
const typeAmount = async (value: string) => {
  fireEvent.change(document.querySelector('input[inputmode="decimal"]') as HTMLInputElement, { target: { value } })
  await settle(5)
}

describe.each(['v2', 'v1'] as const)('%s', (ui) => {
  /** 1 000 USDC for ETH: Velora and KyberSwap cannot build, CoW has a quote and is offered. */
  const cowOffered = async () => {
    setQuoteSellingUsdc(...FAILED, ['cowswap', COW])
    const card = mount(ui, 'USDC')
    await press(ui)
    expect(inDialog('Use CoW Swap')).not.toBeNull()
    return card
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

  /** CoW chosen on the last screen while 1inch, quoted since then, pays more. */
  const cowChosenOver1inch = async () => {
    const card = await cowOffered()
    setQuoteSellingUsdc(['1inch', '401000000000000000'], ...FAILED, ['cowswap', COW])
    await card.again()
    await click(inDialog('Use CoW Swap') as HTMLElement)
    S().script = { cowswap: { out: COW } }
    return card
  }

  it('[R3-3] the amount changes and comes back: the best route is selected again', async () => {
    await cowChosenOver1inch()
    await typeAmount('2000')
    await typeAmount('1000')
    await press(ui)
    expect(asked().at(-1)).toBe('1inch')
  })

  it('[R3-3] the wallet declines CoW\'s order: the swap has ended, the next press takes the best route', async () => {
    await cowChosenOver1inch()
    await press(ui)
    expect(title()).toBe('Review CoW Protocol Order')
    await click(inDialog(/Sign/) as HTMLElement)
    expect(S().signed).toBe(1)
    await press(ui)
    expect(asked().at(-1)).toBe('1inch')
  })

  it('[R3-3] the consent CoW\'s build asks for is cancelled: the best route is selected again', async () => {
    await cowChosenOver1inch()
    S().script = { cowswap: { status: 409, body: { code: 'unpriced_ack_required', error: 'x' } } }
    await press(ui)
    expect(asked().at(-1)).toBe('cowswap')
    await click(inDialog(/^Cancel$/) as HTMLElement)
    await press(ui)
    expect(asked().at(-1)).toBe('1inch')
  })

  it('[R3-3] CoW\'s quote goes, the review of the route used instead is cancelled, the quote returns: the best route stays selected', async () => {
    const card = await cowChosenOver1inch()
    setQuoteSellingUsdc(['1inch', '401000000000000000'], ...FAILED)
    await card.again()
    S().script = { '1inch': { out: '401000000000000000' } }
    await press(ui)
    expect(asked().at(-1)).toBe('1inch')
    await click(inDialog(/^(Cancel|Reject)/) as HTMLElement)
    expect(dialog()).toBeNull()
    setQuoteSellingUsdc(['1inch', '401000000000000000'], ...FAILED, ['cowswap', COW])
    await card.again()
    const before = asked().length
    await press(ui)
    expect(asked().slice(before)).toEqual(['1inch'])
  })
})
