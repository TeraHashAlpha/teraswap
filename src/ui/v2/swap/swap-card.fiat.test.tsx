// @vitest-environment jsdom
/**
 * [feat/ui-v2-fiat-value C2] The approximate fiat lines under Sell and Receive, and the gas / fee lines in the visitor's currency. The card's
 * hooks are mocked at the module edge exactly as in swap-card.test.tsx; the price and EUR routes are a fetch stub. DISPLAY ONLY: the review
 * sheet is built from the dollar view, so a euro figure never reaches it.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ETH, USDC, NO_ORACLE, fixtureMeta, taggedFixture } from './test-fixtures'
import { NATIVE_ETH } from '@/lib/constants'

const h = vi.hoisted(() => ({
  account: { address: undefined as string | undefined, isConnected: false, chain: undefined as { id: number } | undefined },
  balance: undefined as { value: bigint; decimals: number } | undefined,
  chainId: 1,
  quote: { meta: null as unknown, loading: false, error: null as string | null, countdown: 12, refresh: vi.fn() },
  oracle: { chainlinkPrice: 2490 as number | null, executionPrice: null, deviation: 0, level: 'none', message: null, oracleUnavailable: false } as Record<string, unknown>,
  approval: { plan: { method: 'exact', needsOnChainApprove: false, label: 'No approval needed', extraGas: 0 } as unknown, status: 'ready', error: null, approve: async () => {}, isReady: true } as Record<string, unknown>,
  tier: { data: null as unknown, loading: false },
  switchChain: vi.fn(),
  openConnectModal: vi.fn(),
}))

vi.mock('wagmi', () => ({
  useAccount: () => h.account,
  useBalance: () => ({ data: h.balance }),
  useSwitchChain: () => ({ switchChain: h.switchChain }),
}))
vi.mock('@rainbow-me/rainbowkit', () => ({ useConnectModal: () => ({ openConnectModal: h.openConnectModal }) }))
vi.mock('@/hooks/useQuote', () => ({ useQuote: () => h.quote }))
vi.mock('@/hooks/useChainId', () => ({ useQuoteChainId: () => h.chainId, useActiveChainId: () => h.chainId }))
vi.mock('@/hooks/useChainlinkPrice', () => ({ useChainlinkPrice: () => h.oracle }))
vi.mock('@/hooks/useEthGasCost', () => ({ useEthGasCost: () => ({ ethPrice: 2490, gasPriceGwei: 0.1, estimate: () => ({ eth: 0.000012, usd: 0.03 }) }) }))
vi.mock('@/hooks/useApproval', () => ({ useApproval: () => h.approval }))
vi.mock('@/hooks/useSwapPriceTier', () => ({ useSwapPriceTier: () => h.tier }))
vi.mock('@/lib/sounds', () => ({ playQuoteReceived: vi.fn(), playTouchMP3: vi.fn(), stopWaitingSound: vi.fn() }))
vi.mock('@/hooks/useTokenBalances', () => ({ useTokenBalances: () => ({ balances: new Map() }) }))
vi.mock('./lifecycle/use-swap-lifecycle', async () => {
  const m = await import('./lifecycle/test-stubs')
  return { useSwapLifecycle: () => m.idleLifecycle() }
})
vi.mock('@/hooks/useDepegCheck', async () => {
  const m = await import('./lifecycle/test-stubs')
  return { useDepegCheck: () => m.OK_DEPEG }
})
vi.mock('../shell/toasts', async () => {
  const m = await import('./lifecycle/test-stubs')
  return { useV2Toast: () => m.TOAST_STUB }
})

import { SwapCard } from './SwapCard'
import { _resetApproxPrices } from '../fiat/approx-prices'
import { _resetEurRate } from '../fiat/eur-rate'
import { _resetFiatPreference, setFiatCurrency } from '../fiat/fiat-preference'

const type = (value: string) => fireEvent.change(screen.getByLabelText('Sell amount'), { target: { value } })
const CONNECTED = { address: '0xd44d00000000000000000000000000000000962d', isConnected: true, chain: { id: 1 } }
const norm = (s: string | null | undefined) => (s ?? '').replace(/[   ]/g, ' ')
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
const eurButton = () => screen.getByRole('button', { name: '€ EUR' }) as HTMLButtonElement
const fiat = (side: 'sell' | 'receive') => norm(document.querySelector(`[data-fiat="${side}"]`)?.textContent)

let calls: string[]
function stubRoutes(prices: Record<string, number>, eur: { rate: number; updatedAt: number; maxStaleness: number } | null) {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url)
      if (url.startsWith('/api/portfolio/prices')) {
        const asked = decodeURIComponent(new URL(url, 'http://x').searchParams.get('tokens') ?? '').split(',')
        return { ok: true, json: async () => ({ prices: Object.fromEntries(asked.filter((a) => prices[a]).map((a) => [a, prices[a]])) }) }
      }
      if (url.startsWith('/api/fiat/eur-usd')) return eur ? { ok: true, json: async () => eur } : { ok: false, status: 503, json: async () => ({}) }
      return { ok: true, json: async () => ({}) }
    }),
  )
}
const PRICES = { [NATIVE_ETH.toLowerCase()]: 2490, [USDC.address.toLowerCase()]: 1 }
const FRESH = () => ({ rate: 1.1, updatedAt: Math.floor(Date.now() / 1000) - 300, maxStaleness: 90000 })

beforeEach(() => {
  h.account = CONNECTED
  h.balance = undefined
  h.chainId = 1
  h.quote = { meta: taggedFixture(fixtureMeta(), '1'), loading: false, error: null, countdown: 12, refresh: vi.fn() }
  h.oracle = { ...NO_ORACLE, chainlinkPrice: 2490 }
  h.tier = { data: null, loading: false }
  try {
    localStorage.clear()
    sessionStorage.clear()
  } catch {
    /* ignore */
  }
  _resetFiatPreference()
  _resetEurRate()
  _resetApproxPrices()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Sell and Receive fiat lines', () => {
  it('both lines show the approximate value of the amount; Receive uses the QUOTED amount', async () => {
    stubRoutes(PRICES, null)
    render(<SwapCard />)
    type('1')
    await flush()
    expect(fiat('sell')).toBe('≈ $2 490.00') // 1 ETH × 2490
    expect(fiat('receive')).toBe('≈ $2 487.68') // 2 487.6842 USDC (the quote's best) × 1
    expect(document.querySelector('[data-fiat="sell"]')?.className).toContain('text-v2-muted')
    expect(ETH.symbol).toBe('ETH')
  })

  it('one request serves Sell, Receive and the fee line: the Portfolio route only, never /api/rpc; on dollars the EUR route is only the one probe of the switch', async () => {
    stubRoutes(PRICES, FRESH())
    render(<SwapCard />)
    type('1')
    await flush()
    const prices = calls.filter((c) => c.startsWith('/api/portfolio/prices'))
    expect(prices).toHaveLength(1)
    expect(prices[0]).toContain('chainId=1')
    expect(calls.filter((c) => c.startsWith('/api/fiat/eur-usd'))).toEqual(['/api/fiat/eur-usd?chainId=1']) // the on-card switch probes the rate once
    expect(calls.some((c) => c.includes('/api/rpc'))).toBe(false)
  })

  it('NO PRICE: nothing on that line, no element, no $0, no dash', async () => {
    stubRoutes({}, null)
    render(<SwapCard />)
    type('1')
    await flush()
    expect(document.querySelector('[data-fiat]')).toBeNull()
    expect(norm(document.querySelector('[data-swap-card]')?.textContent)).not.toContain('≈')
  })

  it('only the priced side shows its line', async () => {
    stubRoutes({ [NATIVE_ETH.toLowerCase()]: 2490 }, null)
    render(<SwapCard />)
    type('1')
    await flush()
    expect(fiat('sell')).toBe('≈ $2 490.00')
    expect(document.querySelector('[data-fiat="receive"]')).toBeNull()
  })

  it('no amount: no line', async () => {
    stubRoutes(PRICES, null)
    render(<SwapCard />)
    await flush()
    expect(document.querySelector('[data-fiat]')).toBeNull()
  })

  it('EUROS: every line follows the switch (amounts, gas and fee) and the rate is the Chainlink one', async () => {
    stubRoutes(PRICES, FRESH())
    setFiatCurrency('EUR')
    render(<SwapCard />)
    type('1')
    await flush()
    expect(fiat('sell')).toBe('≈ €2 263.64') // 2490 / 1.1
    expect(fiat('receive')).toBe('≈ €2 261.53') // 2 487.6842 / 1.1
    const panel = norm(document.querySelector('[data-quote-panel]')?.textContent)
    expect(panel).toContain('~0.000012 ETH (€0.03)') // native amount first, fiat second, in euros
    expect(panel).toContain('0.001 ETH (€2.26)') // the fee: 2.49 / 1.1
    expect(panel).not.toContain('$0.03')
    expect(calls.filter((c) => c.startsWith('/api/fiat/eur-usd'))).toEqual(['/api/fiat/eur-usd?chainId=1'])
  })

  it('euros chosen but the rate is unavailable: dollars everywhere, never a stale or invented euro figure', async () => {
    stubRoutes(PRICES, null)
    setFiatCurrency('EUR')
    render(<SwapCard />)
    type('1')
    await flush()
    expect(fiat('sell')).toBe('≈ $2 490.00')
    const panel = norm(document.querySelector('[data-quote-panel]')?.textContent)
    expect(panel).toContain('~0.000012 ETH ($0.03)')
    expect(fiat('receive')).not.toContain('€')
    expect(document.querySelector('[data-fiat="sell"]')?.textContent).not.toContain('€')
    expect(eurButton().disabled).toBe(true) // the switch says so up front
    expect(eurButton().title).toBe('EUR rate unavailable')
  })
})

