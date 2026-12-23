// @vitest-environment jsdom
/** [goal 199 R3-3] When "Use CoW Swap" stops being the person's choice. The cards' own tests: src/ui/v2/swap/after-cow.swap.test.tsx. */
import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { getChainTokenList } from '@/lib/chains/tokens'
import type { Token } from '@/lib/tokens'
import { useCowChoice, useEndCowChoice, type CowChoiceTrade } from './useCowChoice'
import type { SwapStatus } from './useSwap'

const token = (symbol: string) => getChainTokenList(8453).find((t) => t.symbol === symbol) as Token
const TRADE: CowChoiceTrade = { chainId: 8453, tokenIn: token('USDC'), tokenOut: token('WETH'), amountIn: '1000', slippage: 0.5 }

const chosen = () => {
  const r = renderHook((p: { trade: CowChoiceTrade; status: SwapStatus }) => {
    const cow = useCowChoice(p.trade)
    useEndCowChoice(p.status, cow.clear)
    return cow
  }, { initialProps: { trade: TRADE, status: 'error' as SwapStatus } }) // the last screen is an error
  act(() => r.result.current.choose())
  const go = (status: SwapStatus, trade = TRADE) => { r.rerender({ trade, status }); return r.result.current.chosen }
  expect(go('idle')).toBe(true)
  return { go }
}

it.each<[string, Partial<CowChoiceTrade>]>([
  ['the sold token', { tokenIn: token('DAI') }],
  ['the bought token', { tokenOut: token('DAI') }],
  ['the amount', { amountIn: '2000' }],
  ['the chain', { chainId: 1 }],
  ['the slippage', { slippage: 1 }],
])('%s changes and comes back: no longer chosen', (_, change) => {
  const { go } = chosen()
  expect(go('idle', { ...TRADE, ...change })).toBe(false)
  expect(go('idle')).toBe(false)
})

it('the same trade in new objects, through CoW\'s whole flow, is still the choice until the success screen is left', () => {
  const { go } = chosen()
  for (const status of ['fetching_swap', 'cow_awaiting_review', 'cow_signing', 'cow_pending', 'success'] as const) {
    expect(go(status, { ...TRADE, tokenIn: { ...(TRADE.tokenIn as Token) } })).toBe(true)
  }
  expect(go('idle')).toBe(false)
})

it('the swap fails: no longer chosen', () => {
  const { go } = chosen()
  expect(go('fetching_swap')).toBe(true)
  expect(go('error')).toBe(false)
  expect(go('idle')).toBe(false)
})
