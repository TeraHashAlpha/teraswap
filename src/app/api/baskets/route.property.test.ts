// @vitest-environment node
/**
 * [goal 188 H.5] The property: 500 generated valid baskets (4 splits × 3 cadences × both first-buy modes × with and
 * without a stable leg, the rest drawn: legs, their order, capital, cycles up to the 90-day bound, t0 inside its
 * window, band, threshold, mode) are accepted by POST /api/baskets, and every stored basket and leg is what the KEEPER's
 * coordinator reads back as valid: coordinateBasket (through src/lib/basket/params.ts) runs its own readBasket and
 * readOrders on the stored rows, and none of the 500 is refused by them. Every stored leg also equals the server's
 * derivation (legAmounts, chooseN, dcaIntervalOf, legExpiry).
 *
 * The same 500 calls are then replayed through the REAL function on a scratch Postgres (when ORDERS_SQL_TEST_DSN and
 * psql are there; CI skips that part), and the rows Postgres stores, read back with to_jsonb, are read by the keeper the
 * same way.
 *
 * [goal 188b S-1] And every stored leg passes the keeper's own pre-send checks that run without a chain
 * (src/test-utils/keeper-presend.ts: legRefusal on the coordinator's picks, the routing, the struct, the net chunk, the
 * pinned-route check, the router's /api/swap source and the routerData comparison sliced from executor.js), in memory
 * and on the rows Postgres stores: 0 refused. The negative controls: the same checks refuse a leg that signs a route hash,
 * a router the keeper has no source for, or that is not a pick.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { NextRequest } from 'next/server'

vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE', `0x${'a3'.repeat(20)}`)
  vi.stubEnv('NEXT_PUBLIC_DCA_MIN_CHUNK_USD', '')
  vi.stubEnv('SUPABASE_URL', 'http://supabase.test')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key')
  vi.stubEnv('BASKET_DCA_ENABLED', 'true')
})

vi.mock('@supabase/supabase-js', () => import('@/test-utils/orders-memory-db'))
vi.mock('@/lib/kv-rate-limiter', async (orig) => (await import('@/test-utils/basket-route-mocks')).rateLimiterMock(await orig<object>()))
vi.mock('@/lib/basket/capability', async () => (await import('@/test-utils/basket-route-mocks')).capabilityMock())
vi.mock('@/lib/basket/legs', async () => (await import('@/test-utils/basket-route-mocks')).legsMock())
vi.mock('@/lib/dca-freeze', async () => (await import('@/test-utils/basket-route-mocks')).freezeMock())
vi.mock('@/lib/order-engine/token-on-chain', async () => (await import('@/test-utils/basket-route-mocks')).tokenOnChainMock())
vi.mock('@/lib/order-engine/dca-floor-tier', async (orig) => (await import('@/test-utils/basket-route-mocks')).floorTierMock(await orig<object>()))
vi.mock('@/lib/order-engine/trust-class', async (orig) => (await import('@/test-utils/basket-route-mocks')).trustClassMock(await orig<object>()))
vi.mock('@/lib/defillama', async () => (await import('@/test-utils/basket-route-mocks')).defillamaMock())
vi.mock('@/lib/chainlink', async () => (await import('@/test-utils/basket-route-mocks')).chainlinkMock())

import { POST } from './route'
import {
  CADENCES_S, MIN_CYCLES, SPLITS, basketTimeline, chooseN, coordinateBasket, dcaIntervalOf, legAmounts, legExpiry, MIN_FILL_USD, type FirstBuy,
} from '@/lib/basket/params'
import { MAX_ORDER_EXPIRY_S } from '@/lib/order-engine/order-create-checks'
import { db } from '@/test-utils/orders-memory-db'
import { basketRoute } from '@/test-utils/basket-route-mocks'
import { BASKET_TOKENS, buildBasket, type BasketOptions } from '@/test-utils/basket-request'
import { PG_RUN, createScratch, type Scratch } from '@/test-utils/scratch-pg'
import { FRESH_ROUTE, keeperLegRefusal, keeperPreSend, keeperRouterDataCheck, walkBasket } from '@/test-utils/keeper-presend'
import { keeperOrderStruct } from '@/test-utils/keeper-order-struct'
import { keccak256, toHex } from 'viem'

const NOW_MS = Date.UTC(2026, 11, 19, 12, 0, 0)
const NOW_S = Math.floor(NOW_MS / 1000)
const COUNT = 500
const CHAIN = 8453
/** The coordinator's refusals of what it READS (readBasket, readOrders, the chain, the legs): none may happen. */
const READ_REFUSALS = ['basket_missing', 'basket_unreadable', 'chain_mismatch', 'orders_mismatch', 'leg_not_executable']

