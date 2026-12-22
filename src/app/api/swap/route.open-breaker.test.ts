/**
 * [goal 199 R3] A source whose breaker is open on the swap's chain: is it still ranked, and is a visitor's swap its test request?
 * The real POST /api/swap and GET / POST /api/quote, the real breaker and adapters. The vendors' HTTP answers, the shared cache,
 * the limiter and the sequencer read are mocked; no request leaves the machine.
 */
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.NEXT_PUBLIC_BASE_FEE_COLLECTOR = '0x000000000000000000000000000000000000dEaD' })
const cache = vi.hoisted(() => ({ value: null as unknown }))
vi.mock('@/lib/kv', () => ({ kv: { get: async () => cache.value, set: async () => 'OK' } }))
vi.mock('@/lib/chains/sequencer-check', async (orig) => ({ ...(await orig<object>()), isSequencerUp: async () => true }))
vi.mock('@/lib/kv-rate-limiter', async (orig) => {
  const ok = async () => ({ allowed: true, remaining: 9, resetAt: 0 })
  return { ...(await orig<object>()), checkRateLimit: ok, checkRateLimitWithin: ok }
})
vi.mock('@/lib/circuit-breaker', () => ({ isSystemHalted: async () => false }))
vi.mock('@/lib/source-state-machine', () => ({ getAllStatuses: async () => [] }))
vi.mock('@/lib/quote-build-monitor', async (orig) => ({ ...(await orig<object>()), recordQuoteBuildAttempt: () => {} }))

import { GET, POST as POST_QUOTE } from '@/app/api/quote/route'
import { getCircuitBreaker, resetAllCircuitBreakers } from '@/lib/adapters/circuit-breaker'
import { _internal } from '@/lib/meta-quote-cache'
import { clearQuoteCache } from '@/lib/quote-cache'
import { getChainTokenList } from '@/lib/chains/tokens'
import { findToken, type Token } from '@/lib/tokens'
import { POST } from './route'

const ETH = findToken('ETH') as Token
const USDC = getChainTokenList(8453).find((t) => t.symbol === 'USDC') as Token
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const q = (source: string, toAmount: string) => ({ source, toAmount, estimatedGas: 1, gasUsd: 0.01, routes: [] })
/** Builds that reached Velora. */
let veloraBuilds: number
let now: number

