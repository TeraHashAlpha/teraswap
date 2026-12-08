/**
 * Shared authentication helpers for API routes.
 *
 * [N-04] Extracted from tick, heartbeat/admin, and kill-switch routes
 * to eliminate duplication of the constant-time comparison.
 *
 * The Telegram webhook uses a different auth scheme (raw header comparison)
 * and is intentionally NOT included here.
 */

import { timingSafeEqual } from 'node:crypto'

/**
 * [goal 143 §5, owner answer 4] The width, in bytes, both sides of a comparison are written into: a 4-byte big-endian
 * length, then the value's UTF-8 bytes, then zeros. The same width whatever the value, so `timingSafeEqual` never
 * sees two lengths and the time taken does not depend on either value's length; the length field keeps "x" and
 * "x\0" apart, which zero padding alone would not.
 */
const COMPARE_WIDTH = 1024

/**
 * [goal 143 §5, owner answer 4] The longest secret, in UTF-8 bytes, that fits {@link COMPARE_WIDTH}. A configured value
 * longer than this counts as UNSET, as a weak one does (it is never cut to fit: a cut secret would accept any token
 * that shares its first 1020 bytes and its length).
 */
export const MAX_SECRET_BYTES = COMPARE_WIDTH - 4

/**
 * [goal 143 §4 / A110 P-6] The shortest secret a route accepts. A configured secret shorter than this, or equal to
 * "undefined" / "null" (a template that interpolated a missing variable), counts as UNSET: every request is refused.
 * The production values are `openssl rand -hex 32` (64 characters) per .env.example.
 */
export const MIN_SECRET_LENGTH = 32

/** [goal 143 §4] A configured value too weak to guard a route (see {@link MIN_SECRET_LENGTH}). */
export function isWeakSecret(value: string): boolean {
  return value.length < MIN_SECRET_LENGTH || value === 'undefined' || value === 'null'
}

/** [goal 143 §5, owner answer 4] A value too long to compare at {@link COMPARE_WIDTH} (see {@link MAX_SECRET_BYTES}). */
export function isOversizedSecret(value: string): boolean {
  return Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES
}

/** `value` at {@link COMPARE_WIDTH} bytes (length, bytes, zeros); null when it does not fit. */
function atCompareWidth(value: string): Buffer | null {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > MAX_SECRET_BYTES) return null
  const out = Buffer.alloc(COMPARE_WIDTH)
  out.writeUInt32BE(bytes.length, 0)
  bytes.copy(out, 4)
  return out
}

/**
 * Constant-time Bearer token verification, through {@link secretMatches}.
 *
 * [goal 143 §4 / A110 P-6] A weak expected secret ({@link isWeakSecret}) refuses every token, as an unset one does.
 * [goal 143 §5 / A85 SEC-16, A110 P-7] The token comes from the Authorization header only, never from a URL.
 *
 * @param authHeader  The raw Authorization header value (e.g., "Bearer abc123")
 * @param expectedSecret  The expected secret (from env var, through {@link configuredSecret})
 * @returns true if the Bearer token matches the expected secret
 */
export function verifyBearerToken(authHeader: string | null, expectedSecret: string): boolean {
  if (!authHeader) return false
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  return secretMatches(token, expectedSecret)
}

/**
 * [goal 143 §5 / A85 SEC-16, A110 P-7] THE comparison of a presented secret with a configured one: every route
 * compares through here (verifyBearerToken, and safeCompare in validation.ts, which used to short-circuit on a length
 * mismatch and so leaked the secret's length). Both sides are written at {@link COMPARE_WIDTH} bytes first, so the time
 * taken does not depend on where, or whether, the two differ, nor on their lengths. An empty presented value, an unset,
 * weak ({@link isWeakSecret}) or oversized ({@link isOversizedSecret}) configured one, or a presented value longer than
 * {@link MAX_SECRET_BYTES} (which no configured secret can match), is refused.
 * [owner answer 4] Nothing is hashed: this used to compare two HMAC-SHA256 digests under a per-process random key, which
 * CodeQL js/insufficient-password-hash (alert #1) reported as a password hashed insecurely.
 */
export function secretMatches(presented: string, expectedSecret: string): boolean {
  if (!presented || !expectedSecret || isWeakSecret(expectedSecret)) return false
  const a = atCompareWidth(presented)
  const b = atCompareWidth(expectedSecret)
  if (!a || !b) return false
  return timingSafeEqual(a, b)
}

/** [goal 143 §3/§4] The secret NAMES already reported as unset or weak in this process: one line per name, not per request. */
const reportedSecrets = new Set<string>()

/**
 * [goal 143 §3 / A110 P-4] The secret a route compares a request against, read from the environment by NAME; '' when
 * it is not configured. Pass it to {@link verifyBearerToken}, which refuses an empty secret: an unset secret then
 * answers exactly as a wrong token does (the route's own 401), so no caller can tell a misconfigured route from a
 * wrong token, and the route does no work. (Those routes used to answer a 503 "not configured".)
 * [goal 143 §4 / A110 P-6] A weak value ({@link isWeakSecret}) counts as unset: '' too.
 * [goal 143 §5, owner answer 4] So does an oversized one ({@link isOversizedSecret}).
 *
 * The misconfiguration is logged once per process, naming the variable, never its value or length.
 */
export function configuredSecret(name: string): string {
  const value = process.env[name] ?? ''
  if (value && !isWeakSecret(value) && !isOversizedSecret(value)) return value
  if (!reportedSecrets.has(name)) {
    reportedSecrets.add(name)
    const why = !value
      ? 'is not configured'
      : isWeakSecret(value)
        ? `is too weak (under ${MIN_SECRET_LENGTH} characters, or "undefined"/"null") and counts as unset`
        : `is longer than ${MAX_SECRET_BYTES} bytes and counts as unset`
    console.error(`[auth] ${name} ${why}: every request to its routes is refused as unauthorized`)
  }
  return ''
}
