// @vitest-environment node
/**
 * [goal 191] Differential over GET /api/analytics on 2 000 generated rows (1 600 order executions and 400 swaps) where EVERY row
 * has a stored `amount_in_usd`: the answer is origin/main's, byte for byte, EXCEPT for the executions whose stored value is above
 * the ceiling (10 000, audit A130 S-1), which the branch counts at 10 000, each one counted in a single warn line.
 *
 * The reference is ./__goldens__/stored-values.main.json, recorded by running THIS file on origin/main's route and volume
 * (f689ad6d) over the same rows with every execution value already held to 10 000, which is what main's answer is for a row
 * counted at the ceiling:
 *   STORED_DIFF_WRITE_GOLDEN=/abs/path/stored-values.main.json npx vitest run src/app/api/analytics/stored-values.differential.test.ts
 * On the branch both the held rows and the raw rows (above the ceiling) must give those very bytes.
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
const SEED = 191
const CEILING = 10_000
const GOLDEN = join(process.cwd(), 'src/app/api/analytics/__goldens__/stored-values.main.json')
const WRITE_GOLDEN = process.env.STORED_DIFF_WRITE_GOLDEN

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

// Symbols are only labels: a lie such as WBTC on a USDC order is in the data on purpose.
const SYMBOLS = ['USDC', 'USDT', 'DAI', 'WETH', 'ETH', 'WBTC', 'stETH', 'UNI', 'LINK', 'SKY', 'EURCV', '', null]
const ROUTERS = ['0x6a000f20005980200259b80c5102003040001068', '0x2626664c2603336e57b271c5c0b26f421741e481', '0x111111125421ca6dc452d289314280a0f8842a65', '', '0xunknown']

/** Every row is confirmed, has its order, has its own transaction, and carries a stored number: so that the count of rows above the ceiling is exact. */
function seed(): { executions: Row[]; swaps: Row[]; aboveCeiling: number } {
  const rand = prng(SEED)
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]
  const hex = (bytes: number) => `0x${Array.from({ length: bytes }, () => Math.floor(rand() * 256).toString(16).padStart(2, '0')).join('')}`
  const wallets = Array.from({ length: 40 }, () => hex(20))
  const hashes = new Set<string>()
  const freshHash = () => {
    let h = hex(32)
    while (hashes.has(h)) h = hex(32)
    hashes.add(h)
    return h
  }
  let aboveCeiling = 0

  const executions: Row[] = Array.from({ length: 1600 }, (_, i) => {
    const total = pick([1, 2, 3, 4, 10, 12, 30])
    // Stored values: mostly small, some 0, some exactly at the ceiling, some above it (by a cent, by far, and absurd).
    const shape = rand()
    const stored =
      shape < 0.05 ? 0 : shape < 0.1 ? CEILING : shape < 0.14 ? CEILING + 0.01 : shape < 0.18 ? CEILING * (2 + Math.floor(rand() * 500)) : shape < 0.2 ? 9.5e9 : Math.round(rand() * 900_000) / 100
    if (stored > CEILING) aboveCeiling++
    const decimals = pick([6, 8, 18])
    const full = (BigInt(1 + Math.floor(rand() * 5000)) * 10n ** BigInt(decimals)) / 100n
    return {
      id: `e-${i}`,
      created_at: new Date(NOW - Math.floor(rand() * 45 * 86_400_000)).toISOString(),
      tx_hash: freshHash(),
      amount_in: full.toString(),
      amount_out: rand() < 0.3 ? '0' : String(Math.floor(rand() * 1e15)),
      amount_in_usd: stored,
      status: 'confirmed',
      order_id: `o-${i}`,
      orders: {
        wallet: pick(wallets),
        order_type: pick(['dca', 'dca', 'dca', 'limit', 'stop_loss']),
        token_in: hex(20),
        token_in_symbol: pick(SYMBOLS),
        token_out: hex(20),
        token_out_symbol: pick(['WETH', 'USDC', 'ARB', '']),
        chain_id: pick([1, 8453, 42161]),
        router: pick(ROUTERS),
        dca_total: total,
        amount_in: full.toString(),
        status: pick(['executed', 'executed', 'active', 'partially_filled', 'cancelled']),
      },
    }
  })

  const swaps: Row[] = Array.from({ length: 400 }, (_, i) => ({
    id: `s-${i}`,
    created_at: new Date(NOW - Math.floor(rand() * 45 * 86_400_000)).toISOString(),
    wallet: pick(wallets),
    tx_hash: freshHash(),
    chain_id: pick([1, 8453, 42161]),
    status: 'confirmed',
    source: pick(['1inch', '0x', 'velora', 'cowswap', 'uniswapv3']),
    token_in_symbol: pick(SYMBOLS),
    token_out_symbol: 'WETH',
    amount_in: '100000000',
    amount_out: '40000000000000000',
    // A first-source swap can count above 10 000 (A126c): unchanged by this goal.
    amount_in_usd: i % 25 === 0 ? 20_000 + i : Math.round((1 + rand() * 4000) * 100) / 100,
    fee_collected: i % 2 === 0,
  }))
  return { executions, swaps, aboveCeiling }
}

