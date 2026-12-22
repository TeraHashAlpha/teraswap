// @vitest-environment jsdom
/**
 * [goal 199 R4 / R6] A route that fails, from the button to the wallet request, on both cards. Real: the card, useSwap, POST /api/swap,
 * the breaker, the adapters and every check between them. Mocked: the wallet, the vendors' HTTP answers, the chain reads and the
 * quote. The replay is 2026-12-22, 22:14:26 to 22:22:56 UTC: Velora quotes best on Base and answers 400 to every build.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { NextRequest } from 'next/server'
import { decodeFunctionData, parseUnits } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureMeta, NO_ORACLE, taggedFixture } from './test-fixtures'

const h = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_BASE_FEE_COLLECTOR = '0x000000000000000000000000000000000000dEaD'
  return {
    account: { address: '0x1111111111111111111111111111111111111111', isConnected: true, chain: { id: 8453 } },
    quote: {} as Record<string, unknown>,
    oraclePrice: null as number | null,
    depeg: 'ok',
    sent: [] as Array<{ to: string; data: `0x${string}`; value: bigint }>,
    toasts: [] as string[],
  }
})
const toast = (t: { title: string }) => { h.toasts = [...h.toasts, t.title]; return 'id' }
vi.mock('wagmi', () => ({
  useAccount: () => h.account,
  useBalance: () => ({ data: { value: 3n * 10n ** 18n, decimals: 18 } }),
  useChains: () => [{ id: 8453, name: 'Base' }],
  useSwitchChain: () => ({ switchChain: () => {} }),
  useSendTransaction: () => ({ sendTransaction: (tx: (typeof h.sent)[number]) => { h.sent = [...h.sent, tx] }, data: undefined, error: null, reset: () => {} }),
  useWaitForTransactionReceipt: () => ({ isSuccess: false }),
  useSignTypedData: () => ({ signTypedDataAsync: vi.fn() }),
  useSendTransactionSync: () => ({}),
}))
vi.mock('@rainbow-me/rainbowkit', () => ({ useConnectModal: () => ({ openConnectModal: () => {} }) }))
vi.mock('@/hooks/useQuote', () => ({ useQuote: () => h.quote }))
vi.mock('@/hooks/useChainId', () => ({ useQuoteChainId: () => 8453, useActiveChainId: () => 8453, useResolvedChainId: () => 8453 }))
vi.mock('@/hooks/useChainlinkPrice', async () => {
  const { evaluateDeviation } = await import('@/lib/chainlink')
  return { useChainlinkPrice: (_: string, exec: number | null) => (h.oraclePrice === null ? { ...NO_ORACLE } : exec === null ? { ...NO_ORACLE, chainlinkPrice: 1 } : evaluateDeviation(h.oraclePrice, exec)) }
})
vi.mock('@/hooks/useEthGasCost', () => ({ useEthGasCost: () => ({ ethPrice: 2490, gasPriceGwei: 0.1, estimate: () => ({ eth: 0.000012, usd: 0.03 }) }) }))
vi.mock('@/hooks/useApproval', () => ({ useApproval: () => ({ plan: { method: 'exact', needsOnChainApprove: false, label: 'No approval needed', extraGas: 0 }, status: 'ready', error: null, isReady: true, approve: vi.fn() }) }))
vi.mock('@/hooks/useSwapPriceTier', () => ({ useSwapPriceTier: () => ({ data: null, loading: false }) }))
vi.mock('@/hooks/useDepegCheck', () => ({ useDepegCheck: () => ({ mode: h.depeg, divergence: 0, symbol: '', message: null }) }))
vi.mock('@/hooks/useSplitRoute', () => ({ useSplitRoute: () => ({ splitResult: null, analyzing: false, useSplit: false, toggleSplit: () => {}, fallBackToSingle: () => {} }) }))
vi.mock('@/hooks/useSplitSwap', () => {
  const split = { status: 'idle', legs: [], completedLegs: 0, totalLegs: 0, errorMessage: null, plannedLegs: [], unpricedAckRequired: false, execute: () => {}, confirmPlan: () => {}, reset: () => {} }
  return { useSplitSwap: () => split }
})
vi.mock('@/hooks/useSwapHistory', () => ({ useSwapHistory: () => ({ addRecord: () => {} }) }))
vi.mock('@/hooks/useActiveApprovals', () => ({ useActiveApprovals: () => ({ addApproval: () => {} }) }))
vi.mock('@/components/ActiveApprovals', () => ({ default: () => null }))
vi.mock('@/components/ParticleNetwork', () => ({ setParticleTurbo: () => {} }))
vi.mock('@/components/ToastProvider', () => ({ useToast: () => ({ toast, dismiss: () => {} }) }))
vi.mock('../shell/toasts', () => ({ useV2Toast: () => ({ toast, dismiss: () => {}, update: () => {} }) }))
vi.mock('@/components/TokenSelector', () => ({ default: () => null }))
vi.mock('@/lib/analytics', () => ({ updateSwapStatus: () => {}, logQuoteToSupabase: () => {}, logSwapToSupabase: vi.fn() }))
vi.mock('@/lib/wallet-activity-tracker', () => ({ trackWalletActivity: () => {} }))
vi.mock('@/lib/sounds', () => ({ playQuoteReceived: () => {}, playTouchMP3: () => {}, playSwapConfirmMP3: () => {}, playCancelOrderMP3: () => {}, startWaitingSound: () => {}, stopWaitingSound: () => {} }))
vi.mock('@/lib/chains/sequencer-check', async (orig) => ({ ...(await orig<object>()), isSequencerUp: async () => true }))
vi.mock('@/lib/chains/clients', async (orig) => ({ ...(await orig<object>()), getPublicClientForChain: () => ({ readContract: async () => 2n ** 200n }) }))
vi.mock('@/lib/swap-simulation', async (orig) => ({ ...(await orig<object>()), simulateSwapTx: async () => ({ success: true, simulated: true }) }))
vi.mock('@/lib/kv-rate-limiter', async (orig) => ({ ...(await orig<object>()), checkRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: 0 }) }))
vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/source-state-machine', () => ({ getAllStatuses: async () => [] }))
vi.mock('@/lib/quote-build-monitor', async (orig) => ({ ...(await orig<object>()), recordQuoteBuildAttempt: () => {} }))

import { POST } from '@/app/api/swap/route'
import SwapBox from '@/components/SwapBox'
import { resetAllCircuitBreakers } from '@/lib/adapters/circuit-breaker'
import { getChainTokenList } from '@/lib/chains/tokens'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'
import { FEE_COLLECTOR_ABI } from '@/lib/constants'
import { resetFailedSources } from '@/lib/failed-sources'
import { logSwapToSupabase } from '@/lib/analytics'
import { deriveMinimumOutput } from '@/lib/minimum-output'
import { calculateAutoSlippage } from '@/components/SlippageModal'
import { findToken, type Token } from '@/lib/tokens'
import { SwapCard } from './SwapCard'

const ETH = findToken('ETH') as Token
const USDC = getChainTokenList(8453).find((t) => t.symbol === 'USDC') as Token
/** Auto slippage of ETH → USDC on Base, what both cards start with. */
const SLIPPAGE = calculateAutoSlippage('ETH', 'USDC', 8453)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const at = (utc: string) => Date.parse(`2026-12-22T${utc}Z`)

