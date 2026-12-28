// @vitest-environment jsdom
/** [goal 199 R2-5, R2-6] What the two dialogs say after a failed route, on both real cards over the real useSwap. */
import './swap-cards-mocks'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFailedSources } from '@/lib/failed-sources'
import { S, bodyText, click, dialog, goButton, inDialog, mount, openReview, question, resetRig, rigFetch, setQuote, setQuoteSellingUsdc, settle, type Ui } from './swap-cards-rig'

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

  /** 1 000 USDC for ETH: Velora and KyberSwap cannot build, CoW quotes `cow`. */
  const everyRouteFails = async (cow: string) => {
    setQuoteSellingUsdc(['velora', '402000000000000000'], ['kyberswap', '401500000000000000'], ['cowswap', cow])
    const card = mount(ui, 'USDC')
    await press(ui)
    expect(S().builds.map((b) => b.source)).toEqual(['velora', 'kyberswap']) // CoW is never walked to
    return card
  }
  const title = () => dialog()?.querySelector('h2')?.textContent
  const text = () => document.body.textContent

  it('[R2-5] CoW can still do the trade: the last screen says so, and its press opens CoW\'s own review, signing nothing', async () => {
    await everyRouteFails('400000999999999999')
    S().script = { cowswap: { out: '400000999999999999' } }
    expect(title()).toBe('This route is no longer available')
    // Velora's 0.402 less our 0.1% is 0.401598; 0.400000999 is 0.40% under it. The amount is rounded down.
    expect(bodyText()).toBe('CoW Swap can still do this trade. You receive 0.4 ETH (0.40% less).')
    expect(text()).not.toContain('No other route')
    await click(inDialog('Use CoW Swap') as HTMLElement)
    if (ui === 'v2') { // v2's normal review comes before the order is built, v1's after
      expect(dialog()?.textContent).toContain('CoW')
      expect(S().builds).toHaveLength(2)
      await click(goButton('v2') as HTMLElement)
    }
    expect(S().builds.map((b) => b.source)).toEqual(['velora', 'kyberswap', 'cowswap'])
    expect(title()).toBe('Review CoW Protocol Order')
    expect([S().signed, S().sent.length, S().approvals]).toEqual([0, 0, 0])
  })

  describe('[203 R3] every route fails, the last one 0x, a direct route, whose simulation says "more than the balance"', () => {
    const lastIs0x = async (held: () => bigint, route: 'direct' | 'fee' = 'direct') => {
      const last = route === 'direct' ? '0x' : 'kyberswap'
      S().held = held
      S().script = { [last]: { out: '401500000000000000' } }
      S().sim = { [last]: { success: false, error: 'Token transfer would fail: check approval or balance.' } }
      setQuoteSellingUsdc(['velora', '402000000000000000'], [last, '401500000000000000'], ['cowswap', '400000000000000000'])
      mount(ui, 'USDC')
      await press(ui)
      expect(S().builds.map((b) => b.source)).toEqual(['velora', last])
      return S().sent.length
    }
    it.each<[string, () => bigint]>([
      ['the person holds what they sell', () => 1_000_000_000n],
      ['the balance cannot be read', () => { throw new Error('no answer') }],
    ])('%s: the shortage is the route\'s, and CoW is offered', async (_, held) => {
      await lastIs0x(held)
      expect(inDialog('Use CoW Swap')).not.toBeNull()
    })
    it('the person holds one unit less: it is theirs, the words say so, and no source is blamed', async () => {
      await lastIs0x(() => 999_999_999n)
      expect(inDialog('Use CoW Swap')).toBeNull()
      expect(text()).toContain('check approval or balance')
    })
    it('through our FeeCollector the token\'s words are about the person, as before', async () => {
      await lastIs0x(() => 1_000_000_000n, 'fee')
      expect(inDialog('Use CoW Swap')).toBeNull()
      expect(text()).toContain('check approval or balance')
    })
  })

  it('[R2-5] CoW pays as much: no percent', async () => {
    await everyRouteFails('401598000000000000')
    expect(bodyText()).toBe('CoW Swap can still do this trade. You receive 0.4015 ETH.')
  })

  it('[R2-5] Cancel goes back to the card with the amount as typed', async () => {
    await everyRouteFails('400000000000000000')
    await click(inDialog('Cancel') as HTMLElement)
    expect(dialog()).toBeNull()
    expect(document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value.replace(/\s/g, '')).toBe('1000')
    expect(S().signed).toBe(0)
  })

  it('[R2-5] CoW still needs its approval: the press selects it and asks the wallet for nothing', async () => {
    const card = await everyRouteFails('400000000000000000')
    S().approved = false
    await card.again()
    await click(inDialog('Use CoW Swap') as HTMLElement)
    expect([S().signed, S().sent.length, S().approvals]).toEqual([0, 0, 0])
    expect(goButton(ui)?.textContent).toMatch(/Approve/)
  })

  it('[R2-5] a route quoted since then ranks above CoW: the press still selects CoW, the one that was named', async () => {
    const card = await everyRouteFails('400000000000000000')
    setQuoteSellingUsdc(['1inch', '401000000000000000'], ['velora', '402000000000000000'], ['kyberswap', '401500000000000000'], ['cowswap', '400000000000000000'])
    await card.again()
    await click(inDialog('Use CoW Swap') as HTMLElement)
    S().script = { cowswap: { out: '400000000000000000' } }
    await click(goButton(ui) as HTMLElement)
    expect(S().builds.at(-1)?.source).toBe('cowswap')
    expect(title()).toBe('Review CoW Protocol Order')
    await click(inDialog(/Cancel/) as HTMLElement)
    await openReview(ui)
    await click(goButton(ui) as HTMLElement)
    expect(S().builds.at(-1)?.source).toBe('1inch') // cancelled: the best route is selected again
  })

  it.each<[string, () => void, 'ETH' | 'USDC']>([
    ['no CoW quote', () => setQuoteSellingUsdc(['velora', '402000000000000000']), 'USDC'],
    ['a CoW quote of nothing', () => setQuoteSellingUsdc(['velora', '402000000000000000'], ['cowswap', '0']), 'USDC'],
    ['native ETH is sold, which CoW cannot settle', () => setQuote(['velora', '2487000000'], ['cowswap', '2480000000']), 'ETH'],
  ])('[R2-5] %s: no other route', async (_, quote, sell) => {
    quote()
    mount(ui, sell)
    await press(ui)
    expect(title()).toMatch(/^No other route can do this trade right now/)
    expect(inDialog('Use CoW Swap')).toBeNull()
  })

  it('[R2-5] the price check refuses CoW\'s amount: it is not offered', async () => {
    S().oraclePrice = 2490
    await everyRouteFails('300000000000000000')
    await settle()
    expect(inDialog('Use CoW Swap')).toBeNull()
    expect(title()).toMatch(/^No other route/)
  })
})
