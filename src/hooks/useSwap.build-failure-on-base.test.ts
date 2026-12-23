// @vitest-environment jsdom
/**
 * [goal 199 R1] DIAGNOSIS: what the site does when the best source on Base (8453) quotes and then fails to BUILD.
 *
 * The real useSwap talks to the real POST /api/swap (in process), which runs the real adapters, breaker, selector / router /
 * recipient / price checks. Mocked: the vendors' HTTP answers, the chain reads (sequencer, allowance, pre-swap simulation), the
 * rate limiter and the wallet. No request leaves the machine. Written against main at 4ab2dd3c (commit da3a3b1c changes no source);
 * where a later commit of goal 199 changed the answer on purpose, the test says what it was.
 */
import { act, renderHook } from '@testing-library/react'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const USER = '0x1111111111111111111111111111111111111111'
// The registry reads Base's FeeCollector when it loads; a stand-in address makes the chain active, as in production.
vi.hoisted(() => { process.env.NEXT_PUBLIC_BASE_FEE_COLLECTOR = '0x000000000000000000000000000000000000dEaD' })
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: USER }),
  useSendTransaction: () => ({ sendTransaction: () => {}, data: undefined, error: null, reset: () => {} }),
  useWaitForTransactionReceipt: () => ({ isSuccess: false }),
  useSignTypedData: () => ({ signTypedDataAsync: vi.fn() }),
}))
vi.mock('@/hooks/useChainId', () => ({ useActiveChainId: () => 8453, useQuoteChainId: () => 8453 }))
vi.mock('@/lib/chains/sequencer-check', async (orig) => ({ ...(await orig<object>()), isSequencerUp: async () => true }))
vi.mock('@/lib/chains/clients', async (orig) => ({ ...(await orig<object>()), getPublicClientForChain: () => ({ readContract: async () => 2n ** 200n }) }))
vi.mock('@/lib/swap-simulation', async (orig) => ({ ...(await orig<object>()), simulateSwapTx: async () => ({ success: true, simulated: true }) }))
vi.mock('@/lib/analytics', () => ({ logSwapToSupabase: vi.fn(), updateSwapStatus: vi.fn() }))
vi.mock('@/lib/wallet-activity-tracker', () => ({ trackWalletActivity: vi.fn() }))
vi.mock('@/lib/kv-rate-limiter', async (orig) => ({ ...(await orig<object>()), checkRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: 0 }) }))
vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/source-state-machine', () => ({ getAllStatuses: async () => [] }))

import { POST } from '@/app/api/swap/route'
import { getCircuitBreaker, resetAllCircuitBreakers } from '@/lib/adapters/circuit-breaker'
import { getChainTokenList } from '@/lib/chains/tokens'
import { ROUTER_WHITELIST_BY_CHAIN } from '@/lib/chains/routers'
import type { AggregatorName } from '@/lib/constants'
import { findToken, type Token } from '@/lib/tokens'
import { resetFailedSources } from '@/lib/failed-sources'
import { useSwap } from './useSwap'

const ETH = findToken('ETH') as Token
const USDC = getChainTokenList(8453).find((t) => t.symbol === 'USDC') as Token
const VELORA_OUT = '2487000000'
const KYBER_OUT = '2486000000'
const KYBER_CALLDATA = `0xe21fd0e9${'0'.repeat(128)}`
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let veloraError: unknown
let kyberBuild: () => Response
let kyberOut: string
/** The source of every POST /api/swap, in order: what the server's request log would show. */
let builds: string[]
let answers: Array<{ status: number; body: Record<string, unknown> }>

