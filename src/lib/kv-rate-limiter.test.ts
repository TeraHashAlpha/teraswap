/**
 * Unit tests for src/lib/kv-rate-limiter.ts — [H-01] in-memory fallback.
 *
 * Tests cover: happy-path passthrough, fallback activation on KV error,
 * 50% limit enforcement, first-failure console.error, recovery logging,
 * window reset, and periodic cleanup of the fallback map.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ── Mock KV ─────────────────────────────────────────────

const mockPipelineExec = vi.fn()
const mockZrem = vi.fn().mockResolvedValue(undefined)
const mockZrange = vi.fn().mockResolvedValue([])

function okPipeline(countBeforeAdd: number) {
  // results[1] (ZCARD) is what the code reads
  return [0, countBeforeAdd, 1, 1]
}

vi.mock('@/lib/kv', () => ({
  kv: {
    pipeline: () => ({
      zremrangebyscore: vi.fn().mockReturnThis(),
      zcard: vi.fn().mockReturnThis(),
      zadd: vi.fn().mockReturnThis(),
      expire: vi.fn().mockReturnThis(),
      exec: (...args: unknown[]) => mockPipelineExec(...args),
    }),
    zrem: (...args: unknown[]) => mockZrem(...args),
    zrange: (...args: unknown[]) => mockZrange(...args),
  },
}))

import { checkRateLimit, checkRateLimitWithin, RATE_LIMIT_GATE_TIMEOUT_MS, _internal } from './kv-rate-limiter'

// ── Setup ───────────────────────────────────────────────

describe('checkRateLimit — happy path (KV healthy)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _internal.reset()
  })

  it('allows when under the limit', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(2)) // 2 existing in window
    const res = await checkRateLimit('test-key', 10, 60_000)
    expect(res.allowed).toBe(true)
    expect(res.remaining).toBe(7) // 10 - 2 - 1 (this request)
  })

  it('blocks when at the limit', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(10)) // already at 10/10
    mockZrange.mockResolvedValueOnce(['oldest-member', Date.now() - 30_000])
    const res = await checkRateLimit('test-key', 10, 60_000)
    expect(res.allowed).toBe(false)
    expect(res.remaining).toBe(0)
  })

  it('does not touch the fallback map on success', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(1))
    await checkRateLimit('unused-key', 10, 60_000)
    expect(_internal.getFallbackMap().size).toBe(0)
  })
})

describe('[H-01] in-memory fallback on KV failure', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>
  let logSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    _internal.reset()
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
    warnSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('enforces 50% of normal limit on KV failure', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))

    // limit=20 → fallbackLimit=10. First 10 requests allowed, 11th blocked.
    const results: boolean[] = []
    for (let i = 0; i < 11; i++) {
      const r = await checkRateLimit('ip:1.2.3.4', 20, 60_000)
      results.push(r.allowed)
    }
    expect(results.slice(0, 10).every(a => a === true)).toBe(true)
    expect(results[10]).toBe(false)
  })

  it('ceil(limit/2) handles odd limits correctly', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))

    // limit=5 → ceil(2.5)=3 → allow 3, block 4th
    const results: boolean[] = []
    for (let i = 0; i < 4; i++) {
      const r = await checkRateLimit('ip:odd', 5, 60_000)
      results.push(r.allowed)
    }
    expect(results).toEqual([true, true, true, false])
  })

  it('logs console.error ONLY on first failure per outage', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))

    await checkRateLimit('k1', 20, 60_000)
    await checkRateLimit('k2', 20, 60_000)
    await checkRateLimit('k3', 20, 60_000)

    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy.mock.calls[0][0]).toMatch(/KV UNAVAILABLE/)
    expect(errorSpy.mock.calls[0][0]).toMatch(/50%/)
  })

  it('logs console.warn for every fallback request (degraded-mode marker)', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))

    await checkRateLimit('k1', 20, 60_000)
    await checkRateLimit('k2', 20, 60_000)

    expect(warnSpy.mock.calls.some((c: unknown[]) => /in-memory fallback/.test(String(c[0])))).toBe(true)
  })

  it('logs BLOCKED warning when fallback limit exceeded', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))

    // Exhaust the fallback (limit=4 → fallback=2)
    await checkRateLimit('blocker', 4, 60_000)
    await checkRateLimit('blocker', 4, 60_000)
    const blocked = await checkRateLimit('blocker', 4, 60_000)

    expect(blocked.allowed).toBe(false)
    expect(warnSpy.mock.calls.some((c: unknown[]) => /BLOCKED/.test(String(c[0])))).toBe(true)
  })

  // [goal 144c §2 / A120b R2-1] The real client's error text ends in the whole command, so in the key.
  it('no line holds the error\'s message or the key: only the error\'s name and the bucket\'s', async () => {
    const hash = 'c1'.repeat(32)
    const err = Object.assign(new Error(`ERR max requests limit exceeded, command was: [["zadd","ratelimit:api:${hash}:min",1,"m"]]`), { name: 'UpstashError' })
    mockPipelineExec.mockRejectedValue(err)
    for (let i = 0; i < 3; i++) await checkRateLimit(`api:${hash}:min`, 4, 60_000)

    expect(errorSpy.mock.calls.map((c: unknown[]) => c.join(' '))).toEqual(['[RATE-LIMIT] KV UNAVAILABLE — switched to in-memory fallback. Rate limits reduced to 50%. error=UpstashError'])
    expect(warnSpy.mock.calls.map((c: unknown[]) => c.join(' '))).toEqual([
      '[RATE-LIMIT] KV unavailable, using in-memory fallback for api: 1/2',
      '[RATE-LIMIT] KV unavailable, using in-memory fallback for api: 2/2',
      '[RATE-LIMIT] KV unavailable, in-memory fallback BLOCKED request for api',
    ])
  })

  it('a key with no name in front of it is not printed', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))
    await checkRateLimit('c1'.repeat(32), 4, 60_000)
    await checkRateLimit(`:${'c1'.repeat(32)}`, 4, 60_000)
    expect(warnSpy.mock.calls.map((c: unknown[]) => c.join(' '))).toEqual(Array(2).fill('[RATE-LIMIT] KV unavailable, using in-memory fallback for an unnamed bucket: 1/2'))
  })

  it('resets kvFailureAlerted flag when KV recovers', async () => {
    // First call: KV fails
    mockPipelineExec.mockRejectedValueOnce(new Error('KV down'))
    await checkRateLimit('k', 20, 60_000)
    expect(_internal.isKvFailureAlerted()).toBe(true)

    // Second call: KV succeeds → flag cleared, recovery logged
    mockPipelineExec.mockResolvedValueOnce(okPipeline(0))
    await checkRateLimit('k', 20, 60_000)
    expect(_internal.isKvFailureAlerted()).toBe(false)
    expect(logSpy.mock.calls.some((c: unknown[]) => /KV recovered/.test(String(c[0])))).toBe(true)
  })

  it('error level logged again after recovery + new outage', async () => {
    // Outage 1
    mockPipelineExec.mockRejectedValueOnce(new Error('outage-1'))
    await checkRateLimit('k', 20, 60_000)
    expect(errorSpy).toHaveBeenCalledTimes(1)

    // Recovery
    mockPipelineExec.mockResolvedValueOnce(okPipeline(0))
    await checkRateLimit('k', 20, 60_000)

    // Outage 2 — should log error again
    mockPipelineExec.mockRejectedValueOnce(new Error('outage-2'))
    await checkRateLimit('k', 20, 60_000)
    expect(errorSpy).toHaveBeenCalledTimes(2)
  })

  it('resets the fallback window after windowMs elapses', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))

    // Exhaust fallback for windowMs=100ms, limit=4 → fallback=2
    await checkRateLimit('clock', 4, 100)
    await checkRateLimit('clock', 4, 100)
    const third = await checkRateLimit('clock', 4, 100)
    expect(third.allowed).toBe(false)

    // Manually fast-forward the window: mutate the entry so windowStart is in the past
    const entry = _internal.getFallbackMap().get('clock')!
    entry.windowStart = Date.now() - 200 // 200ms ago, > 100ms windowMs

    const afterReset = await checkRateLimit('clock', 4, 100)
    expect(afterReset.allowed).toBe(true)
  })

  it('periodic cleanup removes stale entries', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))

    // Create 3 stale entries with windowStart far in the past
    const map = _internal.getFallbackMap()
    const STALE = Date.now() - 10 * 60_000 // 10 min ago
    map.set('stale-1', { count: 1, windowStart: STALE })
    map.set('stale-2', { count: 1, windowStart: STALE })
    map.set('stale-3', { count: 1, windowStart: STALE })

    // Drive checkCounter to a multiple of CLEANUP_INTERVAL
    for (let i = 0; i < _internal.CLEANUP_INTERVAL; i++) {
      await checkRateLimit(`driver-${i}`, 100, 60_000)
    }

    // Stale entries older than 2 * windowMs = 120s should be removed
    expect(map.has('stale-1')).toBe(false)
    expect(map.has('stale-2')).toBe(false)
    expect(map.has('stale-3')).toBe(false)
  })

  it('returns resetAt based on window start', async () => {
    mockPipelineExec.mockRejectedValue(new Error('KV down'))
    const before = Date.now()
    const r = await checkRateLimit('k', 20, 60_000)
    expect(r.resetAt).toBeGreaterThanOrEqual(before + 60_000)
    expect(r.resetAt).toBeLessThanOrEqual(Date.now() + 60_000)
  })
})

describe('[CodeQL log-injection] only the LOG line is sanitised — keys and limit math unchanged', () => {
  const HOSTILE = 'swap:1.2.3.4\n[RATE-LIMIT] forged\r\x1b[31m'
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    _internal.reset()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('KV path: Redis key stays byte-identical (ratelimit:<raw key>)', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(10)) // at limit → zrem(redisKey, member)
    await checkRateLimit(HOSTILE, 10, 60_000)
    expect(mockZrem).toHaveBeenCalledTimes(1)
    expect(mockZrem.mock.calls[0][0]).toBe(`ratelimit:${HOSTILE}`)
  })

  it('fallback path: map key is the raw key and ceil(limit/2) math is unchanged', async () => {
    mockPipelineExec.mockRejectedValue(new Error('kv down'))
    const r1 = await checkRateLimit(HOSTILE, 4, 60_000) // fallbackLimit = 2
    const r2 = await checkRateLimit(HOSTILE, 4, 60_000)
    const r3 = await checkRateLimit(HOSTILE, 4, 60_000)
    expect([r1.allowed, r1.remaining]).toEqual([true, 1])
    expect([r2.allowed, r2.remaining]).toEqual([true, 0])
    expect([r3.allowed, r3.remaining]).toEqual([false, 0])
    expect([..._internal.getFallbackMap().keys()]).toEqual([HOSTILE])
  })

  it('fallback log lines carry no CR/LF/ESC from the key', async () => {
    mockPipelineExec.mockRejectedValue(new Error('kv down'))
    await checkRateLimit(HOSTILE, 4, 60_000)
    await checkRateLimit(HOSTILE, 4, 60_000)
    await checkRateLimit(HOSTILE, 4, 60_000) // BLOCKED line
    const lines = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]))
    expect(lines.length).toBe(3)
    for (const l of lines) expect(l).not.toMatch(/[\r\n\x1b]/)
  })
})

describe('[FEAT-SERVER-RPC-ENV-SPLIT] cost units', () => {
  beforeEach(() => { vi.clearAllMocks(); _internal.reset() })

  it('cost 1 (default) is the old rule: allowed iff count < limit', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(9))
    expect((await checkRateLimit('c1', 10, 60_000)).allowed).toBe(true)
    mockPipelineExec.mockResolvedValueOnce(okPipeline(10))
    expect((await checkRateLimit('c1', 10, 60_000)).allowed).toBe(false)
  })

  it('cost n is allowed iff count + n <= limit, and remaining reflects n', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(275))
    const ok = await checkRateLimit('c25', 300, 60_000, 25)
    expect(ok).toMatchObject({ allowed: true, remaining: 0 })
    mockPipelineExec.mockResolvedValueOnce(okPipeline(276))
    const no = await checkRateLimit('c25', 300, 60_000, 25)
    expect(no.allowed).toBe(false)
  })

  it('an over-limit multi-unit call removes every member it added', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(290))
    await checkRateLimit('c25', 300, 60_000, 25)
    expect(mockZrem).toHaveBeenCalledTimes(1)
    expect(mockZrem.mock.calls[0].length).toBe(1 + 25) // redisKey + 25 members
  })

  it('a non-integer / <1 cost falls back to 1', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(9))
    expect((await checkRateLimit('cx', 10, 60_000, 0)).remaining).toBe(0)
    mockPipelineExec.mockResolvedValueOnce(okPipeline(9))
    expect((await checkRateLimit('cx', 10, 60_000, NaN)).remaining).toBe(0)
  })
})

// [fix/user-ip-privacy A76 S-1/S-5] A hung KV must not hold a request: with Redis unreachable the Upstash client retries a
// pipeline for ~4.3 s (measured by the A76 audit) before checkRateLimit's catch path runs.
describe('checkRateLimitWithin — bounded wait on KV', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _internal.reset()
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('the deadline is 1 s', () => {
    expect(RATE_LIMIT_GATE_TIMEOUT_MS).toBe(1_000)
  })

  it('KV healthy and fast: the KV answer, untouched', async () => {
    mockPipelineExec.mockResolvedValueOnce(okPipeline(2))
    await expect(checkRateLimitWithin('k', 10, 60_000)).resolves.toMatchObject({ allowed: true, remaining: 7 })
    expect(_internal.getFallbackMap().size).toBe(0)
  })

  it('KV hung: decided by the in-memory fallback at the deadline (degraded, never unlimited)', async () => {
    mockPipelineExec.mockImplementation(() => new Promise(() => {}))
    const p = checkRateLimitWithin('k', 4, 60_000)
    await vi.advanceTimersByTimeAsync(RATE_LIMIT_GATE_TIMEOUT_MS)
    await expect(p).resolves.toMatchObject({ allowed: true, remaining: 1 }) // fallback limit = ceil(4/2) = 2
    const second = checkRateLimitWithin('k', 4, 60_000)
    await vi.advanceTimersByTimeAsync(RATE_LIMIT_GATE_TIMEOUT_MS)
    await expect(second).resolves.toMatchObject({ allowed: true, remaining: 0 })
    const third = checkRateLimitWithin('k', 4, 60_000)
    await vi.advanceTimersByTimeAsync(RATE_LIMIT_GATE_TIMEOUT_MS)
    await expect(third).resolves.toMatchObject({ allowed: false })
  })

  it('KV fails AFTER the deadline: the late catch path does not charge the fallback a second time', async () => {
    let fail: (e: Error) => void = () => {}
    mockPipelineExec.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    const p = checkRateLimitWithin('k', 10, 60_000)
    await vi.advanceTimersByTimeAsync(RATE_LIMIT_GATE_TIMEOUT_MS)
    await p
    expect(_internal.getFallbackMap().get('k')?.count).toBe(1)
    fail(new Error('ECONNREFUSED'))
    await vi.advanceTimersByTimeAsync(0)
    expect(_internal.getFallbackMap().get('k')?.count).toBe(1)
  })
})
