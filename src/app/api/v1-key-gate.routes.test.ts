// @vitest-environment node
/**
 * [goal 144b / A120 S-1, S-2] The /api/v1 failed-key gate, through the REAL route handlers, the REAL limiter and the REAL
 * verifyApiKey, over an in-memory KV (test-utils/fake-kv.ts) and an in-memory api_keys table.
 *
 * S-1 (owner's rule): a key that authenticated in the last 24 hours never sees a 429 from the failed-key gate. The clients
 * here are Cloudflare Workers: a Worker's subrequest to another zone arrives from 2a06:98c0:3600::103 whoever owns the
 * Worker, so a stranger's 30 invented keys spend the allowance of every integrator on Workers.
 *
 * `instance()` is a function instance: a fresh module graph, so an empty in-process cache, on the shared KV and database.
 */
import { createHash } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  fake: null as null | ReturnType<typeof import('@/test-utils/fake-kv').createFakeKv>,
  /** api_keys rows by key_hash. */
  rows: new Map<string, Record<string, unknown>>(),
  lookups: 0,
  /** What the api_keys lookup does instead of answering: 503 on 'error' and 'reject', and on 'throw' the route itself throws. */
  db: 'up' as 'up' | 'error' | 'reject' | 'throw',
  /** Every KV round trip of the gate: `get apikey-ok`, `set apikey-ok`, `multi`, `pipeline`, `zrem ratelimit:v1-failed-key`… */
  ops: [] as string[],
  /** What the KV does, when not answering, to every command this function names. */
  kvFault: (_op: string): 'throw' | 'hang' | null => null,
}))

vi.mock('@/lib/kv', async () => {
  const { createFakeKv } = await import('@/test-utils/fake-kv')
  h.fake ??= createFakeKv()
  const real = h.fake.kv
  const sent = <T,>(op: string, run: () => Promise<T>): Promise<T> => {
    h.ops.push(op)
    const fault = h.kvFault(op)
    if (fault === 'throw') return Promise.reject(new Error('KV down (test)'))
    if (fault === 'hang') return new Promise<T>(() => {})
    return run()
  }
  const named = (cmd: string, key: string) => `${cmd} ${key.split(':').slice(0, key.startsWith('ratelimit:') ? 2 : 1).join(':')}`
  const batched = (cmd: 'pipeline' | 'multi') => () => {
    const batch = real[cmd]()
    const exec = batch.exec
    batch.exec = () => sent(cmd, exec)
    return batch
  }
  const kv = {
    get: (key: string) => sent(named('get', key), () => real.get(key)),
    set: (key: string, value: unknown, opts?: { ex?: number }) => sent(named('set', key), () => real.set(key, value, opts)),
    del: (key: string) => sent(named('del', key), () => real.del(key)),
    zrem: (key: string, ...members: string[]) => sent(named('zrem', key), () => real.zrem(key, ...members)),
    zrange: (key: string, start: number, stop: number) => sent(named('zrange', key), () => real.zrange(key, start, stop)),
    pipeline: batched('pipeline'),
    multi: batched('multi'),
  }
  return { kv, kvRaw: kv }
})

vi.mock('@/lib/supabase', () => {
  const pick = (row: Record<string, unknown>, columns: string) => Object.fromEntries(columns.split(',').map((c) => c.trim()).map((c) => [c, row[c]]))
  const client = {
    from: () => ({
      select: (columns: string) => ({
        eq: (_col: string, value: string) => ({
          maybeSingle: async () => {
            h.lookups++
            if (h.db === 'reject') throw new Error('socket hang up (test)')
            if (h.db === 'error') return { data: null, error: { message: 'api_keys unreachable (test)' } }
            const row = h.rows.get(value)
            return { data: row ? pick(row, columns) : null, error: null }
          },
          single: async () => ({ data: { total_requests: 0 }, error: null }),
        }),
      }),
      update: (patch: Record<string, unknown>) => ({
        eq: (_col: string, id: string) => ({
          select: (columns: string) => ({
            maybeSingle: async () => {
              const row = [...h.rows.values()].find((r) => r.id === id)
              if (row) Object.assign(row, patch)
              return { data: row ? pick(row, columns) : null, error: null }
            },
          }),
          then: (done: (v: unknown) => unknown) => done({ error: null }), // the usage bump awaits the update itself
        }),
      }),
    }),
  }
  const getSupabase = () => {
    if (h.db === 'throw') throw new Error('Invalid supabaseUrl (test)')
    return client
  }
  return { getSupabase, getSupabaseLogger: () => null, isSupabaseEnabled: () => true }
})

