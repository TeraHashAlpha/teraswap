// @vitest-environment jsdom
/**
 * [goal 181, owner 2026-12-16] The redesigned review sheet: header with the chain and a close control, the two amounts as the hero
 * with the card's own fiat strings, Minimum output and Recipient visible, and the quote panel's Approval and "vs" lines inside
 * Details. A change of how the sheet LOOKS: every string is one the card or the quote panel already built.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA,
  VELORA_V62_MAINNET_TO,
  VELORA_V62_MAINNET_USER,
} from '@/lib/__fixtures__/velora-augustus-v62-exact-in-mainnet'
import { buildQuoteView } from '../swap/quote-model'
import { ETH, USDC, fixtureMeta } from '../swap/test-fixtures'
import { ReviewSheet, type ReviewPending } from './ReviewSheet'
import { buildReviewModel, withFrozenSwap } from './review-model'

afterEach(cleanup)

const meta = fixtureMeta()
const viewOf = (m = meta) =>
  buildQuoteView({ meta: m, tokenIn: ETH, tokenOut: USDC, amountIn: '1', slippage: 0.3, chainId: 1, tokenInUsdPrice: 2490, tokenOutUsdPrice: 1, gasEstimate: () => ({ eth: 0.000012, usd: 0.03 }) })
const SHOWN = { chainName: 'Base', fiatIn: '≈ $2 490.00', fiatOut: '≈ $2 487.68', approval: 'No approval needed' }
const model = (over: Partial<Parameters<typeof buildReviewModel>[0]> = {}) =>
  buildReviewModel({ view: viewOf(), meta, tokenIn: ETH, tokenOut: USDC, amountIn: '1', slippage: 0.3, tier: null, ...SHOWN, ...over })
const pending: ReviewPending = {
  calldata: VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA,
  routerAddress: VELORA_V62_MAINNET_TO,
  source: 'velora',
  userAddress: VELORA_V62_MAINNET_USER,
  routeViaFeeCollector: true,
  minimumOutput: 2_480_221_200n,
  decimalsOut: 6,
  tokenOutAddress: USDC.address,
}
const sheet = (extra: Partial<Parameters<typeof ReviewSheet>[0]> = {}) => render(<ReviewSheet model={model()} pending={pending} onConfirm={() => {}} onCancel={() => {}} {...extra} />)
const openDetails = () => fireEvent.click(screen.getByRole('button', { name: 'Details' }))
const inDetails = (el: Element) => el.closest('[data-testid="review-details"]') !== null
const after = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
const norm = (s: string | null | undefined) => (s ?? '').replace(/[\u00a0\u2009\u202f]/g, ' ')
/** A node's text nodes joined by one space: what the row reads. */
const reads = (el: Element) => {
  const out: string[] = []
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode(); n; n = w.nextNode()) if (norm(n.textContent).trim()) out.push(norm(n.textContent).trim())
  return out.join(' ')
}
const legs = () => Array.from(document.querySelectorAll<HTMLElement>('.ts-review-leg'))

