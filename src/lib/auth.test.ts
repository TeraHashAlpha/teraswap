/**
 * Unit tests for src/lib/auth.ts — shared Bearer token verification.
 *
 * [N-04] Extracted from kill-switch, tick, and heartbeat/admin routes.
 * Tests cover: matching tokens, mismatched tokens, edge cases (null,
 * empty, missing Bearer prefix), and the constant-time comparison.
 *
 * [fix/codeql-auth-swap, CodeQL #1] The pre-hash is HMAC-SHA256 keyed with a
 * per-process random key. The recorder below wraps node:crypto with
 * pass-through spies so the tests can observe the key drawn at module load,
 * the key each MAC uses and the buffer lengths handed to timingSafeEqual —
 * every primitive still runs for real, so every verdict asserted is real.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ── Instrumentation (hoisted before the module under test loads) ──

const recorder = vi.hoisted(() => ({
  randomKeys: [] as Buffer[],
  hmacKeys: [] as Buffer[],
  timingSafeEqualLengths: [] as Array<[number, number]>,
}))

function resetRecorder(): void {
  recorder.hmacKeys.length = 0
  recorder.timingSafeEqualLengths.length = 0
}

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    randomBytes: ((size: number) => {
      const key = actual.randomBytes(size)
      recorder.randomKeys.push(key)
      return key
    }) as typeof actual.randomBytes,
    createHmac: ((algorithm: string, key: Buffer) => {
      recorder.hmacKeys.push(key)
      return actual.createHmac(algorithm, key)
    }) as typeof actual.createHmac,
    timingSafeEqual: ((a: Buffer, b: Buffer) => {
      recorder.timingSafeEqualLengths.push([a.length, b.length])
      return actual.timingSafeEqual(a, b)
    }) as typeof actual.timingSafeEqual,
  }
})

import { createHmac, randomUUID } from 'node:crypto'
import { configuredSecret, isWeakSecret, MIN_SECRET_LENGTH, verifyBearerToken } from './auth'
import { safeCompare } from './validation'

// ─────────────────────────────────────────────────────────
// [goal 143 §4 / A110 P-6] A weak configured secret counts as unset
// ─────────────────────────────────────────────────────────

/** A secret of exactly n characters, random per run (never a credential). */
const ofLength = (n: number): string => Array.from({ length: Math.ceil(n / 32) }, () => randomUUID().replace(/-/g, '')).join('').slice(0, n)

describe('[goal 143 §4] a configured secret under 32 characters, "undefined" or "null" counts as unset', () => {
  it('the minimum is 32 characters', () => {
    expect(MIN_SECRET_LENGTH).toBe(32)
    expect(isWeakSecret(ofLength(31))).toBe(true)
    expect(isWeakSecret(ofLength(32))).toBe(false)
  })

  it('verifyBearerToken refuses the MATCHING token when the secret has 1, 16 or 31 characters, and accepts it at 32 and 64', () => {
    for (const n of [1, 16, 31]) {
      const weak = ofLength(n)
      expect(verifyBearerToken(`Bearer ${weak}`, weak), `${n} characters`).toBe(false)
    }
    for (const n of [32, 64]) {
      const strong = ofLength(n)
      expect(verifyBearerToken(`Bearer ${strong}`, strong), `${n} characters`).toBe(true)
    }
  })

  it('verifyBearerToken refuses "undefined" and "null" (a template that interpolated a missing variable)', () => {
    for (const v of ['undefined', 'null']) expect(verifyBearerToken(`Bearer ${v}`, v), v).toBe(false)
  })

  describe('configuredSecret(NAME)', () => {
    let errors: string[]
    beforeEach(() => {
      errors = []
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    })
    afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
    })
    // A fresh NAME per test: the once-per-process memory never carries over between tests.
    const freshName = () => `TS_GOAL143_${randomUUID().replace(/-/g, '_').toUpperCase()}`

    it('a value of 32 characters or more is returned as it is, and nothing is logged', () => {
      const name = freshName()
      const strong = ofLength(32)
      vi.stubEnv(name, strong)
      expect(configuredSecret(name)).toBe(strong)
      expect(errors).toEqual([])
    })

    it('unset: "" and ONE line across three reads, naming the variable as not configured', () => {
      const name = freshName()
      vi.stubEnv(name, '')
      for (let i = 0; i < 3; i++) expect(configuredSecret(name)).toBe('')
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain(`${name} is not configured`)
    })

    it.each([
      ['16 characters', () => ofLength(16)],
      ['31 characters', () => ofLength(31)],
      ['"undefined"', () => 'undefined'],
      ['"null"', () => 'null'],
    ])('weak (%s): "" and ONE line across three reads, naming the variable as too weak, never the value', (_label, make) => {
      const name = freshName()
      const weak = make()
      vi.stubEnv(name, weak)
      for (let i = 0; i < 3; i++) expect(configuredSecret(name)).toBe('')
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain(`${name} is too weak`)
      if (weak.length >= 16) expect(errors[0]).not.toContain(weak)
    })

    it('a weak value is refused end to end: configuredSecret → verifyBearerToken answers false for the matching token', () => {
      const name = freshName()
      const weak = ofLength(16)
      vi.stubEnv(name, weak)
      expect(verifyBearerToken(`Bearer ${weak}`, configuredSecret(name))).toBe(false)
    })
  })
})