const LIMIT = 30 // ROUTE_LIMITS['v1-failed-key'], pinned in route-limits.routes.test.ts
const HOUR = 3_600_000
const WORKER = '2a06:98c0:3600::103'
const OTHER_WORKER = '2a06:98c0:3600::104' // the same /64, so the same bucket
const ELSEWHERE = '203.0.113.9'
const ADMIN_SECRET = 'goal-144b-admin-secret-0123456789abcdef'

const sha256 = (key: string) => createHash('sha256').update(key).digest('hex')
const keyId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
/** Issue a key: the row the admin route would have written. */
function issue(key: string, over: Record<string, unknown> = {}): string {
  h.rows.set(sha256(key), {
    id: keyId(h.rows.size + 1), key_hash: sha256(key), name: 'integrator', tier: 'enterprise', rate_limit_per_min: 10_000, rate_limit_per_day: 1_000_000,
    is_active: true, created_at: '2026-01-01T00:00:00Z', expires_at: null, last_used_at: null, total_requests: 0, ...over,
  })
  return key
}

async function instance() {
  vi.resetModules()
  const [quote, swap, admin] = await Promise.all([import('./v1/quote/route'), import('./v1/swap/route'), import('./admin/api-keys/route')])
  const headers = (ip: string, key?: string) => ({ 'x-vercel-forwarded-for': ip, ...(key ? { 'x-api-key': key } : {}) })
  return {
    quote: (ip: string, key?: string) => quote.GET(new NextRequest('http://localhost/api/v1/quote', { headers: headers(ip, key) })),
    swap: (ip: string, key?: string) =>
      swap.POST(new NextRequest('http://localhost/api/v1/swap', { method: 'POST', body: '{}', headers: { ...headers(ip, key), 'content-type': 'application/json' } })),
    revoke: (id: string) =>
      admin.DELETE(new NextRequest(`http://localhost/api/admin/api-keys?id=${id}`, { method: 'DELETE', headers: { ...headers('198.51.100.200'), authorization: `Bearer ${ADMIN_SECRET}` } })),
  }
}
type Instance = Awaited<ReturnType<typeof instance>>
const ROUTES = ['quote', 'swap'] as const

/** Past the gate and the key check: the request itself is incomplete, so a served caller gets the route's own 400. */
const SERVED = 400
/** A stranger spends `ip`'s failed-key allowance: 30 invented keys, all looked up and refused. */
async function spend(at: Instance, ip: string) {
  for (let i = 0; i < LIMIT; i++) expect((await at.quote(ip, `tsk_invented_${i}`)).status).toBe(401)
  expect(h.fake!.units('v1-failed-key')).toBe(LIMIT)
}
const records = () => h.fake!.stored('apikey-ok:')
const opsOn = (what: string) => h.ops.filter((op) => op.includes(what))

