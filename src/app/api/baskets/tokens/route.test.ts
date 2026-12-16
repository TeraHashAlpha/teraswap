/**
 * [goal 180] GET /api/baskets/tokens through the real handler: the real trust registry and capability reader, with the
 * chain's `tokenUsdFeeds` answers and the keeper's row stubbed.
 */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const mockRate = vi.fn(async (..._args: unknown[]) => ({ allowed: true, remaining: 9, resetAt: Date.now() + 60_000 }))
vi.mock('@/lib/kv-rate-limiter', async () => ({
  ...(await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')),
  checkRateLimitWithin: (...args: unknown[]) => mockRate(...args),
}))

const chain = vi.hoisted(() => ({
  executor: '0x686b4f812291F4De238E59ED00BA6dD6129e60a0' as string | null,
  refused: new Set<string>(),
  onlyAnswers: null as Set<string> | null,
  down: false,
  asked: [] as string[],
}))
vi.mock('@/lib/order-engine/config', async () => ({
  ...(await vi.importActual<typeof import('@/lib/order-engine/config')>('@/lib/order-engine/config')),
  getOrderExecutorV3: (id: number) => (id === 8453 ? chain.executor : null),
}))
vi.mock('@/lib/chains/clients', () => ({
  getPublicClientForChain: () => ({
    readContract: async ({ args }: { args: readonly unknown[] }) => {
      const token = String(args[0]).toLowerCase()
      chain.asked.push(token)
      if (chain.down || (chain.onlyAnswers && !chain.onlyAnswers.has(token))) throw new Error('rpc down')
      return chain.refused.has(token)
        ? ['0x0000000000000000000000000000000000000000', 0, 0, 0n, false]
        : ['0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70', 8, 18, 3600n, true]
    },
  }),
}))

const db = vi.hoisted(() => ({ row: null as Record<string, unknown> | null }))
vi.mock('@/lib/supabase', () => ({
  getSupabase: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: db.row, error: null }) }) }) }) }),
}))

import { GET } from './route'
import { resetTrustRegistryForTests } from '@/lib/order-engine/trust-class'
import registrations from '@/config/dca-feed-registrations.json'
import { getChainConfig } from '@/lib/chains/registry'
import { validateEnv } from '@/lib/env-validation'
import { BAND_DEFAULT_BPS, BAND_WARNING_BPS, CADENCES_S, MIN_CYCLES, SPLITS } from '@/lib/basket/params'

const ROWS = registrations.chains['8453'].rows
const addressOf = (symbol: string) => ROWS.find((r) => r.symbol === symbol)!.token.toLowerCase()
const USDC = getChainConfig(8453).tokens.USDC.toLowerCase()
const DAI = getChainConfig(8453).tokens.DAI.toLowerCase()

/** Today's enabled Base rows without the token sold. A feed batch that enables a row updates this list. */
const LEGS = ['AAVE', 'AERO', 'COMP', 'EURC', 'LINK', 'MORPHO', 'USDS', 'USDT', 'VIRTUAL', 'VVV', 'WETH', 'YFI', 'ZRO', 'cbBTC', 'cbETH']

interface Body {
  tokenIn: { address: string; symbol: string; decimals: number }
  legs: { address: string; symbol: string; decimals: number; peg: string | null }[]
  capability: { capable: boolean; reason: string | null }
  enabled: boolean
  params: Record<string, unknown>
  error?: string
}
const call = async (query = '?chainId=8453') => {
  const res = await GET(new NextRequest(`http://localhost/api/baskets/tokens${query}`))
  return { status: res.status, cache: res.headers.get('cache-control'), body: (await res.json()) as Body }
}
const symbols = (b: Body) => b.legs.map((l) => l.symbol).sort()

const ENV0 = { ...process.env }
beforeEach(() => {
  resetTrustRegistryForTests()
  mockRate.mockClear()
  chain.executor = '0x686b4f812291F4De238E59ED00BA6dD6129e60a0'
  chain.refused.clear()
  chain.onlyAnswers = null
  chain.down = false
  chain.asked = []
  db.row = { basket_capable: true, basket_capable_at: new Date().toISOString(), paused: null }
  delete process.env.BASKET_DCA_ENABLED
})
afterEach(() => { process.env = { ...ENV0 } })

