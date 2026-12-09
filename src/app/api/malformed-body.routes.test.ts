// @vitest-environment node
/**
 * [goal 143 §1 / A110 P-3] Malformed input is a 400 or 413, never a 500.
 *
 * Every route handler that reads a JSON body gets the three malformed forms the outside probes sent: a body that is not
 * JSON (`{`), one that parses to `null`, and (where the route caps its body) a chunked body over the cap with no
 * Content-Length. Each answer is checked: the handler resolves (nothing thrown, so Next never writes its own 500 and
 * stack), the status is never 5xx, and no Error (a stack) reaches console.error or console.warn. Auth, KV and the
 * rate limiter are faked so each request reaches its body read; nothing reaches a database or an upstream.
 *
 * Routes whose contract answers malformed input with a 200 (the fire-and-forget log routes, the Telegram webhook)
 * keep that answer; the others answer 400 or 413. POST /api/orders and PATCH /api/orders/[id] answer exactly the
 * bodies goal 143 §1 names.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { randomUUID } from 'node:crypto'

const writes = vi.hoisted(() => [] as string[])
vi.mock('@/lib/supabase', () => {
  const chain = (table: string): Record<string, unknown> => {
    const c: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'neq', 'in', 'is', 'gte', 'lte', 'gt', 'lt', 'order', 'limit', 'range', 'single', 'maybeSingle']) c[m] = () => c
    for (const m of ['insert', 'update', 'upsert', 'delete']) {
      c[m] = () => {
        writes.push(`${m}:${table}`)
        return c
      }
    }
    c.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null, count: 0 })
    return c
  }
  const client = { from: chain, rpc: () => chain('rpc') }
  return { getSupabase: () => client, getSupabaseLogger: () => client, getSupabaseAdmin: () => client, isSupabaseEnabled: () => true }
})
vi.mock('@/lib/kv', async () => {
  const { fakeUpstash } = await import('@/test-utils/fake-upstash-kv')
  return { kv: fakeUpstash.kv, kvRaw: fakeUpstash.kvRaw }
})
vi.mock('@/lib/kv-rate-limiter', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')
  const allow = async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 })
  return { ...actual, checkRateLimit: allow, checkRateLimitWithin: allow }
})
vi.mock('@/lib/api-auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-auth')>('@/lib/api-auth')
  return {
    ...actual,
    verifyApiKey: async () => ({ ok: true, keyId: 'k', keyName: 'test', tier: 'free', rateLimitHeaders: {} }),
  }
})

import { DEFAULT_MAX_BODY_BYTES, RPC_MAX_BODY_BYTES } from '@/lib/body-limit'
import * as apiKeys from './admin/api-keys/route'
import * as dcaFreeze from './admin/dca-freeze/route'
import * as killSwitch from './admin/kill-switch/route'
import * as uiVersion from './admin/ui-version/route'
import * as logActivity from './log-activity/route'
import * as logQuote from './log-quote/route'
import * as logSwap from './log-swap/route'
import * as orders from './orders/route'
import * as orderById from './orders/[id]/route'
import * as quote from './quote/route'
import * as rpc from './rpc/route'
import * as swap from './swap/route'
import * as telegram from './telegram/webhook/route'
import * as v1Swap from './v1/swap/route'

// Built at run time: a fake bearer secret for the route tests, never a credential (no literal for gitleaks to flag).
const SECRET = `tsmb-${randomUUID()}`
const BEARER = { authorization: `Bearer ${SECRET}` }

type Handler = (req: NextRequest, ctx?: unknown) => Promise<Response>
interface Case {
  name: string
  route: string
  handler: Handler
  method?: string
  headers?: Record<string, string>
  ctx?: unknown
  /** The route's cap, when it caps its body (bodySizeGuard); absent: no over-cap case. */
  cap?: number
  /** Expected [status, body] for `{`, `null` and the over-cap body. */
  invalid: [number, unknown]
  nullBody: [number, unknown]
  overCap?: [number, unknown]
}

const TOO_LARGE = { error: 'Request body too large' }
const NOT_OBJECT = { error: 'Request body must be a JSON object' }
const ID_CTX = { params: Promise.resolve({ id: '1' }) }