beforeAll(() => {
  vi.stubEnv('RATE_LIMIT_SALT', 'goal-144b-rate-limit-salt-0123456789abcdef') // one bucket per client across instances
  vi.stubEnv('ADMIN_API_KEYS_SECRET', ADMIN_SECRET)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterAll(() => vi.unstubAllEnvs())
beforeEach(() => {
  h.fake?.reset()
  h.rows.clear()
  h.lookups = 0
  h.db = 'up'
  h.ops.length = 0
  h.kvFault = () => null
})
afterEach(() => vi.useRealTimers())

describe('a key that authenticated in the last 24 hours never sees a 429 from the failed-key gate (A120 S-1)', () => {
  for (const route of ROUTES) {
    it(`/api/v1/${route}: 30 invented keys from a client, then a known valid key from the same client: served`, async () => {
      const key = issue('tsk_integrator_on_workers')
      const at = await instance()
      expect((await at[route](WORKER, key)).status).toBe(SERVED)
      await spend(at, WORKER)

      const before = h.lookups
      const res = await at[route](WORKER, key)
      expect(res.status).toBe(SERVED)
      expect(h.lookups, 'the database lookup still runs').toBe(before + 1)
      expect((await at[route](WORKER, 'tsk_invented_again')).status, 'the gate still refuses the stranger').toBe(429)
    })

    it(`/api/v1/${route}: the same key from a second client on the same shared address, served by a cold instance`, async () => {
      const key = issue('tsk_integrator_on_workers')
      expect((await (await instance())[route](ELSEWHERE, key)).status).toBe(SERVED)
      await spend(await instance(), WORKER)

      expect((await (await instance())[route](OTHER_WORKER, key)).status).toBe(SERVED)
    })
  }

  it('the 24 hours count from the last time the key authenticated, not from the first', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-11T10:00:00Z') })
    const key = issue('tsk_integrator_daily_job')
    expect((await (await instance()).quote(WORKER, key)).status).toBe(SERVED)
    vi.setSystemTime(Date.now() + 23 * HOUR)
    expect((await (await instance()).quote(WORKER, key)).status).toBe(SERVED)

    vi.setSystemTime(Date.now() + 24 * HOUR - 60_000) // 47 h after the first use, just under 24 h after the last
    const cold = await instance()
    await spend(cold, WORKER)
    expect((await cold.quote(WORKER, key)).status).toBe(SERVED)
  })

  it('a key never seen in the last days meets the gate: 429 from a spent client, with no lookup (accepted, goal 144b §1)', async () => {
    const key = issue('tsk_issued_today')
    const at = await instance()
    await spend(at, WORKER)
    const before = h.lookups
    expect((await at.quote(WORKER, key)).status).toBe(429)
    expect(h.lookups).toBe(before)
    expect((await at.quote(ELSEWHERE, key)).status, 'a client with allowance left').toBe(SERVED)
    expect((await at.quote(WORKER, key)).status, 'known from then on').toBe(SERVED)
  })

  it('a valid key over its own tier limit is known valid too (its 429 is the tier\'s, not the gate\'s)', async () => {
    const key = issue('tsk_one_a_minute', { rate_limit_per_min: 1 })
    const at = await instance()
    expect((await at.quote(ELSEWHERE, key)).status).toBe(SERVED)
    await spend(at, WORKER)
    const res = await at.quote(WORKER, key)
    expect(res.status).toBe(429)
    expect(((await res.json()) as { error: string }).error).toBe('Per-minute rate limit exceeded.')
    expect(h.fake!.units('v1-failed-key')).toBe(LIMIT)
  })
})

describe('only the database marks a key known valid: an outage says nothing about the key (A120b R2-5)', () => {
  for (const [db, outcome] of [['error', 503], ['reject', 503], ['throw', 'throws']] as const) {
    it(`a lookup that fails (${db}) leaves the key unmarked: it still meets the gate once the database is back`, async () => {
      const key = issue('tsk_issued_today')
      const at = await instance()
      h.db = db
      for (const route of ROUTES) expect(await at[route](WORKER, key).then((res) => res.status, () => 'throws'), route).toBe(outcome)
      expect(records()).toEqual([])
      expect(opsOn('set apikey-ok')).toEqual([])

      h.db = 'up'
      await spend(at, WORKER)
      const before = h.lookups
      expect((await at.quote(WORKER, key)).status, 'nor does this instance know it').toBe(429)
      expect(h.lookups).toBe(before)
    })

    it(`nor does it unmark a key known valid (${db})`, async () => {
      const key = issue('tsk_integrator')
      const at = await instance()
      expect((await at.quote(WORKER, key)).status).toBe(SERVED)
      h.db = db
      expect(await at.quote(WORKER, key).then((res) => res.status, () => 'throws')).toBe(outcome)
      h.db = 'up'
      expect(records()).toHaveLength(1)
      await spend(at, WORKER)
      expect((await at.quote(WORKER, key)).status).toBe(SERVED)
    })
  }
})

describe('what the known-valid record is and costs (goal 144b §1)', () => {
  it('apikey-ok:<SHA-256 of the key>, holding only its expiry: no key, no id, no name', async () => {
    const key = issue('tsk_integrator')
    const at = await instance()
    expect((await at.quote(ELSEWHERE, key)).status).toBe(SERVED)
    expect(records()).toHaveLength(1)
    const [name, value] = records()[0]
    expect(name).toBe(`apikey-ok:${sha256(key)}`)
    expect(typeof value).toBe('number')
    expect(value as number).toBeGreaterThanOrEqual(Date.now() + 24 * HOUR - 60_000)
  })

  it('a warm instance reads the KV for it never again; a cold one once', async () => {
    const key = issue('tsk_integrator')
    const warm = await instance()
    for (let i = 0; i < 5; i++) await warm.quote(ELSEWHERE, key)
    expect(opsOn('apikey-ok')).toEqual(['get apikey-ok', 'set apikey-ok'])
    h.ops.length = 0
    const cold = await instance()
    for (let i = 0; i < 5; i++) await cold.quote(ELSEWHERE, key)
    expect(opsOn('apikey-ok')).toEqual(['get apikey-ok'])
  })

  it('a key used every hour for ten days is written at most once a day', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-11T10:00:00Z') })
    const key = issue('tsk_integrator')
    const at = await instance()
    for (let i = 0; i < 240; i++) {
      expect((await at.quote(ELSEWHERE, key)).status).toBe(SERVED)
      vi.setSystemTime(Date.now() + HOUR)
    }
    const writes = opsOn('set apikey-ok').length
    expect(writes).toBeGreaterThanOrEqual(5)
    expect(writes).toBeLessThanOrEqual(10)
  })
})