describe('verifyBearerToken', () => {
  // ── Positive cases ────────────────────────────────────

  it('returns true for matching Bearer token', () => {
    expect(verifyBearerToken('Bearer my-secret-123-padded-to-32-characters', 'my-secret-123-padded-to-32-characters')).toBe(true)
  })

  it('returns true for long matching tokens', () => {
    const secret = 'a'.repeat(256)
    expect(verifyBearerToken(`Bearer ${secret}`, secret)).toBe(true)
  })

  // ── Negative cases ────────────────────────────────────

  it('returns false for mismatched tokens (same length)', () => {
    // [goal 143 §4] Both 41 characters: a weak (< 32) secret would be refused for being weak, not for the mismatch.
    expect(verifyBearerToken('Bearer abc123-padded-to-the-32-character-minimum', 'xyz789-padded-to-the-32-character-minimum')).toBe(false)
  })

  it('returns false for mismatched tokens (different length)', () => {
    expect(verifyBearerToken('Bearer short', 'much-longer-token-padded-to-32-characters')).toBe(false)
  })

  // ── Null / empty / malformed ──────────────────────────

  it('returns false when authHeader is null', () => {
    expect(verifyBearerToken(null, 'some-secret-padded-to-32-characters')).toBe(false)
  })

  it('returns false when authHeader is empty string', () => {
    expect(verifyBearerToken('', 'some-secret-padded-to-32-characters')).toBe(false)
  })

  it('returns false when expectedSecret is empty string', () => {
    expect(verifyBearerToken('Bearer token', '')).toBe(false)
  })

  it('returns false when Bearer prefix is missing', () => {
    expect(verifyBearerToken('my-secret-123-padded-to-32-characters', 'my-secret-123-padded-to-32-characters')).toBe(false)
  })

  it('returns false when Bearer prefix has no token after it', () => {
    expect(verifyBearerToken('Bearer ', 'some-secret-padded-to-32-characters')).toBe(false)
  })

  it('returns false for "Bearer" with no space (no token extracted)', () => {
    expect(verifyBearerToken('Bearer', 'some-secret-padded-to-32-characters')).toBe(false)
  })

  // ── No information leakage ────────────────────────────

  it('returns same result shape for all rejection paths (no info leakage)', () => {
    const results = [
      verifyBearerToken(null, 'some-secret-padded-to-32-characters'),
      verifyBearerToken('', 'some-secret-padded-to-32-characters'),
      verifyBearerToken('Bearer wrong', 'some-secret-padded-to-32-characters'),
      verifyBearerToken('Bearer short', 'much-longer-secret-padded-to-32-characters'),
      verifyBearerToken('no-prefix', 'some-secret-padded-to-32-characters'),
    ]
    // All must be exactly false (not falsy — false)
    results.forEach(r => expect(r).toBe(false))
  })
})

