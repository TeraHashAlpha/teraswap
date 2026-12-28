// @vitest-environment jsdom
/**
 * [goal 200 R1] INVENTORY: what the SITE can submit and what POST /api/orders ACCEPTS, per chain, executor version and kind.
 *
 * SITE. A kind can be submitted when its panel is mounted: `isDcaLive(chain)` for DCA (src/app/page.tsx, src/app/swap/page.tsx,
 * src/ui/v2/shell/AppShell.tsx), `isLimitLive(chain)` for Limit and Take-Profit (the two v1 pages; the new interface always
 * says "Soon"), never for Stop-Loss (ConditionalOrderPanel.tsx refuses it). For a mounted panel the order is then REALLY
 * made: the panel's draft goes through the real useOrderEngine (freeze, sign with a real key, POST) and the version is
 * read from the body it posts. The draft is buildDcaDraft, which dca-card.test.tsx proves equal to the old panel's.
 *
 * API. The real route, a correctly signed order in each cell; accepted = 201 and one row given to the creation function.
 *
 * Environment names that decide the site grid: NEXT_PUBLIC_DCA_ENABLED, NEXT_PUBLIC_LIMIT_ENABLED,
 * NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE / _ARBITRUM, NEXT_PUBLIC_BASE_FEE_COLLECTOR, NEXT_PUBLIC_ARBITRUM_FEE_COLLECTOR.
 * "Production" below = DCA on, Limit off, both L2s configured (what the site shows; the values are the owner's to confirm).
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS', '')
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', `0x${'a3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_ARBITRUM', `0x${'a4'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_BASE_FEE_COLLECTOR', `0x${'c3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_ARBITRUM_FEE_COLLECTOR', `0x${'c4'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_DCA_MIN_CHUNK_USD', '')
  vi.stubEnv('SUPABASE_URL', 'https://db.example.invalid')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-for-tests')
})
const h = vi.hoisted(() => ({
  chainId: 8453,
  address: '',
  sign: null as null | ((typed: never) => Promise<string>),
  tier: 'onchain-feed',
  decimals: new Map<string, number>(), // [goal 201 R2] what the chain answers for the sweep's tokens, by `chain:address`
}))

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: h.address }),
  useChainId: () => h.chainId,
  useSwitchChain: () => ({ switchChainAsync: vi.fn() }),
  useSignTypedData: () => ({ signTypedDataAsync: (typed: never) => h.sign!(typed) }),
  useWriteContract: () => ({ writeContractAsync: vi.fn() }),
  useReadContract: () => ({ data: 5n, isLoading: false, refetch: async () => ({}) }),
}))
vi.mock('@supabase/supabase-js', async () => {
  const { memoryDb } = await import('@/test-utils/site-order-requests')
  return { createClient: () => memoryDb() }
})
vi.mock('@/lib/kv-rate-limiter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/kv-rate-limiter')>()
  const allow = async () => ({ allowed: true, remaining: 9, resetAt: 0 })
  return { ...actual, checkRateLimit: allow, checkRateLimitWithin: allow }
})
vi.mock('@/lib/dca-freeze', () => ({ getDcaFreezeState: async () => ({ frozen: false }) }))
vi.mock('@/lib/order-engine/token-on-chain', () => ({ checkTokenOnChain: async () => ({ onChain: true }) }))
vi.mock('@/lib/order-engine/dca-floor-tier', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/order-engine/dca-floor-tier')>()),
  classifyDcaFloor: async () => h.tier,
}))
vi.mock('@/lib/defillama', () => ({
  fetchDefiLlamaPrice: async () => ({ price: 1, symbol: 'X', timestamp: 0, confidence: 1 }),
}))
vi.mock('@/lib/chainlink', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/chainlink')>()),
  computeTokenAmountUsd: async () => null,
  // the decimals of the two tokens these orders use: USDC 6, WETH 18
  fetchErc20Decimals: async (address: string, chainId: number) => {
    const { getWrappedNative } = await import('@/lib/chains/registry')
    const known = h.decimals.get(`${chainId}:${address.toLowerCase()}`)
    if (known !== undefined) return known
    return address.toLowerCase() === getWrappedNative(chainId).toLowerCase() ? 18 : 6
  },
}))

import { POST } from '@/app/api/orders/route'
import { useOrderEngine } from '@/hooks/useOrderEngine'
import { isDcaLive } from '@/lib/dca-launch'
import {
  isLimitLive, getDefaultRouter, getOrderExecutorV3, getCanonicalRouteRouter, buildCanonicalRoute, OrderType, PriceCondition,
  DCA_INTERVAL_PRESETS, DCA_TOTAL_PRESETS, EXPIRY_PRESETS, type CreateOrderConfig,
} from '@/lib/order-engine'
import { customIntervalSeconds } from '@/lib/order-engine/dca-custom'
import { dcaScheduleFitsExpiry } from '@/lib/order-engine/dca-creation-guard'
import { buildDcaDraft, type DraftInput } from '@/ui/v2/dca/dca-model'
import { getCanonicalUsdc, getFullCatalog } from '@/lib/chains/tokens'
import { getWrappedNative } from '@/lib/chains/registry'
import { NATIVE_ETH } from '@/lib/constants'
import {
  CHAINS, KINDS, VERSIONS, NOW_MS, SOME_FEED, account, dec22Orders, memory, orderRequest, resetMemory, signedOrder,
  type Body, type Kind,
} from '@/test-utils/site-order-requests'

const signer = account('site-wallet')
let posted: Body[] = []

beforeAll(() => {
  h.address = signer.address
  h.sign = (typed) => signer.signTypedData(typed)
})
afterAll(() => vi.unstubAllEnvs())
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW_MS)
  vi.stubEnv('NEXT_PUBLIC_DCA_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_LIMIT_ENABLED', '')
  h.tier = 'onchain-feed'
  resetMemory()
  posted = []
  for (const f of ['warn', 'error', 'log'] as const) vi.spyOn(console, f).mockImplementation(() => {})
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST' || url !== '/api/orders') return new Response(JSON.stringify({ orders: [] }))
    const body = JSON.parse(String(init.body)) as Body
    posted = [...posted, body]
    return POST(orderRequest(body))
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The panel's config through the REAL hook: freeze, sign, POST. Returns the body the browser sent. */
async function submitFromSite(chainId: number, config: CreateOrderConfig): Promise<Body> {
  h.chainId = chainId
  const before = posted.length
  const { result, unmount } = renderHook(() => useOrderEngine())
  await act(async () => { await result.current.createOrder(config) })
  await act(async () => { await result.current.confirmOrder() })
  await waitFor(() => expect(posted.length).toBe(before + 1))
  unmount()
  return posted[before]
}