describe('the record never accepts a key: a revoked one is refused at once (goal 144b §1)', () => {
  const refusals: Array<[string, (row: Record<string, unknown>) => void]> = [
    ['revoked in the database', (row) => { row.is_active = false }],
    ['expired', (row) => { row.expires_at = '2026-01-02T00:00:00Z' }],
  ]
  for (const [what, refuse] of refusals) {
    it(`${what}: 401 on the next request, the record is deleted, and the failure is charged`, async () => {
      const key = issue('tsk_leaked')
      const at = await instance()
      expect((await at.quote(WORKER, key)).status).toBe(SERVED)
      expect(records()).toHaveLength(1)

      refuse(h.rows.get(sha256(key))!)
      expect((await at.quote(WORKER, key)).status).toBe(401)
      expect(records()).toEqual([])
      expect(h.fake!.units('v1-failed-key')).toBe(1)

      await at.quote(WORKER, 'tsk_x') // 2 charged; 28 more spend the allowance
      for (let i = 0; i < LIMIT - 2; i++) await at.quote(WORKER, `tsk_invented_${i}`)
      const before = h.lookups
      expect((await at.quote(WORKER, key)).status, 'it meets the gate again').toBe(429)
      expect(h.lookups).toBe(before)
    })
  }

  it('DELETE /api/admin/api-keys deletes the record, and its answer does not carry the hash', async () => {
    const key = issue('tsk_leaked')
    const at = await instance()
    expect((await at.quote(WORKER, key)).status).toBe(SERVED)
    expect(records()).toHaveLength(1)

    const res = await at.revoke(keyId(1))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, id: keyId(1), isActive: false })
    expect(records()).toEqual([])
    expect((await at.quote(WORKER, key)).status).toBe(401)
  })

  it('another instance that still has the revoked key in its cache refuses it at once', async () => {
    const key = issue('tsk_leaked')
    const a = await instance()
    expect((await a.quote(WORKER, key)).status).toBe(SERVED)
    const b = await instance()
    expect((await b.revoke(keyId(1))).status).toBe(200)
    const before = h.lookups
    expect((await a.quote(WORKER, key)).status).toBe(401)
    expect(h.lookups, 'looked up, whatever the cache says').toBe(before + 1)
  })

  it('a revocation whose KV delete fails still answers, and the key is refused', async () => {
    const key = issue('tsk_leaked')
    const at = await instance()
    expect((await at.quote(WORKER, key)).status).toBe(SERVED)
    h.kvFault = (op) => (op === 'del apikey-ok' ? 'throw' : null)
    expect((await at.revoke(keyId(1))).status).toBe(200)
    expect((await at.quote(WORKER, key)).status).toBe(401)
  })
})

