// @vitest-environment node
/**
 * [goal 189] Differential over GET /api/analytics on 500 generated execution rows with NO stored USD value: the answer was
 * origin/main's, byte for byte, both with `amount_in_usd: null` and with a table that has no such column.
 * CHANGED (GOAL 191): with no stored value an execution is no longer valued by the typed table, so the answer is main's in
 * everything that is not USD (counts, wallets, the listed trades) and the USD of a row without a value is 0; see `expectedAgainstMain`.
 * The reference is
 * ./__goldens__/executions.main.json, recorded by running THIS file on origin/main's route and volume (3db4a653):
 *   EXECUTIONS_DIFF_WRITE_GOLDEN=/abs/path/executions.main.json npx vitest run src/app/api/analytics/executions.differential.test.ts
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'

vi.mock('@/lib/route-limits', async (importOriginal) =>
  (await import('@/test-utils/route-limits-off')).routeLimitsOff(await importOriginal<typeof import('@/lib/route-limits')>()))

const state = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  delete process.env.SWAPS_PUBLIC_VERIFIED_ONLY
  return { db: null as unknown as import('@/test-utils/fake-swaps-db').FakeSwapsDb }
})

vi.mock('@/lib/supabase', () => ({
  getSupabase: () => state.db.service,
  getSupabaseLogger: () => null,
  isSupabaseEnabled: () => true,
}))

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFakeSwapsDb, type Row } from '@/test-utils/fake-swaps-db'
import { GET } from './route'

const NOW = Date.parse('2026-12-19T12:00:00.000Z')
const SEED = 189
const GOLDEN = join(process.cwd(), 'src/app/api/analytics/__goldens__/executions.main.json')
const WRITE_GOLDEN = process.env.EXECUTIONS_DIFF_WRITE_GOLDEN

/** Mulberry32: every row below can be replayed from SEED. */
function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SYMBOLS: Array<[string | null, number]> = [
  ['USDC', 6], ['USDT', 6], ['DAI', 18], ['WETH', 18], ['ETH', 18], ['WBTC', 8], ['stETH', 18], ['UNI', 18], ['LINK', 18],
  ['SKY', 18], ['EURCV', 18], ['', 18], [null, 18],
]
const ROUTERS = ['0x6a000f20005980200259b80c5102003040001068', '0x2626664c2603336e57b271c5c0b26f421741e481', '0x111111125421ca6dc452d289314280a0f8842a65', '', '0xunknown']

function seed(): { executions: Row[]; swaps: Row[] } {
  const rand = prng(SEED)
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]
  const hex = (bytes: number) => `0x${Array.from({ length: bytes }, () => Math.floor(rand() * 256).toString(16).padStart(2, '0')).join('')}`
  const wallets = Array.from({ length: 20 }, () => hex(20))
  const hashes: string[] = []
  const executions: Row[] = []

  for (let i = 0; i < 500; i++) {
    const [symbol, decimals] = pick(SYMBOLS)
    const total = pick([1, 2, 3, 4, 10, 12, 30])
    const full = (BigInt(1 + Math.floor(rand() * 5000)) * 10n ** BigInt(decimals)) / 100n
    const fullText = rand() < 0.02 ? 'not-a-number' : rand() < 0.02 ? `${full}.5` : full.toString()
    const reuse = rand()
    const tx = reuse < 0.06 && hashes.length > 0 ? pick(hashes) : reuse < 0.09 ? '' : hex(32)
    if (tx) hashes.push(tx)
    const order: Row = {
      wallet: pick(wallets),
      order_type: pick(['dca', 'dca', 'dca', 'limit', 'stop_loss', 'other']),
      token_in: hex(20),
      token_in_symbol: symbol,
      token_out: hex(20),
      token_out_symbol: pick(['WETH', 'USDC', 'ARB', '']),
      chain_id: pick([1, 8453, 42161]),
      router: pick(ROUTERS),
      dca_total: total,
      amount_in: fullText,
      status: pick(['executed', 'executed', 'active', 'partially_filled', 'cancelled', undefined]),
    }
    const shape = rand()
    executions.push({
      id: `e-${i}`,
      created_at: new Date(NOW - Math.floor(rand() * 45 * 86_400_000)).toISOString(),
      tx_hash: tx,
      // Some rows hold the whole order amount (older keeper rows), some the chunk: the page uses neither.
      amount_in: rand() < 0.5 ? fullText : String(full / BigInt(total)),
      amount_out: rand() < 0.3 ? '0' : String(Math.floor(rand() * 1e15)),
      status: rand() < 0.04 ? 'failed' : 'confirmed',
      order_id: `o-${i}`,
      orders: shape < 0.05 ? null : shape < 0.1 ? [order] : order,
    })
  }

  const swaps: Row[] = Array.from({ length: 40 }, (_, i) => ({
    id: `s-${i}`,
    created_at: new Date(NOW - Math.floor(rand() * 45 * 86_400_000)).toISOString(),
    wallet: pick(wallets),
    // Ten of them share a transaction with an execution: counted once, as the swap.
    tx_hash: i < 10 ? pick(hashes) : hex(32),
    chain_id: 1,
    status: 'confirmed',
    source: '1inch',
    token_in_symbol: 'USDC',
    token_out_symbol: 'WETH',
    amount_in: '100000000',
    amount_out: '40000000000000000',
    amount_in_usd: i % 3 === 0 ? null : 100 + i,
    fee_collected: i % 2 === 0,
  }))
  return { executions, swaps }
}

async function answer(executions: Row[], swaps: Row[]): Promise<{ status: number; body: string }> {
  state.db = createFakeSwapsDb({ swaps, tables: { order_executions: executions.map((r) => ({ ...r })) }, now: () => new Date(NOW) })
  const res = await GET(new Request('http://localhost/api/analytics'))
  return { status: res.status, body: await res.text() }
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
})
afterAll(() => {
  vi.useRealTimers()
})

