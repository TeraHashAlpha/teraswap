// @vitest-environment node
/**
 * [goal 143 §3 / A110 P-4] An unset secret answers like a wrong one.
 *
 * kill-switch, dca-freeze, ui-version, monitor/tick, monitor/heartbeat/admin and monitor/keepers used to answer a 503
 * "not configured" when their secret was unset: an outside caller could tell an unarmed route from a wrong token. Now:
 *  - unset answers EXACTLY what a wrong token gets on that route (status, body, Cache-Control), with or without a
 *    Bearer header;
 *  - the route does no work: no body read, no KV access, none of its work functions called, no cookie set;
 *  - the misconfiguration is logged once per process per variable NAME (configuredSecret, lib/auth.ts), never per
 *    request, and never with a value.
 *
 * [goal 143 §4 / A110 P-6] A weak secret (under 32 characters, "undefined" or "null") counts as unset, on every route
 * a configured secret guards (the six above plus api-keys, quote's debug branch, health, monitor, monitor/alerts):
 * the MATCHING token gets exactly the wrong-token answer and the route does exactly the wrong-token work.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { randomUUID } from 'node:crypto'
import net from 'node:net'

// ── every way a route could do work, recorded ───────────────────────────────────────────────────────────────────────
const work = vi.hoisted(() => [] as string[])
vi.mock('@/lib/kv', () => {
  const record = (store: string) => new Proxy({}, {
    get: (_t, method) => (...args: unknown[]) => {
      work.push(`${store}.${String(method)}(${String(args[0] ?? '')})`)
      return Promise.resolve(null)
    },
  })
  return { kv: record('kv'), kvRaw: record('kvRaw') }
})
vi.mock('@/lib/kv-rate-limiter', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kv-rate-limiter')>('@/lib/kv-rate-limiter')
  const allow = async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 })
  return { ...actual, checkRateLimit: allow, checkRateLimitWithin: allow }
})
vi.mock('@/lib/dca-freeze', () => ({
  getDcaFreezeState: vi.fn(async () => { work.push('getDcaFreezeState'); return { frozen: false } }),
  setDcaFreezeState: vi.fn(async () => { work.push('setDcaFreezeState') }),
}))
vi.mock('@/lib/monitoring-loop', () => ({
  runMonitoringTick: vi.fn(async () => { work.push('runMonitoringTick'); return {} }),
}))
vi.mock('@/lib/source-state-machine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/source-state-machine')>('@/lib/source-state-machine')
  return { ...actual, getAllStatuses: vi.fn(async () => { work.push('getAllStatuses'); return [] }) }
})
vi.mock('@/lib/grace-period', async () => {
  const actual = await vi.importActual<typeof import('@/lib/grace-period')>('@/lib/grace-period')
  return { ...actual, isInGracePeriodAsync: vi.fn(async () => { work.push('isInGracePeriodAsync'); return false }) }
})
vi.mock('@/lib/keeper-health-monitor', async () => {
  const actual = await vi.importActual<typeof import('@/lib/keeper-health-monitor')>('@/lib/keeper-health-monitor')
  return { ...actual, readAllKeeperPausedStates: vi.fn(async () => { work.push('readAllKeeperPausedStates'); return [] }) }
})

type Handler = (req: NextRequest) => Promise<Response>
interface RouteCase {
  name: string
  secret: string
  path: string
  method: 'GET' | 'POST'
  body?: unknown
  load: () => Promise<Handler>
  /** The route's own wrong-token answer: what an unset secret must answer too. */
  wrong: { status: number; body: unknown; cacheControl: string | null }
}

const CASES: RouteCase[] = [
  { name: 'POST /api/admin/kill-switch', secret: 'KILL_SWITCH_SECRET', path: '/api/admin/kill-switch', method: 'POST',
    body: { sourceId: 'uniswap', reason: 'test' }, load: async () => (await import('./admin/kill-switch/route')).POST,
    wrong: { status: 401, body: { error: 'unauthorized' }, cacheControl: null } },
  { name: 'POST /api/admin/dca-freeze', secret: 'DCA_FREEZE_SECRET', path: '/api/admin/dca-freeze', method: 'POST',
    body: { frozen: true, reason: 'test' }, load: async () => (await import('./admin/dca-freeze/route')).POST,
    wrong: { status: 401, body: { error: 'unauthorized' }, cacheControl: null } },
  { name: 'GET /api/admin/dca-freeze', secret: 'DCA_FREEZE_SECRET', path: '/api/admin/dca-freeze', method: 'GET',
    load: async () => (await import('./admin/dca-freeze/route')).GET,
    wrong: { status: 401, body: { error: 'unauthorized' }, cacheControl: null } },
  { name: 'POST /api/admin/ui-version', secret: 'UI_V2_ADMIN_SECRET', path: '/api/admin/ui-version', method: 'POST',
    body: { version: 'v2' }, load: async () => (await import('./admin/ui-version/route')).POST,
    wrong: { status: 401, body: { error: 'unauthorized' }, cacheControl: null } },
  { name: 'POST /api/monitor/tick', secret: 'MONITOR_CRON_SECRET', path: '/api/monitor/tick', method: 'POST',
    load: async () => (await import('./monitor/tick/route')).POST,
    wrong: { status: 401, body: { error: 'unauthorized' }, cacheControl: null } },
  { name: 'GET /api/monitor/heartbeat/admin', secret: 'MONITOR_CRON_SECRET', path: '/api/monitor/heartbeat/admin', method: 'GET',
    load: async () => (await import('./monitor/heartbeat/admin/route')).GET,
    wrong: { status: 401, body: { error: 'unauthorized' }, cacheControl: null } },
  { name: 'GET /api/monitor/keepers', secret: 'MONITOR_SECRET', path: '/api/monitor/keepers', method: 'GET',
    load: async () => (await import('./monitor/keepers/route')).GET,
    wrong: { status: 401, body: { error: 'Unauthorized' }, cacheControl: 'no-store' } },
]
const NAMES = [...new Set(CASES.map((c) => c.secret))]

