// @vitest-environment node
/**
 * [goal 144 §3 / A110 P-12] Admin and monitor routes, through the REAL handlers and the REAL limiter over an in-memory KV.
 *
 * - api-keys, dca-freeze, ui-version, monitor, monitor/alerts, monitor/heartbeat/admin: the per-client `admin:` bucket
 *   (30/min) is checked BEFORE the secret, so a client guessing the secret gets 30 tries a minute, then 429 even for the
 *   right one; another client still reaches the secret check.
 * - monitor/tick and telegram/webhook (owner, 2026-12-09, "secret first, failures limited"): their callers share an address
 *   with strangers (a Cloudflare Worker subrequest, Telegram's servers), so the secret is checked first. A failed secret is
 *   charged to the same bucket and answered 429 once it is spent; the correct secret is never refused, spent bucket or not.
 *
 * On origin/main none of these routes was limited: every case fails there at request 31.
 */
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ fake: null as null | ReturnType<typeof import('@/test-utils/fake-kv').createFakeKv> }))
vi.mock('@/lib/kv', async () => {
  const { createFakeKv } = await import('@/test-utils/fake-kv')
  h.fake = createFakeKv()
  return { kv: h.fake.kv, kvRaw: h.fake.kv }
})
vi.mock('@/lib/supabase', () => ({ getSupabase: () => null, getSupabaseLogger: () => null, isSupabaseEnabled: () => false }))
vi.mock('@/lib/monitoring-loop', () => ({ runMonitoringTick: async () => ({ skipped: true, reason: 'test' }) }))
vi.mock('@/lib/alert-inflight', () => ({ runWithAlertsSettled: (fn: () => Promise<unknown>) => fn() }))
vi.mock('@/lib/source-state-machine', () => ({ getAllStatuses: async () => [] }))
vi.mock('@/lib/grace-period', () => ({ isInGracePeriod: () => false, isInGracePeriodAsync: async () => false }))

import { ROUTE_LIMITS } from '@/lib/route-limits'
import { GET as apiKeysGET, POST as apiKeysPOST, DELETE as apiKeysDELETE } from './admin/api-keys/route'
import { GET as freezeGET, POST as freezePOST } from './admin/dca-freeze/route'
import { POST as uiVersionPOST } from './admin/ui-version/route'
import { GET as monitorGET } from './monitor/route'
import { GET as alertsGET, POST as alertsPOST } from './monitor/alerts/route'
import { GET as heartbeatAdminGET } from './monitor/heartbeat/admin/route'
import { POST as tickPOST } from './monitor/tick/route'
import { POST as webhookPOST } from './telegram/webhook/route'

const SECRET = 'goal-144-admin-limit-test-secret-0123456789abcdef'
const WRONG = 'goal-144-admin-limit-test-WRONG-0123456789abcdef!'
const SECRET_ENVS = ['ADMIN_API_KEYS_SECRET', 'DCA_FREEZE_SECRET', 'UI_V2_ADMIN_SECRET', 'MONITOR_SECRET', 'MONITOR_CRON_SECRET', 'TELEGRAM_WEBHOOK_SECRET']
const LIMIT = ROUTE_LIMITS.admin.limit