const compare = WRITE_GOLDEN ? () => {} : describe
const record = WRITE_GOLDEN ? describe : () => {}

interface Body {
  dashboard: {
    allTime: { totalVolume: number; totalFees: number; tradeCount: number; uniqueWallets: number }
    last24h: { tradeCount: number; uniqueWallets: number }
    last7d: { tradeCount: number; uniqueWallets: number }
    last30d: { tradeCount: number; uniqueWallets: number }
    estimatedTradeCount: number
    unpricedTradeCount: number
    totalWallets: number
    recentTrades: Array<{ id: string; type: string; volumeUsd: number; tokenIn: string; source: string; txHash: string; wallet: string; timestamp: number }>
  }
}

/**
 * CHANGED EXPECTATION (GOAL 191). What the branch answers on main's data once no row is valued by a symbol: main's counts
 * (trades and wallets in every period, the listed trades) unchanged; every row that main counted by the table (`estimatedTradeCount`)
 * is now unpriced, so unpriced = main's estimated + main's unpriced; estimated 0; the volume of an execution 0, and the all-time volume
 * only what the seed's swaps store (the execution rows carry no value in these two tests).
 */
function expectedAgainstMain(now: Body, main: Body, storedSwapVolume: number): void {
  const n = now.dashboard
  const m = main.dashboard
  for (const k of ['allTime', 'last24h', 'last7d', 'last30d'] as const) {
    expect(n[k].tradeCount, k).toBe(m[k].tradeCount)
    expect(n[k].uniqueWallets, k).toBe(m[k].uniqueWallets)
  }
  expect(n.totalWallets).toBe(m.totalWallets)
  expect(n.estimatedTradeCount).toBe(0)
  expect(n.unpricedTradeCount).toBe(m.estimatedTradeCount + m.unpricedTradeCount)
  expect(n.recentTrades.map((t) => [t.id, t.type, t.tokenIn, t.source, t.txHash, t.wallet, t.timestamp])).toEqual(
    m.recentTrades.map((t) => [t.id, t.type, t.tokenIn, t.source, t.txHash, t.wallet, t.timestamp]),
  )
  for (const t of n.recentTrades) if (t.type !== 'swap') expect(t.volumeUsd, t.id).toBe(0)
  expect(n.allTime.totalVolume).toBeCloseTo(storedSwapVolume, 6)
}

/** The sum of the stored sold values of the seed's swaps, each transaction once (the first swap wins), as the page counts them. */
function storedSwapVolumeOf(swaps: Row[]): number {
  const seen = new Set<string>()
  let sum = 0
  for (const r of swaps) {
    const tx = String(r.tx_hash ?? '')
    if (tx && seen.has(tx)) continue
    if (tx) seen.add(tx)
    sum += Number(r.amount_in_usd) > 0 ? Number(r.amount_in_usd) : 0
  }
  return sum
}

compare('500 generated executions with no stored value: origin/main\'s answer in everything that is not USD', () => {
  const golden = () => JSON.parse(readFileSync(GOLDEN, 'utf8')) as { main: string; seed: number; status: number; body: string }

  it('the data is not trivial: estimated, unpriced, duplicate transactions and rows with no order are all in it', () => {
    const { executions, swaps } = seed()
    expect(executions).toHaveLength(500)
    expect(executions.filter((r) => r.orders === null).length).toBeGreaterThan(10)
    const d = (JSON.parse(golden().body) as { dashboard: { allTime: { tradeCount: number }; estimatedTradeCount: number; unpricedTradeCount: number } }).dashboard
    expect(d.estimatedTradeCount).toBeGreaterThan(150)
    expect(d.unpricedTradeCount).toBeGreaterThan(50)
    const confirmed = executions.filter((r) => r.status === 'confirmed' && r.orders !== null).length
    expect(d.allTime.tradeCount).toBeLessThan(confirmed + swaps.length - 15)
  })

  it('the reference was recorded on origin/main', () => {
    expect(golden().main).toBe('3db4a653')
    expect(golden().seed).toBe(SEED)
  })

  it('`amount_in_usd` null everywhere: main\'s counts and trades, every execution at 0 and unpriced (CHANGED (GOAL 191): was byte for byte main)', async () => {
    const { executions, swaps } = seed()
    const now = await answer(executions.map((r) => ({ ...r, amount_in_usd: null })), swaps)
    expect(now.status).toBe(golden().status)
    expect(now.body).not.toBe(golden().body)
    expectedAgainstMain(JSON.parse(now.body) as Body, JSON.parse(golden().body) as Body, storedSwapVolumeOf(swaps))
  })

  it('THE COLUMN NOT IN PRODUCTION YET (no `amount_in_usd` key at all): the same answer as with null (CHANGED (GOAL 191): was byte for byte main)', async () => {
    const { executions, swaps } = seed()
    const now = await answer(executions, swaps)
    const withNull = await answer(executions.map((r) => ({ ...r, amount_in_usd: null })), swaps)
    expect(now.body).toBe(withNull.body)
    expectedAgainstMain(JSON.parse(now.body) as Body, JSON.parse(golden().body) as Body, storedSwapVolumeOf(swaps))
  })
})

record('record the reference (run on origin/main\'s route and volume)', () => {
  it('writes what the route answers', async () => {
    const { executions, swaps } = seed()
    const now = await answer(executions, swaps)
    expect(now.status).toBe(200)
    writeFileSync(String(WRITE_GOLDEN), `${JSON.stringify({ main: '3db4a653', seed: SEED, now: new Date(NOW).toISOString(), ...now }, null, 1)}\n`)
  })
})
