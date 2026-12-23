// @vitest-environment jsdom
/** [goal 199 R2-2, R2-4] Which failures keep a source out of the next press, on the real useSwap; the server's answers and the chain are scripted. */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_BASE_FEE_COLLECTOR = '0x000000000000000000000000000000000000dEaD'
  return { sim: {} as Record<string, string>, allowance: 0n, builds: [] as string[] }
})
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: '0x1111111111111111111111111111111111111111' }),
  useSendTransaction: () => ({ sendTransaction: () => {}, data: undefined, error: null, reset: () => {} }),
  useWaitForTransactionReceipt: () => ({ isSuccess: false }),
  useSignTypedData: () => ({ signTypedDataAsync: () => {} }),
}))
vi.mock('@/hooks/useChainId', () => ({ useActiveChainId: () => 8453, useQuoteChainId: () => 8453 }))
vi.mock('@/lib/chains/clients', async (orig) => ({ ...(await orig<object>()), getPublicClientForChain: () => ({ readContract: async () => h.allowance }) }))
vi.mock('@/lib/calldata-recipient', async (orig) => ({ ...(await orig<object>()), validateCallDataRecipientAsync: async () => ({ valid: true, extracted: null, implicitRecipient: true }) }))
vi.mock('@/lib/swap-simulation', async (orig) => ({
  ...(await orig<object>()),
  simulateSwapTx: async () => { const error = h.sim[h.builds.at(-1) as string]; return error ? { success: false, simulated: true, error } : { success: true, simulated: true } },
}))
vi.mock('@/lib/analytics', () => ({ logSwapToSupabase: () => {}, updateSwapStatus: () => {} }))
vi.mock('@/lib/wallet-activity-tracker', () => ({ trackWalletActivity: () => {} }))

import { getChainTokenList } from '@/lib/chains/tokens'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'
import { failedSources, resetFailedSources } from '@/lib/failed-sources'
import { PERSON_CAN_FIX, SIMULATION_TEXT } from '@/lib/simulation'
import { NO_OTHER_ROUTE_MESSAGE } from '@/lib/swap-fallback'
import { findToken, type Token } from '@/lib/tokens'
import { useSwap } from './useSwap'

const ETH = findToken('ETH') as Token
const USDC = getChainTokenList(8453).find((t) => t.symbol === 'USDC') as Token
const SELECTOR: Record<string, string> = { velora: '0xe3ead59e', kyberswap: '0xe21fd0e9' }
type Trade = { amount: string; slippage: number; sell?: Token }
/** The sources /api/swap cannot build; every other answers with the quoted amount. */
let cannotBuild: string[]
let asked: Array<Record<string, unknown>>

beforeEach(() => {
  resetFailedSources()
  h.sim = {}
  h.allowance = 2n ** 200n
  h.builds = []
  cannotBuild = []
  asked = []
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vi.stubGlobal('fetch', async (_: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { source: string }
    asked = [...asked, body]
    h.builds = [...h.builds, body.source]
    const router = (ROUTER_WHITELIST_BY_CHAIN[8453] as Record<string, string | readonly string[]>)[body.source]
    const answer = cannotBuild.includes(body.source)
      ? { status: 502, body: { error: `${body.source} build 400` } }
      : { status: 200, body: { toAmount: '2484513000', tx: { to: typeof router === 'string' ? router : [...router][0], data: `${SELECTOR[body.source]}${'0'.repeat(128)}`, value: '0', gas: 200_000 } } }
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } })
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const hook = (trade: Trade = { amount: '1', slippage: 0.5 }) =>
  renderHook((t: Trade) => useSwap(t.sell ?? ETH, USDC, t.amount, t.slippage, { velora: '2487000000', kyberswap: '2487000000' }), { initialProps: trade })
const press = async (r: ReturnType<typeof hook>) => {
  h.builds = []
  await act(async () => { await r.result.current.execute('velora', ['kyberswap'], undefined, { source: 'velora', receive: '2 487.0000' }) })
  return h.builds
}
const marked = (amount = '1000000000000000000', tokenIn = ETH.address) => [...failedSources({ chainId: 8453, tokenIn, tokenOut: USDC.address, amount, slippage: 0.5 })]

describe('[R2-2] what the person can change', () => {
  it.each([...PERSON_CAN_FIX])('"%s" marks nothing, and is the last word', async (text) => {
    h.sim = { velora: text, kyberswap: text }
    const r = hook()
    expect(await press(r)).toEqual(['velora', 'kyberswap'])
    expect(marked()).toEqual([])
    expect(r.result.current).toMatchObject({ status: 'error', noOtherRoute: false, errorMessage: text })
    expect(await press(r)).toEqual(['velora', 'kyberswap']) // the same trade may be tried again at once
  })

  it.each([['the slippage', { amount: '1', slippage: 3 }], ['the amount', { amount: '2', slippage: 0.5 }]])('raising %s asks every route again and builds', async (_, changed) => {
    h.sim = { velora: SIMULATION_TEXT.belowMinimum, kyberswap: SIMULATION_TEXT.belowMinimum }
    const r = hook()
    await press(r)
    h.sim = {}
    act(() => r.result.current.reset())
    r.rerender(changed)
    expect(await press(r)).toEqual(['velora'])
    expect(r.result.current.status).toBe('confirming')
  })

  it('one route short on slippage and the last one broken: the slippage is what they read, and only the broken one is marked', async () => {
    h.sim = { velora: SIMULATION_TEXT.slippage }
    cannotBuild = ['kyberswap']
    const r = hook()
    await press(r)
    expect(r.result.current).toMatchObject({ noOtherRoute: false, errorMessage: SIMULATION_TEXT.slippage })
    expect(marked()).toEqual(['kyberswap'])
  })
})

describe('[R2-2] what is the source\'s doing', () => {
  it('a mark is for this amount and this slippage only', async () => {
    h.sim = { velora: SIMULATION_TEXT.routerFailed, kyberswap: SIMULATION_TEXT.reverted }
    const r = hook()
    await press(r)
    expect(marked().sort()).toEqual(['kyberswap', 'velora'])
    expect(r.result.current.noOtherRoute).toBe(true)
    expect(await press(r)).toEqual([])
    expect(r.result.current.errorMessage).toBe(NO_OTHER_ROUTE_MESSAGE)
    r.rerender({ amount: '1', slippage: 1 })
    expect(await press(r)).toEqual(['velora', 'kyberswap'])
    r.rerender({ amount: '1.5', slippage: 0.5 })
    expect(await press(r)).toEqual(['velora', 'kyberswap'])
  })
})

describe('[R2-4] what the audit could break with every test green', () => {
  it('the build request says there is another route while there is one, and never on the last', async () => {
    cannotBuild = ['velora', 'kyberswap']
    await press(hook())
    expect(asked.map((b) => [b.source, b.hasAlternative])).toEqual([['velora', true], ['kyberswap', undefined]])
  })

  it('a route that only lacks an approval is not marked, whatever its revert says; the one beside it is', async () => {
    const WETH = getChainTokenList(8453).find((t) => t.symbol === 'WETH') as Token
    h.allowance = 0n
    h.sim = { kyberswap: SIMULATION_TEXT.reverted }
    cannotBuild = ['velora']
    const r = hook({ amount: '1', slippage: 0.5, sell: WETH })
    expect(await press(r)).toEqual(['velora', 'kyberswap'])
    expect(marked(undefined, WETH.address)).toEqual(['velora'])
    expect(r.result.current).toMatchObject({ noOtherRoute: false, errorMessage: 'WETH still needs your approval for this route. Approve it, then swap again.' })
  })
})
