// @vitest-environment jsdom
/**
 * [goal 199 round 3] After every route has failed and the last screen offered CoW, on both real cards over the real useSwap: what the next
 * press asks for (R3-1), when the choice of CoW ends (R3-3), and what the audit could remove with every test green (R3-4, R3-5).
 */
import './swap-cards-mocks'
import { act, cleanup, fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFailedSources } from '@/lib/failed-sources'
import { resetOpenCowOrders } from '@/lib/open-cow-orders'
import { S, bodyText, click, dialog, goButton, inDialog, mount, openReview, question, resetRig, rigFetch, setQuoteSellingUsdc, settle, slippageToOne, type Ui } from './swap-cards-rig'

beforeEach(() => {
  resetRig()
  resetFailedSources()
  resetOpenCowOrders()
  vi.stubGlobal('fetch', rigFetch)
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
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

  it('[203 R4] the choice of CoW is for the slippage and the chain on the card, not for fixed ones', async () => {
    const card = await cowChosenOver1inch()
    expect(S().choiceFor).toMatchObject({ chainId: 8453, amountIn: '1000' })
    const before = S().choiceFor?.slippage
    slippageToOne(ui)
    await settle(5)
    expect([before === 1, S().choiceFor?.slippage]).toEqual([false, 1])
    S().account = { ...S().account, chain: { id: 42161 } }
    await card.again()
    expect(S().choiceFor?.chainId).toBe(42161)
  })

  it('[203b R7] the choice of CoW is for the wallet on the card: another account is another choice, and the best route is selected again', async () => {
    const card = await cowChosenOver1inch()
    expect(S().choiceFor?.account).toBe(S().account.address)
    const other = `0x${'22'.repeat(20)}`
    S().account = { ...S().account, address: other }
    await card.again()
    expect(S().choiceFor?.account).toBe(other)
    S().script = { '1inch': { out: '401000000000000000' }, cowswap: { out: COW } }
    await press(ui)
    expect(asked().at(-1)).toBe('1inch')
  })

  it('[203b R7] no other route is left, CoW is chosen and the wallet declines: the choice has ended, and no sheet still shows the order', async () => {
    await cowOffered()
    S().script = { cowswap: { out: COW } }
    await click(inDialog('Use CoW Swap') as HTMLElement)
    if (ui === 'v2') await click(goButton('v2') as HTMLElement)
    expect(title()).toBe('Review CoW Protocol Order')
    await click(inDialog(/Sign/) as HTMLElement)
    expect(S().signed).toBe(1)
    expect(dialog()).toBeNull()
    expect(document.body.textContent).toContain('You declined in your wallet')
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

  it.each<[string, { status: number; body: Record<string, unknown> }]>([
    ['our limit (429)', { status: 429, body: { error: 'Too many requests' } }],
    ['too little approved', { status: 400, body: { error: 'insufficient allowance' } }],
  ])('[203 R4] %s is not CoW\'s failure: the next press asks CoW again', async (_, answer) => {
    await cowChosenOver1inch()
    S().script = { cowswap: answer }
    await press(ui)
    await press(ui)
    expect(asked().slice(-2)).toEqual(['cowswap', 'cowswap'])
  })

  it('[203 R4] the slippage changes while the order is at CoW: the record has CoW\'s amount, not another route\'s', async () => {
    await cowChosenOver1inch()
    S().wallet = 'sign'
    await press(ui)
    vi.useFakeTimers({ now: Date.now() })
    fireEvent.click(inDialog(/Sign/) as HTMLElement)
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    if (ui === 'v1') slippageToOne(ui) // v2 has no slippage to edit while it waits
    S().order = 'fulfilled'
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(S().records.map((h) => h.amountOut)).toEqual(['0.4000']) // 1inch would be 0.4010
  })

  it('[203 R2] the wallet declines: no sheet still says CoW, and the next press shows the route it takes, at its own figure', async () => {
    await cowChosenOver1inch()
    await press(ui)
    await click(inDialog(/Sign/) as HTMLElement)
    expect(dialog()).toBeNull()
    expect(document.body.textContent).toContain('You declined in your wallet')
    S().script = { '1inch': { out: '401000000000000000' } }
    await openReview(ui)
    if (ui === 'v2') {
      expect(dialog()?.textContent).toContain('1inch')
      expect(dialog()?.textContent).not.toMatch(/CoW|Gasless/)
      expect(document.querySelector('[data-testid="review-receive"]')?.textContent).toContain('0.401')
    }
    await click(goButton(ui) as HTMLElement)
    expect(asked().at(-1)).toBe('1inch')
    expect(S().sent).toHaveLength(0) // its own review comes first
    expect(dialog()?.textContent).toContain('0.401')
  })

  it('[203 R2] CoW was the best route and cannot build: no sheet still says CoW', async () => {
    setQuoteSellingUsdc(['cowswap', COW], ['1inch', '399000000000000000'])
    mount(ui, 'USDC')
    await press(ui)
    expect(asked()).toEqual(['cowswap'])
    expect(dialog()).toBeNull()
    await press(ui)
    expect(asked()).toEqual(['cowswap', '1inch'])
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

  it('[R3-4] CoW still needs its approval: its order is not built before the person has approved', async () => {
    const card = await cowOffered()
    S().approved = false
    S().script = { cowswap: { out: COW } }
    await card.again()
    await click(inDialog('Use CoW Swap') as HTMLElement)
    expect(asked()).not.toContain('cowswap')
    expect(title()).not.toBe('Review CoW Protocol Order')
    expect(goButton(ui)?.textContent).toMatch(/Approve/)
  })

  it('[R3-4] a vendor speaks of an "insufficient balance", its own: CoW is still offered, and those words are not shown', async () => {
    S().script = { velora: { status: 502, body: { error: 'Velora tx 400: insufficient balance' } } }
    await cowOffered()
    expect(bodyText()).toMatch(/^CoW Swap can still do this trade/)
    expect(document.body.textContent).not.toContain('insufficient balance')
  })

  it('[R3-4] the question about another route is cancelled after CoW\'s quote went: when it returns, the best route stays selected', async () => {
    const card = await cowOffered()
    setQuoteSellingUsdc(['1inch', '401000000000000000'], ['uniswapv3', '400900000000000000'], ...FAILED, ['cowswap', COW])
    await card.again()
    await click(inDialog('Use CoW Swap') as HTMLElement)
    setQuoteSellingUsdc(['1inch', '401000000000000000'], ['uniswapv3', '400900000000000000'], ...FAILED)
    await card.again()
    S().script = { uniswapv3: { out: '396900000000000000' }, cowswap: { out: COW } }
    await press(ui) // 1inch cannot build, Uniswap pays 1% less than the figure
    expect(question()).toMatch(/^New route: Uniswap V3/)
    await click(inDialog('Cancel') as HTMLElement)
    setQuoteSellingUsdc(['1inch', '401000000000000000'], ['uniswapv3', '400900000000000000'], ...FAILED, ['cowswap', COW])
    await card.again()
    const before = asked().length
    await press(ui)
    expect(asked().slice(before)).toEqual(['uniswapv3'])
  })

  it('[R3-4] a dust amount shows no readable figure: another route is reviewed first, never sent straight to the wallet', async () => {
    setQuoteSellingUsdc(['velora', '402000000'], ['kyberswap', '401500000']) // 0.000000000402 ETH
    const { meta } = S().quote as { meta: { identity: object } }
    S().quote = { ...S().quote, meta: { ...meta, identity: { ...meta.identity, amountRaw: '1' } } }
    S().script = { kyberswap: { out: '401500000' } }
    mount(ui, 'USDC')
    await typeAmount('0.000001')
    expect(document.querySelector('[aria-label^="~"]')?.getAttribute('aria-label')).toContain('<0.00000001')
    await press(ui)
    expect(asked()).toEqual(['velora', 'kyberswap'])
    expect(S().sent).toHaveLength(0)
    expect(dialog()).not.toBeNull()
  })

  it('[R3-5] two clicks on "Use CoW Swap" in the same instant build its order once', async () => {
    await cowOffered()
    S().script = { cowswap: { out: COW } }
    const use = inDialog('Use CoW Swap') as HTMLElement
    act(() => { use.click(); use.click() })
    await settle()
    if (ui === 'v2') await click(goButton('v2') as HTMLElement) // v2 reviews before it builds
    expect(asked().filter((s) => s === 'cowswap')).toHaveLength(1)
    expect(title()).toBe('Review CoW Protocol Order')
  })

  it('[R3-5] a later last screen takes its own press', async () => {
    const card = await cowOffered()
    S().script = { cowswap: { out: COW } }
    for (const orders of [1, 2]) {
      await click(inDialog('Use CoW Swap') as HTMLElement)
      if (ui === 'v2') await click(goButton('v2') as HTMLElement)
      expect(asked().filter((s) => s === 'cowswap')).toHaveLength(orders)
      await click(inDialog(/^Cancel/) as HTMLElement)
      if (orders === 1) { // the five minutes have passed, and every route fails again
        resetFailedSources()
        await card.again()
        await press(ui)
      }
    }
  })
})
