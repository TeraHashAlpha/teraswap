// @vitest-environment node
/**
 * [goal 144 §2 / A85 SEC-6] /api/history, /api/analytics/personal and /api/analytics/export keyed their limit on the wallet the
 * caller names (`history:<wallet>`, `analytics-personal:<wallet>`, `analytics-export:<wallet>`): anyone could spend a victim's
 * bucket by naming the victim's wallet, and a new wallet was a new bucket. Now each is keyed by the client (clientIpKey).
 *
 * Real route handlers, the real limiter (kv-rate-limiter.ts) over an in-memory sorted-set KV, a database with no rows (never a
 * 429 unless the limiter says so). Both properties fail on origin/main.
 */
import { NextRequest } from 'next/server'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ fake: null as null | ReturnType<typeof import('@/test-utils/fake-kv').createFakeKv> }))
vi.mock('@/lib/kv', async () => {
  const { createFakeKv } = await import('@/test-utils/fake-kv')
  h.fake = createFakeKv()
  return { kv: h.fake.kv, kvRaw: h.fake.kv }
})
// A database with no rows: every query chain resolves empty, so each route reaches its limiter and answers 200 (history
// answers before its limiter when no database is configured at all).
vi.mock('@/lib/supabase', () => {
  const empty = { data: [], error: null, count: 0 }
  const chain: object = new Proxy(function () {}, {
    get: (_t, prop) => (prop === 'then' ? (ok: (v: unknown) => unknown) => ok(empty) : () => chain),
    apply: () => chain,
  })
  return { getSupabase: () => chain, getSupabaseLogger: () => null, isSupabaseEnabled: () => true }
})

import { GET as historyGET } from './history/route'
import { GET as personalGET } from './analytics/personal/route'
import { GET as exportGET } from './analytics/export/route'

const VICTIM = `0x${'ab'.repeat(20)}`
const ATTACKER_IP = '198.51.100.7'
const VICTIM_IP = '203.0.113.9'
const get = (path: string, ip: string) => new NextRequest(`http://localhost${path}`, { headers: { 'x-vercel-forwarded-for': ip } })

const ROUTES = [
  { route: '/api/history', call: (ip: string, wallet: string) => historyGET(get(`/api/history?wallet=${wallet}`, ip)) },
  { route: '/api/analytics/personal', call: (ip: string, wallet: string) => personalGET(get(`/api/analytics/personal?wallet=${wallet}`, ip)) },
  { route: '/api/analytics/export', call: (ip: string, wallet: string) => exportGET(get(`/api/analytics/export?wallet=${wallet}&format=csv`, ip)) },
]

beforeAll(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
beforeEach(() => h.fake!.reset())

describe('a wallet named in the query is not the limiter key (A85 SEC-6)', () => {
  for (const { route, call } of ROUTES) {
    it(`${route}: 1,000 requests naming a victim's wallet from one client never refuse the victim's own request`, async () => {
      let refused = 0
      for (let i = 0; i < 1_000; i++) if ((await call(ATTACKER_IP, VICTIM)).status === 429) refused++
      expect(refused, 'the stranger is limited by their own bucket').toBeGreaterThan(900)
      expect((await call(VICTIM_IP, VICTIM)).status, "the wallet's owner, from their own client").toBe(200)
    })

    it(`${route}: naming 1,000 different wallets from one client does not buy 1,000 buckets`, async () => {
      let refused = 0
      for (let i = 0; i < 1_000; i++) {
        const wallet = `0x${i.toString(16).padStart(40, '0')}`
        if ((await call(ATTACKER_IP, wallet)).status === 429) refused++
      }
      expect(refused).toBeGreaterThan(900)
    })
  }
})
