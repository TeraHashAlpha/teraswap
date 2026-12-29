/** [goal 199 round 2] Both swap cards over the REAL useSwap; only POST /api/swap's answers are scripted, per source. See swap-cards-mocks.ts. */
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import SwapBox from '@/components/SwapBox'
import type { CowChoiceTrade } from '@/hooks/useCowChoice'
import type { useSwap } from '@/hooks/useSwap'
import { getChainTokenList } from '@/lib/chains/tokens'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'
import { findToken, type Token } from '@/lib/tokens'
import { SwapCard } from './SwapCard'
import type { SwapLifecycle } from './lifecycle/use-swap-lifecycle'
import { fixtureMeta, taggedFixture } from './test-fixtures'

export type Build = { out: string } | { status: number; body: Record<string, unknown> }
export interface RigState {
  account: { address: string; isConnected: boolean; chain: { id: number } }
  quote: Record<string, unknown>
  oraclePrice: number | null
  approved: boolean
  approvals: number
  allowance: bigint
  /** Wallet requests, and what the hook recorded about each (its amount, before our minimum). */
  sent: Array<{ to: string; data: `0x${string}`; value: bigint }>
  requested: Array<{ source: string; amountOut: string }>
  signed: number
  sendError: Error | null
  /** The wallet's answer to CoW's order, and CoW's own: to the submit, to a status read, and whether the fill's transaction is listed. */
  wallet: 'decline' | 'sign'
  submit: Response | 'accept' | 'unanswered'
  order: 'open' | 'fulfilled' | 'cancelled' | 'expired' | 'missing' | 'unreachable'
  /** CoW's answer for one uid, where it differs from `order`. */
  orderOf: Record<string, RigState['order']>
  /** What the card told the person in a toast. */
  toasts: Array<{ title?: string; description?: string }>
  tradeListed: boolean
  validFor: number
  /** How far this device's clock is ahead of our server's and CoW's (ms). Every answer carries the server's time; null: none does. */
  deviceAheadMs: number | null
  balance: bigint
  /** The card has no reading of the balance yet (wagmi's `data` is undefined). */
  balanceUnread: boolean
  /** The split the card is on, and how often it was run. */
  split: Record<string, unknown> | null
  /** The trade the card last gave to useCowChoice (the real one runs). */
  choiceFor: CowChoiceTrade | null
  /** What the card's useSwap last returned (the real one runs). */
  swapHook: ReturnType<typeof useSwap> | null
  /** v1: the handlers its Swap button was last given. v2: what its lifecycle hook last returned. The real ones run. */
  v1Button: { onSwap: () => void; onApprove: () => void } | null
  lifecycle: SwapLifecycle | null
  /** The network the wallet is on, when it is not the one the site is on. */
  walletChainId: number | null
  splits: number
  /** The sold token's balance as the chain answers it to the hook; the card's own reading is `balance`. */
  held: () => bigint
  /** The swaps the card writes down for the person. */
  records: Array<{ amountOut: string }>
  builds: Array<{ source: string; body: Record<string, unknown> }>
  /** A source without an entry answers 502, as a vendor that cannot build. */
  script: Record<string, Build>
  sim: Record<string, { success: boolean; simulated?: boolean; error?: string }>
}
const fresh = (): RigState => ({
  account: { address: '0x1111111111111111111111111111111111111111', isConnected: true, chain: { id: 8453 } },
  quote: {}, oraclePrice: null, approved: true, approvals: 0, allowance: 2n ** 200n,
  sent: [], requested: [], signed: 0, sendError: null, wallet: 'decline', submit: 'accept', order: 'open', orderOf: {}, toasts: [], tradeListed: true, validFor: 600, deviceAheadMs: 0, balance: 10n ** 30n, balanceUnread: false, split: null, splits: 0, choiceFor: null, swapHook: null, v1Button: null, lifecycle: null, walletChainId: null, records: [], held: () => S().balance, builds: [], script: {}, sim: {},
})
const g = globalThis as unknown as { __swapCards: RigState }
g.__swapCards = fresh()
export const S = () => g.__swapCards
export const resetRig = () => { g.__swapCards = fresh() }

