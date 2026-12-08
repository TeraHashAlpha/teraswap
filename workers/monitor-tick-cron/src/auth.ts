/**
 * [goal 143 §5 / A85 SEC-16] The Worker's Bearer check for its manual trigger (POST /_cron/trigger).
 *
 * It used to be `auth !== \`Bearer ${env.MONITOR_CRON_SECRET}\``: a plain string comparison (its time depends on how
 * much of the token matches) that, with the secret unset, accepted the literal header "Bearer undefined".
 *
 * Now: an unset secret refuses every request; otherwise both sides are MAC'd (HMAC-SHA256 under a key drawn at random
 * once per isolate, held only in memory) and the two 32-byte MACs are compared over their full length, so the time
 * taken depends neither on where the token and the secret differ nor on their lengths. Same construction as
 * verifyBearerToken in src/lib/auth.ts, in Web Crypto (no node:crypto in a Worker). Pure: no env, no I/O.
 */

const encoder = new TextEncoder()
let comparisonKey: Promise<CryptoKey> | undefined

function key(): Promise<CryptoKey> {
  comparisonKey ??= crypto.subtle.importKey(
    'raw',
    crypto.getRandomValues(new Uint8Array(32)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return comparisonKey
}

async function mac(k: CryptoKey, value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(value)))
}

/** True only when `authorization` is `Bearer <secret>` and `secret` is set (non-empty). */
export async function bearerMatches(authorization: string | null, secret: string | undefined): Promise<boolean> {
  if (!secret) return false
  if (!authorization || !authorization.startsWith('Bearer ')) return false
  const token = authorization.slice(7)
  if (!token) return false
  const k = await key()
  const [a, b] = await Promise.all([mac(k, token), mac(k, secret)])
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}