const token = (chainId: number, which: 'weth' | 'usdc') =>
  which === 'usdc'
    ? { address: getCanonicalUsdc(chainId)!.address as string, symbol: 'USDC', decimals: 6 }
    : { address: getWrappedNative(chainId) as string, symbol: 'WETH', decimals: 18 }

/** What the DCA panel hands createOrder; `maxSlippageBps` only when a v3 executor resolves (its `v3Enabled`). */
function dcaDraft(chainId: number, o: Partial<DraftInput> = {}) {
  return buildDcaDraft({
    tokenIn: token(chainId, 'weth'), tokenOut: token(chainId, 'usdc'), amountIn: '1000000000000000000', minAmountOut: '2900000000',
    ...(getOrderExecutorV3(chainId) !== null ? { maxSlippageBps: 300 } : {}),
    expirySeconds: 30 * 86_400, router: getDefaultRouter(chainId)!.address, priceInUsd: 3000, dcaInterval: 86_400, dcaTotal: 10,
    ...o,
  })
}
/** What LimitOrderPanel / ConditionalOrderPanel hand createOrder when their gate is open: a pinned canonical route on v3. */
function pinnedDraft(chainId: number, kind: Kind): CreateOrderConfig {
  const [tokenIn, tokenOut] = [token(chainId, 'weth'), token(chainId, 'usdc')]
  const route = buildCanonicalRoute({
    tokenIn: tokenIn.address as `0x${string}`, tokenOut: tokenOut.address as `0x${string}`,
    amountIn: 10n ** 18n, minAmountOut: 2_900_000_000n, feeTier: 500,
    router: getCanonicalRouteRouter(chainId)!.address, recipient: getOrderExecutorV3(chainId)!,
  })
  return {
    tokenIn, tokenOut, amountIn: '1000000000000000000', minAmountOut: '2900000000',
    orderType: kind === 'limit' ? OrderType.LIMIT : OrderType.STOP_LOSS, condition: PriceCondition.ABOVE,
    targetPrice: '300000000000', priceFeed: SOME_FEED, expirySeconds: 86_400,
    router: route.router, routerDataHash: route.routerDataHash, routerData: route.routerData, maxSlippageBps: 300,
  }
}