describe('header', () => {
  it('the eyebrow names the swap\'s chain from the model, above the unchanged title and subtitle', () => {
    sheet()
    const eyebrow = screen.getByText('Swap · Base')
    const dlg = screen.getByRole('dialog', { name: 'Review Transaction' })
    expect(after(eyebrow, within(dlg).getByRole('heading', { name: 'Review Transaction' }))).toBe(true)
    expect(screen.getByText('Verify the details before signing')).toBeTruthy()
  })

  it('no chain name: the eyebrow is "Swap" and no leg names a chain', () => {
    sheet({ model: model({ chainName: null }) })
    expect(screen.getByText('Swap')).toBeTruthy()
    expect(document.querySelector('[data-leg-chain]')).toBeNull()
  })

  it('the close control does what Cancel does, and Cancel still holds the initial focus', () => {
    const onCancel = vi.fn()
    sheet({ onCancel })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('while confirming, the close control is inert, like Escape and Cancel', () => {
    const onCancel = vi.fn()
    sheet({ onCancel, confirmBusy: true })
    const close = screen.getByRole('button', { name: 'Close' })
    expect(close.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(close)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
  })
})

describe('the two amounts', () => {
  it('each side: label, amount, symbol, chain and the card\'s fiat string; the row\'s own text is what it was', () => {
    sheet()
    const [send, receive] = legs()
    expect(reads(screen.getByTestId('review-send'))).toBe('Send 1.0000 ETH')
    expect(reads(screen.getByTestId('review-receive'))).toBe('Receive (est.) 2 487.6842 USDC')
    for (const leg of [send, receive]) expect(leg.querySelector('[data-leg-chain]')!.textContent).toBe('Base')
    expect(send.querySelector('[data-leg-fiat]')!.textContent).toBe(SHOWN.fiatIn)
    expect(receive.querySelector('[data-leg-fiat]')!.textContent).toBe(SHOWN.fiatOut)
    expect(send.querySelector('img')!.getAttribute('src')).toBe(ETH.logoURI)
    expect(receive.querySelector('img')!.getAttribute('src')).toBe(USDC.logoURI)
  })

  it('no fiat line where the card shows none', () => {
    sheet({ model: model({ fiatIn: null, fiatOut: null }) })
    expect(document.querySelector('[data-leg-fiat]')).toBeNull()
    expect(norm(screen.getByRole('dialog').textContent)).not.toContain('≈')
  })

  it('a token without a logo gets a lettered circle that adds no text to the row', () => {
    sheet({ model: { ...model(), logoIn: '' } })
    expect(reads(screen.getByTestId('review-send'))).toBe('Send 1.0000 ETH')
    expect(screen.getByTestId('review-send').querySelector('[data-letter]')!.getAttribute('data-letter')).toBe('E')
  })
})

describe('order, and what stays visible', () => {
  it('Send, Receive, Source, Route, Minimum output, Recipient, Details, Confirm, Cancel', () => {
    sheet()
    const ids = ['review-send', 'review-receive', 'review-source', 'review-route', 'review-min', 'review-recipient']
    const order: Element[] = [...ids.map((id) => screen.getByTestId(id)), screen.getByRole('button', { name: 'Details' }), screen.getByTestId('review-confirm'), screen.getByTestId('review-cancel')]
    for (let i = 1; i < order.length; i++) expect(after(order[i - 1], order[i]), `item ${i}`).toBe(true)
    for (const id of ['review-min', 'review-recipient']) expect(inDetails(screen.getByTestId(id))).toBe(false)
  })

  it('Cancel has no outline, border or underline of its own; only the focus ring', () => {
    sheet()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    const own = Array.from(cancel.classList).filter((c) => !c.startsWith('focus-visible:'))
    expect(own.filter((c) => /outline|border|ring/.test(c))).toEqual([])
    expect(cancel.classList.contains('ts-review-cancel')).toBe(true) // modals.css: muted, no underline
    expect(cancel.className).toContain('focus-visible:outline-v2-teal')
  })
})

describe('Details: Approval and the "vs" line', () => {
  it('closed: neither is on the sheet', () => {
    sheet()
    expect(screen.queryByTestId('review-approval')).toBeNull()
    expect(screen.queryByTestId('review-delta')).toBeNull()
  })

  it('open: Approval in green between the fee and Validation; the "vs" line last, under the raw calldata', () => {
    sheet()
    openDetails()
    const approval = screen.getByTestId('review-approval')
    expect(reads(approval)).toBe('Approval No approval needed')
    expect(approval.innerHTML).toContain('text-v2-green')
    expect(inDetails(approval)).toBe(true)
    expect(after(screen.getByTestId('review-fee'), approval)).toBe(true)
    expect(after(approval, screen.getByTestId('review-validation'))).toBe(true)
    const delta = screen.getByTestId('review-delta')
    expect(viewOf().delta).toMatch(/ vs /)
    expect(delta.textContent).toBe(viewOf().delta)
    expect(inDetails(delta)).toBe(true)
    expect(after(screen.getByRole('button', { name: /Raw calldata/ }), delta)).toBe(true)
  })

  it('absent when the quote panel shows none', () => {
    const one = fixtureMeta()
    one.all = [one.best]
    sheet({ model: model({ meta: one, view: viewOf(one), approval: null }) })
    openDetails()
    expect(screen.queryByTestId('review-approval')).toBeNull()
    expect(screen.queryByTestId('review-delta')).toBeNull()
  })
})

describe('once the swap is frozen', () => {
  const frozen = { rawAmountBn: 10n ** 18n, swapToAmount: '2487000000', tokenIn: ETH, tokenOut: USDC }

  it('the same source keeps the card\'s fiat strings and the "vs" line', () => {
    const m = withFrozenSwap(model(), { ...frozen, source: 'velora' }, 'Velora')
    expect([m.fiatIn, m.fiatOut, m.delta]).toEqual([SHOWN.fiatIn, SHOWN.fiatOut, viewOf().delta])
  })

  it('another source (a fallback) shows no receive fiat line and no "vs" line: both described the quoted route', () => {
    const m = withFrozenSwap(model(), { ...frozen, source: 'kyberswap' }, 'KyberSwap')
    expect([m.fiatIn, m.fiatOut, m.delta]).toEqual([SHOWN.fiatIn, null, null])
  })
})
