/**
 * Unit tests for src/lib/auth.ts — shared Bearer token verification.
 *
 * [N-04] Extracted from kill-switch, tick, and heartbeat/admin routes.
 * Tests cover: matching tokens, mismatched tokens, edge cases (null,
 * empty, missing Bearer prefix), and the constant-time comparison.
 *
 * [fix/codeql-auth-swap, CodeQL #1] The comparison used to pre-hash both sides with HMAC-SHA256 under a per-process
 * random key. [goal 143 §5, owner answer 4] It now writes both sides at one fixed width (1024 bytes) and hashes
 * nothing. The recorder below wraps node:crypto with pass-through spies so the tests can observe that no key is drawn
 * and no MAC is made, and the buffer lengths handed to timingSafeEqual — every primitive still runs for real, so every
 * verdict asserted is real.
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

import { randomUUID } from 'node:crypto'
import { configuredSecret, isOversizedSecret, isWeakSecret, MAX_SECRET_BYTES, MIN_SECRET_LENGTH, verifyBearerToken } from './auth'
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

    // [goal 143 §5, owner answer 4] Over 1020 bytes the value no longer fits the fixed width: unset, never cut to fit.
    it.each([
      ['1021 ASCII characters', () => ofLength(1021)],
      ['341 three-byte characters (1023 bytes)', () => '€'.repeat(341)],
    ])('oversized (%s): "" and ONE line across three reads, naming the variable and the limit, never the value', (_label, make) => {
      const name = freshName()
      const long = make()
      vi.stubEnv(name, long)
      for (let i = 0; i < 3; i++) expect(configuredSecret(name)).toBe('')
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain(`${name} is longer than 1020 bytes and counts as unset`)
      expect(errors[0]).not.toContain(long)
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
// [fix/codeql-auth-swap, CodeQL #1 → goal 143 §5, owner answer 4] One fixed width, no hash
// ─────────────────────────────────────────────────────────

describe('verifyBearerToken — one fixed width (1024 bytes), no hash [CodeQL #1, owner answer 4]', () => {
  beforeEach(() => resetRecorder())
  const secret = 'much-longer-secret-padded-to-32-characters'

  // CHANGED EXPECTATION: NO KEY IS DRAWN (WAS: A 32-BYTE RANDOM COMPARISON KEY AT MODULE LOAD).
  it('draws no comparison key at module load', () => {
    expect(recorder.randomKeys).toEqual([])
  })

  // CHANGED EXPECTATION: NO MAC, 1024 VS 1024 BYTES (WAS: TWO HMACS UNDER THE PROCESS KEY, 32 VS 32 BYTES).
  it('hashes nothing: compares the two sides at 1024 bytes each', () => {
    expect(verifyBearerToken(`Bearer ${secret}`, secret)).toBe(true)
    expect(recorder.hmacKeys).toEqual([])
    expect(recorder.timingSafeEqualLengths).toEqual([[1024, 1024]])
  })

  // CHANGED EXPECTATION: 1024 VS 1024, NO MAC (WAS: 32 VS 32 AFTER TWO MACS).
  it('length mismatch never short-circuits: a shorter, a longer and a one-shorter token are all compared at 1024 vs 1024', () => {
    for (const presented of ['short', `${secret}-and-more`, secret.slice(0, -1)]) {
      resetRecorder()
      expect(verifyBearerToken(`Bearer ${presented}`, secret), presented).toBe(false)
      expect(recorder.hmacKeys, presented).toEqual([])
      expect(recorder.timingSafeEqualLengths, presented).toEqual([[1024, 1024]])
    }
  })

  // [goal 143 §5 / A85 SEC-16] safeCompare (validation.ts) used to return early on a length mismatch, which told a
  // caller the secret's length. It goes through the same comparison as verifyBearerToken.
  // CHANGED EXPECTATION: 1024 VS 1024, NO MAC (WAS: 32 VS 32 AFTER TWO MACS UNDER THE PROCESS KEY).
  it('safeCompare is the same comparison: a shorter or longer value is compared at 1024 vs 1024 bytes, nothing hashed', () => {
    for (const presented of ['short', `${secret}-and-more`, secret.slice(0, -1)]) {
      resetRecorder()
      expect(safeCompare(presented, secret), presented).toBe(false)
      expect(recorder.hmacKeys, presented).toEqual([])
      expect(recorder.timingSafeEqualLengths, presented).toEqual([[1024, 1024]])
    }
    resetRecorder()
    expect(safeCompare(secret, secret)).toBe(true)
    expect(recorder.timingSafeEqualLengths).toEqual([[1024, 1024]])
  })

  it('the width carries the length: a value and the same value plus NUL bytes never match, either way round', () => {
    for (const [presented, expected] of [[secret, `${secret}\0`], [`${secret}\0`, secret], [secret, `${secret}\0\0\0\0`]]) {
      const label = JSON.stringify([presented.length, expected.length])
      expect(verifyBearerToken(`Bearer ${presented}`, expected), label).toBe(false)
      expect(safeCompare(presented, expected), label).toBe(false)
    }
  })

  it('the longest secret is 1020 bytes: 1020 ASCII or 340 three-byte characters match, 1021 or 1023 bytes refuse even the matching token', () => {
    expect(MAX_SECRET_BYTES).toBe(1020)
    for (const fits of [ofLength(1020), '€'.repeat(340)]) {
      expect(isOversizedSecret(fits), `${fits.length} chars`).toBe(false)
      expect(verifyBearerToken(`Bearer ${fits}`, fits), `${fits.length} chars`).toBe(true)
      expect(safeCompare(fits, fits), `${fits.length} chars`).toBe(true)
    }
    for (const long of [ofLength(1021), '€'.repeat(341)]) {
      expect(isOversizedSecret(long), `${long.length} chars`).toBe(true)
      expect(verifyBearerToken(`Bearer ${long}`, long), `${long.length} chars`).toBe(false)
      expect(safeCompare(long, long), `${long.length} chars`).toBe(false)
    }
  })

  it('an oversized secret is never cut to fit: a token sharing its first 1020 bytes and its length is refused', () => {
    const long = ofLength(1100)
    const sameHead = `${long.slice(0, 1020)}${'x'.repeat(80)}`
    expect(sameHead).toHaveLength(long.length)
    expect(verifyBearerToken(`Bearer ${sameHead}`, long)).toBe(false)
    expect(verifyBearerToken(`Bearer ${long}`, long)).toBe(false)
  })

  it('a presented token over 1020 bytes is refused without an error, whatever the secret', () => {
    expect(verifyBearerToken(`Bearer ${ofLength(5000)}`, secret)).toBe(false)
    expect(safeCompare(ofLength(5000), secret)).toBe(false)
  })

  // CHANGED EXPECTATION: NO KEY AND NO MAC IN EITHER INSTANCE (WAS: EACH INSTANCE DRAWS ITS OWN KEY AND MACS WITH IT).
  it('a second module instance holds no state of its own: no key, no MAC, the same verdicts', async () => {
    const first = verifyBearerToken
    vi.resetModules()
    const second = (await import('./auth')).verifyBearerToken
    expect(second).not.toBe(first)
    expect(recorder.randomKeys).toEqual([])

    expect(first(`Bearer ${secret}`, secret)).toBe(true)
    expect(second(`Bearer ${secret}`, secret)).toBe(true)
    expect(first('Bearer wrong-secret', secret)).toBe(false)
    expect(second('Bearer wrong-secret', secret)).toBe(false)
    expect(recorder.hmacKeys).toEqual([])
    expect(recorder.timingSafeEqualLengths).toEqual([[1024, 1024], [1024, 1024], [1024, 1024], [1024, 1024]])
  })
})
