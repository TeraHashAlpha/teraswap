// @vitest-environment node
/**
 * [goal 144 §1 / A85 SEC-6] The new per-client limits, through the REAL route handlers and the REAL limiter
 * (kv-rate-limiter.ts) over an in-memory sorted-set KV (test-utils/fake-kv.ts). Per route: a limit's worth of requests from
 * one client is never refused; the next one is a 429 that no cache may keep (Cache-Control no-store, Retry-After); another
 * client is still served. On origin/main none of these routes was limited, so every case fails there at limit + 1.
 *
 * /api/v1/* (owner, 2026-12-09, "failed lookups only"): a client's failed key lookups are limited before the lookup, and a
 * valid key is never charged.
 */
import { createHash } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  fake: null as null | ReturnType<typeof import('@/test-utils/fake-kv').createFakeKv>,
  /** The api_keys table the v1 lookup reads (null: Supabase not configured, like every other route here). */
  apiKeys: null as null | Map<string, Record<string, unknown>>,
  lookups: 0,
}))
vi.mock('@/lib/kv', async () => {
  const { createFakeKv } = await import('@/test-utils/fake-kv')
  h.fake = createFakeKv()
  return { kv: h.fake.kv, kvRaw: h.fake.kv }
})
vi.mock('@/lib/supabase', () => {
  const apiKeysClient = () => ({
    from: () => ({
      select: () => ({
        eq: (_col: string, hash: string) => ({
          maybeSingle: async () => {
            h.lookups++
            return { data: h.apiKeys?.get(hash) ?? null, error: null }
          },
        }),
      }),
      update: () => ({ eq: async () => ({ error: null }) }),
    }),
    rpc: async () => ({ error: null }),
  })
  return {
    getSupabase: () => (h.apiKeys ? apiKeysClient() : null),
    getSupabaseLogger: () => null,
    isSupabaseEnabled: () => false,
  }
})
vi.mock('@/lib/source-state-machine', () => ({ getAllStatuses: async () => [] }))
vi.mock('@/lib/grace-period', () => ({ isInGracePeriod: () => false, isInGracePeriodAsync: async () => false }))

import { ROUTE_LIMITS, type RouteLimitName } from '@/lib/route-limits'
import { GET as statsGET } from './stats/route'
import { GET as analyticsGET } from './analytics/route'
import { GET as ordersStatsGET } from './orders/stats/route'
import { GET as ordersGET } from './orders/route'
import { GET as orderGET, PATCH as orderPATCH } from './orders/[id]/route'
import { GET as executionsGET } from './orders/[id]/executions/route'
import { GET as monitorStatusGET } from './monitor/status/route'
import { GET as heartbeatGET } from './monitor/heartbeat/route'
import { GET as healthGET } from './health/route'
import { GET as spenderGET } from './spender/route'
import { GET as v1QuoteGET } from './v1/quote/route'
import { POST as v1SwapPOST } from './v1/swap/route'

const ctx = { params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000001' }) }
const req = (path: string, ip: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    body: init.body,
    headers: { 'x-vercel-forwarded-for': ip, ...(init.headers ?? {}) },
  })

type Case = { name: RouteLimitName; route: string; call: (ip: string) => Promise<Response> }
const CASES: Case[] = [
  { name: 'stats', route: 'GET /api/stats', call: (ip) => statsGET(req('/api/stats', ip)) },
  { name: 'analytics', route: 'GET /api/analytics', call: (ip) => analyticsGET(req('/api/analytics', ip)) },
  { name: 'orders-stats', route: 'GET /api/orders/stats', call: (ip) => ordersStatsGET(req('/api/orders/stats', ip)) },
  { name: 'orders-read', route: 'GET /api/orders', call: (ip) => ordersGET(req(`/api/orders?wallet=0x${'ab'.repeat(20)}`, ip)) },
  { name: 'order-read', route: 'GET /api/orders/:id', call: (ip) => orderGET(req(`/api/orders/x?wallet=0x${'ab'.repeat(20)}`, ip), ctx) },
  {
    name: 'order-cancel',
    route: 'PATCH /api/orders/:id',
    call: (ip) => orderPATCH(req('/api/orders/x', ip, { method: 'PATCH', body: '{}', headers: { 'content-type': 'application/json' } }), ctx),
  },
  { name: 'order-executions', route: 'GET /api/orders/:id/executions', call: (ip) => executionsGET(req(`/api/orders/x/executions?wallet=0x${'ab'.repeat(20)}`, ip), ctx) },
  { name: 'monitor-status', route: 'GET /api/monitor/status', call: (ip) => monitorStatusGET(req('/api/monitor/status', ip)) },
  { name: 'heartbeat', route: 'GET /api/monitor/heartbeat', call: (ip) => heartbeatGET(req('/api/monitor/heartbeat', ip)) },
  { name: 'health', route: 'GET /api/health', call: (ip) => healthGET(req('/api/health', ip)) },
  { name: 'spender', route: 'GET /api/spender', call: (ip) => spenderGET(req('/api/spender', ip)) },
]