/**
 * [goal 143 §4] Every route a configured secret guards: the §3 six, plus those that already answered 401 when unset.
 * `wrong` pins each route's wrong-token answer, so the comparison below runs past the route's auth, never before it.
 */
type GuardedRoute = RouteCase
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const WEAK_CASES: GuardedRoute[] = [
  ...CASES,
  { name: 'GET /api/admin/api-keys', secret: 'ADMIN_API_KEYS_SECRET', path: '/api/admin/api-keys', method: 'GET',
    load: async () => (await import('./admin/api-keys/route')).GET,
    wrong: { status: 401, body: { error: 'Unauthorized.' }, cacheControl: null } },
  { name: 'GET /api/quote?debug=sources', secret: 'DEBUG_QUOTE_TOKEN', method: 'GET',
    path: `/api/quote?src=${USDC}&dst=${WETH}&amount=1000000&srcDecimals=6&debug=sources`,
    load: async () => (await import('./quote/route')).GET,
    wrong: { status: 401, body: { error: 'unauthorized' }, cacheControl: null } },
  // Not a 401: the public health answer (no diagnostics). Supabase is not configured in this test, hence DEGRADED.
  // CHANGED EXPECTATION (goal 143 §5, owner answer 1): THE HINT NAMES THE BEARER HEADER, NOT `?token=`.
  { name: 'GET /api/health', secret: 'HEALTH_TOKEN', path: '/api/health', method: 'GET',
    load: async () => (await import('./health/route')).GET,
    wrong: { status: 503, body: { status: 'DEGRADED', hint: 'Send Authorization: Bearer <HEALTH_TOKEN> for detailed diagnostics.' }, cacheControl: null } },
  { name: 'GET /api/monitor', secret: 'MONITOR_SECRET', path: '/api/monitor', method: 'GET',
    load: async () => (await import('./monitor/route')).GET as Handler,
    wrong: { status: 401, body: { error: 'Unauthorized' }, cacheControl: null } },
  { name: 'GET /api/monitor/alerts', secret: 'MONITOR_SECRET', path: '/api/monitor/alerts', method: 'GET',
    load: async () => (await import('./monitor/alerts/route')).GET,
    wrong: { status: 401, body: { error: 'Unauthorized' }, cacheControl: 'no-store' } },
]
const WEAK_NAMES = [...new Set(WEAK_CASES.map((c) => c.secret))]

// Built at run time: a configured secret for the "wrong token" leg (41 characters), never a credential.
const CONFIGURED = `tsus-${randomUUID()}`
let ipSeq = 1
function request(c: GuardedRoute, authorization: string | null): NextRequest {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${ipSeq++ % 250}` }
  if (authorization !== null) headers.authorization = authorization
  if (c.body !== undefined) headers['content-type'] = 'application/json'
  return new NextRequest(`http://localhost${c.path}`, {
    method: c.method,
    headers,
    body: c.body === undefined ? undefined : JSON.stringify(c.body),
  })
}

async function answerOf(handler: Handler, req: NextRequest) {
  const res = await handler(req)
  return {
    answer: { status: res.status, body: await res.json(), cacheControl: res.headers.get('cache-control') },
    setCookie: res.headers.get('set-cookie'),
    bodyRead: req.bodyUsed,
  }
}

