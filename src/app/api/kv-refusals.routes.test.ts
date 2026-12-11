// @vitest-environment node
/**
 * [goal 144c §2 / A120b R2-1] The auditor's measurement: what reaches the function logs when Upstash refuses some requests.
 *
 * The REAL @upstash/redis client, the REAL limiter and the REAL route handlers, against a local HTTP server
 * (test-utils/upstash-http-server.ts) that answers one request in twenty with an HTTP error. The client throws
 * `<error>, command was: <every command of the batch>`, so a log line that prints an error's message prints the keys: the
 * client's token, and on round 2 of this branch the wallet beside it (35 lines in 600 requests).
 *
 * 600 requests over the three wallet routes and /api/v1/*, twelve at a time (the client batches the commands of one tick, so
 * one request's error can carry another's keys). No line may hold a wallet, a client's token, the hash of an API key or a
 * limiter key.
 */
import { createHash } from 'node:crypto'
import { format } from 'node:util'
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startUpstashHttpServer } from '@/test-utils/upstash-http-server'

const h = vi.hoisted(() => ({ apiKeys: new Map<string, Record<string, unknown>>() }))
// A database with no rows, except api_keys.
vi.mock('@/lib/supabase', () => {
  const empty = { data: [], error: null, count: 0 }
  const chain: object = new Proxy(function () {}, {
    get: (_t, prop) => (prop === 'then' ? (ok: (v: unknown) => unknown) => ok(empty) : () => chain),
    apply: () => chain,
  })
  const apiKeys = {
    select: () => ({ eq: (_col: string, hash: string) => ({ maybeSingle: async () => ({ data: h.apiKeys.get(hash) ?? null, error: null }), single: async () => ({ data: null, error: null }) }) }),
  }
  return { getSupabase: () => ({ from: (table: string) => (table === 'api_keys' ? apiKeys : chain) }), getSupabaseLogger: () => null, isSupabaseEnabled: () => true }
})

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const CLIENTS = Array.from({ length: 24 }, (_, i) => `198.51.100.${i + 1}`)
const WALLETS = Array.from({ length: 30 }, (_, i) => `0x${sha256(`wallet ${i}`).slice(0, 40)}`)
const VALID_KEYS = Array.from({ length: 10 }, (_, i) => `tsk_integrator_${i}`)

let server: Awaited<ReturnType<typeof startUpstashHttpServer>>
let send: Array<(i: number) => Promise<Response>>
let lines: string[] = []

beforeAll(async () => {
  server = await startUpstashHttpServer()
  vi.stubEnv('UPSTASH_REDIS_REST_URL', server.url)
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'local-test-token')
  vi.stubEnv('RATE_LIMIT_SALT', 'goal-144c-rate-limit-salt-0123456789abcdef')
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(format(...args)))
  for (const key of VALID_KEYS) {
    h.apiKeys.set(sha256(key), {
      id: `id-${h.apiKeys.size}`, key_hash: sha256(key), name: 'integrator', tier: 'enterprise', rate_limit_per_min: 10_000, rate_limit_per_day: 1_000_000,
      is_active: true, created_at: '2026-01-01T00:00:00Z', expires_at: null, last_used_at: null, total_requests: 0,
    })
  }
  const [history, personal, exported, quote, swap] = await Promise.all([
    import('./history/route'), import('./analytics/personal/route'), import('./analytics/export/route'), import('./v1/quote/route'), import('./v1/swap/route'),
  ])
  const get = (path: string, i: number, headers: Record<string, string> = {}) =>
    new NextRequest(`http://localhost${path}`, { headers: { 'x-vercel-forwarded-for': CLIENTS[i % CLIENTS.length], ...headers } })
  const wallet = (i: number) => WALLETS[(i * 7) % WALLETS.length]
  // Two in three requests present an issued key, one an invented key.
  const key = (i: number) => ({ 'x-api-key': i % 3 === 0 ? `tsk_invented_${i}` : VALID_KEYS[i % VALID_KEYS.length] })
  send = [
    (i) => history.GET(get(`/api/history?wallet=${wallet(i)}`, i)),
    (i) => quote.GET(get('/api/v1/quote', i, key(i))),
    (i) => personal.GET(get(`/api/analytics/personal?wallet=${wallet(i)}`, i)),
    (i) => swap.POST(new NextRequest('http://localhost/api/v1/swap', { method: 'POST', body: '{}', headers: { 'x-vercel-forwarded-for': CLIENTS[i % CLIENTS.length], 'content-type': 'application/json', ...key(i) } })),
    (i) => exported.GET(get(`/api/analytics/export?wallet=${wallet(i)}&format=csv`, i)),
  ]
}, 60_000)
afterAll(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await server.close()
})