/** The same executions with every stored value held to the ceiling. */
const held = (executions: Row[]): Row[] => executions.map((r) => ({ ...r, amount_in_usd: Math.min(r.amount_in_usd as number, CEILING) }))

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

compare('2 000 generated rows, every one with a stored value: origin/main\'s answer, except the executions above the ceiling', () => {
  const golden = () => JSON.parse(readFileSync(GOLDEN, 'utf8')) as { main: string; seed: number; status: number; body: string }

  it('the data is what it says: 1 600 executions, 400 swaps, every row with a stored number, some executions above the ceiling and some at it', () => {
    const { executions, swaps, aboveCeiling } = seed()
    expect(executions.length + swaps.length).toBe(2000)
    expect(executions.every((r) => typeof r.amount_in_usd === 'number')).toBe(true)
    expect(swaps.every((r) => typeof r.amount_in_usd === 'number' && (r.amount_in_usd as number) > 0)).toBe(true)
    expect(aboveCeiling).toBeGreaterThan(100)
    expect(executions.filter((r) => r.amount_in_usd === CEILING).length).toBeGreaterThan(30)
    expect(swaps.some((r) => (r.amount_in_usd as number) > CEILING)).toBe(true)
    const d = (JSON.parse(golden().body) as { dashboard: { allTime: { tradeCount: number }; estimatedTradeCount: number; unpricedTradeCount: number } }).dashboard
    expect(d.allTime.tradeCount).toBe(2000)
  })

  it('the reference was recorded on origin/main, on the rows held to the ceiling', () => {
    expect(golden().main).toBe('f689ad6d')
    expect(golden().seed).toBe(SEED)
    expect(golden().status).toBe(200)
  })

  it('every value at or under the ceiling: byte for byte origin/main, nothing estimated, nothing unpriced, no warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { executions, swaps } = seed()
    const now = await answer(held(executions), swaps)
    expect(now.status).toBe(golden().status)
    // main's answer has no `estimatedTradeCount` of 0 and `unpricedTradeCount` of 0 either: all rows are priced
    const parsed = JSON.parse(now.body) as { dashboard: { estimatedTradeCount: number; unpricedTradeCount: number } }
    expect(parsed.dashboard.estimatedTradeCount).toBe(0)
    expect(parsed.dashboard.unpricedTradeCount).toBe(0)
    expect(now.body).toBe(golden().body)
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('above the ceiling'))).toHaveLength(0)
    warn.mockRestore()
  })

  it('the raw rows, some above the ceiling: the same bytes (each such row counted at 10 000), and ONE warn line with their count', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { executions, swaps, aboveCeiling } = seed()
    const now = await answer(executions, swaps)
    expect(now.body).toBe(golden().body)
    const lines = warn.mock.calls.filter((c) => String(c[0]).includes('above the ceiling'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toEqual(['[analytics] execution value above the ceiling', { count: aboveCeiling }])
    warn.mockRestore()
  })

  it('NEGATIVE CONTROL: counted as stored, those rows would add their whole value and the bytes would differ from main\'s', () => {
    const { executions, aboveCeiling } = seed()
    const excess = executions.reduce((sum, r) => sum + Math.max((r.amount_in_usd as number) - CEILING, 0), 0)
    expect(aboveCeiling).toBeGreaterThan(0)
    expect(excess).toBeGreaterThan(1_000_000)
  })
})

record('record the reference (run on origin/main\'s route and volume)', () => {
  it('writes what the route answers on the rows held to the ceiling', async () => {
    const { executions, swaps } = seed()
    const now = await answer(held(executions), swaps)
    expect(now.status).toBe(200)
    writeFileSync(String(WRITE_GOLDEN), `${JSON.stringify({ main: 'f689ad6d', seed: SEED, now: new Date(NOW).toISOString(), ...now }, null, 1)}\n`)
  })
})
