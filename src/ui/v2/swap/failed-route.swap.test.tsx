// @vitest-environment jsdom
/**
 * [goal 199 R2] A source that just failed for the pair, on both cards (v2 and v1): not selected, still listed, marked in plain words.
 * v1's hooks are mocked at the module edge, as in confirm-path.lifecycle.test.tsx; the memory of failures is the real one.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ETH, NO_ORACLE, USDC, fixtureMeta, taggedFixture } from './test-fixtures'

const h = vi.hoisted(() => ({
  account: { address: '0xd44d00000000000000000000000000000000962d', isConnected: true, chain: { id: 1 } },
  quote: {} as Record<string, unknown>,
  swap: {} as Record<string, unknown>,
  split: {} as Record<string, unknown>,
  route: {} as Record<string, unknown>,
  spender: undefined as unknown,
}))
vi.mock('wagmi', () => ({
  useAccount: () => h.account,
  useBalance: () => ({ data: { value: 3n * 10n ** 18n, decimals: 18 } }),
  useChains: () => [{ id: 1, name: 'Ethereum' }],
  useSwitchChain: () => ({ switchChain: () => {} }),
}))
vi.mock('@rainbow-me/rainbowkit', () => ({ useConnectModal: () => ({ openConnectModal: () => {} }) }))
vi.mock('@/hooks/useQuote', () => ({ useQuote: () => h.quote }))
vi.mock('@/hooks/useChainId', () => ({ useQuoteChainId: () => 1, useActiveChainId: () => 1 }))
vi.mock('@/hooks/useChainlinkPrice', () => ({ useChainlinkPrice: () => ({ ...NO_ORACLE, chainlinkPrice: 2490 }) }))
vi.mock('@/hooks/useEthGasCost', () => ({ useEthGasCost: () => ({ ethPrice: 2490, gasPriceGwei: 0.1, estimate: () => ({ eth: 0.000012, usd: 0.03 }) }) }))
vi.mock('@/hooks/useApproval', () => ({ useApproval: () => ({ plan: { method: 'exact', needsOnChainApprove: false, label: 'No approval needed', extraGas: 0 }, status: 'ready', error: null, isReady: true, approve: vi.fn() }) }))
vi.mock('@/hooks/useSwapPriceTier', () => ({ useSwapPriceTier: () => ({ data: null, loading: false }) }))
vi.mock('@/hooks/useDepegCheck', () => ({ useDepegCheck: () => ({ mode: 'ok', divergence: 0, symbol: '', message: null }) }))
vi.mock('@/hooks/useSwap', () => ({ useSwap: () => h.swap }))
vi.mock('@/hooks/useSplitRoute', () => ({ useSplitRoute: () => h.route }))
vi.mock('@/hooks/useSplitSwap', () => ({ useSplitSwap: () => h.split }))
vi.mock('@/hooks/useSwapHistory', () => ({ useSwapHistory: () => ({ addRecord: () => {} }) }))
vi.mock('@/hooks/useActiveApprovals', () => ({ useActiveApprovals: () => ({ addApproval: () => {} }) }))
vi.mock('@/components/ActiveApprovals', () => ({ default: () => null }))
vi.mock('@/components/ParticleNetwork', () => ({ setParticleTurbo: () => {} }))
vi.mock('@/components/ToastProvider', () => ({ useToast: () => ({ toast: () => 'id', dismiss: () => {} }) }))
vi.mock('../shell/toasts', () => ({ useV2Toast: () => ({ toast: () => 'id', dismiss: () => {}, update: () => {} }) }))
vi.mock('@/components/TokenSelector', () => ({ default: () => null }))
vi.mock('@/lib/analytics', () => ({ updateSwapStatus: () => {}, logQuoteToSupabase: () => {} }))
vi.mock('@/lib/wallet-activity-tracker', () => ({ trackWalletActivity: () => {} }))
vi.mock('@/lib/sounds', () => ({ playQuoteReceived: () => {}, playTouchMP3: () => {}, playSwapConfirmMP3: () => {}, playCancelOrderMP3: () => {}, startWaitingSound: () => {}, stopWaitingSound: () => {} }))

import SwapBox from '@/components/SwapBox'
import { markSourceFailed, resetFailedSources } from '@/lib/failed-sources'
import { calculateAutoSlippage } from '@/components/SlippageModal'
import { SwapCard } from './SwapCard'

// ETH → USDC on mainnet: the Auto slippage both cards start with (calculateAutoSlippage).
const trade = { chainId: 1, tokenIn: ETH.address, tokenOut: USDC.address, amount: '1000000000000000000', slippage: calculateAutoSlippage('ETH', 'USDC', 1) }
const execute = () => h.swap.execute as ReturnType<typeof vi.fn>
const typeAmount = (c: HTMLElement) => fireEvent.change(c.querySelector('input[inputmode="decimal"]') as HTMLInputElement, { target: { value: '1' } })
const fail = (source: string) => act(() => markSourceFailed(trade, source))

beforeEach(() => {
  resetFailedSources()
  h.quote = { meta: taggedFixture(fixtureMeta(), '1'), loading: false, error: null, countdown: 12, refresh: () => {} }
  h.swap = { status: 'idle', txHash: undefined, errorMessage: null, unpricedAckRequired: false, fallbackNotice: null, pendingSwap: null, pendingCowOrder: null, execute: vi.fn(), confirmSwap: vi.fn(), confirmCowOrder: vi.fn(), reset: vi.fn() }
  h.split = { status: 'idle', legs: [], completedLegs: 0, totalLegs: 0, errorMessage: null, plannedLegs: [], unpricedAckRequired: false, execute: vi.fn(), confirmPlan: vi.fn(), reset: vi.fn() }
  h.route = { splitResult: null, analyzing: false, useSplit: false, toggleSplit: vi.fn(), fallBackToSingle: vi.fn() }
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ json: () => Promise.resolve({}) })))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('[goal 199 R2] a source that just failed', () => {
  it('v2: the card moves to the next route, the list keeps the failed one marked, and Confirm never asks it', () => {
    const { container } = render(<SwapCard />)
    typeAmount(container)
    fail('velora')
    fireEvent.click(screen.getByRole('button', { name: /Compare \(5 sources\)/ }))
    const label = screen.getByText('Unavailable for now')
    expect(label.closest('div')?.textContent).toContain('Velora')
    expect(screen.getAllByText('Unavailable for now')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Review swap' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm & Sign' }))
    expect(execute().mock.calls[0][0]).toBe('kyberswap')
  })

  it('v1: the same', () => {
    const { container } = render(<SwapBox />)
    typeAmount(container)
    fail('velora')
    expect(screen.getByText('Unavailable for now').parentElement?.textContent).toContain('Velora')
    fireEvent.click(screen.getByRole('button', { name: 'Swap' }))
    expect(execute().mock.calls[0][0]).toBe('kyberswap')
  })

  it.each([['v2', SwapCard, 'Review swap'], ['v1', SwapBox, 'Swap']] as const)('%s: a CoW route that just failed is not promoted back to the selected one', (ui, Card, cta) => {
    const m = fixtureMeta()
    const cow = { ...m.all[1], source: 'cowswap' as const, toAmount: String(BigInt(m.best.toAmount) - 1n) }
    const gasless = { recommended: true, gasSavingsUsd: 1, reason: '' } as unknown as typeof m.gasless
    h.quote = { ...h.quote, meta: taggedFixture({ ...m, gasless, all: [m.all[0], cow, ...m.all.slice(1)] }, '1') }
    const { container } = render(<Card />)
    typeAmount(container)
    fail('cowswap')
    fireEvent.click(screen.getByRole('button', { name: cta }))
    if (ui === 'v2') fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm & Sign' }))
    expect(execute().mock.calls[0][0]).toBe('velora')
  })

  it('a split with a leg on the failed source is never run again', () => {
    const legs = [{ source: 'velora', percent: 60, outputAmount: '1', inputAmount: '1' }, { source: 'kyberswap', percent: 40, outputAmount: '1', inputAmount: '1' }]
    h.route = {
      ...h.route, useSplit: true,
      splitResult: { bestSplit: { isSplit: true, legs, totalOutput: '2487000000', improvementBps: 12, totalGasUsd: 0.05 }, bestSingle: { source: 'velora', toAmount: '2484000000', gasUsd: 0.03 }, splitRecommended: true, fetchedAt: Date.now() },
    }
    const { container } = render(<SwapCard />)
    typeAmount(container)
    fail('velora')
    fireEvent.click(screen.getByRole('button', { name: 'Swap' }))
    expect(h.split.execute).not.toHaveBeenCalled()
    expect(h.route.fallBackToSingle).toHaveBeenCalledTimes(1)
  })
})