describe('Upstash refuses one request in twenty, with the command in its error (A120b R2-1)', () => {
  it('the real client does put the whole command in its error (what this file guards against exists)', async () => {
    const { kv } = await import('@/lib/kv')
    server.refuse = () => true
    const probe = kv.get('ratelimit:probe:key')
    await expect(probe).rejects.toThrow(/command was: .*ratelimit:probe:key/)
    await expect(probe).rejects.toMatchObject({ name: 'UpstashError' })
  })

  it("a read of the gate sent in one tick with another module's read is not in that module's log line", async () => {
    const [{ isSystemHalted }, { isKnownValidKey }] = await Promise.all([import('@/lib/circuit-breaker'), import('@/lib/known-valid-keys')])
    server.refuse = () => true
    lines = []
    await Promise.all([isSystemHalted(), isKnownValidKey(sha256(VALID_KEYS[0]))]) // as two /api/v1 requests at once send them
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('[CIRCUIT-BREAKER] Halt check KV read failed')
    expect(lines[0]).not.toContain(sha256(VALID_KEYS[0]))
  })

  it('600 requests on the wallet routes and /api/v1: no log line holds a wallet, a client token, a key hash or a limiter key', async () => {
    const { hashClientIp } = await import('@/lib/client-ip-key')
    server.requests = server.refused = 0
    server.keys.clear()
    server.refuse = (n) => n % 20 === 0
    lines = []
    const statuses = new Set<number>()
    for (let i = 0; i < 600; i += 12) {
      const wave = await Promise.all(Array.from({ length: 12 }, (_, j) => send[(i + j) % send.length](i + j)))
      for (const res of wave) statuses.add(res.status)
    }
    await vi.waitFor(() => expect(server.inFlight).toBe(0)) // the writes a route does not wait for
    await new Promise((resolve) => setImmediate(resolve))

    const holds = {
      'a wallet': WALLETS.map((w) => w.slice(2)),
      "a client's token": CLIENTS.map((ip) => hashClientIp(ip)),
      "a wallet's tag": WALLETS.map((w) => hashClientIp(w)),
      "an API key's hash": [...VALID_KEYS, ...Array.from({ length: 600 }, (_, i) => `tsk_invented_${i}`)].map(sha256),
      'an API key': ['tsk_'],
      'a KV key': ['ratelimit:', 'apikey-ok:', 'analytics:personal:'],
      'a token and a wallet': [] as string[],
    }
    const has = (line: string, what: keyof typeof holds) => holds[what].some((s) => line.toLowerCase().includes(s))
    const count = Object.fromEntries(Object.keys(holds).map((what) => [what, lines.filter((l) => has(l, what as keyof typeof holds)).length]))
    count['a token and a wallet'] = lines.filter((l) => has(l, 'a wallet') && has(l, "a client's token")).length

    // Not a blind zero: the refusals happened, were logged, and the requests were served or limited as usual.
    expect(server.refused).toBeGreaterThan(50)
    expect(lines.filter((l) => l.includes('[RATE-LIMIT]')).length).toBeGreaterThan(50)
    expect([...statuses].sort()).toEqual([200, 400, 401])
    expect(count).toEqual(Object.fromEntries(Object.keys(holds).map((what) => [what, 0])))
  }, 60_000)

  // §1, read where Redis sees it: the limiter's and the gate's keys of those 600 requests, whole.
  it('and every limiter key Redis was sent is one of these shapes, none with a wallet or an API key in clear', () => {
    const SHAPES = {
      'a client': /^ratelimit:[a-z0-9-]+:[0-9a-f]{32}$/,
      'a client and a wallet': /^ratelimit:(history|analytics-personal|analytics-export):[0-9a-f]{32}:[0-9a-f]{32}$/,
      'an API key': /^ratelimit:api:[0-9a-f]{64}:(min|day)$/,
      'a key known valid': /^apikey-ok:[0-9a-f]{64}$/,
    }
    const keys = [...server.keys].filter((key) => /^(ratelimit|apikey-ok):/.test(key))
    for (const [what, shape] of Object.entries(SHAPES)) expect(keys.filter((key) => shape.test(key)).length, what).toBeGreaterThan(0)
    expect(keys.filter((key) => !Object.values(SHAPES).some((shape) => shape.test(key)))).toEqual([])
  })
})
