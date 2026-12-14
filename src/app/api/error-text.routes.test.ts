// @vitest-environment node
/**
 * [goal 143 §2 / A85 SEC-7 / A110 P-11] No internal error text in a response.
 *
 * Each route below is driven into its error path with an error whose text is what a database or an upstream says (a
 * relation name, a URL carrying a key). The answer must be the route's FIXED text for that case, exactly, and hold
 * none of that text; the detail must reach the server log, through the redaction (errorDetailForLog: the key is gone).
 * A 200 that reports a failure carries a fixed `error`, never the database's.
 *
 * POST /api/orders (insert refused, unexpected throw) and PATCH /api/orders/[id] are in the orders suites
 * (orders-server-order-hash.test.ts, orders-cancel.test.ts), whose harnesses sign real orders.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
// [goal 144] These cases test what the routes answer, not their per-client limits (route-limits.routes.test.ts does):
// every limit lets the request through, as it does for one client under its limit.
vi.mock('@/lib/route-limits', async (importOriginal) =>
  (await import('@/test-utils/route-limits-off')).routeLimitsOff(await importOriginal<typeof import('@/lib/route-limits')>()))
import { NextRequest } from 'next/server'
import { randomUUID } from 'node:crypto'
import type { Row } from '@/test-utils/fake-postgrest'
import { makeOrderRow, makeOrdersDb, prng } from '@/test-utils/orders-db-fixture'

// ── the leak every case carries ─────────────────────────────────────────────────────────────────────────────────────
// Built at run time: a key-shaped value inside a URL, the way a client or upstream error can carry one.
const KEY = `leak-${randomUUID()}`
const DB_TEXT = `relation "public.swaps" does not exist (https://db.example.supabase.co/rest/v1/swaps?apikey=${KEY})`
const DB_ERROR = { code: '42P01', message: DB_TEXT, details: `key=${KEY}`, hint: 'check the schema' }

/** A PostgREST chain whose every read resolves to DB_ERROR. */
function failingChain(): Record<string, unknown> {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'neq', 'in', 'is', 'not', 'or', 'gte', 'lte', 'gt', 'lt', 'order', 'limit', 'range', 'abortSignal']) c[m] = () => c
  for (const m of ['single', 'maybeSingle']) c[m] = async () => ({ data: null, error: DB_ERROR })
  c.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: DB_ERROR, count: null })
  return c
}

// ── mocks ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const state = vi.hoisted(() => ({
  /** @supabase/supabase-js createClient (the orders routes). */
  ordersClient: null as unknown,
  /** @/lib/supabase getSupabase (analytics, health). */
  libClient: null as unknown,
}))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => state.ordersClient }))
vi.mock('@/lib/supabase', () => ({
  getSupabase: () => state.libClient,
  getSupabaseAdmin: () => state.libClient,
  getSupabaseLogger: () => state.libClient,
  isSupabaseEnabled: () => true,
}))
vi.mock('@/lib/kv', async () => {
  const { fakeUpstash } = await import('@/test-utils/fake-upstash-kv')
  return { kv: fakeUpstash.kv, kvRaw: fakeUpstash.kvRaw }
})
vi.mock('@/lib/kv-rate-limiter', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')
  const allow = async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 })
  return { ...actual, checkRateLimit: allow, checkRateLimitWithin: allow }
})
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return { ...actual, fetchMetaQuote: vi.fn(), diagnoseQuoteSources: vi.fn(), fetchApproveSpender: vi.fn() }
})
vi.mock('@/lib/circuit-breaker', async () => {
  const actual = await vi.importActual<typeof import('@/lib/circuit-breaker')>('@/lib/circuit-breaker')
  return { ...actual, isSystemHalted: vi.fn(async () => false) }
})
vi.mock('@/lib/monitoring-loop', () => ({ runMonitoringTick: vi.fn() }))

import { fetchMetaQuote, diagnoseQuoteSources, fetchApproveSpender } from '@/lib/api'
import { isSystemHalted } from '@/lib/circuit-breaker'
import { runMonitoringTick } from '@/lib/monitoring-loop'
import { SequencerDownError } from '@/lib/chains/sequencer-check'
import * as quote from './quote/route'
import * as spender from './spender/route'
import * as analytics from './analytics/route'
import * as health from './health/route'
import * as tick from './monitor/tick/route'
import * as orders from './orders/route'
import * as executions from './orders/[id]/executions/route'
import * as stats from './orders/stats/route'

