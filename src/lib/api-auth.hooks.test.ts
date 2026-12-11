// @vitest-environment node
/**
 * [goal 144c §5] The two hooks the /api/v1 failed-key gate (route-limits.ts) has in verifyApiKey.
 *
 * Before this, the gate read the header and hashed the key itself, through a second function of api-auth.ts, to know the key
 * before the lookup. Now there is one read and one hash, inside verifyApiKey, and the gate is handed the digest. What the
 * answers are, with and without the gate, is in api-auth.test.ts (origin/main's file, unchanged) and v1-key-gate.routes.test.ts.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ events: [] as string[], row: null as Record<string, unknown> | null, db: 'up' as 'up' | 'error' | 'reject' | 'off', perKey: true }))
vi.mock('@/lib/supabase', () => {
  const query = {
    select: () => query,
    eq: () => query,
    single: async () => ({ data: null, error: null }),
    maybeSingle: async () => {
      h.events.push('lookup')
      if (h.db === 'reject') throw new Error('socket hang up (test)')
      return h.db === 'error' ? { data: null, error: { message: 'unreachable (test)' } } : { data: h.row, error: null }
    },
  }
  return { getSupabase: () => (h.db === 'off' ? null : { from: () => query }) }
})
vi.mock('@/lib/kv-rate-limiter', () => ({
  checkRateLimit: async () => {
    h.events.push('per-key limit')
    return { allowed: h.perKey, remaining: 1, resetAt: Date.now() + 60_000 }
  },
}))

import { verifyApiKey, type ApiAuthFailure } from './api-auth'

const KEY = 'tsk_integrator'
const DIGEST = createHash('sha256').update(KEY).digest('hex')
const request = (key?: string) => ({ headers: new Headers(key === undefined ? {} : { 'x-api-key': key }) }) as NextRequest
const ROW = { id: 'id-1', key_hash: DIGEST, name: 'integrator', tier: 'pro', rate_limit_per_min: 60, rate_limit_per_day: 1_000, is_active: true, created_at: '2026-01-01T00:00:00Z', expires_at: null, last_used_at: null, total_requests: 0 }

/** verifyApiKey with both hooks, which write what they receive into `h.events`. */
const verify = (key?: string, answer: ApiAuthFailure | null = null) =>
  verifyApiKey(request(key), {
    beforeLookup: async (...args) => {
      h.events.push(`before ${args.join()}`)
      return answer
    },
    onAccepted: async (...args) => {
      await null
      h.events.push(`accepted ${args.join()}`)
    },
  })

beforeEach(() => {
  Object.assign(h, { events: [], row: { ...ROW }, db: 'up', perKey: true })
  for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
})

describe('beforeLookup', () => {
  it('receives the digest of the key as the header gives it, without its spaces, and nothing else, before the lookup', async () => {
    expect(await verify(`  ${KEY} `)).toMatchObject({ ok: true, keyId: 'id-1' })
    expect(h.events.slice(0, 2)).toEqual([`before ${DIGEST}`, 'lookup'])
  })

  it('its answer is the answer, and the database is not asked', async () => {
    const early: ApiAuthFailure = { ok: false, status: 429, error: 'spent', rateLimitHeaders: { 'Retry-After': '60' } }
    expect(await verify(KEY, early)).toBe(early)
    expect(h.events).toEqual([`before ${DIGEST}`])
  })

  it('is not called when no key is presented: there is no digest', async () => {
    for (const none of [undefined, '', '   ']) expect(await verify(none)).toEqual({ ok: false, status: 401, error: 'Missing X-API-Key header.' })
    expect(h.events).toEqual([])
  })
})

describe('onAccepted', () => {
  it('receives the digest once the database accepted the key, and is waited for before the key\'s own limits', async () => {
    await verify(KEY)
    expect(h.events).toEqual([`before ${DIGEST}`, 'lookup', `accepted ${DIGEST}`, 'per-key limit', 'per-key limit'])
  })

  it('is called for a key over its own limit too: that key is valid', async () => {
    h.perKey = false
    expect(await verify(KEY)).toMatchObject({ ok: false, status: 429, error: 'Per-minute rate limit exceeded.' })
    expect(h.events).toContain(`accepted ${DIGEST}`)
  })

  it.each([
    ['unknown', () => { h.row = null }, 401],
    ['revoked', () => { h.row!.is_active = false }, 401],
    ['expired', () => { h.row!.expires_at = '2026-01-02T00:00:00Z' }, 401],
    ['the database answers an error', () => { h.db = 'error' }, 503],
    ['the query rejects', () => { h.db = 'reject' }, 503],
    ['no database is configured', () => { h.db = 'off' }, 503],
  ])('is not called: %s', async (_what, set, status) => {
    set()
    expect(await verify(KEY)).toMatchObject({ ok: false, status })
    expect(h.events.filter((e) => e.startsWith('accepted'))).toEqual([])
  })
})

it('the presented key is read and hashed in one place: verifyApiKey', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name)
      return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : []
    })
  const SRC = join(__dirname, '..')
  const uses = walk(SRC).flatMap((p) =>
    readFileSync(p, 'utf8')
      .split('\n')
      .filter((line) => /hashApiKey\(|HEADER_NAME\)|get\(['"]x-api-key/i.test(line))
      .map((line) => `${p.slice(SRC.length + 1)}: ${line.trim()}`),
  )
  expect(uses).toEqual([
    'app/api/admin/api-keys/route.ts: const keyHash = hashApiKey(plaintext)', // the key it just made
    'lib/api-auth.ts: export function hashApiKey(plaintext: string): string {',
    "lib/api-auth.ts: const raw = req.headers.get(HEADER_NAME)?.trim() ?? ''",
    'lib/api-auth.ts: const keyHash = hashApiKey(raw)',
  ])
})