async function answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input)
  if (url === '/api/swap') {
    const body = String(init?.body)
    builds = [...builds, JSON.parse(body).source]
    const res = await POST(new NextRequest('http://localhost/api/swap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }))
    answers = [...answers, { status: res.status, body: await res.clone().json() }]
    return res
  }
  if (url.includes('paraswap') && url.includes('/prices')) return json({ priceRoute: { destAmount: VELORA_OUT, gasCost: '1', gasCostUSD: '0.01', bestRoute: [] } })
  if (url.includes('paraswap') && url.includes('/transactions/8453')) return json(veloraError, 400)
  if (url.includes('kyberswap') && url.includes('/routes?')) return json({ data: { routeSummary: { amountOut: kyberOut, gasUsd: '0.01', gas: '200000', route: [] } } })
  if (url.includes('kyberswap') && url.includes('/route/build')) return kyberBuild()
  if (url.includes('llama.fi')) {
    const key = decodeURIComponent(url).match(/base:0x[0-9a-fA-F]{40}/)?.[0] ?? ''
    const isUsdc = key.toLowerCase().endsWith(USDC.address.slice(2).toLowerCase())
    return json({ coins: { [key]: { price: isUsdc ? 1 : 2490, decimals: isUsdc ? 6 : 18, symbol: 'X', timestamp: Math.floor(Date.now() / 1000), confidence: 0.99 } } })
  }
  throw new Error(`unexpected request in a test that must stay offline: ${url}`)
}

beforeEach(() => {
  resetFailedSources() // each test is a new tab
  resetAllCircuitBreakers()
  veloraError = {}
  kyberBuild = () => json({ data: { routerAddress: ROUTER_WHITELIST_BY_CHAIN[8453].kyberswap, data: KYBER_CALLDATA, value: '0', gas: 200_000 } })
  kyberOut = KYBER_OUT
  builds = []
  answers = []
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vi.stubGlobal('fetch', answer)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const swapHook = (kyber = KYBER_OUT) => renderHook(() => useSwap(ETH, USDC, '1', 0.5, { velora: VELORA_OUT, kyberswap: kyber })).result
const press = (hook: ReturnType<typeof swapHook>, fallbacks: AggregatorName[]) => act(async () => { await hook.current.execute('velora', fallbacks, undefined, { source: 'velora', receive: '2 487.0000' }) })
const warnings = () => vi.mocked(console.warn).mock.calls.flat().join('\n')

describe('[goal 199 R1] Velora quotes best on Base and answers 400 to the build', () => {
  it('step 1: /api/swap answers 502 with the vendor status as text and no code', async () => {
    await press(swapHook(), [])
    expect(answers).toEqual([{ status: 502, body: { error: 'Velora tx 400' } }])
  })

  it('step 2: with another source quoted the site WALKS: one press, two builds, the new route ready to sign', async () => {
    const hook = swapHook()
    await press(hook, ['kyberswap'])
    expect(builds).toEqual(['velora', 'kyberswap'])
    expect(answers.map((a) => a.status)).toEqual([502, 200])
    expect(hook.current.status).toBe('confirming')
    expect(hook.current.pendingSwap?.source).toBe('kyberswap')
    expect(hook.current.fallbackNotice).toMatchObject({ from: 'velora', to: 'kyberswap' })
  })

  it('(a) possible: no other source quoted the pair, the person reads "Velora tx 400" and no next step', async () => {
    const hook = swapHook()
    await press(hook, [])
    expect(builds).toEqual(['velora'])
    expect(hook.current.status).toBe('error')
    expect(hook.current.errorMessage).toBe('Velora tx 400')
  })

  it('(b) possible: the other source fails too, and then the server receives a build for EACH source per press', async () => {
    kyberBuild = () => json({}, 400)
    const hook = swapHook()
    await press(hook, ['kyberswap'])
    expect(builds).toEqual(['velora', 'kyberswap'])
    expect(hook.current.errorMessage).toBe('KyberSwap build 400')
  })

  it('(c) not this error: an allowance text from Velora stops the walk, but the breaker does not log it as "HttpError 400"', async () => {
    veloraError = { error: 'Insufficient allowance' }
    const hook = swapHook()
    for (let i = 0; i < 3; i++) await press(hook, ['kyberswap'])
    expect(builds).toEqual(['velora', 'velora', 'velora'])
    expect(warnings()).toContain('[CB] velora:8453: CLOSED → OPEN (3 consecutive failures) — UpstreamError')
  })

  it('(d) R2: the failure is remembered, so the next press starts on the next route (main asked Velora again)', async () => {
    const hook = swapHook()
    await press(hook, ['kyberswap'])
    act(() => hook.current.reset())
    await press(hook, ['kyberswap'])
    expect(builds).toEqual(['velora', 'kyberswap', 'kyberswap'])
  })

  it('R2: a failure right before the press is remembered even when every route failed: nothing is asked twice', async () => {
    kyberBuild = () => json({}, 400)
    const hook = swapHook()
    await press(hook, ['kyberswap'])
    await press(hook, ['kyberswap'])
    expect(builds).toEqual(['velora', 'kyberswap'])
    expect(hook.current.errorMessage).toBe('No other route can do this trade right now. Try again in a few minutes or change the amount.')
  })

  it('R4: with no other route the hook says so, and keeps the reason', async () => {
    const hook = swapHook()
    await press(hook, [])
    expect(hook.current.noOtherRoute).toBe(true)
    expect(hook.current.errorMessage).toBe('Velora tx 400')
  })

  it('R4: the built route is compared with the accepted one net of the same 0.1% fee', async () => {
    // A build answers the amount after our 0.1% fee, a quote before it. Velora 2 487.00 quoted = 2 484.513 net.
    const compare = async (kyber: string) => {
      resetFailedSources()
      kyberOut = kyber
      const hook = swapHook(kyber)
      await press(hook, ['kyberswap'])
      expect(hook.current.routeSwitch).toMatchObject({ from: 'velora', to: 'kyberswap', toAmount: hook.current.pendingSwap?.swapToAmount })
      return hook.current.routeSwitch?.lessPercent
    }
    expect(await compare('2484513000')).toBeNull() // the same
    expect(await compare('2490000000')).toBeNull() // more
    expect(await compare('2484400000')).toBeNull() // 0.0045% less: counts as the same
    expect(await compare('2480000000')).toBe('0.18%')
  })

  it('R2: after 5 minutes Velora is asked again', async () => {
    const hook = swapHook()
    await press(hook, ['kyberswap'])
    const later = Date.now() + 5 * 60_000 + 1
    vi.spyOn(Date, 'now').mockReturnValue(later)
    await press(hook, ['kyberswap'])
    expect(builds).toEqual(['velora', 'kyberswap', 'velora', 'kyberswap'])
  })

  it('R2: a review closed while the route is still being built shows nothing afterwards', async () => {
    let release = () => {}
    const held = new Promise<void>((r) => { release = r })
    const build = kyberBuild
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const res = await answer(input, init)
      if (String(input) === '/api/swap' && String(init?.body).includes('kyberswap')) await held
      return res
    })
    kyberBuild = build
    const hook = swapHook()
    let pressed: Promise<void> = Promise.resolve()
    act(() => { pressed = hook.current.execute('velora', ['kyberswap']) })
    await vi.waitFor(() => expect(builds).toEqual(['velora', 'kyberswap']))
    act(() => hook.current.reset())
    release()
    await act(async () => { await pressed })
    expect(hook.current.status).toBe('idle')
    expect(hook.current.pendingSwap).toBeNull()
  })

  it('the breaker line of 22:14:26 needs three failed builds in a row on one server instance', async () => {
    const hook = swapHook()
    const pressInANewTab = async () => { resetFailedSources(); await press(hook, []) } // one tab no longer asks a failed source twice (R2)
    for (let i = 0; i < 2; i++) await pressInANewTab()
    expect(warnings()).not.toContain('[CB]') // two failures log nothing
    await pressInANewTab()
    expect(getCircuitBreaker('velora:8453').getState()).toBe('OPEN')
    expect(warnings()).toContain('[CB] velora:8453: CLOSED → OPEN (3 consecutive failures) — HttpError 400')
  })
})