describe('the on-card $ / € switch: reachable WITHOUT a wallet', () => {
  it('a wallet-less visitor sees the labelled switch and the four lines follow when they pick euros', async () => {
    h.account = { address: undefined, isConnected: false, chain: undefined }
    stubRoutes(PRICES, FRESH())
    render(<SwapCard />)
    const group = screen.getByRole('group', { name: 'Currency' })
    expect(group.getAttribute('data-currency-switch')).toBe('card')
    expect(screen.getByRole('button', { name: '$ USD' }).getAttribute('aria-pressed')).toBe('true') // dollars by default
    type('1')
    await flush()
    expect(fiat('sell')).toMatch(/^≈ \$/)
    expect(norm(document.querySelector('[data-quote-panel]')?.textContent)).toContain('~0.000012 ETH ($0.03)')

    fireEvent.click(eurButton())
    await flush()
    expect(fiat('sell')).toBe('≈ €2 263.64') // 1) Sell
    expect(fiat('receive')).toBe('≈ €2 261.53') // 2) Receive
    const panel = norm(document.querySelector('[data-quote-panel]')?.textContent)
    expect(panel).toContain('~0.000012 ETH (€0.03)') // 3) Est. gas
    expect(panel).toContain('0.001 ETH (€2.26)') // 4) Platform fee
    expect(localStorage.getItem('teraswap:v2:fiat-currency')).toBe('EUR') // the account menu's key
    expect(screen.getByRole('button', { name: '€ EUR' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: '$ USD' }))
    await flush()
    expect(fiat('sell')).toBe('≈ $2 490.00')
  })

  it('no box language and a labelled group: text buttons, no border or fill of their own', async () => {
    stubRoutes(PRICES, FRESH())
    render(<SwapCard />)
    await flush()
    const group = screen.getByRole('group', { name: 'Currency' })
    for (const b of Array.from(group.querySelectorAll('button'))) expect(b.className).not.toMatch(/\bborder\b|bg-v2-(?!transparent)/)
  })
})