beforeEach(() => {
  resetAllCircuitBreakers()
  _internal.localQuoteDampenerCache.clear()
  clearQuoteCache()
  cache.value = null
  veloraBuilds = 0
  now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('paraswap') && url.includes('/transactions/')) {
      veloraBuilds++
      return json({}, 400)
    }
    if (url.includes('paraswap')) return json({ priceRoute: { destAmount: '2487000000', gasCost: '1', gasCostUSD: '0.01', bestRoute: [] } })
    if (url.includes('kyberswap')) return json({ data: { routeSummary: { amountOut: '2486000000', gasUsd: '0.01', gas: '200000', route: [] } } })
    return json({}, 500)
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const velora = () => getCircuitBreaker('velora:8453')
const open = () => { for (let i = 0; i < 3; i++) velora().onFailure(new Error('Velora tx 400')) }
const amount = 10n ** 18n
const params = () => ({ src: ETH.address, dst: USDC.address, amount: String(amount), srcDecimals: '18', dstDecimals: '6', chainId: '8453' })
const getQuote = async () => (await GET(new NextRequest(`http://localhost/api/quote?${new URLSearchParams(params())}`))).json()
const postQuote = async () => (await POST_QUOTE(new NextRequest('http://localhost/api/quote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...params(), chainId: 8453, srcDecimals: 18, dstDecimals: 6 }) }))).json()
const sources = (m: { all: Array<{ source: string }> }) => m.all.map((x) => x.source)
async function build(extra: object = {}) {
  const res = await POST(new NextRequest('http://localhost/api/swap', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...params(), chainId: 8453, source: 'velora', from: '0x1111111111111111111111111111111111111111', slippage: 0.5, srcDecimals: 18, dstDecimals: 6, ...extra }),
  }))
  return { status: res.status, body: await res.json() }
}
const WALK_NOW = { status: 503, body: { error: 'This route is not available right now.', code: 'SOURCE_UNAVAILABLE' } }

describe('[goal 199 R3] /api/quote with Velora\'s breaker open on Base', () => {
  it('control: closed, Velora ranks best', async () => {
    expect(sources(await getQuote())[0]).toBe('velora')
  })

  it('a fresh quote leaves it out (already so on main)', async () => {
    open()
    const m = await getQuote()
    expect(m.best.source).toBe('kyberswap')
    expect(sources(m)).not.toContain('velora')
  })

  it.each([['GET', getQuote], ['POST', postQuote]] as const)('%s: a shared cached quote from before the failures does not rank it best either', async (_, quote) => {
    const all = [q('velora', '2487000000'), q('kyberswap', '2486000000')]
    cache.value = { best: all[0], all, fetchedAt: now }
    expect((await quote()).best.source).toBe('velora') // control: closed
    open()
    const m = await quote()
    expect(m.best.source).toBe('kyberswap')
    expect(sources(m)).toEqual(['kyberswap'])
    expect((cache.value as { all: unknown[] }).all).toHaveLength(2) // the shared value is not edited
  })

  it('the 3 s cache of one server instance does not rank it best either', async () => {
    expect((await getQuote()).best.source).toBe('velora')
    open()
    expect((await getQuote()).best.source).toBe('kyberswap')
  })

  it('reading a cached quote is not the test request: the breaker stays open after its cooldown', async () => {
    const all = [q('velora', '2487000000'), q('kyberswap', '2486000000')]
    cache.value = { best: all[0], all, fetchedAt: now }
    open()
    now += 61_000
    expect((await getQuote()).best.source).toBe('kyberswap')
    expect(velora().getState()).toBe('OPEN')
  })

  it('after the cooldown a QUOTE is the test request, and a good quote closes the breaker (already so on main)', async () => {
    open()
    now += 61_000
    await getQuote()
    expect(velora().getState()).toBe('CLOSED')
    expect(veloraBuilds).toBe(0)
  })
})

describe('[goal 199 R3] /api/swap with Velora\'s breaker open on Base', () => {
  it('the visitor has another source: "walk now", without asking Velora, during the cooldown and after it', async () => {
    open()
    expect(await build({ hasAlternative: true })).toEqual(WALK_NOW)
    now += 61_000
    expect(await build({ hasAlternative: true })).toEqual(WALK_NOW)
    expect(velora().getState()).toBe('OPEN')
    expect(veloraBuilds).toBe(0)
  })

  it('half open: the visitor is not the test request either', async () => {
    open()
    now += 61_000
    velora().isOpen() // someone's quote is testing it right now
    expect(velora().getState()).toBe('HALF_OPEN')
    expect(await build({ hasAlternative: true })).toEqual(WALK_NOW)
    expect(veloraBuilds).toBe(0)
  })

  it('no other source, or a caller that does not say so (the keeper): as on main, the build is tried once the cooldown ends', async () => {
    open()
    expect((await build()).status).toBe(502)
    expect(veloraBuilds).toBe(0)
    now += 61_000
    expect(await build()).toEqual({ status: 502, body: { error: 'Velora tx 400' } })
    expect(veloraBuilds).toBe(1)
    now += 61_000
    expect((await build({ hasAlternative: 'yes' })).status).toBe(502) // only the boolean true counts
    expect(veloraBuilds).toBe(2)
  })

  it('closed: the flag changes nothing', async () => {
    expect((await build({ hasAlternative: true })).body).toEqual({ error: 'Velora tx 400' })
    expect(veloraBuilds).toBe(1)
  })

  it('open on Base is not open on Arbitrum: the breaker is the chain\'s own', async () => {
    open()
    await build({ hasAlternative: true, chainId: 42161 })
    expect(velora().getState()).toBe('OPEN')
    expect((await build({ hasAlternative: true })).status).toBe(503)
  })
})