type Row = Record<string, unknown>

/** mulberry32: a seeded generator, so a failure names a basket that can be built again. */
function prng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

interface Case { i: number; opts: BasketOptions; combo: string; t0: number; firstBuy: FirstBuy; split: number; cadence: number; cycles: number; capital: string }

function cases(): Case[] {
  const rand = prng(188)
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1))
  const shuffle = <T,>(xs: T[]) => xs.map((x) => [rand(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x)
  const out: Case[] = []
  for (let i = 0; i < COUNT; i++) {
    const combo = i % 48
    const split = combo % 4
    const cadence = CADENCES_S[Math.floor(combo / 4) % 3]
    const firstBuy: FirstBuy = Math.floor(combo / 12) % 2 === 0 ? 'reference' : 'now'
    const stable = Math.floor(combo / 24) % 2 === 1
    const t0Offset = int(-300, 60)
    const t0 = NOW_S + t0Offset
    let maxCycles = MIN_CYCLES
    while (legExpiry(t0, maxCycles + 1, cadence, firstBuy) <= NOW_S + MAX_ORDER_EXPIRY_S) maxCycles++
    const cycles = int(MIN_CYCLES, maxCycles)
    const capital = String(Math.floor(10 ** (2 + rand() * 4) * 1e6)) // 100 to 1 000 000 USDC, in units
    const plain = shuffle([0, 1, 2, 3])
    const legs = stable ? (() => {
      const two = plain.slice(0, 2)
      two.splice(int(0, 2), 0, int(4, 5))
      return two
    })() : plain.slice(0, 3)
    const band = rand()
    const opts: BasketOptions = {
      key: 1_000 + i, split, cadence, cycles, firstBuy, legs, capital, t0Offset, nonceBase: 10 * i,
      ...(stable && band >= 0.5 ? (band < 0.75 ? { bandBps: int(1, 1_000) } : { bandBps: int(1_001, 9_999), bandAck: true }) : {}),
      ...(rand() < 0.5 ? { thresholdBps: int(1, 9_999) } : {}),
      ...(rand() < 0.5 ? { mode: rand() < 0.5 ? 'soft' : 'rigid' } : {}),
    }
    out.push({ i, opts, combo: `${split}/${cadence}/${firstBuy}/${stable ? 'stable' : 'none'}`, t0, firstBuy, split, cadence, cycles, capital })
  }
  return out
}

/** One poll of the keeper's coordinator on stored rows: its own readBasket and readOrders run first. */
async function keeperReads(basket: Row, orders: Row[], now: number) {
  const ticks: Row[] = []
  const result = await coordinateBasket(
    { basket, orders, inFlight: [] },
    {
      chainId: CHAIN,
      now: () => now,
      resolvePrice: async (_token: string, hint: { stable: boolean }) => ({ price: 1, source: 'property', ...(hint.stable ? { bandAdd: 0 } : {}) }),
      db: {
        readTicks: async () => ticks.map((t) => ({ ...t })),
        insertTick: async (row: object) => {
          const stored: Row = { id: `tick-${ticks.length + 1}`, created_at: new Date(now * 1000).toISOString(), ...row }
          ticks.push(stored)
          return { ...stored }
        },
        setBasketStatus: async () => true,
      },
    },
  )
  return result as { reason: string | null; failClosed: boolean; detail: string | null }
}

const counts = {
  generated: 0, accepted: 0, keeperRead: 0, keeperRefused: 0, legsEqual: 0, combos: new Set<string>(), pgStored: 0, pgKeeperRead: 0, pgKeeperRefused: 0,
  // [goal 188b S-1] the keeper's pre-send checks on every stored leg (keeper-presend.ts)
  preSendLegs: 0, preSendPicks: 0, preSendPolls: 0, preSendRefused: 0, pgPreSendLegs: 0, pgPreSendPicks: 0, pgPreSendRefused: 0,
}
const all = cases()
const tokenDecimals = (tokenOut: string) => ({
  tokenIn: BASKET_TOKENS.tokenIn.decimals,
  tokenOut: BASKET_TOKENS.legs.find((l) => l.address === tokenOut.toLowerCase())!.decimals,
})

/** [goal 188b S-1] The keeper's pre-send checks on a stored basket's three legs (keeper-presend.ts walkBasket). */
const preSend = (basket: Row, orders: Row[]) => walkBasket(basket, orders, CHAIN, tokenDecimals)

describe('the property: 500 valid baskets, accepted and read back as valid by the keeper', () => {
  let scratch: Scratch | null = null
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW_MS)
    db.reset()
    basketRoute.reset()
    if (PG_RUN) scratch = await createScratch('basket_property')
  }, 120_000)
  afterAll(async () => {
    vi.useRealTimers()
    // The counts, for the branch's FEEDBACK: written where BASKET_PROPERTY_REPORT names (a scratch file), never by default.
    const report = process.env.BASKET_PROPERTY_REPORT
    if (report) writeFileSync(report, `${JSON.stringify({ ...counts, combos: counts.combos.size, pg: PG_RUN })}\n`)
    if (scratch) await scratch.drop()
  })

  it('every generated basket is accepted (201), stored as derived, and read by the keeper without a refusal', async () => {
    for (const c of all) {
      counts.generated++
      counts.combos.add(c.combo)
      const b = await buildBasket(NOW_S, c.opts)
      const text = JSON.stringify(b.body)
      const res = await POST(new NextRequest('http://localhost/api/baskets', {
        method: 'POST', body: text, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'x-forwarded-for': '203.0.113.7' },
      }))
      const body = (await res.json()) as Record<string, Row>
      expect(res.status, `basket ${c.i} (${c.combo}): ${JSON.stringify(body)}`).toBe(201)
      counts.accepted++
      const basket = db.baskets.find((x) => x.id === body.basket.id) as Row
      const orders = db.rows.filter((r) => r.basket_id === basket.id)
      // the stored legs are the server's derivation
      const split = SPLITS[c.split]
      const amounts = legAmounts(BigInt(c.capital), split)
      const n = chooseN(split, Number(c.capital) / 1e6, c.cycles, MIN_FILL_USD.otherRoute)
      const expiry = legExpiry(c.t0, c.cycles, c.cadence, c.firstBuy)
      const legs = [0, 1, 2].map((i) => orders.find((o) => o.order_hash === basket[`leg${i}_order_hash`]) as Row)
      expect(legs.map((o) => [o.token_out, o.amount_in, o.dca_total, o.dca_interval, o.expiry, o.basket_id, o.order_type])).toEqual(
        [0, 1, 2].map((i) => [BASKET_TOKENS.legs[c.opts.legs![i]].address, amounts[i].toString(), n[i], dcaIntervalOf(c.cadence), expiry, basket.id, 'dca']),
      )
      expect([0, 1, 2].map((i) => basket[`leg${i}_n`])).toEqual(n)
      counts.legsEqual += 3
      // the keeper reads them as valid
      const got = await keeperReads(basket, orders, Math.max(c.t0, NOW_S))
      if (READ_REFUSALS.includes(String(got.reason)) || got.failClosed) {
        counts.keeperRefused++
        throw new Error(`basket ${c.i} (${c.combo}) refused by the keeper: ${got.reason} ${got.detail}`)
      }
      counts.keeperRead++
      // [goal 188b S-1] each leg, picked by the keeper's coordinator, passes its pre-send checks
      const walk = await preSend(basket, orders)
      counts.preSendPolls += walk.polls
      counts.preSendPicks += walk.picks
      counts.preSendLegs += walk.legsPicked
      if (walk.refusals.length > 0) {
        counts.preSendRefused++
        throw new Error(`basket ${c.i} (${c.combo}) refused before a send: ${walk.refusals.join('; ')}`)
      }
    }
    expect(counts).toMatchObject({ generated: COUNT, accepted: COUNT, keeperRead: COUNT, keeperRefused: 0, legsEqual: 3 * COUNT })
    expect(counts).toMatchObject({ preSendLegs: 3 * COUNT, preSendRefused: 0 })
    expect(counts.combos.size).toBe(48)
    expect(db.basketArgs).toHaveLength(COUNT)
  }, 600_000)

  it.skipIf(!PG_RUN)('the same 500 calls through the real function on Postgres: stored, and read by the keeper without a refusal', async () => {
    const s = scratch as Scratch
    const arg = (x: unknown) => (x === null || x === undefined ? 'NULL' : `$j$${JSON.stringify(x)}$j$::jsonb`)
    const script = db.basketArgs
      .map((a) => `SELECT (create_basket_within_ceilings(${arg(a.p_basket)}, ${arg(a.p_orders)}, ${arg(a.p_trust)}, ${arg(a.p_trusted)}) ? 'basket')::int;`)
      .join('\n')
    const out = await (await import('@/test-utils/scratch-pg')).psql(s.dsn, ['-f', '-'], script)
    expect(out.trim().split('\n').filter(Boolean)).toEqual(Array(COUNT).fill('1'))
    const baskets = JSON.parse(await s.scalar('SELECT json_agg(to_jsonb(b) ORDER BY b.created_at, b.id) FROM baskets b')) as Row[]
    const orders = JSON.parse(await s.scalar('SELECT json_agg(to_jsonb(o)) FROM orders o WHERE o.basket_id IS NOT NULL')) as Row[]
    expect([baskets.length, orders.length]).toEqual([COUNT, 3 * COUNT])
    counts.pgStored = baskets.length
    for (const basket of baskets) {
      const legs = orders.filter((o) => o.basket_id === basket.id)
      // the case it came from: the memory store wrote the baskets in the order of the cases
      const c = all[db.baskets.findIndex((x) => x.leg0_order_hash === basket.leg0_order_hash)]
      const got = await keeperReads(basket, legs, Math.max(Number(basket.t0), NOW_S))
      if (READ_REFUSALS.includes(String(got.reason)) || got.failClosed) {
        counts.pgKeeperRefused++
        throw new Error(`stored basket ${basket.id} (${c?.combo}) refused by the keeper: ${got.reason} ${got.detail}`)
      }
      counts.pgKeeperRead++
      const walk = await preSend(basket, legs)
      counts.pgPreSendPicks += walk.picks
      counts.pgPreSendLegs += walk.legsPicked
      if (walk.refusals.length > 0) {
        counts.pgPreSendRefused++
        throw new Error(`stored basket ${basket.id} (${c?.combo}) refused before a send: ${walk.refusals.join('; ')}`)
      }
    }
    expect(counts).toMatchObject({ pgStored: COUNT, pgKeeperRead: COUNT, pgKeeperRefused: 0, pgPreSendLegs: 3 * COUNT, pgPreSendRefused: 0 })
  }, 600_000)

  it('the negative control: the same reader refuses a stored leg that does not match its basket', async () => {
    const basket = db.baskets[0]
    const legs = db.rows.filter((r) => r.basket_id === basket.id)
    expect(legs).toHaveLength(3)
    const tampered: [string, (o: Row) => void][] = [
      ['token_out', (o) => void (o.token_out = BASKET_TOKENS.legs.find((l) => !legs.some((x) => x.token_out === l.address))!.address)],
      ['dca_total', (o) => void (o.dca_total = Number(o.dca_total) + 1)],
      ['order_data.owner', (o) => void (o.order_data = { ...(o.order_data as Row), owner: BASKET_TOKENS.tokenIn.address })],
      ['basket_id', (o) => void (o.basket_id = 'another')],
    ]
    for (const [field, change] of tampered) {
      const copy = legs.map((o) => JSON.parse(JSON.stringify(o)) as Row)
      change(copy[1])
      const got = await keeperReads(basket, copy, NOW_S)
      expect([field, got.reason, got.failClosed]).toEqual([field, 'orders_mismatch', true])
    }
    const unreadable = await keeperReads({ ...basket, cadence_s: 86_401 }, legs, NOW_S)
    expect([unreadable.reason, unreadable.failClosed]).toEqual(['basket_unreadable', true])
  })

  it("[goal 188b S-1] the negative controls: the keeper's pre-send checks refuse what the basket API now refuses", async () => {
    const basket = db.baskets[0]
    const legs = db.rows.filter((r) => r.basket_id === basket.id)
    const leg = legs.find((o) => o.order_hash === basket.leg1_order_hash) as Row
    const copy = (change: (od: Row) => void) => {
      const row = JSON.parse(JSON.stringify(leg)) as Row
      change(row.order_data as Row)
      return row
    }
    const decimals = tokenDecimals(String(leg.token_out))
    // the stored leg as it is: sent on (the control of the controls)
    expect(await keeperPreSend(leg, CHAIN, decimals)).toBeNull()
    // a signed route hash: the routerData comparison as shipped refuses the fill (the keeper's own refusal cause)
    const hashed = copy((od) => void (od.routerDataHash = keccak256(toHex('a route the keeper never builds'))))
    expect(await keeperPreSend(hashed, CHAIN, decimals)).toMatch(/^routerData comparison: .*routerDataMismatch/)
    expect(await keeperRouterDataCheck(keeperOrderStruct(hashed.order_data, true), hashed, FRESH_ROUTE)).toMatchObject({ noRoute: true, noRouteCause: 'routerDataMismatch' })
    // a router no /api/swap source maps to (generated, never typed): the keeper skips it on every cycle
    const unknownRouter = copy((od) => void (od.router = `0x${'5e'.repeat(20)}`))
    expect(await keeperPreSend(unknownRouter, CHAIN, decimals)).toMatch(/^sourceForRouter: no \/api\/swap source/)
    // legRefusal: a pick at its slot's time runs; no pick, a pick of another basket or a stale pick does not
    const at = basketTimeline(basket as never).slotTime(0, 1)
    const pick = { tick: 0, slot: 1 as const, leg: 1, done: 0 }
    expect(keeperLegRefusal(leg, basket, pick, at, CHAIN)).toBeNull()
    expect(keeperLegRefusal(leg, basket, null, at, CHAIN)).toBe('not a pick of this cycle')
    expect(keeperLegRefusal({ ...leg, basket_id: 'another' }, basket, pick, at, CHAIN)).toBe("the pick is another basket's")
    expect(keeperLegRefusal({ ...leg, dca_executed: 1 }, basket, pick, at, CHAIN)).toMatch(/^the pick has run already/)
    // and the walk reports a refusal it meets (a leg routed with the wrong decimals)
    const walk = await walkBasket(basket, legs.map((o) => (o.id === leg.id ? { ...o, token_out_decimals: 18 + Number(o.token_out_decimals) } : o)), CHAIN, tokenDecimals)
    expect(walk.refusals.join('\n')).toMatch(/decimals: routed with/)
  })
})
