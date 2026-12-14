// @vitest-environment node
/**
 * [goal 144 §4] Normal use never sees a 429: every per-client limit of src/lib/route-limits.ts against the official client's
 * real use of that route.
 *
 * `measured`: requests in one minute from two tabs of one browser (one bucket), the higher of v1 and v2, counted by the rig
 * e2e/api-budget/measure.pw.ts against a production build of origin/main (2026-12-09; scenarios: landing, swap at 10,000 USD,
 * portfolio, DCA, orders, history, analytics, status, a tour of every tab, and the DCA positions with 1 and with 108 live orders).
 * `bound`: a legitimate burst the code allows and a one-minute rig run does not reach, with the arithmetic.
 *
 * The rule: limit >= 3 x measured, and limit >= bound. A new limit without a row here fails.
 */
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ fake: null as null | ReturnType<typeof import('@/test-utils/fake-kv').createFakeKv> }))
vi.mock('@/lib/kv', async () => {
  const { createFakeKv } = await import('@/test-utils/fake-kv')
  h.fake = createFakeKv()
  return { kv: h.fake.kv, kvRaw: h.fake.kv }
})

import { ROUTE_LIMITS, limitClient, type RouteLimitName } from '@/lib/route-limits'

interface Use {
  readonly measured: number
  /** The rig scenario that reached `measured`, or who calls the route when the app never does. */
  readonly where: string
  readonly bound?: { readonly requests: number; readonly why: string }
}

export const MEASURED_PEAKS_PER_MINUTE: Readonly<Record<RouteLimitName, Use>> = {
  stats: { measured: 2, where: 'v1 analytics, v1/v2 tour' },
  analytics: { measured: 4, where: 'v1 and v2 analytics' },
  'orders-stats': { measured: 0, where: 'no caller in the app (documented API only)' },
  'orders-read': {
    measured: 19,
    where: 'v2 positions (list load + 10 s by-hash poll, both tabs)',
    bound: {
      requests: 146,
      why:
        'two tabs polling 108 tracked live orders (36 per chain, MAX_LIVE_ORDERS_PER_WALLET) in 50-hash requests: 2 x (1 + 6 x 3) = 38; ' +
        'plus a Cancel All on each of the three chains, one list read per cancelled order: 108',
    },
  },
  'order-read': { measured: 0, where: 'no caller in the app' },
  'order-cancel': {
    measured: 0,
    where: 'the rig does not cancel',
    bound: { requests: 108, why: 'Cancel All sends one PATCH per live order of the chain (36 at most), on each of the three chains' },
  },
  'order-executions': {
    measured: 200,
    where: 'v1 and v2 positions, 108 live orders (the list shows 50): each position asks on mount and every 30 s, per tab',
    bound: { requests: 432, why: '108 positions on screen (orders created in this session, past the 50-row list) x 2 a minute x 2 tabs' },
  },
  'monitor-status': { measured: 2, where: 'v1 and v2 status page (polls every 60 s); daily-health-report once a day' },
  heartbeat: { measured: 0, where: 'monitoring-watchdog.yml every 5 minutes: 1 a minute at most', bound: { requests: 1, why: 'the watchdog' } },
  health: { measured: 0, where: 'daily-health-report.yml once a day', bound: { requests: 1, why: 'the daily report' } },
  spender: { measured: 2, where: 'v1 and v2 swap (one per picked source)' },
  admin: {
    measured: 0,
    where: 'no browser caller; daily-health-report.yml reads /api/monitor and /api/monitor/alerts',
    bound: { requests: 2, why: 'the daily report, one run' },
  },
  'v1-failed-key': { measured: 0, where: 'only FAILED key lookups are charged: the official client sends a valid key' },
}

const peak = (use: Use) => Math.max(3 * use.measured, use.bound?.requests ?? 0)

beforeEach(() => h.fake!.reset())

describe('every per-client limit is at least 3 times the official client\'s measured peak (goal 144 §4)', () => {
  it('every limit has its measured use, and every row names a limit', () => {
    expect(Object.keys(MEASURED_PEAKS_PER_MINUTE).sort()).toEqual(Object.keys(ROUTE_LIMITS).sort())
  })

  for (const [name, use] of Object.entries(MEASURED_PEAKS_PER_MINUTE) as [RouteLimitName, Use][]) {
    it(`${name}: ${ROUTE_LIMITS[name].limit} a minute >= 3 x ${use.measured} measured${use.bound ? ` and >= ${use.bound.requests} bound` : ''}`, () => {
      expect(ROUTE_LIMITS[name].windowMs).toBe(60_000)
      expect(ROUTE_LIMITS[name].limit).toBeGreaterThanOrEqual(3 * use.measured)
      expect(ROUTE_LIMITS[name].limit).toBeGreaterThanOrEqual(use.bound?.requests ?? 0)
    })
  }
})

describe('the peak, from one client in one minute, through the real limiter: never refused', () => {
  const req = (ip: string) => new NextRequest('http://localhost/api/x', { headers: { 'x-vercel-forwarded-for': ip } })

  for (const [name, use] of Object.entries(MEASURED_PEAKS_PER_MINUTE) as [RouteLimitName, Use][]) {
    it(`${name}: ${peak(use)} requests (3 x measured, or the bound) all allowed`, async () => {
      let refused = 0
      for (let i = 0; i < peak(use); i++) if (await limitClient(req('198.51.100.40'), name)) refused++
      expect(refused).toBe(0)
      expect(h.fake!.units(name)).toBe(peak(use))
    })
  }
})