const openReview = () => {
  fireEvent.click(document.querySelector('[data-cta]') as HTMLButtonElement)
  return screen.getByRole('dialog', { name: 'Review Transaction' })
}
const legFiats = () => Array.from(document.querySelectorAll('[role="dialog"] [data-leg-fiat]')).map((el) => norm(el.textContent))
/** The sheet's text with the two amount lines' fiat strings taken out. */
const restOfSheet = (dlg: HTMLElement) => {
  const copy = dlg.cloneNode(true) as HTMLElement
  copy.querySelectorAll('[data-leg-fiat]').forEach((el) => el.remove())
  return norm(copy.textContent)
}

describe('[goal 181] the review sheet repeats the card\'s own strings', () => {
  it('dollars: the two fiat lines are the card\'s, the eyebrow names the chain, Approval is the panel\'s row', async () => {
    stubRoutes(PRICES, null)
    render(<SwapCard />)
    type('1')
    await flush()
    const card = [fiat('sell'), fiat('receive')]
    openReview()
    expect(legFiats()).toEqual(card)
    expect(screen.getByText('Swap · Ethereum')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(norm(screen.getByTestId('review-approval').textContent)).toContain('No approval needed')
  })

  it('NO PRICE: no fiat line on the sheet either', async () => {
    stubRoutes({}, null)
    render(<SwapCard />)
    type('1')
    await flush()
    const dlg = openReview()
    expect(legFiats()).toEqual([])
    expect(norm(dlg.textContent)).not.toContain('≈')
  })

  // [goal 181] CHANGED EXPECTATION: THE SHEET NOW CARRIES THE CARD'S OWN FIAT STRING UNDER EACH AMOUNT, EUROS INCLUDED (owner's spec:
  // "the same string"). WAS: NO "€" AND NO "≈" ANYWHERE ON THE SHEET. NOW: NONE ANYWHERE BUT THOSE TWO LINES.
  it('euros chosen: the two amount lines read as the card does; gas, fee and all else stay in dollars', async () => {
    stubRoutes(PRICES, FRESH())
    setFiatCurrency('EUR')
    render(<SwapCard />)
    type('1')
    await flush()
    expect(norm(document.querySelector('[data-quote-panel]')?.textContent)).toContain('~0.000012 ETH (€0.03)')
    const card = [fiat('sell'), fiat('receive')]
    const dlg = openReview()
    fireEvent.click(screen.getByRole('button', { name: 'Details' })) // [goal 175] OPENED FIRST: GAS AND FEE ARE BEHIND "DETAILS"
    expect(legFiats()).toEqual(card)
    expect(card.every((s) => s.includes('€'))).toBe(true)
    const sheet = restOfSheet(dlg)
    expect(sheet).toContain('~0.000012 ETH ($0.03)')
    expect(sheet).toContain('0.001 ETH ($2.49)')
    expect(sheet).not.toContain('€')
    expect(sheet).not.toContain('≈')
  })
})