const cell = (chainId: number, version: number, kind: Kind) => `${chainId} v${version} ${kind}`

async function siteGrid(): Promise<string[]> {
  let cells: string[] = []
  for (const chainId of CHAINS) {
    for (const kind of KINDS) {
      const mounted = kind === 'dca' ? isDcaLive(chainId) : kind !== 'stop-loss' && isLimitLive(chainId)
      if (!mounted) continue
      const body = await submitFromSite(chainId, kind === 'dca' ? dcaDraft(chainId) : pinnedDraft(chainId, kind))
      cells = [...cells, cell(chainId, body.maxSlippageBps === undefined ? 2 : 3, kind)]
    }
  }
  return cells
}

async function apiGrid(): Promise<string[]> {
  let cells: string[] = []
  for (const chainId of CHAINS) {
    for (const version of VERSIONS) {
      for (const kind of KINDS) {
        resetMemory()
        const res = await POST(orderRequest(await signedOrder(chainId, version, kind)))
        expect(memory.rows.length, cell(chainId, version, kind)).toBe(res.status === 201 ? 1 : 0)
        if (res.status === 201) cells = [...cells, cell(chainId, version, kind)]
      }
    }
  }
  return cells
}

const SITE_PRODUCTION = ['8453 v3 dca', '42161 v3 dca']
const SITE_LIMIT_ON = ['8453 v3 limit', '8453 v3 take-profit', '8453 v3 dca', '42161 v3 dca']

describe('what the site can submit [goal 200 R1]', () => {
  it('production configuration: a v3 DCA on Base and on Arbitrum, nothing else', async () => {
    expect(await siteGrid()).toEqual(SITE_PRODUCTION)
  }, 30_000)

  it('with NEXT_PUBLIC_LIMIT_ENABLED on: also v3 Limit and Take-Profit on Base', async () => {
    vi.stubEnv('NEXT_PUBLIC_LIMIT_ENABLED', 'true')
    expect(await siteGrid()).toEqual(SITE_LIMIT_ON)
  }, 30_000)

  it('with NEXT_PUBLIC_DCA_ENABLED off: nothing', async () => {
    vi.stubEnv('NEXT_PUBLIC_DCA_ENABLED', '')
    expect(await siteGrid()).toEqual([])
  })

  it('a mounted DCA panel always has a v3 executor, so it never signs v2', () => {
    for (const chainId of [...CHAINS, 10, 137, 11155111]) {
      if (isDcaLive(chainId)) expect(getOrderExecutorV3(chainId), String(chainId)).not.toBeNull()
    }
  })
})

const KIND_REFUSED = { error: 'This kind of order is not available on this network.', code: 'order_kind_not_available' }

/** R1 measured 8 more cells on main: v2 limit, take-profit and DCA on Ethereum and Base, v3 limit and take-profit on Base. */
describe('what POST /api/orders accepts [goal 200 R2]', () => {
  it('production configuration: the site grid, no more', async () => {
    expect((await apiGrid()).sort()).toEqual([...SITE_PRODUCTION].sort())
  }, 30_000)

  it('opens with NEXT_PUBLIC_LIMIT_ENABLED, as the site does', async () => {
    vi.stubEnv('NEXT_PUBLIC_LIMIT_ENABLED', 'true')
    expect((await apiGrid()).sort()).toEqual([...SITE_LIMIT_ON].sort())
  }, 30_000)

  it('closes with NEXT_PUBLIC_DCA_ENABLED, as the site does', async () => {
    vi.stubEnv('NEXT_PUBLIC_DCA_ENABLED', '')
    expect(await apiGrid()).toEqual([])
  }, 30_000)

  it('the four orders of 22 Dec 2026: refused by kind, no database call at all', async () => {
    for (const { name, body } of await dec22Orders()) {
      resetMemory()
      const res = await POST(orderRequest(body))
      expect({ name, status: res.status, body: await res.json(), calls: memory.calls }).toEqual({ name, status: 400, body: KIND_REFUSED, calls: [] })
    }
  })

  it('each kind the API took and the site does not offer: 400 with the code, nothing stored', async () => {
    const hole = [
      [1, 2, 'limit'], [1, 2, 'take-profit'], [1, 2, 'dca'], [8453, 2, 'limit'], [8453, 2, 'take-profit'], [8453, 2, 'dca'],
      [8453, 3, 'limit'], [8453, 3, 'take-profit'],
    ] as const
    for (const [chainId, version, kind] of hole) {
      resetMemory()
      const res = await POST(orderRequest(await signedOrder(chainId, version, kind)))
      expect({ kind, status: res.status, body: await res.json(), calls: memory.calls }).toEqual({ kind, status: 400, body: KIND_REFUSED, calls: [] })
    }
  }, 30_000)

  it('the kind is the SIGNED one: an unsigned body never reaches the table', async () => {
    const body = await signedOrder(8453, 2, 'limit')
    const res = await POST(orderRequest({ ...body, orderType: 'dca', dcaInterval: 3600, dcaTotal: 2, maxSlippageBps: 300 }))
    expect(await res.json()).toEqual({ error: 'Signature mismatch' })
    expect(memory.calls).toEqual([])
  })
})