// The public texts, written out (they are the contract the clients see; lib/quote-errors.ts holds them).
const QUOTE_FAILED = 'Quote failed. Try again shortly.'
const QUOTE_NO_QUOTES = 'No valid quotes. Try a different pair or amount.'
const QUOTE_NO_ROUTE = 'No valid quotes. No route or not enough liquidity for this pair or amount.'
const BASE_SEQUENCER_DOWN = 'Base sequencer is down or recovering: quotes are paused until it stabilizes.'

// A fake bearer secret for the gated routes, 41 characters, never a credential (built at run time).
const SECRET = `tsmb-${randomUUID()}`
const BEARER = { authorization: `Bearer ${SECRET}` }
const WALLET = `0x${'7a'.repeat(20)}`
const TOKEN_A = `0x${'11'.repeat(20)}`
const TOKEN_B = `0x${'22'.repeat(20)}`

const logged: string[] = []
let amountSeq = 1_000_000
/** A fresh amount per quote, so the shared quote cache never answers for an earlier case. */
const nextAmount = () => String(amountSeq++)

beforeEach(() => {
  logged.length = 0
  for (const level of ['error', 'warn'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
  }
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network access in a unit test') }))
  vi.stubEnv('SUPABASE_URL', 'https://stub.supabase.co')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-stub')
  for (const name of ['DEBUG_QUOTE_TOKEN', 'HEALTH_TOKEN', 'MONITOR_CRON_SECRET']) vi.stubEnv(name, SECRET)
  state.libClient = { from: () => failingChain() }
  state.ordersClient = { from: () => failingChain() }
  vi.mocked(fetchMetaQuote).mockReset()
  vi.mocked(diagnoseQuoteSources).mockReset()
  vi.mocked(fetchApproveSpender).mockReset()
  vi.mocked(isSystemHalted).mockReset().mockResolvedValue(false)
  vi.mocked(runMonitoringTick).mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

/** The answer holds no part of the leaked text, and the log has the detail with the key redacted. */
function leakStaysInTheLog(body: unknown) {
  const text = JSON.stringify(body)
  for (const part of ['public.swaps', 'does not exist', 'supabase.co', KEY]) expect(text).not.toContain(part)
  const log = logged.join('\n')
  expect(log).toContain('does not exist')
  expect(log).not.toContain(KEY)
}

const get = (path: string, headers: Record<string, string> = {}) => new NextRequest(`http://localhost${path}`, { headers })
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
async function answer(res: Response): Promise<[number, Record<string, unknown>]> {
  return [res.status, (await res.json()) as Record<string, unknown>]
}

describe('/api/quote answers a fixed text per case (goal 143 §2, quote via adapters/shared.ts)', () => {
  const quotePath = (amount: string) => `/api/quote?src=${TOKEN_A}&dst=${TOKEN_B}&amount=${amount}&srcDecimals=18&dstDecimals=18`

  it.each([
    ['no source answered, the first one\'s own text', `No valid quotes. 1inch: ${DB_TEXT}`, QUOTE_NO_QUOTES],
    ['a source said the pair has no liquidity', 'No valid quotes. Uniswap V3: Insufficient liquidity for this pair/amount.', QUOTE_NO_ROUTE],
    ['a throw the route did not expect', DB_TEXT, QUOTE_FAILED],
  ])('GET, %s: 502 with its fixed text', async (_label, thrown, expected) => {
    vi.mocked(fetchMetaQuote).mockRejectedValue(new Error(thrown))
    const [status, body] = await answer(await quote.GET(get(quotePath(nextAmount()))))
    expect([status, body]).toEqual([502, { error: expected }])
    if (thrown.includes(KEY)) leakStaysInTheLog(body)
  })

  it('POST, the same: 502 with the fixed text', async () => {
    vi.mocked(fetchMetaQuote).mockRejectedValue(new Error(`No valid quotes. 0x: ${DB_TEXT}`))
    const res = await quote.POST(post('/api/quote', { src: TOKEN_A, dst: TOKEN_B, amount: nextAmount(), srcDecimals: 18, dstDecimals: 18 }))
    const [status, body] = await answer(res)
    expect([status, body]).toEqual([502, { error: QUOTE_NO_QUOTES }])
    leakStaysInTheLog(body)
  })

  it('a sequencer-down 503 answers the chain\'s sentence, built from the chain id, never the error\'s text', async () => {
    const down = new SequencerDownError(8453)
    down.message = DB_TEXT
    vi.mocked(fetchMetaQuote).mockRejectedValue(down)
    const [status, body] = await answer(await quote.GET(get(`${quotePath(nextAmount())}&chainId=8453`)))
    expect([status, body]).toEqual([503, { error: BASE_SEQUENCER_DOWN, sequencerDown: true }])
  })

  it('a throw outside the quote (the halt check): 500 with the fixed text', async () => {
    vi.mocked(isSystemHalted).mockRejectedValue(new Error(DB_TEXT))
    const [status, body] = await answer(await quote.GET(get(quotePath(nextAmount()))))
    expect([status, body]).toEqual([500, { error: QUOTE_FAILED }])
    leakStaysInTheLog(body)
  })

  it('debug=sources (behind DEBUG_QUOTE_TOKEN): pipeline.error is the fixed text (owner 2026-12-08 "HTTP fixed")', async () => {
    vi.mocked(diagnoseQuoteSources).mockResolvedValue({ chainId: 1, sources: [], env: {} } as never)
    vi.mocked(fetchMetaQuote).mockRejectedValue(new Error(DB_TEXT))
    const [status, body] = await answer(await quote.GET(get(`${quotePath(nextAmount())}&debug=sources`, BEARER)))
    expect(status).toBe(200)
    expect(body.pipeline).toEqual({ totalMs: expect.any(Number), status: 'error', error: QUOTE_FAILED })
    leakStaysInTheLog(body)
  })
})

describe('the other routes answer a fixed text (goal 143 §2)', () => {
  it('GET /api/spender: a failed lookup is a 502 with a fixed text', async () => {
    vi.mocked(fetchApproveSpender).mockRejectedValue(new Error(DB_TEXT))
    const [status, body] = await answer(await spender.GET(get('/api/spender?source=1inch')))
    expect([status, body]).toEqual([502, { error: 'Could not get the spender for this source.' }])
    leakStaysInTheLog(body)
  })

  it('GET /api/analytics: a failed read is still a 200 with an empty dashboard, and a fixed `error`', async () => {
    const [status, body] = await answer(await analytics.GET(new Request('http://localhost/api/analytics')))
    expect(status).toBe(200)
    expect(body).toMatchObject({ enabled: true, error: 'Could not read swaps.' })
    expect(body.dashboard).toBeTruthy()
    leakStaysInTheLog(body)
  })

  it('GET /api/health (behind HEALTH_TOKEN): the table errors are a fixed text (owner 2026-12-08 "HTTP fixed")', async () => {
    const [status, body] = await answer(await health.GET(get('/api/health', BEARER)))
    expect(status).toBe(503)
    expect(body).toMatchObject({
      status: 'FAIL',
      swapsTableExists: false,
      swapsTableError: 'read failed: detail in the server log',
      quotesTableExists: false,
      quotesTableError: 'read failed: detail in the server log',
    })
    leakStaysInTheLog(body)
  })

  it('POST /api/monitor/tick (behind MONITOR_CRON_SECRET): a failed tick is a 500 with a fixed text', async () => {
    vi.mocked(runMonitoringTick).mockRejectedValue(new Error(DB_TEXT))
    const [status, body] = await answer(await tick.POST(post('/api/monitor/tick', {}, BEARER)))
    expect([status, body]).toEqual([500, { error: 'tick failed' }])
    leakStaysInTheLog(body)
  })

  it('GET /api/orders (finished statuses, no signature needed): a failed read is a 200 with no rows and a fixed `error`', async () => {
    const res = await orders.GET(get(`/api/orders?wallet=${WALLET}&status=executed`))
    const [status, body] = await answer(res)
    expect([status, body]).toEqual([200, { orders: [], error: 'Could not read orders.' }])
    leakStaysInTheLog(body)
  })

  it('GET /api/orders/[id]/executions: a failed fills read is a 200 with the order, no rows and a fixed `error`', async () => {
    const order: Row = makeOrderRow(prng(143), { wallet: WALLET, status: 'executed', order_type: 'dca' })
    const db = makeOrdersDb({ orders: [order], order_executions: [] })
    state.ordersClient = { from: (table: string) => (table === 'order_executions' ? failingChain() : db.client.from(table)) }
    const res = await executions.GET(get(`/api/orders/${String(order.id)}/executions?wallet=${WALLET}`), {
      params: Promise.resolve({ id: String(order.id) }),
    })
    const [status, body] = await answer(res)
    expect(status).toBe(200)
    expect(body).toMatchObject({ executions: [], error: 'Could not read the fills.' })
    expect(body.order).toMatchObject({ chain_id: order.chain_id, dca_total: order.dca_total, tx_hash: order.tx_hash })
    leakStaysInTheLog(body)
  })

  it('GET /api/orders/stats: a throw is a 500 with a fixed text', async () => {
    state.ordersClient = { from: () => { throw new Error(DB_TEXT) } }
    const [status, body] = await answer(await stats.GET(get('/api/orders/stats')))
    expect([status, body]).toEqual([500, { error: 'Internal error' }])
    leakStaysInTheLog(body)
  })
})