// ─────────────────────────────────────────────────────────
// [fix/codeql-auth-swap, CodeQL #1] HMAC-SHA256 with a per-process random key
// ─────────────────────────────────────────────────────────

describe('verifyBearerToken — HMAC-SHA256 keyed per process [CodeQL #1]', () => {
  beforeEach(() => resetRecorder())

  it('draws a 32-byte random comparison key at module load (in-memory only, no env var)', () => {
    expect(recorder.randomKeys.length).toBeGreaterThanOrEqual(1)
    expect(recorder.randomKeys[0].length).toBe(32)
  })

  it('MACs both sides with the same in-process key, then compares the two 32-byte MACs', () => {
    expect(verifyBearerToken('Bearer my-secret-123-padded-to-32-characters', 'my-secret-123-padded-to-32-characters')).toBe(true)
    expect(recorder.hmacKeys).toHaveLength(2)
    expect(recorder.hmacKeys[0].equals(recorder.hmacKeys[1])).toBe(true)
    expect(recorder.hmacKeys[0].equals(recorder.randomKeys[0])).toBe(true)
    expect(recorder.timingSafeEqualLengths).toEqual([[32, 32]])
  })

  it('length mismatch never short-circuits: both sides are MAC’d and timingSafeEqual still sees 32 vs 32 bytes', () => {
    expect(verifyBearerToken('Bearer short', 'much-longer-secret-padded-to-32-characters')).toBe(false)
    expect(recorder.hmacKeys).toHaveLength(2)
    expect(recorder.timingSafeEqualLengths).toEqual([[32, 32]])
  })

  // [goal 143 §5 / A85 SEC-16] safeCompare (validation.ts) used to return early on a length mismatch, which told a
  // caller the secret's length. It now goes through the same comparison as verifyBearerToken.
  it('safeCompare is the same comparison: a shorter or longer value is MAC’d on both sides, 32 vs 32 bytes compared', () => {
    const secret = 'much-longer-secret-padded-to-32-characters'
    for (const presented of ['short', `${secret}-and-more`, secret.slice(0, -1)]) {
      resetRecorder()
      expect(safeCompare(presented, secret), presented).toBe(false)
      expect(recorder.hmacKeys, presented).toHaveLength(2)
      expect(recorder.hmacKeys.every((k) => k.equals(recorder.randomKeys[0])), presented).toBe(true)
      expect(recorder.timingSafeEqualLengths, presented).toEqual([[32, 32]])
    }
    resetRecorder()
    expect(safeCompare(secret, secret)).toBe(true)
    expect(recorder.timingSafeEqualLengths).toEqual([[32, 32]])
  })

  it('a second module instance draws a different key, produces different MACs, and returns the same verdicts', async () => {
    const first = verifyBearerToken
    vi.resetModules()
    const second = (await import('./auth')).verifyBearerToken
    expect(second).not.toBe(first)

    expect(recorder.randomKeys).toHaveLength(2)
    const [keyA, keyB] = recorder.randomKeys
    expect(keyB.length).toBe(32)
    expect(keyA.equals(keyB)).toBe(false)

    // Same input, different per-process key → different MAC.
    const macA = createHmac('sha256', keyA).update('my-secret-123-padded-to-32-characters').digest()
    const macB = createHmac('sha256', keyB).update('my-secret-123-padded-to-32-characters').digest()
    expect(macA.equals(macB)).toBe(false)

    resetRecorder()
    expect(first('Bearer my-secret-123-padded-to-32-characters', 'my-secret-123-padded-to-32-characters')).toBe(true)
    expect(second('Bearer my-secret-123-padded-to-32-characters', 'my-secret-123-padded-to-32-characters')).toBe(true)
    expect(first('Bearer wrong-secret', 'my-secret-123-padded-to-32-characters')).toBe(false)
    expect(second('Bearer wrong-secret', 'my-secret-123-padded-to-32-characters')).toBe(false)
    // Each instance MACs with its own key: 2 calls × 2 sides per instance.
    expect(recorder.hmacKeys.filter(k => k.equals(keyA))).toHaveLength(4)
    expect(recorder.hmacKeys.filter(k => k.equals(keyB))).toHaveLength(4)
  })
})