/**
 * The rows of legitimate orders, recorded by THIS test on origin/main 4ab2dd3c's route (ORDERS_ACCEPT_WRITE=1, before any
 * change of the branch to it). Never regenerate from a changed route.
 */
const GOLDEN = join(__dirname, 'orders-accept-rows.golden.json')

describe('a legitimate order is stored exactly as on main [goal 200 proof 3]', () => {
  it('every interval, count, expiry, slippage and consent the DCA panel offers, both chains', async () => {
    const ack = (tier: 'offchain-price' | 'unpriced') => ({ tier, acknowledgedAt: new Date(NOW_MS - 60_000).toISOString() })
    const intervals = [...DCA_INTERVAL_PRESETS.map((p) => p.seconds), customIntervalSeconds(1, 'hours'), customIntervalSeconds(10, 'days')]
    const longest = EXPIRY_PRESETS[EXPIRY_PRESETS.length - 1].seconds
    const variants: Partial<DraftInput>[] = [
      ...intervals.map((dcaInterval) => ({ dcaInterval, dcaTotal: 3, expirySeconds: longest })),
      ...[2, ...DCA_TOTAL_PRESETS, 100].map((dcaTotal) => ({ dcaTotal, dcaInterval: 3600, expirySeconds: longest })),
      ...EXPIRY_PRESETS.slice(1).map((e) => ({ expirySeconds: e.seconds, dcaInterval: 3600, dcaTotal: 3 })),
      ...[1, 50, 100, 300, 500].map((maxSlippageBps) => ({ maxSlippageBps })),
      { floorAck: ack('offchain-price') },
      { floorAck: ack('unpriced') },
    ]
    let rows: unknown[] = []
    for (const chainId of [8453, 42161]) {
      for (const v of variants) {
        for (const flip of [false, true]) {
          const d = dcaDraft(chainId, {
            ...v,
            ...(flip
              ? { tokenIn: token(chainId, 'usdc'), tokenOut: token(chainId, 'weth'), amountIn: '9000000000', minAmountOut: '2900000000000000000' }
              : {}),
          })
          const fit = dcaScheduleFitsExpiry({ intervalSeconds: d.dcaInterval!, dcaTotal: d.dcaTotal!, expirySeconds: d.expirySeconds })
          expect(fit.fits, JSON.stringify(v)).toBe(true)
          h.tier = v.floorAck?.tier ?? 'onchain-feed'
          resetMemory()
          await submitFromSite(chainId, d)
          expect(memory.rows, `${chainId} ${JSON.stringify(v)} ${flip}`).toHaveLength(1)
          rows = [...rows, memory.rows[0]]
        }
      }
    }
    if (process.env.ORDERS_ACCEPT_WRITE === '1') writeFileSync(GOLDEN, `${JSON.stringify(rows)}\n`)
    expect(rows.length).toBeGreaterThan(80)
    expect(rows).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')))
  }, 120_000)
})

/**
 * [goal 201 R2] Every generated legitimate order, over tokens of 6, 8, 18 and (sold on Arbitrum only) 0 decimals: the row stored is,
 * byte for byte, the one origin/main c4986da6's route stored. ORDERS_DECIMALS_WRITE=1 recorded it with that commit's
 * order-create-checks.ts, route.ts, create.ts and chainlink.ts in place; never regenerate from a changed route. The tokens
 * are kept in the golden, so a catalog refresh does not move it. A row is kept as the sha-256 of its JSON.
 */
