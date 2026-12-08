/**
 * Shared authentication helpers for API routes.
 *
 * [N-04] Extracted from tick, heartbeat/admin, and kill-switch routes
 * to eliminate duplication of the pre-hash + timingSafeEqual pattern.
 *
 * The Telegram webhook uses a different auth scheme (raw header comparison)
 * and is intentionally NOT included here.
 */

import { timingSafeEqual, createHmac, randomBytes } from 'node:crypto'

/**
 * Per-process comparison key — drawn once at module load, held only in
 * memory, never persisted, logged or configured. It exists solely so both
 * sides of a comparison are reduced to fixed-length, unpredictable 32-byte
 * MACs before `timingSafeEqual`; nothing derived from it is stored, so a
 * fresh key on every cold start changes no behaviour.
 */
const COMPARISON_KEY = randomBytes(32)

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

/**
 * Constant-time Bearer token verification via HMAC-SHA256 pre-hash.
 *
 * MAC-ing both sides with the same in-process key produces fixed 32-byte
 * digests, which:
 *   1. Eliminates the length leak that direct timingSafeEqual would have
 *      on variable-length inputs (early return on different lengths).
 *   2. Makes the comparison constant-time regardless of input lengths.
 *
 * This is a comparator, not credential storage (CodeQL
 * js/insufficient-password-hash, alert #1): no digest leaves this function,
 * and `expectedSecret` is a machine-generated token (`openssl rand -hex 32`
 * per .env.example), so a work-factor hash (bcrypt/scrypt/argon2) would add
 * latency to every admin/monitor call with no security gain.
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
 * mismatch and so leaked the secret's length). Both sides are MAC'd to 32 bytes first, so the time taken does not
 * depend on where, or whether, the two differ, nor on their lengths. An empty presented value, or an unset or weak
 * ({@link isWeakSecret}) configured one, is refused.
 */
export function secretMatches(presented: string, expectedSecret: string): boolean {
  if (!presented || !expectedSecret || isWeakSecret(expectedSecret)) return false
  try {
    const macA = createHmac('sha256', COMPARISON_KEY).update(presented).digest()
    const macB = createHmac('sha256', COMPARISON_KEY).update(expectedSecret).digest()
    return timingSafeEqual(macA, macB)
  } catch {
    return false
  }
}

/** [goal 143 §3/§4] The secret NAMES already reported as unset or weak in this process: one line per name, not per request. */
const reportedSecrets = new Set<string>()

/**
 * [goal 143 §3 / A110 P-4] The secret a route compares a request against, read from the environment by NAME; '' when
 * it is not configured. Pass it to {@link verifyBearerToken}, which refuses an empty secret: an unset secret then
 * answers exactly as a wrong token does (the route's own 401), so no caller can tell a misconfigured route from a
 * wrong token, and the route does no work. (Those routes used to answer a 503 "not configured".)
 * [goal 143 §4 / A110 P-6] A weak value ({@link isWeakSecret}) counts as unset: '' too.
 *
 * The misconfiguration is logged once per process, naming the variable, never its value or length.
 */
export function configuredSecret(name: string): string {
  const value = process.env[name] ?? ''
  if (value && !isWeakSecret(value)) return value
  if (!reportedSecrets.has(name)) {
    reportedSecrets.add(name)
    const why = value
      ? `is too weak (under ${MIN_SECRET_LENGTH} characters, or "undefined"/"null") and counts as unset`
      : 'is not configured'
    console.error(`[auth] ${name} ${why}: every request to its routes is refused as unauthorized`)
  }
  return ''
}
