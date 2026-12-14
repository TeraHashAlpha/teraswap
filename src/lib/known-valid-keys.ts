/**
 * [goal 144b §1 / A120 S-1] The API keys known to be valid: each authenticated on /api/v1/* not long ago.
 *
 * The owner's rule: a key that authenticated in the last 24 hours never sees a 429 from the failed-key gate
 * (verifyApiKeyLimited, route-limits.ts). The gate counts a client's failed keys, and a client is an address that strangers
 * can share: every Cloudflare Worker of another zone arrives from one, so 30 invented keys from anyone's Worker used to
 * refuse every integrator on Workers.
 *
 * What it decides: only whether the gate is consulted, never whether a key is accepted. The api_keys lookup still runs on
 * every request, so a revoked, expired or re-tiered key is treated as the database says at once.
 *
 * Where: the KV, `apikey-ok:<SHA-256 of the presented key>`, holding nothing but the record's expiry (epoch ms), with a small
 * in-process cache in front. A record is written to last 48 hours and renewed when less than 24 are left: so at every
 * authentication it covers the next 24 hours, with at most one write a day per key and instance.
 *
 * Cost per request: no KV command when this instance knows the key, else one GET. A KV that fails or does not answer within
 * RATE_LIMIT_GATE_TIMEOUT_MS means "not known": the gate is consulted.
 */
import { kv } from './kv'
import { answerWithin } from './kv-rate-limiter'

const DAY_MS = 24 * 60 * 60 * 1000
const RECORD_MS = 2 * DAY_MS
/** A record the KV did not take is offered to it again this long afterwards (this instance knows the key meanwhile). */
const WRITE_RETRY_MS = 60_000
/** Only keys that authenticated get in, so this is far above the number of issued keys; past it the oldest entry leaves. */
const MAX_CACHED_KEYS = 1_000

/** Key hash to the record's expiry (epoch ms). */
const cache = new Map<string, number>()

const recordKey = (keyHash: string) => `apikey-ok:${keyHash}`

function cacheExpiry(keyHash: string, expiry: number): void {
  cache.delete(keyHash)
  if (cache.size >= MAX_CACHED_KEYS) cache.delete(cache.keys().next().value!)
  cache.set(keyHash, expiry)
}

/** Did this key authenticate in the last 24 hours, as far as this instance or the KV can tell? */
export async function isKnownValidKey(keyHash: string): Promise<boolean> {
  const now = Date.now()
  if ((cache.get(keyHash) ?? 0) > now) return true
  const expiry = Number(await answerWithin(() => kv.get<number>(recordKey(keyHash))))
  if (!(expiry > now)) return false
  cacheExpiry(keyHash, expiry)
  return true
}

/** The database just accepted this key: make sure its record covers the next 24 hours. */
export async function rememberValidKey(keyHash: string): Promise<void> {
  const now = Date.now()
  if ((cache.get(keyHash) ?? 0) - now >= DAY_MS) return
  cacheExpiry(keyHash, now + RECORD_MS) // before the write, so requests in flight together write once
  const written = await answerWithin(() => kv.set(recordKey(keyHash), now + RECORD_MS, { ex: RECORD_MS / 1000 }))
  if (written === null) cacheExpiry(keyHash, now + DAY_MS + WRITE_RETRY_MS)
}

/**
 * The key is no longer valid (revoked, or the database just refused it). A delete the KV does not take is harmless: the
 * record only skips the gate, and the next lookup that refuses the key deletes it.
 */
export async function forgetValidKey(keyHash: string): Promise<void> {
  cache.delete(keyHash)
  await answerWithin(() => kv.del(recordKey(keyHash)))
}