/** Sources whose build answers 400. */
let broken: string[]
let builds: string[]
let kyberOut: string
let now: number
/** What the depeg check starts to say while the next route is being built. */
let depegWhileBuilding: string | null

async function answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input)
  if (url === '/api/swap') {
    const body = String(init?.body)
    builds = [...builds, JSON.parse(body).source]
    if (depegWhileBuilding && builds.at(-1) === 'kyberswap') h.depeg = depegWhileBuilding
    return POST(new NextRequest('http://localhost/api/swap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }))
  }
  if (url.startsWith('/api/')) return json({})
  if (url.includes('paraswap') && url.includes('/prices')) return json({ priceRoute: { destAmount: '2487000000', gasCost: '1', gasCostUSD: '0.01', bestRoute: [] } })
  if (url.includes('paraswap')) return json({}, 400)
  if (url.includes('kyberswap') && url.includes('/routes?')) return json({ data: { routeSummary: { amountOut: kyberOut, gasUsd: '0.01', gas: '200000', route: [] } } })
  if (url.includes('kyberswap')) return broken.includes('kyberswap') ? json({}, 400) : json({ data: { routerAddress: ROUTER_WHITELIST_BY_CHAIN[8453].kyberswap, data: `0xe21fd0e9${'0'.repeat(128)}`, value: '0', gas: 200_000 } })
  if (url.includes('llama.fi')) {
    const key = decodeURIComponent(url).match(/base:0x[0-9a-fA-F]{40}/)?.[0] ?? ''
    const isUsdc = key.toLowerCase().endsWith(USDC.address.slice(2).toLowerCase())
    return json({ coins: { [key]: { price: isUsdc ? 1 : 2490, decimals: isUsdc ? 6 : 18, symbol: 'X', timestamp: Math.floor(now / 1000), confidence: 0.99 } } })
  }
  throw new Error(`unexpected request in a test that must stay offline: ${url}`)
}

function quoteOf(...sources: Array<['velora' | 'kyberswap', string]>) {
  const m = fixtureMeta()
  const all = sources.map(([source, toAmount]) => ({ ...m.all[0], routes: [], meta: undefined, source, toAmount }))
  return { meta: taggedFixture({ best: all[0], all, fetchedAt: now }, '1', 8453, ETH, USDC), loading: false, error: null, countdown: 12, refresh: () => {} }
}

beforeEach(() => {
  resetFailedSources()
  resetAllCircuitBreakers()
  now = at('22:14:26')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vi.mocked(logSwapToSupabase).mockClear()
  h.sent = []
  h.toasts = []
  h.oraclePrice = null
  h.depeg = 'ok'
  depegWhileBuilding = null
  broken = ['velora']
  builds = []
  kyberOut = '2470000000'
  h.quote = quoteOf(['velora', '2487000000'], ['kyberswap', kyberOut])
  vi.stubGlobal('fetch', answer)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const settle = () => act(async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)) })