function req(method: string, path: string, ip: string, headers: Record<string, string> = {}, body?: string): NextRequest {
  return new NextRequest(`http://localhost${path}`, { method, headers: { 'x-vercel-forwarded-for': ip, ...headers }, body })
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

/** Limited before the secret: each call is a request carrying `token`. */
const BEFORE_SECRET: { route: string; call: (ip: string, token: string) => Promise<Response> }[] = [
  { route: 'POST /api/admin/api-keys', call: (ip, t) => apiKeysPOST(req('POST', '/api/admin/api-keys', ip, { ...bearer(t), 'content-type': 'application/json' }, '{}')) },
  { route: 'GET /api/admin/api-keys', call: (ip, t) => apiKeysGET(req('GET', '/api/admin/api-keys', ip, bearer(t))) },
  { route: 'DELETE /api/admin/api-keys', call: (ip, t) => apiKeysDELETE(req('DELETE', '/api/admin/api-keys?id=1', ip, bearer(t))) },
  { route: 'POST /api/admin/dca-freeze', call: (ip, t) => freezePOST(req('POST', '/api/admin/dca-freeze', ip, { ...bearer(t), 'content-type': 'application/json' }, '{}')) },
  { route: 'GET /api/admin/dca-freeze', call: (ip, t) => freezeGET(req('GET', '/api/admin/dca-freeze', ip, bearer(t))) },
  { route: 'POST /api/admin/ui-version', call: (ip, t) => uiVersionPOST(req('POST', '/api/admin/ui-version', ip, { ...bearer(t), 'content-type': 'application/json' }, '{}')) },
  { route: 'GET /api/monitor', call: (ip, t) => monitorGET(req('GET', '/api/monitor', ip, bearer(t))) },
  { route: 'GET /api/monitor/alerts', call: (ip, t) => alertsGET(req('GET', '/api/monitor/alerts', ip, bearer(t))) },
  { route: 'POST /api/monitor/alerts', call: (ip, t) => alertsPOST(req('POST', '/api/monitor/alerts', ip, bearer(t), '{}')) },
  { route: 'GET /api/monitor/heartbeat/admin', call: (ip, t) => heartbeatAdminGET(req('GET', '/api/monitor/heartbeat/admin', ip, bearer(t))) },
]

/** Secret first; only a failed secret is charged. `ok` is what the route answers a correct secret. */
const SECRET_FIRST: { route: string; call: (ip: string, token: string) => Promise<Response>; refusal: number }[] = [
  { route: 'POST /api/monitor/tick', call: (ip, t) => tickPOST(req('POST', '/api/monitor/tick', ip, bearer(t))), refusal: 401 },
  {
    route: 'POST /api/telegram/webhook',
    call: (ip, t) => webhookPOST(req('POST', '/api/telegram/webhook', ip, { 'x-telegram-bot-api-secret-token': t, 'content-type': 'application/json' }, '{}')),
    refusal: 200, // Telegram is answered 200 on a bad secret so it does not retry (unchanged)
  },
]

beforeAll(() => {
  for (const name of SECRET_ENVS) vi.stubEnv(name, SECRET)
  vi.stubEnv('UI_V2_COOKIE_SECRET', SECRET)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterAll(() => vi.unstubAllEnvs())
beforeEach(() => h.fake!.reset())

describe('admin and monitor routes: the per-client admin bucket comes BEFORE the secret (A110 P-12)', () => {
  for (const { route, call } of BEFORE_SECRET) {
    it(`${route}: ${LIMIT} wrong secrets a minute per client, then 429 even with the right one; another client is not refused`, async () => {
      for (let i = 0; i < LIMIT; i++) expect((await call('198.51.100.20', WRONG)).status, `try ${i + 1}`).toBe(401)
      const spent = await call('198.51.100.20', SECRET)
      expect(spent.status).toBe(429)
      expect(spent.headers.get('cache-control')).toBe('no-store')
      expect(Number(spent.headers.get('retry-after'))).toBeGreaterThan(0)
      expect(h.fake!.units('admin')).toBe(LIMIT)
      expect((await call('203.0.113.20', WRONG)).status).toBe(401)
    })
  }

  it('one bucket for all of them: a client that spent it on one admin route is refused on another', async () => {
    for (let i = 0; i < LIMIT; i++) await BEFORE_SECRET[0].call('198.51.100.21', WRONG)
    expect((await BEFORE_SECRET[BEFORE_SECRET.length - 1].call('198.51.100.21', WRONG)).status).toBe(429)
  })
})

describe('monitor/tick and telegram/webhook: secret first, failures limited (owner, 2026-12-09)', () => {
  for (const { route, call, refusal } of SECRET_FIRST) {
    it(`${route}: ${LIMIT} failed secrets a minute per client, then 429`, async () => {
      for (let i = 0; i < LIMIT; i++) expect((await call('198.51.100.30', WRONG)).status, `try ${i + 1}`).toBe(refusal)
      const spent = await call('198.51.100.30', WRONG)
      expect(spent.status).toBe(429)
      expect(spent.headers.get('cache-control')).toBe('no-store')
      expect((await call('203.0.113.30', WRONG)).status).toBe(refusal)
    })

    it(`${route}: the correct secret is never refused and never charged, even from a client whose bucket is spent`, async () => {
      for (let i = 0; i < LIMIT + 5; i++) await call('198.51.100.31', WRONG)
      expect(h.fake!.units('admin')).toBe(LIMIT)
      for (let i = 0; i < 3 * LIMIT; i++) expect((await call('198.51.100.31', SECRET)).status, `call ${i + 1}`).toBe(200)
      expect(h.fake!.units('admin')).toBe(LIMIT)
    })
  }
})
