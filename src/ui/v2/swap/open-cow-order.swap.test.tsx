// @vitest-environment jsdom
/**
 * [goal 203 R1] A CoW order the person signed can fill until its own `validTo`, on both real cards over the real useSwap and the real
 * poll: only fetch answers for CoW. The card says the order is open, and does not sell the tokens it covers a second time.
 */
import './swap-cards-mocks'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFailedSources } from '@/lib/failed-sources'
import { openCowOrders, reloadOpenCowOrders, resetOpenCowOrders } from '@/lib/open-cow-orders'
import { getChainTokenList } from '@/lib/chains/tokens'
import type { Token } from '@/lib/tokens'
import { COW_UID, ETH, S, USDC, click, dialog, inDialog, mount, resetRig, rigFetch, sellToken, setQuoteFor, setQuoteSellingUsdc, type RigState, type Ui } from './swap-cards-rig'

type RigScript = RigState['script']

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
const STORE = 'teraswap:open-cow-orders'
const MINUTE = 60_000
const USDC_UNIT = 10n ** 6n
/** From here on the clock is ours. */
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const typeAmount = async (value: string) => {
  fireEvent.change(document.querySelector('input[inputmode="decimal"]') as HTMLInputElement, { target: { value } })
  await pass(10)
}
const text = () => (document.body.textContent ?? '').replace(/\s/g, ' ')
const notice = () => document.querySelector('[data-testid="open-cow-order"]')?.textContent?.replace(/\s/g, ' ') ?? null
/** The card's main button, by what it can say. */
const main = () => screen.getAllByRole('button').filter((b) => /^(↻)?(Review swap|Swap|Swap complete|Waiting for solver\.\.\.|CoW order still open|Error: retry|Approve & Swap)$/.test((b.textContent ?? '').trim())).at(-1) as HTMLButtonElement
const label = () => main().textContent?.replace('↻', '')
const clock = (at: number) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
/** v2's card button while the wallet is on another network. */
const label2 = () => screen.getAllByRole('button').find((b) => /^Switch to /.test((b.textContent ?? '').trim()))?.textContent?.trim()

