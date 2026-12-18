// @vitest-environment jsdom
/**
 * [goal 175, owner 2026-12-16] The review sheet's "Details" toggle: seven secondary rows behind it, closed on every open, and nothing
 * that warns, refuses or asks for consent ever behind it. The calldata is the repo's captured Velora swap (and variants of it built
 * with R1's own ABI), so each state is the one the decoder really produces.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeAbiParameters, encodeAbiParameters, zeroAddress, type AbiParameter, type Hex } from 'viem'
import { AUGUSTUS_GENERIC_ARG_TYPES } from '@/lib/calldata-recipient'
import {
  VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA,
  VELORA_V62_MAINNET_TO,
  VELORA_V62_MAINNET_USER,
} from '@/lib/__fixtures__/velora-augustus-v62-exact-in-mainnet'
import type { SwapPriceTierResponse } from '@/lib/swap-price-tier'
import { buildQuoteView } from '../swap/quote-model'
import { ETH, USDC, fixtureMeta } from '../swap/test-fixtures'
import { ReviewSheet, type ReviewPending } from './ReviewSheet'
import { buildReviewModel } from './review-model'

afterEach(cleanup)

const meta = fixtureMeta()
const view = buildQuoteView({ meta, tokenIn: ETH, tokenOut: USDC, amountIn: '1', slippage: 0.3, chainId: 1, tokenInUsdPrice: 2490, tokenOutUsdPrice: 1, gasEstimate: () => ({ eth: 0.000012, usd: 0.03 }) })
const model = (tier: SwapPriceTierResponse | null = null) => buildReviewModel({ view, meta, tokenIn: ETH, tokenOut: USDC, amountIn: '1', slippage: 0.3, tier })
const UNPRICED = { tier: 'unpriced' } as unknown as SwapPriceTierResponse
const SINGLE = {
  tier: 'single-source',
  legs: { in: { tier: 'single-source', sources: ['defillama'] }, out: { tier: 'priced', sources: ['chainlink', 'coingecko'] } },
} as unknown as SwapPriceTierResponse

const pending = (over: Partial<ReviewPending> = {}): ReviewPending => ({
  calldata: VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA,
  routerAddress: VELORA_V62_MAINNET_TO,
  source: 'velora',
  userAddress: VELORA_V62_MAINNET_USER,
  routeViaFeeCollector: true,
  minimumOutput: 2_480_221_200n,
  decimalsOut: 6,
  tokenOutAddress: USDC.address,
  ...over,
})

/** A known method the decoder refuses to validate (no "could not decode" banner): the same capture with only the beneficiary zeroed. */
function zeroBeneficiary(): string {
  const types = AUGUSTUS_GENERIC_ARG_TYPES as readonly AbiParameter[]
  const args = [...decodeAbiParameters(types, `0x${VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA.slice(10)}` as Hex)]
  args[1] = { ...(args[1] as object), beneficiary: zeroAddress }
  return VELORA_GENERIC_MAINNET_FEE_ROUTED_CALLDATA.slice(0, 10) + encodeAbiParameters(types, args).slice(2)
}

/** A Uniswap V2 swap whose deadline has passed — the one decoder path here that carries a deadline. */
const expiredDeadline = () =>
  '0x38ed1739' +
  encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'uint256' }, { type: 'address[]' }, { type: 'address' }, { type: 'uint256' }],
    [10n ** 16n, 1n, [USDC.address as Hex, USDC.address as Hex], VELORA_V62_MAINNET_USER, 1n],
  ).slice(2)

const MOVED = ['review-rate', 'review-slippage', 'review-gas', 'review-fee', 'review-validation', 'review-selector']
const toggle = () => screen.getByRole('button', { name: 'Details' })
const rawToggle = () => screen.queryByRole('button', { name: /Raw calldata/ })
const inDetails = (el: HTMLElement) => el.closest('[data-testid="review-details"]') !== null
/** `b` comes after `a` in the document. */
const after = (a: HTMLElement, b: HTMLElement) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
/** `null` = before the calldata is frozen. */
const sheet = (p: ReviewPending | null = pending(), extra: Partial<Parameters<typeof ReviewSheet>[0]> = {}) =>
  render(<ReviewSheet model={model()} pending={p ?? undefined} onConfirm={() => {}} onCancel={() => {}} {...extra} />)