/** Our server's time, which is CoW's too: this device's minus what it is ahead. */
const serverTime = () => Date.now() - (S().deviceAheadMs ?? 0)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...(S().deviceAheadMs === null ? {} : { Date: new Date(serverTime()).toUTCString() }) } })
const routerOf = (source: string) => {
  const r = (ROUTER_WHITELIST_BY_CHAIN[8453] as Record<string, string | readonly string[]>)[source]
  return typeof r === 'string' ? r : [...r][0]
}
export const COW_UID = `0x${'cd'.repeat(56)}`
export const COW_TX = `0x${'ab'.repeat(32)}`
export async function rigFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const path = String(input).split('?')[0]
  if (path === '/api/cow/orders' && S().submit === 'unanswered') throw new TypeError('Failed to fetch')
  if (path === '/api/cow/orders') return S().submit === 'accept' ? json(COW_UID, 201) : (S().submit as Response).clone()
  if (path === '/api/cow/trades') return json(S().tradeListed ? [{ txHash: COW_TX, executedBuyAmount: '400000000000000000' }] : [])
  if (path === '/api/cow/order-status') {
    const order = S().orderOf[new URL(String(input), 'http://rig').searchParams.get('uid') ?? ''] ?? S().order
    if (order === 'unreachable') throw new TypeError('Failed to fetch')
    return order === 'missing' ? json({ errorType: 'NotFound' }, 404) : json({ status: order })
  }
  if (String(input) !== '/api/swap') return json({})
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>
  const source = String(body.source)
  S().builds = [...S().builds, { source, body }]
  const b = S().script[source] ?? { status: 502, body: { error: `${source} build 400` } }
  if (!('out' in b)) return json(b.body, b.status)
  if (source === 'cowswap') {
    return json({ source, toAmount: b.out, estimatedGas: 0, gasUsd: 0, routes: [], cowOrderParams: { sellToken: body.src, buyToken: body.dst, receiver: body.from, sellAmount: body.amount, buyAmount: b.out, validTo: Math.floor(serverTime() / 1000) + S().validFor, appData: '{}', appDataHash: `0x${'0'.repeat(64)}`, feeAmount: '0', kind: 'sell', partiallyFillable: false, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20' } })
  }
  return json({ source, toAmount: b.out, estimatedGas: 200000, gasUsd: 0.01, routes: [], tx: { to: routerOf(source), data: `0xe21fd0e9${'0'.repeat(128)}`, value: '0', gas: 200000 } })
}

export const ETH = findToken('ETH') as Token
export const USDC = getChainTokenList(8453).find((t) => t.symbol === 'USDC') as Token
/** The live quote of the card: ranked sources and what each pays (USDC base units, before our fee), for 1 ETH. */
/** Selling 1 000 USDC for ETH: the pair CoW can settle, which it cannot for native ETH. */
export function setQuoteSellingUsdc(...list: Array<readonly [string, bigint | string]>) {
  setQuoteFor(8453, USDC, ETH, '1000', ...list)
}
/** The live quote for any pair on any chain. */
export function setQuoteFor(chainId: number, tokenIn: Token, tokenOut: Token, amount: string, ...list: Array<readonly [string, bigint | string]>) {
  setQuote(...list)
  const { all, best, fetchedAt } = (S().quote as { meta: ReturnType<typeof taggedFixture> }).meta
  S().quote = { ...S().quote, meta: taggedFixture({ best, all, fetchedAt }, amount, chainId, tokenIn, tokenOut) }
}
/** The person picks the token to sell: v1's selector, or v2's sheet behind its token button (both are the mocks' pickers). */
export async function sellToken(ui: Ui, token: Token) {
  if (ui === 'v2') fireEvent.click(screen.getByRole('button', { name: /^Sell token: / }))
  const picker = document.querySelector(ui === 'v2' ? '[data-tok-sheet]' : '[data-tok]') as unknown as { __pick: (t: Token) => void }
  await act(async () => { picker.__pick(token) })
}
export function setQuote(...list: Array<readonly [string, bigint | string]>) {
  const m = fixtureMeta()
  const all = list.map(([source, out]) => ({ ...m.all[0], routes: [], meta: undefined, source, toAmount: String(out) })) as typeof m.all
  S().quote = { meta: taggedFixture({ best: all[0], all, fetchedAt: Date.now() }, '1', 8453, ETH, USDC), loading: false, error: null, countdown: 12, refresh: () => {} }
}

export const settle = (n = 25) => act(async () => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)) })
export const click = async (el: HTMLElement) => { fireEvent.click(el); await settle() }
const flat = (s: string | null | undefined) => (s ?? '').replace(/\s/g, ' ')
export const dialog = () => screen.queryAllByRole('dialog').at(-1) ?? null
export const inDialog = (name: string | RegExp) => { const d = dialog(); return d ? within(d).queryByRole('button', { name }) : null }
export const bodyText = () => flat(document.querySelector('[data-testid="new-route-body"]')?.textContent)
/** The question's words, or null when it is not on screen. */
export const question = () => (inDialog('Continue') ? bodyText() : null)
/** `2 487.0000` as base units of USDC. */
export const units = (shown: string) => {
  const [int, frac = ''] = shown.replace(/\s/g, '').split('.')
  return BigInt(int + frac.padEnd(6, '0').slice(0, 6))
}
export type Ui = 'v1' | 'v2'
/** Sets the slippage to 1% the way the person does. */
export const slippageToOne = (ui: Ui) => {
  fireEvent.click(ui === 'v2' ? (document.querySelector('[data-edit-slippage]') as HTMLElement) : (screen.getAllByRole('button').find((b) => /^[\d.]+% ✎/.test(flat(b.textContent).trim())) as HTMLElement))
  fireEvent.click(screen.getAllByRole('button').find((b) => /^1(\.0)?%$/.test(flat(b.textContent).trim())) as HTMLElement)
}
/**
 * The amount of USDC the person is looking at, read off the page: the question's, else the review's (v2's sheet, v1's preview), else the
 * card's own Receive figure.
 */