interface SweepToken { address: string; symbol: string; decimals: number }
interface SweepGolden { base: string; tokens: Record<string, SweepToken[]>; rows: { label: string; decimals: [number, number]; sha256: string }[] }
const SWEEP_GOLDEN = join(__dirname, 'orders-decimals-rows.golden.json')
/** The catalog guard's record of each token's on-chain decimals() (scripts/refresh-catalog-guard.ts). */
const recordedOnChain = () => {
  const { tokens } = JSON.parse(readFileSync(join(process.cwd(), 'src/lib/chains/catalog-guard.trust.json'), 'utf8')) as {
    tokens: { chainId: number; address: string; decimals: number | null }[]
  }
  return new Map(tokens.map((t) => [`${t.chainId}:${t.address.toLowerCase()}`, t.decimals]))
}

describe('the decimals the panels send are the chain\'s [goal 201 R2]', () => {
  it.each([8453, 42161])('chain %i: every token a DCA panel can offer has its recorded on-chain decimals, and the route can take it as input', (chainId) => {
    const onChain = recordedOnChain()
    const tokens = getFullCatalog(chainId).filter((t) => t.address.toLowerCase() !== NATIVE_ETH.toLowerCase())
    expect(tokens.length).toBeGreaterThan(300)
    expect(tokens.filter((t) => onChain.get(`${chainId}:${t.address.toLowerCase()}`) !== t.decimals).map((t) => t.symbol)).toEqual([])
    expect(tokens.filter((t) => t.decimals < 0 || t.decimals > 36).map((t) => t.symbol)).toEqual([])
    // the native pick is signed as the wrapped token (resolveSignableToken): 18 on both sides
    expect(onChain.get(`${chainId}:${getWrappedNative(chainId).toLowerCase()}`)).toBe(18)
  })

  it('at least 300 legitimate orders of 0, 6, 8 and 18 decimals are stored exactly as on main', async () => {
    const write = process.env.ORDERS_DECIMALS_WRITE === '1'
    const golden = write ? null : (JSON.parse(readFileSync(SWEEP_GOLDEN, 'utf8')) as SweepGolden)
    const pick = (chainId: number) => [0, 6, 8, 18].flatMap((d) =>
      getFullCatalog(chainId).filter((t) => t.decimals === d && t.address.toLowerCase() !== NATIVE_ETH.toLowerCase()).slice(0, 5)
        .map(({ address, symbol, decimals }) => ({ address, symbol, decimals })))
    const tokens = golden?.tokens ?? { 8453: pick(8453), 42161: pick(42161) }
    h.decimals = new Map(Object.entries(tokens).flatMap(([c, list]) => list.map((t) => [`${c}:${t.address.toLowerCase()}`, t.decimals] as [string, number])))
    let rows: SweepGolden['rows'] = []
    for (const chainId of [8453, 42161]) {
      for (const tokenIn of tokens[chainId]) {
        for (const tokenOut of tokens[chainId]) {
          // a 0-decimals token cannot be bought: main refuses it (its reader takes 1 to 30), and so does this route
          if (tokenIn === tokenOut || tokenOut.decimals === 0) continue
          const n = rows.length
          resetMemory()
          await submitFromSite(chainId, dcaDraft(chainId, {
            tokenIn, tokenOut,
            amountIn: String(BigInt(1_000_000 + n) * 10n ** BigInt(tokenIn.decimals)),
            minAmountOut: String(BigInt(5_000 + n) * 10n ** BigInt(tokenOut.decimals)),
            dcaTotal: 2 + (n % 9), dcaInterval: 3600 * (1 + (n % 24)), maxSlippageBps: 50 + (n % 450),
          }))
          const label = `${chainId} ${tokenIn.symbol} to ${tokenOut.symbol} #${n}`
          expect(memory.rows, label).toHaveLength(1)
          const row = memory.rows[0]
          rows = [...rows, {
            label, decimals: [row.token_in_decimals as number, row.token_out_decimals as number],
            sha256: createHash('sha256').update(JSON.stringify(row)).digest('hex'),
          }]
          expect(rows[n].decimals, label).toEqual([tokenIn.decimals, tokenOut.decimals])
        }
      }
    }
    if (write) writeFileSync(SWEEP_GOLDEN, `${JSON.stringify({ base: 'origin/main c4986da6', tokens, rows } satisfies SweepGolden)}\n`)
    expect(rows.length).toBeGreaterThanOrEqual(300)
    const pairs = new Set(rows.map((x) => x.decimals.join(' to ')))
    for (const from of [6, 8, 18]) for (const to of [6, 8, 18]) expect(pairs).toContain(`${from} to ${to}`)
    expect(pairs).toContain('0 to 6')
    if (golden) expect(rows).toEqual(golden.rows)
  }, 180_000)
})
