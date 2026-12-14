// @vitest-environment node
/**
 * [goal 144 §2 / A85 SEC-6] /api/history, /api/analytics/personal and /api/analytics/export keyed their limit on the wallet the
 * caller names (`history:<wallet>`, `analytics-personal:<wallet>`, `analytics-export:<wallet>`): anyone could spend a victim's
 * bucket by naming the victim's wallet, and a new wallet was a new bucket. Round 1 keyed each by the client (clientIpKey).
 *
 * [goal 144b §3 / A120 S-3] Keyed by the client alone, two people behind one carrier address or one IPv6 /64 shared one
 * allowance (for an hour on export). Now two levels, both required: the client, at five times the route's number, and the
 * client AND wallet, at the route's number. The wallet alone is still never a key.
 *
 * [goal 144c §1 / A120b R2-1, R2-2] The wallet is in that second key as a keyed one-way hash, made as the client's token is.
 *
 * [goal 144c §3 / A120b R2-3] A request the second level refuses gives the first its slot back: otherwise 25 tries at one export
 * in an hour, 20 of them refused, spent the hour of everyone behind the address.
 *
 * Real route handlers, the real limiter (kv-rate-limiter.ts) over an in-memory sorted-set KV, a database with no rows (never a
 * 429 unless the limiter says so). Both properties fail on origin/main.
 */
import { NextRequest } from 'next/server'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PRIVACY_IP_STORAGE_NOTE } from '@/config/product-claims'
import { hashClientIp } from '@/lib/client-ip-key'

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

/** `name`: the route's bucket prefix. `own`: its limit per client and wallet, the number it has always had (export's is per hour). */
const ROUTES = [
  { route: '/api/history', name: 'history', own: 30, call: (ip: string, wallet: string) => historyGET(get(`/api/history?wallet=${wallet}`, ip)) },
  { route: '/api/analytics/personal', name: 'analytics-personal', own: 10, call: (ip: string, wallet: string) => personalGET(get(`/api/analytics/personal?wallet=${wallet}`, ip)) },
  { route: '/api/analytics/export', name: 'analytics-export', own: 5, call: (ip: string, wallet: string) => exportGET(get(`/api/analytics/export?wallet=${wallet}&format=csv`, ip)) },
]
const walletNo = (i: number) => `0x${i.toString(16).padStart(40, '0')}`