const click = async (el: HTMLElement) => { fireEvent.click(el); await settle() }
const dialogButton = (name: string) => within(screen.getByRole('dialog')).getByRole('button', { name })
const QUESTION = 'This route is no longer available'
const NO_ROUTE = 'No other route can do this trade right now.'

const cards = {
  v2: { Card: SwapCard, press: async () => { await click(screen.getByRole('button', { name: /Review swap|retry/ })); await click(dialogButton('Confirm & Sign')) } },
  v1: { Card: SwapBox, press: async () => { await click(screen.getByRole('button', { name: /^Swap$|retry/i })) } },
}

describe.each(['v2', 'v1'] as const)('[goal 199] %s: Velora quotes best on Base and cannot build', (ui) => {
  const { Card, press } = cards[ui]
  const open = () => {
    const { container } = render(<Card />)
    fireEvent.change(container.querySelector('input[inputmode="decimal"]') as HTMLInputElement, { target: { value: '1' } })
    return container.querySelector('input[inputmode="decimal"]') as HTMLInputElement
  }

  it('the next route pays less: one question, and Continue sends exactly the amount it named', async () => {
    open()
    await press()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByText(QUESTION)).toBeTruthy()
    // 2 487 quoted by Velora, 2 484.513 net of the 0.1% fee, against 2 470 built by KyberSwap
    expect(screen.getByTestId('new-route-body').textContent?.replace(/\s/g, ' ')).toBe('New route: KyberSwap. You receive 2 470.0000 USDC (0.58% less).')
    const shown = screen.getByTestId('new-route-body').textContent?.match(/You receive ([\d\s.]+) USDC/)?.[1].replace(/\s/g, '') ?? ''
    expect(h.sent).toHaveLength(0) // nothing reaches the wallet before the answer
    const go = dialogButton('Continue')
    fireEvent.click(go)
    fireEvent.click(go)
    await settle()
    expect(h.sent).toHaveLength(1)
    const { functionName, args } = decodeFunctionData({ abi: FEE_COLLECTOR_ABI, data: h.sent[0].data })
    expect(functionName).toBe('swapETHWithFee')
    expect(args?.[3]).toBe(deriveMinimumOutput(parseUnits(shown, 6).toString(), SLIPPAGE)) // its own minimum, from the amount on the question
    expect(vi.mocked(logSwapToSupabase).mock.calls[0][0]).toMatchObject({ source: 'kyberswap', amountOut: '2470000000' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.textContent).toContain('Switched to KyberSwap')
    expect(builds).toEqual(['velora', 'kyberswap'])
  })

  it('Cancel goes back to the card with the amount kept, and nothing is sent', async () => {
    const input = open()
    await press()
    expect(screen.getByText(QUESTION)).toBeTruthy()
    await click(dialogButton('Cancel'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(input.value).toBe('1')
    expect(h.sent).toHaveLength(0)
  })

  it('the next route pays the same or more: one press, straight to the wallet, and one line says it', async () => {
    kyberOut = '2486900000'
    h.quote = quoteOf(['velora', '2487000000'], ['kyberswap', kyberOut])
    open()
    await press()
    expect(h.sent).toHaveLength(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.textContent).toContain('Switched to KyberSwap')
  })

  it('no other route: what to do next, one button, and the amount is kept', async () => {
    broken = ['velora', 'kyberswap']
    const input = open()
    await press()
    const box = screen.getByRole('dialog')
    expect(box.textContent).toContain(NO_ROUTE)
    expect(box.textContent).toContain('Try again in a few minutes or change the amount.')
    expect(within(box).getAllByRole('button')).toHaveLength(1)
    expect(document.body.textContent).not.toContain('build 400')
    expect(h.toasts).not.toContain('Swap failed')
    await click(dialogButton('OK'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(input.value).toBe('1')
  })

  it('the new route is far from the oracle price: neither asked nor sent, the price check stops it as on a fresh swap', async () => {
    h.oraclePrice = 2490
    kyberOut = '2350000000' // 5.6% under the oracle; the accepted 2 487 was not
    h.quote = quoteOf(['velora', '2487000000'], ['kyberswap', kyberOut])
    open()
    await press()
    expect(screen.queryByText(QUESTION)).toBeNull()
    expect(h.sent).toHaveLength(0)
    expect(document.body.textContent).toContain('The price check stopped this swap.')
  })

  it.each([['block', '2470000000'], ['block', '2486900000'], ['unverified', '2470000000'], ['unverified', '2486900000']])('the depeg check says %s while the new route is built (%s): neither asked nor sent', async (verdict, out) => {
    kyberOut = out
    h.quote = quoteOf(['velora', '2487000000'], ['kyberswap', kyberOut])
    depegWhileBuilding = verdict
    open()
    await press()
    expect(builds).toEqual(['velora', 'kyberswap'])
    expect(screen.queryByText(QUESTION)).toBeNull()
    expect(h.sent).toHaveLength(0)
  })

  it('REPLAY of 22:14:26, 22:15:56, 22:18:26 and 22:22:56: every try ends on another route at the wallet, and no try asks Velora twice', async () => {
    const reachWallet = async () => {
      if (screen.queryByText(QUESTION)) return click(dialogButton('Continue'))
      const confirm = within(screen.getByRole('dialog')).getAllByRole('button').find((b) => /Confirm/.test(b.textContent ?? ''))
      await click(confirm as HTMLElement)
    }
    for (const [time, asked] of [['22:14:26', ['velora', 'kyberswap']], ['22:15:56', ['kyberswap']], ['22:18:26', ['kyberswap']], ['22:22:56', ['velora', 'kyberswap']]] as const) {
      now = at(time)
      builds = []
      h.sent = []
      open()
      await press()
      await reachWallet()
      expect([time, builds]).toEqual([time, asked])
      expect(h.sent).toHaveLength(1)
      cleanup() // the person starts again on the same tab: the memory is the tab's, not the card's
    }
  })
})
