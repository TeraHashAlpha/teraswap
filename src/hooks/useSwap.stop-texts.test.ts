// @vitest-environment jsdom
/** [goal 199 R5] The stops that do not try another route: what the hook hands the card says the next step, and no source is marked. */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_BASE_FEE_COLLECTOR = '0x000000000000000000000000000000000000dEaD'
  return { sendError: null as Error | null, allowance: 0n, activity: [] as Array<Record<string, unknown>> }
})
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: '0x1111111111111111111111111111111111111111' }),
  useSendTransaction: () => ({ sendTransaction: () => {}, data: undefined, error: h.sendError, reset: () => {} }),
  useWaitForTransactionReceipt: () => ({ isSuccess: false }),
  useSignTypedData: () => ({ signTypedDataAsync: vi.fn() }),
}))
vi.mock('@/hooks/useChainId', () => ({ useActiveChainId: () => 8453, useQuoteChainId: () => 8453 }))
vi.mock('@/lib/chains/clients', async (orig) => ({ ...(await orig<object>()), getPublicClientForChain: () => ({ readContract: async () => h.allowance }) }))
vi.mock('@/lib/swap-simulation', async (orig) => ({ ...(await orig<object>()), simulateSwapTx: async () => ({ success: true, simulated: true }) }))
vi.mock('@/lib/analytics', () => ({ logSwapToSupabase: vi.fn(), updateSwapStatus: vi.fn() }))
vi.mock('@/lib/wallet-activity-tracker', () => ({ trackWalletActivity: (_: string, a: Record<string, unknown>) => { h.activity = [...h.activity, a] } }))

import { getChainTokenList } from '@/lib/chains/tokens'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'
import { failedSources, resetFailedSources } from '@/lib/failed-sources'
import { findToken, type Token } from '@/lib/tokens'
import { useSwap } from './useSwap'

const ETH = findToken('ETH') as Token
const USDC = getChainTokenList(8453).find((t) => t.symbol === 'USDC') as Token
const OUT = '400000000000000000'
const reply = (body: unknown, status = 200) => vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
const swap = () => renderHook(() => useSwap(USDC, ETH, '1000', 0.5, { kyberswap: OUT, velora: OUT }))
const press = async () => {
  const { result } = swap()
  await act(async () => { await result.current.execute('kyberswap', ['velora']) })
  expect(result.current.status).toBe('error')
  expect(result.current.noOtherRoute).toBe(false)
  expect([...failedSources({ chainId: 8453, tokenIn: USDC.address, tokenOut: ETH.address, amount: '1000000000', slippage: 0.5 })]).toEqual([])
  return result.current
}

beforeEach(() => {
  resetFailedSources()
  h.sendError = null
  h.allowance = 0n
  h.activity = []
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('[goal 199 R5] the stops say the next step', () => {
  it('a missing approval', async () => {
    reply({ toAmount: OUT, tx: { to: ROUTER_WHITELIST_BY_CHAIN[8453].kyberswap, data: `0xe21fd0e9${'0'.repeat(128)}`, value: '0', gas: 200_000 } })
    expect((await press()).errorMessage).toBe('USDC still needs your approval for this route. Approve it, then swap again.')
    expect(h.activity.at(-1)?.error_msg).toContain('Insufficient allowance for USDC') // our own log keeps the reason
  })

  it('the price guard, with a price', async () => {
    reply({ error: 'Swap output is 12.3% below fair market value (DefiLlama oracle).', priceGuard: true, blocked: true, deviation: -0.123 }, 422)
    const swapState = await press()
    expect(swapState.errorMessage).toBe('You would receive 12.3% less than the market price, so the swap was stopped. Try a smaller amount or another token.')
    expect(swapState.priceGuardBlocked).toBe(true)
  })

  it('the price guard, with no price to compare with', async () => {
    reply({ error: 'Price validation unavailable for high-value swap. Please try again.', code: 'ORACLE_UNAVAILABLE', priceGuard: true, blocked: true }, 422)
    expect((await press()).errorMessage).toBe('We could not check the market price, so the swap was stopped. Try again in a few minutes.')
  })

  it('declined in the wallet', () => {
    h.sendError = new Error('User rejected the request.')
    expect(swap().result.current.errorMessage).toBe('You declined in your wallet, so nothing was sent. You can try again when you are ready.')
    expect(h.activity.at(-1)).toMatchObject({ action: 'swap_rejected', error_code: 'user_rejected' })
  })
})