beforeAll(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
beforeEach(() => h.fake!.reset())

describe('a wallet named in the query is not the limiter key (A85 SEC-6)', () => {
  for (const { route, own, call } of ROUTES) {
    it(`${route}: 1,000 requests naming a victim's wallet from one client never refuse the victim's own request`, async () => {
      let refused = 0
      for (let i = 0; i < 1_000; i++) if ((await call(ATTACKER_IP, VICTIM)).status === 429) refused++
      expect(refused, 'the stranger is limited by their own bucket').toBeGreaterThan(900)
      expect((await call(VICTIM_IP, VICTIM)).status, "the wallet's owner, from their own client").toBe(200)
    })

    it(`${route}: naming 1,000 different wallets from one client does not buy 1,000 buckets`, async () => {
      let refused = 0
      for (let i = 0; i < 1_000; i++) if ((await call(ATTACKER_IP, walletNo(i))).status === 429) refused++
      // CHANGED EXPECTATION (goal 144b §3 / A120 S-3): THE CLIENT'S OWN LIMIT IS FIVE TIMES THE WALLET'S, SO EXACTLY THAT MANY
      // ARE SERVED (history 150, personal 50, export 25). It was `> 900` with the client limited to the wallet's number.
      expect(refused).toBe(1_000 - 5 * own)
    })
  }
})

describe('two people behind one address do not share one allowance (A120 S-3)', () => {
  /** A carrier's NAT address, or one IPv6 /64: two people, one client key. */
  const SHARED_IP = '100.64.0.10'
  const ok = (n: number) => Array<number>(n).fill(200)

  for (const { route, own, name, call } of ROUTES) {
    const ask = async (wallet: string, times: number, ip = SHARED_IP) => {
      const statuses: number[] = []
      for (let i = 0; i < times; i++) statuses.push((await call(ip, wallet)).status)
      return statuses
    }

    it(`${route}: the first wallet spends its own ${own}; the second, from the same address, still gets its ${own}`, async () => {
      expect(await ask(walletNo(1), own + 1)).toEqual([...ok(own), 429])
      expect(await ask(walletNo(2), own + 1)).toEqual([...ok(own), 429])
    })

    it(`${route}: the address as a whole is limited to five times that, and a request it refuses takes nothing from the wallet`, async () => {
      for (let w = 1; w <= 5; w++) expect(await ask(walletNo(w), own)).toEqual(ok(own))
      const units = h.fake!.units(name)
      expect(units, 'each request counts once for the client and once for its wallet').toBe(2 * 5 * own)
      expect(await ask(walletNo(6), 3)).toEqual([429, 429, 429])
      expect(h.fake!.units(name)).toBe(units)
      expect(await ask(walletNo(6), 1, VICTIM_IP), 'the same wallet from another address').toEqual(ok(1))
    })
  }

  /** Redis refuses every command the limiter sends, so the in-memory fallback decides. */
  const redisDown = () => {
    const broken = (['pipeline', 'multi'] as const).map((how) => vi.spyOn(h.fake!.kv, how).mockImplementation(() => { throw new Error('KV down') }))
    return () => broken.forEach((spy) => spy.mockRestore())
  }

  for (const { route, own, name, call } of ROUTES) {
    const ask = (wallet: string) => call(SHARED_IP, wallet).then((res) => res.status)

    it(`${route}: one person sends ${5 * own} requests for one wallet; another, behind the same address, still gets their ${own} (A120b R2-3)`, async () => {
      const first: number[] = []
      for (let i = 0; i < 5 * own; i++) first.push(await ask(walletNo(1)))
      expect(first).toEqual([...ok(own), ...Array<number>(4 * own).fill(429)])
      expect(h.fake!.units(name), 'what is counted: the served requests, once for the client and once for the wallet').toBe(2 * own)
      for (let i = 0; i < own; i++) expect(await ask(walletNo(2))).toBe(200)
    })

    it(`${route}: and the same when the first person's requests come all at once`, async () => {
      const first = await Promise.all(Array.from({ length: 5 * own }, () => ask(walletNo(1))))
      expect(first.filter((s) => s === 200)).toHaveLength(own)
      expect(await ask(walletNo(2))).toBe(200)
    })

    it(`${route}: and the same with Redis down, at half of each number`, async () => {
      const restore = redisDown()
      try {
        const half = Math.ceil(own / 2)
        const clientHalf = Math.ceil((5 * own) / 2)
        // Wallets of their own: the fallback's memory outlives a test.
        const first: number[] = []
        for (let i = 0; i < clientHalf; i++) first.push((await call('100.64.0.11', walletNo(11))).status)
        expect(first).toEqual([...ok(half), ...Array<number>(clientHalf - half).fill(429)])
        expect((await call('100.64.0.11', walletNo(12))).status).toBe(200)
      } finally {
        restore()
      }
    })
  }

  // With Redis down the fallback logs the bucket of every request: a client's token beside each wallet it names would say, in
  // the function logs, which wallets one person uses.
  it('Redis down: the limit still counts per wallet, and no log line carries one', async () => {
    const restore = redisDown()
    const printed = [vi.mocked(console.warn), vi.mocked(console.error)]
    for (const spy of printed) spy.mockClear()
    try {
      for (const { own, name, call } of ROUTES) {
        const half = Math.ceil(own / 2)
        const spent: number[] = []
        for (let i = 0; i <= half; i++) spent.push((await call(SHARED_IP, VICTIM)).status)
        expect(spent, name).toEqual([...ok(half), 429])
        expect((await call(SHARED_IP, walletNo(7))).status, name).toBe(200)
      }
    } finally {
      restore()
    }
    const lines = printed.flatMap((spy) => spy.mock.calls.map((args) => args.join(' ')))
    // CHANGED EXPECTATION (goal 144c §1, §2 / A120b R2-1): THE LINE NAMES THE ROUTE'S BUCKET AND NOTHING ELSE OF THE KEY, WHICH NOW
    // HOLDS THE WALLET'S KEYED HASH. IT WAS `<route>:<client token>:<wallet>`, THAT LAST WORD WRITTEN OVER THE ADDRESS.
    for (const { name } of ROUTES) expect(lines.filter((l) => l.includes(`in-memory fallback for ${name}: `)).length, name).toBeGreaterThan(0)
    expect(lines.filter((l) => /[0-9a-f]{32}/i.test(l))).toEqual([])
  })

  it('/api/history: one wallet is one bucket however it is written (no 0x, capitals)', async () => {
    const [{ own, call }] = ROUTES
    const bare = VICTIM.slice(2)
    const spellings = [VICTIM, bare, bare.toUpperCase(), `0x${bare.toUpperCase()}`]
    for (let i = 0; i < own; i++) expect((await call(SHARED_IP, spellings[i % 4])).status).toBe(200)
    for (const spelling of spellings) expect((await call(SHARED_IP, spelling)).status, spelling).toBe(429)
  })
})

describe('the limiter sees a one-way hash of the wallet, never the wallet (A120b R2-1, R2-2)', () => {
  afterEach(() => vi.useRealTimers())

  it('every key the wallet routes leave in Redis is the route, the client\'s token and the wallet\'s tag', async () => {
    expect(PRIVACY_IP_STORAGE_NOTE, 'what the privacy page, Docs and Help say').toContain('our rate limiter only ever sees a one-way hash')
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-11T10:00:00Z') })
    for (const { call } of ROUTES) expect((await call(VICTIM_IP, VICTIM)).status).toBe(200)
    const [client, tag] = [hashClientIp(VICTIM_IP), hashClientIp(VICTIM)]
    expect(h.fake!.buckets().sort()).toEqual(ROUTES.flatMap(({ name }) => [`ratelimit:${name}:${client}`, `ratelimit:${name}:${client}:${tag}`]).sort())
    for (const key of h.fake!.buckets()) {
      expect(key).toMatch(/^ratelimit:[a-z-]+(:[0-9a-f]{32}){1,2}$/)
      expect(key).not.toContain(VICTIM.slice(2))
    }
  })

  it('the salt changes at midnight UTC, and so does the tag: an hour-long export allowance starts again then (accepted)', async () => {
    const [, , { own, call }] = ROUTES
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-11T23:50:00Z') })
    for (let i = 0; i < own; i++) expect((await call(VICTIM_IP, VICTIM)).status).toBe(200)
    expect((await call(VICTIM_IP, VICTIM)).status).toBe(429)
    vi.setSystemTime(Date.parse('2026-12-11T23:59:59Z'))
    expect((await call(VICTIM_IP, VICTIM)).status).toBe(429)
    vi.setSystemTime(Date.parse('2026-12-12T00:00:01Z'))
    expect((await call(VICTIM_IP, VICTIM)).status).toBe(200)
  })
})