const errors: string[] = []
beforeEach(() => {
  work.length = 0
  errors.length = 0
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  for (const name of WEAK_NAMES) vi.stubEnv(name, '')
  vi.stubEnv('UI_V2_COOKIE_SECRET', `tsus-cookie-${randomUUID()}`)
  // health's public answer depends on these: pinned unset so the test reads the same on every machine.
  vi.stubEnv('SUPABASE_URL', '')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '')
  // Any outbound call is work too, and never leaves this process (a mutant that let a weak secret through must not
  // reach a real source).
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
    work.push(`fetch(${String(url)})`)
    throw new Error('no network in this test')
  }))
  // Below fetch too: http, https, tls and undici all connect through net.Socket.
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function connect(this: net.Socket): net.Socket {
    work.push('socket.connect')
    throw new Error('no network in this test')
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('goal 143 §3: an unset secret answers exactly as a wrong token, and the route does no work', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const handler = await c.load()

    // The route's own wrong-token answer, with the secret configured.
    vi.stubEnv(c.secret, CONFIGURED)
    const wrong = await answerOf(handler, request(c, `Bearer wrong-${randomUUID()}`))
    expect(wrong.answer).toEqual(c.wrong)

    // Unset: the same answer, whatever the caller sends; no body read, no work, no cookie.
    vi.stubEnv(c.secret, '')
    work.length = 0
    for (const authorization of [null, `Bearer ${CONFIGURED}`, 'Bearer ', 'Basic abc']) {
      const unset = await answerOf(handler, request(c, authorization))
      expect(unset.answer, `authorization=${String(authorization)}`).toEqual(c.wrong)
      expect(unset.bodyRead).toBe(false)
      expect(unset.setCookie).toBeNull()
    }
    expect(work).toEqual([])
  })
})

describe('goal 143 §3: the misconfiguration is logged once per process, by NAME', () => {
  it('three requests to every route with its secret unset: one log line per variable, naming it, no value', async () => {
    vi.resetModules() // a fresh process's modules: nothing reported yet
    for (const c of CASES) {
      const handler = await c.load()
      for (let i = 0; i < 3; i++) await handler(request(c, `Bearer ${CONFIGURED}`))
    }
    for (const name of NAMES) {
      const lines = errors.filter((line) => line.includes(name))
      expect(lines, name).toHaveLength(1)
      expect(lines[0]).not.toContain(CONFIGURED)
    }
    expect(work).toEqual([])
  })
})

// ── goal 143 §4 ─────────────────────────────────────────────────────────────────────────────────────────────────────
/** Random per run, never a credential. */
const hex = (n: number) => `${randomUUID()}${randomUUID()}`.replace(/-/g, '').slice(0, n)
const WEAK_VALUES = (): Array<[string, string]> => [
  ['16 characters', hex(16)],
  ['31 characters', hex(31)],
  ['"undefined"', 'undefined'],
  ['"null"', 'null'],
]
/** health's public answer carries the time it was made: everything else must match. */
function comparable(answer: { status: number; body: unknown; cacheControl: string | null }) {
  const body = (answer.body && typeof answer.body === 'object') ? { ...(answer.body as Record<string, unknown>) } : answer.body
  if (body && typeof body === 'object') delete (body as Record<string, unknown>).timestamp
  return { ...answer, body }
}

describe('goal 143 §4: a weak secret answers exactly as a wrong token, and the route does exactly the same work', () => {
  it.each(WEAK_CASES.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const handler = await c.load()

    vi.stubEnv(c.secret, CONFIGURED)
    work.length = 0
    const wrong = await answerOf(handler, request(c, `Bearer wrong-${randomUUID()}`))
    const wrongWork = [...work]
    expect(comparable(wrong.answer)).toEqual(comparable(c.wrong))

    for (const [label, weak] of WEAK_VALUES()) {
      vi.stubEnv(c.secret, weak)
      work.length = 0
      // The MATCHING token: a weak secret must not be accepted even by the caller who knows it.
      const got = await answerOf(handler, request(c, `Bearer ${weak}`))
      expect(comparable(got.answer), label).toEqual(comparable(wrong.answer))
      expect(got.bodyRead, label).toBe(false)
      expect(got.setCookie, label).toBeNull()
      expect(work, label).toEqual(wrongWork)
    }
  })

  it('three requests to every route with a 16-character secret: one line per variable, as too weak, never the value', async () => {
    vi.resetModules() // a fresh process's modules: nothing reported yet
    const weak = hex(16)
    for (const name of WEAK_NAMES) vi.stubEnv(name, weak)
    for (const c of WEAK_CASES) {
      const handler = await c.load()
      for (let i = 0; i < 3; i++) await handler(request(c, `Bearer ${weak}`))
    }
    for (const name of WEAK_NAMES) {
      const lines = errors.filter((line) => line.includes(`[auth] ${name} `))
      expect(lines, name).toHaveLength(1)
      expect(lines[0], name).toContain('too weak')
    }
    expect(errors.filter((line) => line.includes(weak))).toEqual([])
    expect(work.filter((w) => w.startsWith('fetch('))).toEqual([])
  })
})