describe('an attempt is reserved before the lookup, so requests sent together cannot outrun the gate (A120 S-2)', () => {
  const statuses = async (sent: Array<Promise<Response>>) => {
    const count: Record<number, number> = {}
    for (const res of await Promise.all(sent)) count[res.status] = (count[res.status] ?? 0) + 1
    return count
  }

  for (const route of ROUTES) {
    it(`/api/v1/${route}: 200 invented keys sent together from one client make 30 database lookups, not 200`, async () => {
      const at = await instance()
      h.fake!.interleavePipelines = true // other clients' commands run between those of a pipeline, as on Upstash
      const count = await statuses(Array.from({ length: 200 }, (_, i) => at[route](WORKER, `tsk_invented_${i}`)))
      expect(h.lookups).toBeLessThanOrEqual(LIMIT)
      expect(count).toEqual({ 401: LIMIT, 429: 200 - LIMIT })
      expect(h.fake!.units('v1-failed-key')).toBe(LIMIT)
    })
  }

  it('a request with no key is a failed attempt like any other: 30 a minute get the 401, then the 429, and none is looked up', async () => {
    const at = await instance()
    for (let i = 0; i < LIMIT; i++) {
      const res = await at[ROUTES[i % 2]](WORKER)
      expect(res.status).toBe(401)
      expect(((await res.json()) as { error: string }).error).toBe('Missing X-API-Key header.')
    }
    expect(h.fake!.units('v1-failed-key')).toBe(LIMIT)
    for (const route of ROUTES) expect((await at[route](WORKER)).status, route).toBe(429)
    expect((await at.quote(WORKER, 'tsk_invented')).status).toBe(429)
    expect(h.fake!.units('v1-failed-key')).toBe(LIMIT)
    expect(h.lookups).toBe(0)
  })

  it('200 sent together across four instances: the same 30 lookups', async () => {
    const all = [await instance(), await instance(), await instance(), await instance()]
    h.fake!.interleavePipelines = true
    const count = await statuses(Array.from({ length: 200 }, (_, i) => all[i % 4].quote(WORKER, `tsk_invented_${i}`)))
    expect(h.lookups).toBeLessThanOrEqual(LIMIT)
    expect(count).toEqual({ 401: LIMIT, 429: 200 - LIMIT })
  })

  for (const route of ROUTES) {
    it(`/api/v1/${route}: a valid key sent 90 times, then 90 times together: all served, nothing recorded`, async () => {
      const key = issue('tsk_integrator')
      const at = await instance()
      for (let i = 0; i < 3 * LIMIT; i++) {
        expect((await at[route](WORKER, key)).status, `request ${i + 1}`).toBe(SERVED)
        expect(h.fake!.units('v1-failed-key'), `after request ${i + 1}`).toBe(0)
      }
      expect(await statuses(Array.from({ length: 3 * LIMIT }, () => at[route](WORKER, key)))).toEqual({ [SERVED]: 3 * LIMIT })
      expect(h.fake!.units('v1-failed-key')).toBe(0)
      expect(h.lookups).toBe(6 * LIMIT)
    })
  }

  it('the very first burst of a valid key is bounded like any unknown key, and leaves nothing recorded', async () => {
    const key = issue('tsk_issued_today')
    const at = await instance()
    expect(await statuses(Array.from({ length: 2 * LIMIT }, () => at.quote(WORKER, key)))).toEqual({ [SERVED]: LIMIT, 429: LIMIT })
    expect(h.fake!.units('v1-failed-key')).toBe(0)
    expect(await statuses(Array.from({ length: 2 * LIMIT }, () => at.quote(WORKER, key)))).toEqual({ [SERVED]: 2 * LIMIT })
  })

  for (const [db, status] of [['error', 503], ['throw', 'throws']] as const) {
    it(`a lookup the database fails (${db}) is our failure: the slot is given back, the client is never refused for it`, async () => {
      const at = await instance()
      h.db = db
      for (let i = 0; i < LIMIT + 10; i++) {
        const outcome = await at.quote(WORKER, `tsk_any_${i}`).then((res) => res.status, () => 'throws')
        expect(outcome, `request ${i + 1}`).toBe(status)
      }
      expect(h.fake!.units('v1-failed-key')).toBe(0)
    })
  }

  for (const fault of ['throw', 'hang'] as const) {
    it(`KV down (${fault}): the in-memory fallback decides, 15 a minute, and a valid key gives its slot back there too`, async () => {
      const at = await instance()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) // the gate's 1 s deadlines, run as soon as nothing else can
      vi.setTimerTickMode('nextTimerAsync')
      h.kvFault = (op) => (/apikey-ok|v1-failed-key|multi/.test(op) ? fault : null)
      expect(await statuses(Array.from({ length: 8 }, (_, i) => at.quote(WORKER, issue(`tsk_valid_${i}`))))).toEqual({ [SERVED]: 8 })
      expect(await statuses(Array.from({ length: 40 }, (_, i) => at.quote(WORKER, `tsk_invented_${i}`)))).toEqual({ 401: LIMIT / 2, 429: 40 - LIMIT / 2 })
      expect(h.lookups).toBe(8 + LIMIT / 2)
    })
  }

  it('KV round trips a request adds: known key 0 (1 on a cold instance); never seen 1 read and 1 reservation', async () => {
    const key = issue('tsk_integrator')
    const at = await instance()
    const added = async (send: () => Promise<Response>) => {
      h.ops.length = 0
      await send()
      // `pipeline` is verifyApiKey's own per-key limits (api-auth.ts); `get teraswap` the halt flag. Not the gate's.
      return h.ops.filter((op) => /apikey-ok|v1-failed-key|multi/.test(op)).sort()
    }
    expect(await added(() => at.quote(WORKER, key)), 'a valid key never seen').toEqual(['get apikey-ok', 'multi', 'set apikey-ok', 'zrem ratelimit:v1-failed-key'])
    expect(await added(() => at.quote(WORKER, key)), 'known, warm instance').toEqual([])
    const cold = await instance()
    expect(await added(() => cold.quote(WORKER, key)), 'known, cold instance').toEqual(['get apikey-ok'])
    expect(await added(() => at.quote(WORKER, 'tsk_invented')), 'an invented key').toEqual(['get apikey-ok', 'multi'])
  })
})