describe('GET /api/baskets/tokens', () => {
  it('16 enabled rows give 15 legs: USDC is the token sold', async () => {
    expect(ROWS.filter((r) => r.enabled === true)).toHaveLength(16)
    const { status, cache, body } = await call()
    expect(status).toBe(200)
    expect(cache).toBe('public, max-age=60')
    expect(body.tokenIn).toEqual({ address: USDC, symbol: 'USDC', decimals: 6 })
    expect(body.legs).toHaveLength(15)
    expect(symbols(body)).toEqual(LEGS)
    expect(Object.keys(body).sort()).toEqual(['capability', 'enabled', 'legs', 'params', 'tokenIn'])
  })

  it('each leg carries its row\'s address and decimals and its peg by symbol', async () => {
    const { body } = await call()
    for (const leg of body.legs) {
      const row = ROWS.find((r) => r.symbol === leg.symbol && r.enabled === true)!
      expect(Object.keys(leg).sort()).toEqual(['address', 'decimals', 'peg', 'symbol'])
      expect([leg.address, leg.decimals]).toEqual([row.token.toLowerCase(), row.tokenDecimals])
    }
    expect(Object.fromEntries(body.legs.filter((l) => l.peg !== null).map((l) => [l.symbol, l.peg]))).toEqual({ EURC: 'eur', USDS: 'usd', USDT: 'usd' })
  })

  it('no address in upper case', async () => {
    const { body } = await call()
    for (const { address } of [body.tokenIn, ...body.legs]) expect(address).toMatch(/^0x[0-9a-f]{40}$/)
  })

  it('DAI is absent: the chain would confirm it, but it has no row', async () => {
    const { body } = await call()
    expect(ROWS.some((r) => r.token.toLowerCase() === DAI)).toBe(false)
    expect(body.legs.map((l) => l.address)).not.toContain(DAI)
  })

  it('a row that is not enabled is absent even when the chain confirms it', async () => {
    const off = ROWS.filter((r) => r.enabled !== true).map((r) => r.token.toLowerCase())
    expect(off.length).toBeGreaterThan(0)
    const { body } = await call()
    expect(chain.asked).toEqual(expect.arrayContaining(off))
    for (const address of off) expect(body.legs.map((l) => l.address)).not.toContain(address)
  })

  it('a row the chain refuses is absent', async () => {
    chain.refused.add(addressOf('AERO'))
    const { status, body } = await call()
    expect(status).toBe(200)
    expect(symbols(body)).toEqual(LEGS.filter((s) => s !== 'AERO'))
  })

  it('a row the chain did not answer for is absent', async () => {
    chain.onlyAnswers = new Set([USDC, addressOf('WETH'), addressOf('cbBTC')])
    const { body } = await call()
    expect(symbols(body)).toEqual(['WETH', 'cbBTC'])
  })

  it.each([
    ['every read fails', () => { chain.down = true }],
    ['no V3 executor is configured', () => { chain.executor = null }],
    ['only the token sold is confirmed', () => { chain.onlyAnswers = new Set([USDC]) }],
  ])('the registry cannot be read (%s): 503, never a list from the file alone', async (_name, arrange) => {
    arrange()
    const { status, cache, body } = await call()
    expect(status).toBe(503)
    expect(cache).toBe('no-store')
    expect(Object.keys(body)).toEqual(['error'])
  })

  it.each(['', '?chainId=1', '?chainId=42161', '?chainId=8453.0', '?chainId=0x2105', '?chainId=abc'])('any chain but Base (%p): 400', async (query) => {
    const { status } = await call(query)
    expect(status).toBe(400)
    expect(chain.asked).toEqual([])
  })

  it('carries the capability reader\'s answer', async () => {
    expect((await call()).body.capability).toEqual({ capable: true, reason: null })
    db.row = { basket_capable: true, basket_capable_at: new Date(Date.now() - 3_600_000).toISOString(), paused: null }
    expect((await call()).body.capability).toEqual({ capable: false, reason: 'stale' })
    db.row = null
    expect((await call()).body.capability).toEqual({ capable: false, reason: 'no-row' })
  })

  it.each([[undefined, false], ['', false], ['1', false], ['TRUE', false], [' true', false], ['false', false], ['true', true]])(
    'enabled with BASKET_DCA_ENABLED=%p is %p',
    async (value, expected) => {
      if (value === undefined) delete process.env.BASKET_DCA_ENABLED
      else process.env.BASKET_DCA_ENABLED = value
      expect((await call()).body.enabled).toBe(expected)
    },
  )

  it('params are the shared ones', async () => {
    const { body } = await call()
    expect(body.params).toEqual({
      splits: SPLITS,
      cadencesS: CADENCES_S,
      minCycles: MIN_CYCLES,
      bandDefaultBps: BAND_DEFAULT_BPS,
      bandWarningBps: BAND_WARNING_BPS,
    })
  })

  it('limits per client on its own bucket, and reads nothing when refused', async () => {
    await call()
    expect(mockRate).toHaveBeenCalledTimes(1)
    const [key, limit, windowMs] = mockRate.mock.calls[0]
    expect(String(key)).toMatch(/^baskets-tokens:[^.:]+/)
    expect([limit, windowMs]).toEqual([30, 60_000])
    chain.asked = []
    mockRate.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: 1 })
    const refused = await call()
    expect(refused.status).toBe(429)
    expect(chain.asked).toEqual([])
  })

  it('BASKET_DCA_ENABLED is an optional server name: in the template with no value, never an error when unset', () => {
    const template = readFileSync(path.resolve(__dirname, '../../../../../.env.example'), 'utf8')
    expect(template.split('\n').filter((l) => l.startsWith('BASKET_DCA_ENABLED'))).toEqual(['BASKET_DCA_ENABLED='])
    const { errors, warnings } = validateEnv()
    expect(errors.join('\n')).not.toContain('BASKET_DCA_ENABLED')
    expect(warnings.join('\n')).toContain('Optional env var not set: BASKET_DCA_ENABLED')
  })
})