describe('Details: closed by default, open on request', () => {
  it('closed: the seven rows are not there; the six, the step line, Confirm and Cancel are, in that order', () => {
    sheet(pending(), { step: <p data-testid="step-line">1. Approve → 2. Swap</p> })
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    for (const id of MOVED) expect(screen.queryByTestId(id), id).toBeNull()
    expect(rawToggle()).toBeNull()
    expect(screen.queryByTestId('review-details')).toBeNull()
    // [goal 181] CHANGED EXPECTATION: THE OWNER'S ORDER IS SEND, RECEIVE, SOURCE, ROUTE, MINIMUM OUTPUT. WAS: SOURCE, SEND, RECEIVE,
    // MINIMUM OUTPUT, ROUTE.
    const order = ['review-send', 'review-receive', 'review-source', 'review-route', 'review-min', 'review-recipient', 'step-line', 'review-confirm', 'review-cancel'].map((id) => screen.getByTestId(id))
    for (let i = 1; i < order.length; i++) expect(after(order[i - 1], order[i]), `${order[i - 1].dataset.testid} before ${order[i].dataset.testid}`).toBe(true)
    expect(screen.getByTestId('review-route').textContent).toContain('Via TeraSwap FeeCollector (0.1% fee)')
  })

  it('open: the seven are all there, inside Details, raw calldata keeping its own closed toggle; a second press closes', () => {
    sheet()
    fireEvent.click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    const rows = MOVED.map((id) => screen.getByTestId(id))
    for (const row of rows) expect(inDetails(row), row.dataset.testid).toBe(true)
    for (let i = 1; i < rows.length; i++) expect(after(rows[i - 1], rows[i])).toBe(true)
    expect(inDetails(rawToggle()!)).toBe(true)
    expect(rawToggle()!.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(rawToggle()!)
    expect(inDetails(screen.getByText(pending().calldata))).toBe(true)
    fireEvent.click(toggle())
    for (const id of MOVED) expect(screen.queryByTestId(id), id).toBeNull()
  })

  it('closed again each time the sheet opens', () => {
    function Host() {
      const [open, setOpen] = useState(true)
      return open ? <ReviewSheet model={model()} pending={pending()} onConfirm={() => {}} onCancel={() => setOpen(false)} /> : <button onClick={() => setOpen(true)}>reopen</button>
    }
    render(<Host />)
    fireEvent.click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'reopen' }))
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('review-rate')).toBeNull()
  })

  it('before the calldata is frozen, Details holds the four quote rows and claims nothing decoded', () => {
    sheet(null)
    fireEvent.click(toggle())
    for (const id of ['review-rate', 'review-slippage', 'review-gas', 'review-fee']) expect(inDetails(screen.getByTestId(id))).toBe(true)
    for (const id of ['review-validation', 'review-selector']) expect(screen.queryByTestId(id)).toBeNull()
  })
})

describe('never hidden: whatever warns, refuses or asks stays outside Details', () => {
  /** Shown with Details closed, and still outside (once) with it open. */
  const stays = (find: () => HTMLElement) => {
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(inDetails(find())).toBe(false)
    fireEvent.click(toggle())
    expect(inDetails(find())).toBe(false)
  }

  it('an unknown selector: the warning, the Validation row and the Selector row', () => {
    sheet(pending({ calldata: '0xdeadbeef' + '00'.repeat(60) }))
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByTestId('review-validation').textContent).toContain('Unknown selector 0xdeadbeef')
    stays(() => screen.getByText('Could not decode transaction details. Verify in your wallet before signing.'))
    fireEvent.click(toggle())
    stays(() => screen.getByTestId('review-validation'))
    fireEvent.click(toggle())
    stays(() => screen.getByTestId('review-selector'))
  })

  it('a known method that is not validated (no banner): Validation and Selector', () => {
    sheet(pending({ calldata: zeroBeneficiary() }))
    expect(screen.queryByText(/Could not decode/)).toBeNull()
    expect(screen.getByTestId('review-validation').textContent).toContain('address(0)')
    stays(() => screen.getByTestId('review-validation'))
    fireEvent.click(toggle())
    stays(() => screen.getByTestId('review-selector'))
  })

  it('a recipient that is not the wallet', () => {
    sheet(pending({ userAddress: '0x2222222222222222222222222222222222222222' }))
    expect(screen.getByTestId('review-recipient').textContent).toContain('Unknown')
    stays(() => screen.getByTestId('review-recipient'))
  })

  it('an expired deadline', () => {
    sheet(pending({ calldata: expiredDeadline() }))
    stays(() => screen.getByText('Expired'))
  })

  it('the single-source price warning', () => {
    render(<ReviewSheet model={model(SINGLE)} pending={pending()} onConfirm={() => {}} onCancel={() => {}} />)
    stays(() => screen.getByTestId('price-tier-single-source'))
  })

  it('the unpriced consent, which still gates Confirm', () => {
    render(<ReviewSheet model={model(UNPRICED)} pending={pending()} onConfirm={() => {}} onCancel={() => {}} />)
    expect((screen.getByTestId('review-confirm') as HTMLButtonElement).disabled).toBe(true)
    stays(() => screen.getByTestId('unpriced-consent'))
  })

  it("the server's 409 consent", () => {
    sheet(pending(), { ackRequired: true })
    stays(() => screen.getByTestId('unpriced-consent'))
  })

  it("the card's error line and step, and a blocked Confirm", () => {
    sheet(pending(), { step: <p data-testid="review-error">Simulation failed</p>, confirmDisabled: true, confirmLabel: 'Price protection active', confirmTone: 'error' })
    stays(() => screen.getByTestId('review-error'))
    fireEvent.click(toggle())
    stays(() => screen.getByRole('button', { name: 'Price protection active' }))
  })
})