describe('KV down: the known-valid check fails toward the gate, never toward skipping the lookup (goal 144b §1)', () => {
  for (const fault of ['throw', 'hang'] as const) {
    it(`the record cannot be read (${fault}): the gate decides, as before`, async () => {
      const key = issue('tsk_integrator')
      const at = await instance()
      expect((await at.quote(ELSEWHERE, key)).status).toBe(SERVED)
      await spend(at, WORKER)

      h.kvFault = (op) => (op === 'get apikey-ok' ? fault : null)
      const cold = await instance()
      const before = h.lookups
      expect((await cold.quote(WORKER, key)).status, 'a spent client').toBe(429)
      expect(h.lookups).toBe(before)
      expect((await cold.quote(ELSEWHERE, key)).status, 'a client with allowance left').toBe(SERVED)
      expect(h.lookups).toBe(before + 1)
    })
  }

  it('the record cannot be written: the key is still served, this instance knows it, and the write is tried again a minute later', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-11T10:00:00Z') })
    const key = issue('tsk_integrator')
    const at = await instance()
    h.kvFault = (op) => (op === 'set apikey-ok' ? 'throw' : null)
    expect((await at.quote(WORKER, key)).status).toBe(SERVED)
    await spend(at, WORKER)
    expect((await at.quote(WORKER, key)).status).toBe(SERVED)
    expect(opsOn('set apikey-ok'), 'not once per request').toHaveLength(1)

    h.kvFault = () => null
    vi.setSystemTime(Date.now() + 61_000)
    expect((await at.quote(WORKER, key)).status).toBe(SERVED)
    expect(records()).toHaveLength(1)
  })
})
