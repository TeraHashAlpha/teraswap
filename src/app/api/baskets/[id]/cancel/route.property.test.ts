// @vitest-environment node
/**
 * [goal 193 C] The property: 500 generated baskets, each at a random moment of its life, cancelled through the real route;
 * afterwards the KEEPER's own code no longer decides any of them and picks no leg.
 *
 * Each basket is created through POST /api/baskets and then LIVED by the keeper's coordinator (coordinateBasket, polled
 * at the reference look, at each tick's start and at its second slot; a pick it gives is filled) up to one of five
 * moments, a hundred baskets each:
 *   fresh      nothing filled yet
 *   filled     some chunks filled
 *   executing  the leg just picked is `executing`: its transaction is in flight
 *   stopped    one leg stopped before (cancelled, expired or failed) with chunks left
 *   completed  every chunk bought; for half of them the keeper has already written `completed`
 * For each one, TWICE from the same state: without the cancel (the counterfactual: the keeper goes on: it picks, decides or
 * closes the basket) and with it (nothing: no pick, no journal row, no status write, at every later poll to the basket's
 * end and past it). A leg that was executing gets its fill written by the keeper's own fill write after the cancel
 * (src/test-utils/keeper-writes.ts): it stays `cancelled`, the fill is counted once and recorded once, also when the same
 * fill is written again (the reconcile path uses the same write).
 *
 * On memory (always; the function is the model of src/test-utils/orders-memory-db.ts) and, when ORDERS_SQL_TEST_DSN and
 * psql are there (CI skips that part), again on a scratch Postgres with the real create_basket_within_ceilings and the real
 * cancel_basket called by the same route: every answer of the two is the same.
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

import { keccak256, toHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { POST as cancelPOST } from './route'
import { POST as createPOST } from '../../route'
import { CADENCES_S, MIN_CYCLES, basketTimeline, coordinateBasket, legExpiry, type FirstBuy } from '@/lib/basket/params'
import { CANCEL_BASKET_TYPES, getCancelOrderDomain } from '@/lib/order-engine/config'
import { MAX_ORDER_EXPIRY_S } from '@/lib/order-engine/order-create-checks'
import { computeOrderHash } from '@/lib/order-engine/order-hash'
import { ORDER_V3_EIP712_TYPES } from '@/lib/order-engine/types'
import { db } from '@/test-utils/orders-memory-db'
import { basketRoute } from '@/test-utils/basket-route-mocks'
import { buildBasket, keyOf, type BasketOptions } from '@/test-utils/basket-request'
import { keeperWrites, memoryStore, pgStore, postgrest, type Row } from '@/test-utils/keeper-writes'
import { PG_RUN, createScratch, psql, type Scratch } from '@/test-utils/scratch-pg'
import { createBasketDb } from '../../../../../../contracts/order-engine/executor/basket-db.js'
import { nextOrderStatus } from '../../../../../../contracts/order-engine/executor/record-execution.js'

const NOW_MS = Date.UTC(2026, 11, 19, 12, 0, 0)
const NOW_S = Math.floor(NOW_MS / 1000)
const COUNT = 500
const CHAIN = 8453
const SEED = 193
const LEGS = [0, 1, 2]
const LIVE = ['active', 'executing']
const MOMENTS = ['fresh', 'filled', 'executing', 'stopped', 'completed'] as const
type Moment = (typeof MOMENTS)[number]
const copy = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T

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
const rand = prng(SEED)
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1))

/** A valid basket: every split, cadence and first-buy mode, with and without a stable leg; the rest drawn. */
function optionsOf(i: number): BasketOptions {
  const combo = Math.floor(i / MOMENTS.length) % 48
  const cadence = CADENCES_S[Math.floor(combo / 4) % 3]
  const firstBuy: FirstBuy = Math.floor(combo / 12) % 2 === 0 ? 'reference' : 'now'
  const stable = Math.floor(combo / 24) % 2 === 1
  const t0Offset = int(-300, 60)
  let max = MIN_CYCLES
  while (max < 30 && legExpiry(NOW_S + t0Offset, max + 1, cadence, firstBuy) <= NOW_S + MAX_ORDER_EXPIRY_S) max++
  const plain = [0, 1, 2, 3].map((x) => [rand(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x)
  const legs = plain.slice(0, stable ? 2 : 3)
  if (stable) legs.splice(int(0, 2), 0, int(4, 5))
  return {
    key: 5_000 + i, split: combo % 4, cadence, firstBuy, legs, t0Offset, nonceBase: 10 * i,
    cycles: int(MIN_CYCLES, max), capital: String(Math.floor(10 ** (2 + rand() * 4) * 1e6)), ...(rand() < 0.5 ? { mode: rand() < 0.5 ? 'soft' : 'rigid' } : {}),
  }
}

// ── the keeper's coordinator on stored rows ─────────────────────────────────────────────────────────────────────────
interface State { basket: Row; orders: Row[]; ticks: Row[] }
interface Answer { picks: { orderId: string; leg: number; tick: number; slot: 1 | 2 }[]; wrote: unknown[]; reason: string | null; detail: string | null; failClosed: boolean }

/** One poll. The rows it writes are added to `s.ticks`; a status it writes is set on `s.basket`. */
async function poll(s: State, now: number): Promise<Answer & { asked: number }> {
  let asked = 0
  const answer = (await coordinateBasket(
    { basket: s.basket, orders: s.orders, inFlight: [] },
    {
      chainId: CHAIN,
      now: () => now,
      resolvePrice: async (_token: string, hint: { stable: boolean }) => {
        asked++
        return { price: 1, source: 'property', ...(hint.stable ? { bandAdd: 0 } : {}) }
      },
      db: {
        readTicks: async () => {
          asked++
          return copy(s.ticks)
        },
        insertTick: async (row: object) => {
          asked++
          const stored: Row = { id: `tick-${s.ticks.length + 1}`, created_at: new Date(now * 1000).toISOString(), ...row }
          s.ticks.push(stored)
          return copy(stored)
        },
        setBasketStatus: async (_id: string, status: string) => {
          asked++
          s.basket.status = status
          return true
        },
      },
    },
  )) as Answer
  return { ...answer, asked }
}

/** Every time the keeper looks at the basket in its life: the reference look, each tick's start and its second slot. */
function lookTimes(basket: Row): number[] {
  const tl = basketTimeline(basket as never)
  const out = tl.referenceDeadline !== null ? [Number(basket.t0)] : []
  for (let tick = 0; tick <= tl.lastTick; tick++) out.push(tl.tickTime(tick), tl.slotTime(tick, 2))
  return out
}

interface After { polls: number; picks: number; wrote: number; asked: number; reasons: Set<string | null> }
/** The rest of the basket's life from `from`: every later look, its end, and a day past it. Nothing here is filled. */
async function restOfLife(state: State, from: number): Promise<After> {
  const s = copy(state)
  const end = basketTimeline(s.basket as never).end
  const out: After = { polls: 0, picks: 0, wrote: 0, asked: 0, reasons: new Set() }
  for (const at of [...lookTimes(s.basket).filter((t) => t >= from), end, end + 86_400]) {
    const got = await poll(s, at)
    if (got.failClosed) throw new Error(`the keeper cannot read the basket at ${at}: ${got.reason} ${got.detail}`)
    out.polls++
    out.picks += got.picks.length
    out.wrote += got.wrote.length
    out.asked += got.asked
    out.reasons.add(got.reason)
  }
  return out
}

// ── a life ──────────────────────────────────────────────────────────────────────────────────────────────────────────
interface Life { i: number; moment: Moment; at: number; state: State; tx: Hex; flying: number | null; fills: number; keeperClosed: boolean; answer: { status: number; body: Row } | null }

/** Live the stored basket up to the moment (the rows of `state` are the database's own, changed in place). */
async function live(i: number, moment: Moment, state: State): Promise<Life> {
  const { basket, orders } = state
  const legRow = (leg: number) => orders.find((o) => o.order_hash === basket[`leg${leg}_order_hash`]) as Row
  const total = LEGS.reduce((sum, leg) => sum + Number(basket[`leg${leg}_n`]), 0)
  const goal = moment === 'fresh' ? 0 : moment === 'completed' ? total : moment === 'filled' ? int(1, total - 1) : int(0, total - 1)
  const looks = lookTimes(basket)
  const life: Life = { i, moment, at: looks[0], state, tx: keccak256(toHex(`fill in flight ${i}`)), flying: null, fills: 0, keeperClosed: false, answer: null }
  if (moment === 'fresh' && rand() < 0.3) return life // the keeper has not looked at it yet
  for (const at of looks) {
    life.at = at
    for (const pick of (await poll(state, at)).picks) {
      if (life.fills >= goal) {
        if (moment !== 'executing') break // the pick is offered and not taken: the cancel comes now
        legRow(pick.leg).status = 'executing' // the keeper's lock; its transaction is sent
        life.flying = pick.leg
        break
      }
      const row = legRow(pick.leg)
      const next = nextOrderStatus(row) as { status: string; dca_executed: number }
      Object.assign(row, { status: next.status, dca_executed: next.dca_executed, dca_last_exec: new Date(at * 1000).toISOString() })
      life.fills++
    }
    if (life.fills >= goal && (moment !== 'executing' || life.flying !== null)) break
  }
  if (life.fills !== goal || (moment === 'executing' && life.flying === null)) throw new Error(`basket ${i}: ${moment} not reached (${life.fills} of ${goal})`)
  if (moment === 'stopped') {
    const left = LEGS.filter((leg) => legRow(leg).status === 'active')
    legRow(left[int(0, left.length - 1)]).status = ['cancelled', 'expired', 'failed'][int(0, 2)]
  }
  if (moment === 'completed' && rand() < 0.5) {
    expect((await poll(state, life.at)).reason).toBe('completed') // the keeper's next look closes it
    life.keeperClosed = true
  }
  return life
}

const ownerKey = (i: number) => keyOf(5_000 + i)
async function cancel(i: number, id: string) {
  const account = privateKeyToAccount(ownerKey(i))
  const signature = await account.signTypedData({ domain: getCancelOrderDomain(CHAIN), types: CANCEL_BASKET_TYPES, primaryType: 'CancelBasket', message: { id, action: 'cancel' } })
  const text = JSON.stringify({ wallet: account.address.toLowerCase(), chainId: CHAIN, signature })
  const res = await cancelPOST(
    new NextRequest(`http://localhost/api/baskets/${id}/cancel`, { method: 'POST', body: text, headers: { 'content-type': 'application/json', 'content-length': String(text.length), 'x-forwarded-for': '203.0.113.7' } }),
    { params: Promise.resolve({ id }) },
  )
  return { status: res.status, body: (await res.json()) as Row }
}

const zero = () => ({
  cancelled: 0, refused409: 0, legsCancelled: 0, legsUntouched: 0, onChainHashes: 0,
  counterfactual: { polls: 0, picks: 0, wrote: 0, baskets: 0, basketsWithPicks: 0 },
  afterCancel: { polls: 0, picks: 0, wrote: 0, asked: 0 },
  locksWithoutCancel: 0, locksAfterCancel: 0, keeperCloseAfterCancel: 0,
  fillsInFlight: 0, fillsKeptCancelled: 0, fillsRecordedOnce: 0, fillsWithoutCancelMovedStatus: 0,
})
type Counts = ReturnType<typeof zero>
const counts = { seed: SEED, generated: 0, moments: {} as Record<string, number>, combos: new Set<string>(), fillsBefore: 0, memory: zero(), postgres: zero() }
const lives: Life[] = []

/** What the keeper does with the SAME state when nobody cancels: it goes on. */
async function counterfactual(life: Life, state: State, c: Counts) {
  const s = copy(state)
  const tables = { orders: s.orders, baskets: [s.basket], order_executions: [] as Row[] }
  const keeper = keeperWrites(postgrest(memoryStore(tables)), CHAIN)
  if (life.flying !== null) {
    const row = s.orders.find((o) => o.order_hash === s.basket[`leg${life.flying}_order_hash`]) as Row
    const done = Number(row.dca_executed)
    const got = await keeper.recordFill(copy(row), life.tx)
    expect([got.ok, got.rec.recorded, row.dca_executed, tables.order_executions.length]).toEqual([true, true, done + 1, 1])
    expect(['active', 'executed']).toContain(row.status) // the write itself moves an executing row
    c.fillsWithoutCancelMovedStatus++
  }
  const rest = await restOfLife(s, life.at)
  if (s.basket.status === 'active') {
    // at the latest at its end the keeper writes the basket's status
    expect(rest.picks + rest.wrote, `basket ${life.i} (${life.moment}): the keeper does nothing even without the cancel`).toBeGreaterThan(0)
    c.counterfactual.baskets++
    if (rest.picks > 0) c.counterfactual.basketsWithPicks++
  }
  c.counterfactual.polls += rest.polls
  c.counterfactual.picks += rest.picks
  c.counterfactual.wrote += rest.wrote
  const live = s.orders.find((o) => o.status === 'active')
  if (live) {
    expect(await keeper.lock(String(live.id))).toEqual({ locked: true, why: null })
    c.locksWithoutCancel++
  }
}

/** The answer against the state before it, leg by leg. */
function checkAnswer(life: Life, before: State, answer: { status: number; body: Row }, c: Counts) {
  if (life.keeperClosed) {
    expect(answer).toEqual({ status: 409, body: { error: 'Basket is not active', status: 'completed' } })
    c.refused409++
    return
  }
  expect(answer.status, JSON.stringify(answer.body)).toBe(200)
  c.cancelled++
  const legs = answer.body.legs as Row[]
  for (const leg of LEGS) {
    const row = before.orders.find((o) => o.order_hash === before.basket[`leg${leg}_order_hash`]) as Row
    const wasLive = LIVE.includes(String(row.status))
    expect(legs[leg]).toMatchObject({
      index: leg, tokenOut: before.basket[`leg${leg}_token_out`], symbol: row.token_out_symbol, orderId: row.id, orderHash: row.order_hash, executed: row.dca_executed,
      n: before.basket[`leg${leg}_n`], status: wasLive ? 'cancelled' : row.status, wasExecuting: row.status === 'executing',
    })
    expect(computeOrderHash({ types: ORDER_V3_EIP712_TYPES, message: legs[leg].onChain as Row }).toLowerCase()).toBe(row.order_hash)
    c.onChainHashes++
    if (wasLive) c.legsCancelled++
    else c.legsUntouched++
  }
}

/** The rows after the cancel are the rows before it but for the statuses the function writes. `ignore`: a trigger's column. */
function checkRows(life: Life, before: State, after: State, ignore: string[] = []) {
  const strip = (r: Row) => Object.fromEntries(Object.entries(r).filter(([k]) => !ignore.includes(k)))
  const cancels = !life.keeperClosed
  expect(strip(after.basket)).toEqual({ ...strip(before.basket), status: cancels ? 'cancelled' : 'completed' })
  expect(after.orders.map(strip)).toEqual(before.orders.map((o) => ({ ...strip(o), ...(cancels && LIVE.includes(String(o.status)) ? { status: 'cancelled' } : {}) })))
}

/** After the cancel: the keeper's own code decides nothing, picks nothing, locks nothing, and cannot close the basket. */
async function keeperStopped(life: Life, read: () => Promise<State>, fetchRows: ReturnType<typeof postgrest>, executions: (tx: string) => Promise<Row[]>, before: State, c: Counts) {
  const nothing = async (state: State) => {
    const rest = await restOfLife(state, life.at)
    expect([rest.picks, rest.wrote, rest.asked, [...rest.reasons]], `basket ${life.i} (${life.moment})`).toEqual([0, 0, 0, ['basket_not_active']])
    c.afterCancel.polls += rest.polls
    c.afterCancel.picks += rest.picks
    c.afterCancel.wrote += rest.wrote
    c.afterCancel.asked += rest.asked
  }
  await nothing(await read())
  if (life.keeperClosed) return
  const keeper = keeperWrites(fetchRows, CHAIN)
  const live = before.orders.find((o) => o.status === 'active')
  if (live) {
    // a cycle that read the leg before the cancel and locks it after: no row
    expect((await keeper.lock(String(live.id))).locked).toBe(false)
    c.locksAfterCancel++
  }
  // the keeper's own basket writer: `completed` only moves an active basket
  expect(await createBasketDb({ supabaseFetch: fetchRows, chainId: CHAIN }).setBasketStatus(String(before.basket.id), 'completed')).toBe(false)
  c.keeperCloseAfterCancel++
  if (life.flying === null) return
  // the transaction in flight is confirmed after the cancel: the keeper records it from the row it read before the send
  c.fillsInFlight++
  const sent = before.orders.find((o) => o.order_hash === before.basket[`leg${life.flying}_order_hash`]) as Row
  for (const again of [false, true]) {
    const got = await keeper.recordFill(copy(sent), life.tx)
    expect([got.ok, got.rec]).toEqual([true, again ? { recorded: false, reason: 'duplicate' } : { recorded: true }])
    const now = await read()
    const row = now.orders.find((o) => o.id === sent.id) as Row
    expect([row.status, row.dca_executed, row.tx_hash, row.executed_at ?? null]).toEqual(['cancelled', Number(sent.dca_executed) + 1, life.tx, null])
    expect(now.basket.status).toBe('cancelled')
    const recorded = await executions(life.tx)
    expect(recorded.map((e) => [e.order_id, e.execution_number, e.status])).toEqual([[sent.id, Number(sent.dca_executed) + 1, 'confirmed']])
    await nothing(now)
  }
  c.fillsKeptCancelled++
  c.fillsRecordedOnce++
}

describe('the property: 500 baskets cancelled at random moments; the keeper decides none of them again', () => {
  let scratch: Scratch | null = null
  /** The states the baskets were in when they were cancelled, by basket. */
  const befores: State[] = []

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW_MS)
    db.reset()
    basketRoute.reset()
    for (let i = 0; i < COUNT; i++) {
      const opts = optionsOf(i)
      const text = JSON.stringify((await buildBasket(NOW_S, opts)).body)
      const res = await createPOST(new NextRequest('http://localhost/api/baskets', {
        method: 'POST', body: text, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'x-forwarded-for': '203.0.113.7' },
      }))
      if (res.status !== 201) throw new Error(`basket ${i} not created: ${await res.text()}`)
      counts.combos.add(`${opts.split}/${opts.cadence}/${opts.firstBuy}/${opts.legs!.some((l) => l >= 4)}`)
    }
    if (PG_RUN) {
      // the same 500 creations through the real function; the memory rows then take the ids Postgres gave
      scratch = await createScratch('cancel_property')
      const arg = (x: unknown) => (x === null || x === undefined ? 'NULL' : `$j$${JSON.stringify(x)}$j$::jsonb`)
      const script = db.basketArgs.map((a) => `SELECT (create_basket_within_ceilings(${arg(a.p_basket)}, ${arg(a.p_orders)}, ${arg(a.p_trust)}, ${arg(a.p_trusted)}) ? 'basket')::int;`).join('\n')
      expect((await psql(scratch.dsn, ['-f', '-'], script)).trim().split('\n')).toEqual(Array(COUNT).fill('1'))
      const ids = JSON.parse(await scratch.scalar(
        "SELECT jsonb_build_object('baskets', (SELECT jsonb_object_agg(leg0_order_hash, id) FROM baskets), 'orders', (SELECT jsonb_object_agg(order_hash, id) FROM orders))",
      )) as { baskets: Record<string, string>; orders: Record<string, string> }
      for (const b of db.baskets) b.id = ids.baskets[String(b.leg0_order_hash)]
      for (const o of db.rows) o.id = ids.orders[String(o.order_hash)]
      for (const b of db.baskets) for (const o of db.rows) if (LEGS.some((leg) => b[`leg${leg}_order_hash`] === o.order_hash)) o.basket_id = b.id
    }
    for (let i = 0; i < COUNT; i++) {
      const basket = db.baskets[i]
      const life = await live(i, MOMENTS[i % MOMENTS.length], { basket, orders: db.rows.filter((o) => o.basket_id === basket.id), ticks: [] })
      lives.push(life)
      befores.push(copy(life.state))
      counts.generated++
      counts.moments[life.moment] = (counts.moments[life.moment] ?? 0) + 1
      counts.fillsBefore += life.fills
    }
    if (scratch) {
      // the 500 lives, written to Postgres
      const list = (rows: Row[]) => `$j$${JSON.stringify(rows)}$j$::jsonb`
      const orders = lives.flatMap((l) => l.state.orders).map(({ id, status, dca_executed, dca_last_exec }) => ({ id, status, dca_executed, dca_last_exec }))
      const ticks = lives.flatMap((l) => l.state.ticks).map((t) => Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'id' && k !== 'created_at')))
      const columns = Object.keys(ticks[0]).join(', ')
      await psql(scratch.dsn, ['-f', '-'], `
UPDATE orders o SET status = x.status, dca_executed = x.dca_executed, dca_last_exec = x.dca_last_exec FROM jsonb_populate_recordset(NULL::orders, ${list(orders)}) x WHERE o.id = x.id;
UPDATE baskets b SET status = x.status FROM jsonb_populate_recordset(NULL::baskets, ${list(lives.map((l) => ({ id: l.state.basket.id, status: l.state.basket.status })))}) x WHERE b.id = x.id;
INSERT INTO basket_ticks (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::basket_ticks, ${list(ticks)});`)
    }
  }, 600_000)

  afterAll(async () => {
    vi.useRealTimers()
    // The counts, for the branch's FEEDBACK: written where CANCEL_PROPERTY_REPORT names (a scratch file), never by default.
    const report = process.env.CANCEL_PROPERTY_REPORT
    if (report) writeFileSync(report, `${JSON.stringify({ ...counts, combos: counts.combos.size, pg: PG_RUN }, null, 1)}\n`)
    if (scratch) await scratch.drop()
  })

  /** What every run must have seen, so that no count above is empty. */
  function complete(c: Counts) {
    const closed = lives.filter((l) => l.keeperClosed).length
    expect(closed).toBeGreaterThan(20)
    expect(c).toMatchObject({
      cancelled: COUNT - closed, refused409: closed, onChainHashes: 3 * (COUNT - closed), fillsInFlight: 100, fillsKeptCancelled: 100, fillsRecordedOnce: 100,
      fillsWithoutCancelMovedStatus: 100, afterCancel: { picks: 0, wrote: 0, asked: 0 }, keeperCloseAfterCancel: COUNT - closed,
    })
    expect(c.legsCancelled + c.legsUntouched).toBe(3 * (COUNT - closed))
    expect(c.counterfactual.baskets).toBe(COUNT - closed)
    expect(c.counterfactual.basketsWithPicks).toBeGreaterThan(300)
    expect(c.locksAfterCancel).toBeGreaterThan(300)
  }

  it('in memory: every basket stops for the keeper; without the cancel every one of them goes on', async () => {
    expect(counts.moments).toEqual(Object.fromEntries(MOMENTS.map((m) => [m, 100])))
    expect(counts.combos.size).toBe(48)
    const executions: Row[] = []
    const fetchRows = postgrest(memoryStore({ orders: db.rows, baskets: db.baskets, order_executions: executions }))
    for (const [i, life] of lives.entries()) {
      const before = befores[i]
      await counterfactual(life, before, counts.memory)
      const answer = await cancel(i, String(before.basket.id))
      life.answer = copy(answer)
      checkAnswer(life, before, answer, counts.memory)
      const read = async () => ({ basket: life.state.basket, orders: life.state.orders, ticks: life.state.ticks })
      checkRows(life, before, await read())
      await keeperStopped(life, read, fetchRows, async (tx) => executions.filter((e) => e.tx_hash === tx), before, counts.memory)
    }
    complete(counts.memory)
  }, 600_000)

  it.skipIf(!PG_RUN)('on Postgres, through the real function: the same answers, and the keeper stops on the rows it stores', async () => {
    const s = scratch as Scratch
    const fetchRows = postgrest(pgStore(s.dsn))
    const quote = (x: unknown) => `'${String(x).replace(/'/g, "''")}'`
    db.cancelVia = async (args) => {
      const out = await psql(s.dsn, ['-c', `SELECT cancel_basket(${quote(args.p_id)}::uuid, ${quote(args.p_wallet)}, ${Number(args.p_chain_id)})`])
      return { data: JSON.parse(out), error: null }
    }
    const stateOf = async (id: string): Promise<State> =>
      JSON.parse(await s.scalar(
        `SELECT jsonb_build_object('basket', (SELECT to_jsonb(b) FROM baskets b WHERE b.id = ${quote(id)}::uuid), ` +
          `'orders', (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.order_hash) FROM orders o WHERE o.basket_id = ${quote(id)}::uuid), ` +
          `'ticks', (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.tick), '[]'::jsonb) FROM basket_ticks t WHERE t.basket_id = ${quote(id)}::uuid))`,
      )) as State
    const executions = async (tx: string) => JSON.parse(await s.scalar(`SELECT coalesce(jsonb_agg(to_jsonb(e)), '[]'::jsonb) FROM order_executions e WHERE e.tx_hash = ${quote(tx)}`)) as Row[]
    for (const [i, life] of lives.entries()) {
      const id = String(befores[i].basket.id)
      const before = await stateOf(id)
      await counterfactual(life, before, counts.postgres)
      const answer = await cancel(i, id)
      checkAnswer(life, before, answer, counts.postgres)
      expect(answer).toEqual(life.answer) // the model's answer, word for word
      checkRows(life, before, await stateOf(id), ['updated_at'])
      await keeperStopped(life, () => stateOf(id), fetchRows, executions, before, counts.postgres)
    }
    complete(counts.postgres)
    expect(counts.postgres).toEqual(counts.memory)
  }, 1_200_000)
})