describe.each(['v2', 'v1'] as const)('%s', (ui: Ui) => {
  let until = ''
  /** 1 000 USDC sold through CoW, valid for 30 minutes: signed, sent, not filled. */
  const orderOpen = async () => {
    S().wallet = 'sign'
    S().validFor = 1800
    S().script = { cowswap: { out: COW }, '1inch': { out: COW } }
    setQuoteSellingUsdc(['cowswap', COW], ['1inch', '399000000000000000'])
    const card = mount(ui, 'USDC')
    await click(main())
    if (ui === 'v2') await click(inDialog(/Confirm/) as HTMLElement)
    vi.useFakeTimers({ now: Date.now() })
    until = clock(Date.now() + 1800_000)
    fireEvent.click(inDialog(/Sign/) as HTMLElement)
    await pass(10)
    expect(S().signed).toBe(1)
    return card
  }
  /** The person edits the amount: the card is on a new trade, and the quote follows. */
  const newTrade = async (amount: string) => {
    await typeAmount(amount)
    const { meta } = S().quote as { meta: { identity: object } }
    S().quote = { ...S().quote, meta: { ...meta, identity: { ...meta.identity, amountRaw: String(BigInt(amount) * USDC_UNIT) } } }
    await typeAmount('')
    await typeAmount(amount)
  }

  it('still open after two minutes, and after twenty: the order is pending, never "expired", and nothing can be sold', async () => {
    await orderOpen()
    for (const wait of [2.5 * MINUTE, 17 * MINUTE]) {
      await pass(wait)
      expect(text()).not.toMatch(/expired/i)
      expect(notice()).toContain(`Your CoW order is still open. It can fill until ${until}.`)
      expect([label(), main().disabled]).toEqual(['Waiting for solver...', true])
    }
    expect(S().sent).toHaveLength(0)
  })

  it.each([
    ['filled', 'fulfilled', 'Swap complete', /./],
    ['really expired', 'expired', 'Error: retry', /Order expired\. No solver filled it/],
    ['cancelled', 'cancelled', 'Error: retry', /Order was cancelled by the protocol/],
  ] as const)('open past two minutes, then %s: the card says so and the order is off the record', async (_, end, button, words) => {
    await orderOpen()
    await pass(5 * MINUTE)
    S().order = end
    await pass(20_000)
    expect(label()).toBe(button)
    expect(text()).toMatch(words)
    expect(notice()).toBeNull()
    expect(openCowOrders()).toEqual([])
  })

  it('its time passes and CoW cannot be read: the card does not claim that it expired', async () => {
    await orderOpen()
    S().order = 'unreachable'
    await pass(29 * MINUTE)
    expect(label()).toBe('Waiting for solver...')
    await pass(3 * MINUTE)
    expect(text()).toContain('We could not confirm how your CoW order ended. Check your balance before you swap again.')
    expect(text()).not.toMatch(/expired/i)
  })

  it('filled, but the transaction is not listed yet: it waits for it, and never says "expired"', async () => {
    await orderOpen()
    S().tradeListed = false
    S().order = 'fulfilled'
    await pass(10_000)
    expect(text()).not.toMatch(/expired/i)
    S().tradeListed = true
    await pass(10_000)
    expect(label()).toBe('Swap complete')
  })

  it('the balance covers only the order: the same amount again, or any other, is held back until it ends', async () => {
    await orderOpen()
    S().balance = 1000n * USDC_UNIT
    const asked = S().builds.length
    for (const amount of ['1000', '1']) {
      await newTrade(amount)
      expect(notice()).toBe(`Your CoW order is still open. It can fill until ${until}. It sells 1 000.0000 USDC, so until then you can only swap another token.`)
      expect([label(), main().disabled]).toEqual(['CoW order still open', true])
      fireEvent.click(main())
      await pass(10)
    }
    expect(S().builds).toHaveLength(asked)
    S().order = 'expired'
    await pass(20_000)
    expect(notice()).toBeNull()
    expect(main().disabled).toBe(false)
  })

  it('the balance covers more: only the tokens of the order are held back, and the rest is sold with the order in plain words', async () => {
    await orderOpen()
    S().balance = 1500n * USDC_UNIT
    await newTrade('501')
    expect(notice()).toContain('so until then you can swap up to 500.0000 USDC.')
    expect(main().disabled).toBe(true)
    await newTrade('500')
    expect(notice()).toBe(`Your CoW order is still open. It can fill until ${until}. It sells 1 000.0000 USDC. A new swap sells USDC on top of that.`)
    expect(main().disabled).toBe(false)
  })

  it('the card goes over to a split while the order is open: the split does not sell the same tokens', async () => {
    const card = await orderOpen()
    S().balance = 1000n * USDC_UNIT
    const legs = [['1inch', 60], ['kyberswap', 40]].map(([source, percent]) => ({ source, percent, inputAmount: '500000000', outputAmount: '200000000000000000', gasUsd: 0.02 }))
    S().split = { bestSplit: { isSplit: true, legs, totalOutput: COW, improvementBps: 12, totalGasUsd: 0.05 }, bestSingle: { source: '1inch', toAmount: COW, gasUsd: 0.03 }, splitRecommended: true, fetchedAt: Date.now() }
    card.redraw() // not a new trade: CoW's swap is still the pending one
    await pass(10)
    const press = () => screen.getAllByRole('button').filter((b) => /split|CoW order still open/i.test(b.textContent ?? '')).at(-1) as HTMLButtonElement
    expect(press().disabled).toBe(true)
    fireEvent.click(press())
    await pass(10)
    expect([S().splits, notice()?.includes('only swap another token')]).toEqual([0, true])
  })

  it('a reload: the order is still on the card, is followed again, and leaves it when it fills', async () => {
    await orderOpen()
    cleanup()
    reloadOpenCowOrders()
    S().balance = 1000n * USDC_UNIT
    mount(ui, 'USDC')
    await pass(10)
    expect(notice()).toContain(`It can fill until ${until}.`)
    expect(label()).toBe('CoW order still open')
    S().order = 'fulfilled'
    await pass(20_000)
    expect(notice()).toBeNull()
  })

  it('[203b R1] the tab is closed, the order ends, the site is opened again: its record has left the storage', async () => {
    await orderOpen()
    expect(window.localStorage.getItem(STORE)).toContain(COW_UID)
    const at = Date.now()
    cleanup()
    vi.clearAllTimers() // the tab is closed: nothing of it runs any more (this also puts the clock back to its start)
    reloadOpenCowOrders()
    vi.setSystemTime(at + 90 * MINUTE)
    mount(ui, 'USDC')
    await pass(10)
    expect(notice()).toBeNull()
    expect(window.localStorage.getItem(STORE)).toBeNull()
  })

  it('[203b R2] this device\'s clock runs 10 minutes fast: a reload after its own deadline keeps the hold, and CoW\'s word ends it', async () => {
    S().deviceAheadMs = 10 * MINUTE
    await orderOpen() // 30 minutes by CoW's clock, which this device reads as 20
    S().balance = 1000n * USDC_UNIT
    await pass(21 * MINUTE + 5_000) // validTo + 65 s on this device: CoW can fill the order for 9 more minutes
    const at = Date.now()
    cleanup()
    vi.clearAllTimers() // the tab is closed (this also puts the clock back to its start)
    vi.setSystemTime(at)
    reloadOpenCowOrders()
    mount(ui, 'USDC')
    await pass(3_100)
    expect(notice()).toContain(`Your CoW order is still open. It can fill until ${until}.`) // the time on this device's clock
    expect([label(), main().disabled]).toEqual(['CoW order still open', true])
    await pass(8 * MINUTE)
    expect([label(), main().disabled]).toEqual(['CoW order still open', true])
    S().order = 'expired'
    await pass(20_000)
    expect(notice()).toBeNull()
    expect(main().disabled).toBe(false)
  })

  /** A press under our own clock, and what follows it. */
  const press = async (el: HTMLElement) => { fireEvent.click(el); await pass(50) }
  /** An earlier order of 1 000 USDC is open; the person is on a new trade of 500 USDC, with a balance that covers both. */
  const secondTrade = async (script: RigScript, ...quote: Array<readonly [string, string]>) => {
    const card = await orderOpen()
    S().balance = 1500n * USDC_UNIT
    S().script = script
    setQuoteFor(8453, USDC, ETH, '500', ...quote)
    await typeAmount('')
    await typeAmount('500')
    await press(main())
    if (ui === 'v2') await press(inDialog(/Confirm/) as HTMLElement)
    return card
  }
  /** The balance now covers the open order and no more: the new trade's 500 USDC are held. */
  const balanceDrops = async (card: { redraw: () => void }) => {
    S().balance = 1000n * USDC_UNIT
    card.redraw()
    await pass(10)
  }
  const HALF = '200000000000000000'

  it.each([['the button', false], ['confirmCowOrder itself, the button bypassed', true]] as const)('[203b R4] the balance drops while the CoW review is open, then "Sign Order" (%s): nothing is signed, and the notice says why', async (_, bypass) => {
    const card = await secondTrade({ cowswap: { out: HALF } }, ['cowswap', HALF], ['1inch', '199000000000000000'])
    expect(inDialog(/Sign Order/)).not.toBeNull()
    await balanceDrops(card)
    if (bypass) act(() => { void S().swapHook?.confirmCowOrder() }) // not awaited: unheld, it follows the order to its end
    else await press(inDialog(/Sign Order/) as HTMLElement)
    await pass(50)
    expect(S().signed).toBe(1) // the open order's signature, and no second one
    expect(text()).not.toMatch(/Sign order in wallet/)
    expect(notice()).toContain('It sells 1 000.0000 USDC, so until then you can only swap another token.')
    if (!bypass) expect([dialog(), label(), main().disabled]).toEqual([null, 'CoW order still open', true])
  })

  it.each([['the button', false], ['confirmSwap itself, the button bypassed', true]] as const)('[203b R4] the balance drops while the route question is open, then "Continue" (%s): nothing is sent, and the notice says why', async (_, bypass) => {
    // KyberSwap cannot build, so the walk goes to 1inch, which pays 0.5% less: the question
    const card = await secondTrade({ '1inch': { out: HALF } }, ['kyberswap', '201000000000000000'], ['1inch', HALF])
    expect(inDialog('Continue')).not.toBeNull()
    await balanceDrops(card)
    if (bypass) act(() => { S().swapHook?.confirmSwap() })
    else await press(inDialog('Continue') as HTMLElement)
    await pass(50)
    expect(S().sent).toHaveLength(0)
    expect(notice()).toContain('It sells 1 000.0000 USDC, so until then you can only swap another token.')
    if (!bypass) expect([dialog(), label(), main().disabled]).toEqual([null, 'CoW order still open', true])
  })

  it('[203b R4] control: the balance still covers both, so "Sign Order" signs and "Continue" sends', async () => {
    await secondTrade({ cowswap: { out: HALF } }, ['cowswap', HALF], ['1inch', '199000000000000000'])
    await press(inDialog(/Sign Order/) as HTMLElement)
    expect(S().signed).toBe(2)
    cleanup()
    vi.useRealTimers()
    resetRig()
    resetOpenCowOrders()
    await secondTrade({ '1inch': { out: HALF } }, ['kyberswap', '201000000000000000'], ['1inch', HALF])
    await press(inDialog('Continue') as HTMLElement)
    expect(S().sent).toHaveLength(1)
  })

  it('[203b R5] the balance is not read yet: the token an open order sells is held, the notice says why, and it lets go when the balance arrives', async () => {
    const card = await orderOpen()
    S().balanceUnread = true
    await newTrade('500')
    expect(notice()).toBe(`Your CoW order is still open. It can fill until ${until}. It sells 1 000.0000 USDC. We are still reading your USDC balance: a new swap of USDC is held until we have it.`)
    expect([label(), main().disabled]).toEqual(['CoW order still open', true])
    const asked = S().builds.length
    fireEvent.click(main())
    await pass(10)
    expect(S().builds).toHaveLength(asked)
    S().balanceUnread = false
    S().balance = 1500n * USDC_UNIT // it arrives, and covers the order and the new trade
    card.redraw()
    await pass(10)
    expect(notice()).toBe(`Your CoW order is still open. It can fill until ${until}. It sells 1 000.0000 USDC. A new swap sells USDC on top of that.`)
    expect(main().disabled).toBe(false)
  })

  it('[203b R5] no open order: a balance that is not read yet holds nothing', async () => {
    S().balanceUnread = true
    S().script = { '1inch': { out: COW } }
    setQuoteSellingUsdc(['1inch', COW])
    mount(ui, 'USDC')
    await click(main())
    expect(notice()).toBeNull()
    if (ui === 'v2') await click(inDialog(/Confirm/) as HTMLElement)
    expect(S().builds).toHaveLength(1) // the press went through to the build
  })

  it('[203b R6] one of two open orders of the same token ends: the toast says what the other still holds, and "You can swap again." only after the last', async () => {
    await orderOpen() // 1 000 USDC, open
    const OTHER = `0x${'ef'.repeat(56)}`
    const [first] = JSON.parse(window.localStorage.getItem(STORE) ?? '[]') as Array<Record<string, unknown>>
    window.localStorage.setItem(STORE, JSON.stringify([first, { ...first, uid: OTHER, sellAmount: String(500n * USDC_UNIT), known: true }])) // a second one, of 500 USDC
    cleanup()
    reloadOpenCowOrders() // a reload: the card shows neither order as its own, and follows both
    mount(ui, 'USDC')
    await pass(10)
    expect(notice()).toContain('Your 2 CoW orders are still open.')
    const said = () => S().toasts.filter((t) => /^CoW order (ended|filled|not received)$/.test(t.title ?? '')).map((t) => t.description?.replace(/\s/g, ' '))
    S().orderOf = { [OTHER]: 'expired' }
    await pass(20_000)
    expect(said()).toEqual(['Your order to sell 500.0000 USDC did not fill. Your other CoW order is still open and sells 1 000.0000 USDC: that amount stays held until it ends.'])
    expect(notice()).toContain('Your CoW order is still open.')
    S().order = 'expired'
    await pass(20_000)
    expect(said().at(-1)).toBe('Your order to sell 1 000.0000 USDC did not fill. You can swap again.')
    expect(notice()).toBeNull()
  })

  it.each([['approval ready', true], ['approval still needed', false]] as const)('[203b R7] held, %s: the handler behind the button stops too, with the button\'s own disabling out of the way', async (_, approved) => {
    await orderOpen()
    S().balance = 1000n * USDC_UNIT
    S().approved = approved
    await newTrade('1000')
    expect([label(), main().disabled]).toEqual(['CoW order still open', true])
    const asked = S().builds.length
    await act(async () => {
      if (ui === 'v1') {
        S().v1Button?.onSwap()
        await S().v1Button?.onApprove()
      } else {
        await S().lifecycle?.confirm()
      }
    })
    await pass(50)
    expect([S().builds.length - asked, S().approvals, S().sent.length, S().signed]).toEqual([0, 0, 0, 1])
  })

  it('[203b R7] control: not held, the same handler asks for the build', async () => {
    await orderOpen()
    S().balance = 2000n * USDC_UNIT
    await newTrade('1000')
    const asked = S().builds.length
    await act(async () => {
      if (ui === 'v1') S().v1Button?.onSwap()
      else await S().lifecycle?.confirm()
    })
    await pass(50)
    expect(S().builds.length - asked).toBe(1)
  })

  if (ui === 'v2') {
    it('[203b R7] the wallet goes to another network with the review open, beside an open order: Confirm says what the card\'s button says and cannot be pressed', async () => {
      const card = await orderOpen()
      S().balance = 1500n * USDC_UNIT
      await newTrade('500')
      await press(main())
      expect(inDialog(/Confirm/)).not.toBeNull()
      S().walletChainId = 137 // not one of ours: the card asks to switch, and reads no balance there
      S().balanceUnread = true
      card.redraw()
      await pass(10)
      const buttons = Array.from(dialog()?.querySelectorAll('button') ?? []).map((b) => [b.textContent?.trim(), b.disabled])
      expect(buttons).toContainEqual([label2(), true]) // the sheet's main button, with the card's words
      expect(buttons.filter(([, disabled]) => !disabled).map(([words]) => words).filter((words) => /Confirm|Sign|Swap|Approve/i.test(String(words)))).toEqual([])
      expect(notice()).toContain('We are still reading your USDC balance')
    })
  }

  it('[203b R6] the wallet on the card changes, and the first wallet\'s order ends: the toast does not say "You can swap again." while the wallet now on the card has an open order of that token', async () => {
    const card = await orderOpen() // the first wallet's: 1 000 USDC
    await pass(5_000) // CoW has answered for it: it is followed whatever the card shows
    const OTHER = `0x${'ef'.repeat(56)}`
    const second = `0x${'22'.repeat(20)}`
    const [first] = JSON.parse(window.localStorage.getItem(STORE) ?? '[]') as Array<Record<string, unknown>>
    S().orderOf = { [OTHER]: 'open' }
    window.localStorage.setItem(STORE, JSON.stringify([first, { ...first, uid: OTHER, account: second, sellAmount: String(500n * USDC_UNIT), known: true }]))
    window.dispatchEvent(new StorageEvent('storage', { key: STORE }))
    S().account = { ...S().account, address: second }
    card.redraw()
    await pass(10)
    expect(notice()).toContain('It sells 500.0000 USDC')
    S().orderOf = { [OTHER]: 'open', [COW_UID]: 'expired' }
    await pass(20_000)
    const said = S().toasts.filter((t) => t.title === 'CoW order ended').map((t) => t.description?.replace(/\s/g, ' '))
    expect(said).toEqual(['Your order to sell 1 000.0000 USDC did not fill. Your other CoW order is still open and sells 500.0000 USDC: that amount stays held until it ends.'])
  })

  it('[203b R3] an order selling cbBTC on Base, the card on Mainnet with the same wallet: not held, no notice (the token has one address on both)', async () => {
    const cbBtc = (chainId: number) => getChainTokenList(chainId).find((t) => t.symbol === 'cbBTC') as Token
    expect(cbBtc(1).address.toLowerCase()).toBe(cbBtc(8453).address.toLowerCase()) // the premise
    const ONE = 10n ** 8n
    vi.useFakeTimers({ now: Date.now() })
    window.localStorage.setItem(STORE, JSON.stringify([{ uid: COW_UID, chainId: 8453, account: S().account.address, sellToken: cbBtc(8453).address, symbol: 'cbBTC', decimals: 8, sellAmount: ONE.toString(), validTo: Math.floor(Date.now() / 1000) + 1800, known: true }]))
    reloadOpenCowOrders()
    S().balance = ONE // the wallet owns 1 cbBTC, and wants to swap 1
    const cardOn = async (chainId: number) => {
      S().account = { ...S().account, chain: { id: chainId } }
      setQuoteFor(chainId, cbBtc(chainId), getChainTokenList(chainId).find((t) => t.symbol === 'USDC') as Token, '1', ['1inch', '60000000000'])
      mount(ui)
      await sellToken(ui, cbBtc(chainId))
      await pass(10)
    }
    await cardOn(1)
    expect(notice()).toBeNull()
    expect([label(), main().disabled]).toEqual([ui === 'v2' ? 'Review swap' : 'Swap', false])
    cleanup()
    await cardOn(8453) // control: on the order's own chain the same wallet is held
    expect(notice()).toContain('so until then you can only swap another token.')
    expect([label(), main().disabled]).toEqual(['CoW order still open', true])
  })

  it('another wallet, and another sold token, are not told of it nor held back', async () => {
    await orderOpen()
    S().balance = 1000n * USDC_UNIT
    S().account = { ...S().account, address: '0x2222222222222222222222222222222222222222' }
    await newTrade('1000')
    expect(notice()).toBeNull()
    expect(main().disabled).toBe(false)
    S().account = { ...S().account, address: '0x1111111111111111111111111111111111111111' }
    await newTrade('1000')
    expect(notice()).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: ui === 'v2' ? 'Swap sell and receive tokens' : '⇅' }))
    await pass(10)
    expect(notice()).toBeNull()
  })

  it('the order ends while the person is on another trade: that trade\'s screen is not touched', async () => {
    await orderOpen()
    await newTrade('500')
    const before = label()
    S().order = 'fulfilled'
    await pass(20_000)
    expect(notice()).toBeNull()
    expect(label()).toBe(before)
    expect(text()).not.toMatch(/Swap complete/)
    expect(dialog()).toBeNull()
  })

  it('the submit gets no answer but the order arrived: it is followed as any other', async () => {
    S().submit = new Response('{}', { status: 504 })
    await orderOpen()
    await pass(3 * MINUTE)
    expect(notice()).toContain('still open')
    expect(label()).toBe('Waiting for solver...')
    S().order = 'fulfilled'
    await pass(20_000)
    expect(label()).toBe('Swap complete')
  })

  it('the submit gets no answer and CoW never heard of the order: the swap failed, nothing is held back', async () => {
    S().submit = new Response('{}', { status: 504 })
    S().order = 'missing'
    await orderOpen()
    await pass(50_000)
    expect(label()).toBe('Waiting for solver...')
    await pass(20_000)
    expect(label()).toBe('Error: retry')
    expect(openCowOrders()).toEqual([])
  })

  it('CoW refuses the order: the swap failed at once, nothing is held back', async () => {
    S().submit = new Response('{"description":"quote not found"}', { status: 400 })
    await orderOpen()
    expect(text()).toContain('CoW order submit 400: quote not found')
    expect(openCowOrders()).toEqual([])
  })
})