export function figureOnScreen(): bigint {
  const asked = question()?.match(/You receive ([\d .]+) USDC/)?.[1]
  const inReview = flat(dialog()?.textContent).match(/(\d[\d ]*\.?\d*) USDC/g)?.at(0)?.replace(' USDC', '')
  const card = flat(document.querySelector('[aria-label^="~"]')?.getAttribute('aria-label')).slice(1)
  return units(asked ?? inReview ?? card)
}

export function mount(ui: Ui, sell: 'ETH' | 'USDC' = 'ETH') {
  const Card = ui === 'v2' ? SwapCard : SwapBox
  const v = render(<Card />)
  if (sell === 'USDC') {
    fireEvent.click(screen.getByRole('button', { name: ui === 'v2' ? 'Swap sell and receive tokens' : '⇅' }))
  }
  fireEvent.change(document.querySelector('input[inputmode="decimal"]') as HTMLInputElement, { target: { value: sell === 'USDC' ? '1000' : '1' } })
  return { ...v, redraw: () => v.rerender(<Card />), again: async () => { v.rerender(<Card />); await settle(5) } }
}
const enabled = (b: HTMLElement | null | undefined) => (b && !(b as HTMLButtonElement).disabled ? b : null)
/** v2: opens the review if it is closed. v1 has none before the build. */
export async function openReview(ui: Ui) {
  if (ui === 'v2' && !dialog()) await click(screen.getByRole('button', { name: /Review swap|retry/i }))
}
/** The button that builds or sends: v2's sheet button; v1's Swap button, or its preview's confirm. */
export const goButton = (ui: Ui): HTMLElement | null => {
  const d = dialog()
  if (d) return enabled(within(d).getAllByRole('button').filter((b) => /Confirm|Approve|retry|Try again/i.test(b.textContent ?? '')).at(-1))
  return ui === 'v1' ? enabled(screen.queryAllByRole('button').find((b) => /^Swap$|Approve|retry/i.test((b.textContent ?? '').trim()))) : null
}