const CASES: Case[] = [
  // goal 143 §1: the two routes the probes hit, exact bodies.
  { name: 'POST /api/orders', route: 'orders', handler: orders.POST as Handler, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [400, { error: 'Invalid JSON body' }], nullBody: [400, NOT_OBJECT], overCap: [413, TOO_LARGE] },
  { name: 'PATCH /api/orders/[id]', route: 'orders/1', handler: orderById.PATCH as Handler, method: 'PATCH', ctx: ID_CTX, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [400, { error: 'Invalid JSON body' }], nullBody: [400, NOT_OBJECT], overCap: [413, TOO_LARGE] },
  // The sweep: every other route that reads a JSON body.
  { name: 'POST /api/quote', route: 'quote', handler: quote.POST as Handler, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [400, { error: 'Invalid JSON body' }], nullBody: [400, NOT_OBJECT], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/swap', route: 'swap', handler: swap.POST as Handler,
    invalid: [400, { error: 'Invalid JSON body' }], nullBody: [400, NOT_OBJECT] },
  { name: 'POST /api/admin/kill-switch', route: 'admin/kill-switch', handler: killSwitch.POST as Handler, headers: BEARER, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [400, { error: 'invalid JSON body' }], nullBody: [400, NOT_OBJECT], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/admin/dca-freeze', route: 'admin/dca-freeze', handler: dcaFreeze.POST as Handler, headers: BEARER, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [400, { error: 'invalid JSON body' }], nullBody: [400, NOT_OBJECT], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/admin/ui-version', route: 'admin/ui-version', handler: uiVersion.POST as Handler, headers: BEARER, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [400, { error: 'invalid JSON body' }], nullBody: [400, NOT_OBJECT], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/admin/api-keys', route: 'admin/api-keys', handler: apiKeys.POST as Handler, headers: BEARER, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [400, { error: 'Invalid JSON body.' }], nullBody: [400, { error: 'Request body must be a JSON object.' }], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/v1/swap', route: 'v1/swap', handler: v1Swap.POST as Handler, headers: { 'x-api-key': 'test-key' }, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [400, { error: 'Invalid JSON body.' }], nullBody: [400, { error: 'Request body must be a JSON object.' }], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/rpc', route: 'rpc', handler: rpc.POST as Handler, cap: RPC_MAX_BODY_BYTES,
    invalid: [400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }],
    nullBody: [400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }], overCap: [413, TOO_LARGE] },
  // Contracts that answer a 200 to what they cannot use (Telegram retries anything else; the log routes never fail).
  { name: 'POST /api/telegram/webhook', route: 'telegram/webhook', handler: telegram.POST as Handler, headers: { 'x-telegram-bot-api-secret-token': SECRET }, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [200, { ok: true }], nullBody: [200, { ok: true }], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/log-activity', route: 'log-activity', handler: logActivity.POST as Handler, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [200, { ok: true }], nullBody: [200, { ok: true }], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/log-quote', route: 'log-quote', handler: logQuote.POST as Handler, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [200, { ok: true }], nullBody: [400, { error: 'Missing required fields' }], overCap: [413, TOO_LARGE] },
  { name: 'POST /api/log-swap', route: 'log-swap', handler: logSwap.POST as Handler, cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [200, { ok: false, error: 'invalid_body' }], nullBody: [400, { error: 'Missing required fields' }], overCap: [200, { ok: false, error: 'invalid_body' }] },
  { name: 'PATCH /api/log-swap', route: 'log-swap', handler: logSwap.PATCH as Handler, method: 'PATCH', cap: DEFAULT_MAX_BODY_BYTES,
    invalid: [200, { ok: true }], nullBody: [400, { error: 'txHash is required' }], overCap: [200, { ok: true }] },
]

function request(c: Case, body: BodyInit): NextRequest {
  return new NextRequest(`http://localhost/api/${c.route}`, {
    method: c.method ?? 'POST',
    headers: { 'content-type': 'application/json', ...c.headers },
    body,
    duplex: 'half',
  } as unknown as ConstructorParameters<typeof NextRequest>[1])
}

/** A chunked body over `cap`, no Content-Length: the 20 KB form of the probes for the 10 KB cap. */
function overCapStream(cap: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(JSON.stringify({ pad: 'x'.repeat(cap * 2) }))
  let taken = 0
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (taken >= bytes.length) return controller.close()
        const part = bytes.subarray(taken, taken + 1024)
        taken += part.length
        controller.enqueue(part)
      },
    },
    { highWaterMark: 0 },
  )
}

const logged: unknown[][] = []
const fetchSpy = vi.fn(async () => new Response('{}', { status: 500 }))
beforeEach(() => {
  writes.length = 0
  logged.length = 0
  fetchSpy.mockClear()
  vi.stubGlobal('fetch', fetchSpy)
  for (const name of ['ADMIN_API_KEYS_SECRET', 'DCA_FREEZE_SECRET', 'KILL_SWITCH_SECRET', 'UI_V2_ADMIN_SECRET', 'TELEGRAM_WEBHOOK_SECRET']) {
    vi.stubEnv(name, SECRET)
  }
  vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:9')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'route-test-key')
  for (const level of ['error', 'warn'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args) })
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

async function answer(c: Case, body: BodyInit): Promise<[number, unknown]> {
  // Resolves, never rejects: a rejection is Next's own 500 with a stack in the log.
  const res = await c.handler(request(c, body), c.ctx)
  return [res.status, await res.json()]
}

function noStackLogged() {
  const stacks = logged.filter((args) => args.some((a) => a instanceof Error))
  expect(stacks).toEqual([])
}

describe('goal 143 §1: a body that is not JSON answers 400 (or the route\'s own 200), never 5xx', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const got = await answer(c, '{')
    expect(got).toEqual(c.invalid)
    expect(got[0]).toBeLessThan(500)
    noStackLogged()
    expect(writes).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('goal 143 §1: a body that parses to null answers 400 (or the route\'s own 200), never 5xx', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const got = await answer(c, 'null')
    expect(got).toEqual(c.nullBody)
    expect(got[0]).toBeLessThan(500)
    noStackLogged()
    expect(writes).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('goal 143 §1: a chunked body past the cap answers 413 (or the route\'s own 200), never 5xx', () => {
  const capped = CASES.filter((c) => c.overCap && c.cap)
  it.each(capped.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const got = await answer(c, overCapStream(c.cap as number))
    expect(got).toEqual(c.overCap)
    expect(got[0]).toBeLessThan(500)
    noStackLogged()
    expect(writes).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('goal 143 §1: other non-object bodies on the two order routes', () => {
  it.each([['an array', '[]'], ['a number', '1'], ['a string', '"x"'], ['a boolean', 'true']])('%s answers 400 "%s"', async (_label, body) => {
    for (const c of CASES.slice(0, 2)) {
      expect(await answer(c, body)).toEqual([400, NOT_OBJECT])
    }
    noStackLogged()
  })
})