beforeAll(() => {
  vi.stubEnv('SUPABASE_URL', '')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterAll(() => vi.unstubAllEnvs())
beforeEach(() => {
  h.fake!.reset()
  h.apiKeys = null
  h.lookups = 0
})

describe('a per-client limit on every route A85 SEC-6 found unlimited', () => {
  for (const c of CASES) {
    it(`${c.route}: ${ROUTE_LIMITS[c.name].limit} a minute per client, then 429; another client is still served`, async () => {
      const { limit } = ROUTE_LIMITS[c.name]
      const statuses: number[] = []
      for (let i = 0; i < limit; i++) statuses.push((await c.call('198.51.100.7')).status)
      expect(statuses.filter((s) => s === 429), 'refused within the limit').toEqual([])

      const over = await c.call('198.51.100.7')
      expect(over.status).toBe(429)
      expect(over.headers.get('Cache-Control')).toMatch(/no-store/)
      expect(Number(over.headers.get('Retry-After'))).toBeGreaterThan(0)
      expect(h.fake!.units(c.name), 'the bucket is the client, by its keyed hash').toBe(limit)

      expect((await c.call('203.0.113.9')).status).not.toBe(429)
    })
  }
})

describe('/api/v1/*: failed key lookups are limited per client before the lookup (owner, 2026-12-09)', () => {
  const GOOD = 'tsk_live_good_key_for_the_gate_test_0001'
  const hash = (k: string) => createHash('sha256').update(k).digest('hex')
  const calls = [
    { route: 'GET /api/v1/quote', call: (ip: string, key: string) => v1QuoteGET(req('/api/v1/quote', ip, { headers: { 'x-api-key': key } })) },
    {
      route: 'POST /api/v1/swap',
      call: (ip: string, key: string) =>
        v1SwapPOST(req('/api/v1/swap', ip, { method: 'POST', body: '{}', headers: { 'x-api-key': key, 'content-type': 'application/json' } })),
    },
  ]
  beforeEach(() => {
    h.apiKeys = new Map([
      [hash(GOOD), { id: 'k1', key_hash: hash(GOOD), name: 'good', tier: 'enterprise', rate_limit_per_min: 10_000, rate_limit_per_day: 1_000_000, is_active: true, created_at: '2026-01-01T00:00:00Z', expires_at: null, last_used_at: null, total_requests: 0 }],
    ])
  })

  for (const { route, call } of calls) {
    it(`${route}: ${ROUTE_LIMITS['v1-failed-key'].limit} failed lookups, then 429 with no lookup; a valid key is never charged`, async () => {
      const { limit } = ROUTE_LIMITS['v1-failed-key']
      for (let i = 0; i < limit; i++) expect((await call('198.51.100.7', `tsk_wrong_${i}`)).status).toBe(401)
      expect(h.lookups).toBe(limit)

      const refused = await call('198.51.100.7', 'tsk_wrong_again')
      expect(refused.status).toBe(429)
      expect(h.lookups, 'refused before the database lookup').toBe(limit)

      // Another client's valid key, many times: never charged to the failed-lookup bucket, never refused by it.
      h.fake!.reset()
      for (let i = 0; i < limit * 3; i++) expect((await call('203.0.113.9', GOOD)).status).not.toBe(429)
      expect(h.fake!.units('v1-failed-key')).toBe(0)
    })
  }
})
