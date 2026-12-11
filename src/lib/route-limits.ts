/**
 * [goal 144 / A85 SEC-6, A110 P-12] Per-client limits for the API routes that had none.
 *
 * Every bucket is `<name>:<clientIpKey(req)>`: the keyed hash of the TRUSTED client IP (client-ip-key.ts), never a wallet,
 * an order id or anything else the caller writes in the request. A caller who names a victim's wallet fills only their own
 * bucket. The three routes that read one wallet add its keyed hash to the client's key, never instead of it
 * ({@link limitClientAndWallet}). Nothing in a key is in clear (src/lib/limiter-key.guard.test.ts).
 *
 * Each check waits for Redis 1 s at most (checkRateLimitWithin; reserveRateLimitWithin where a slot can be given back), then
 * the in-memory fallback decides (ceil(limit / 2) per instance: degraded, never unlimited).
 *
 * The numbers. Each limit is at least 3 times the official client's peak for that route, measured with two tabs of one
 * browser (one bucket) in e2e/api-budget (v1 and v2: landing, swap at 10,000 USD, portfolio, DCA, orders, history, analytics,
 * the status page, the DCA positions with 1 and 108 live orders, and a tour through every tab), and at least the legitimate
 * burst the code allows where the one-minute rig cannot reach it (a Cancel All; positions created in the same session). The owner's rule after the incident of 27 Nov: normal use never sees a
 * 429. src/app/api/route-limits.budget.test.ts pins every number against those peaks (MEASURED_PEAKS_PER_MINUTE there).
 *
 * Secret-gated routes (P-12): one shared `admin:` bucket, 30 a minute, checked BEFORE the secret. Two callers are platforms
 * whose address is shared with strangers (owner, 2026-12-09): the Cloudflare cron Worker (a Worker subrequest from any other
 * Cloudflare zone arrives with CF-Connecting-IP 2a06:98c0:3600::103, Cloudflare's documented Worker address) and Telegram's
 * webhook delivery. Their routes (monitor/tick, telegram/webhook) check the secret FIRST and charge `admin:` only for a
 * request that fails it ({@link refuseFailedSecret}): a correct secret is never refused.
 *
 * /api/v1/* (owner, 2026-12-09): the key lookup is gated by the client's FAILED lookups only, and a key that authenticated in
 * the last 24 hours never sees a 429 from that gate ({@link verifyApiKeyLimited}).
 */
import { NextResponse } from 'next/server'
import { verifyApiKey, type ApiAuthFailure, type ApiAuthResult } from './api-auth'
import { clientIpKey, hashClientIp } from './client-ip-key'
import { forgetValidKey, isKnownValidKey, rememberValidKey } from './known-valid-keys'
import { checkRateLimitWithin, reserveRateLimitWithin, type RateLimitReservation } from './kv-rate-limiter'

export interface RouteLimit {
  readonly limit: number
  readonly windowMs: number
}

const perMinute = (limit: number): RouteLimit => ({ limit, windowMs: 60_000 })

/** The new per-client limits, by bucket name. History / analytics/personal / analytics/export keep their own numbers, in the route. */
export const ROUTE_LIMITS = {
  /** GET /api/stats */
  stats: perMinute(60),
  /** GET /api/analytics */
  analytics: perMinute(60),
  /** GET /api/orders/stats */
  'orders-stats': perMinute(60),
  /** GET /api/orders (the wallet's list, the by-hash poll every 10 s per tab, and one list read per order a Cancel All cancels) */
  'orders-read': perMinute(240),
  /** GET /api/orders/:id */
  'order-read': perMinute(60),
  /** PATCH /api/orders/:id (a cancel: one wallet signature each; Cancel All sends one per live order of the chain, up to 36) */
  'order-cancel': perMinute(120),
  /** GET /api/orders/:id/executions (every DCA position on screen asks for its fills on mount and every 30 s) */
  'order-executions': perMinute(600),
  /** GET /api/monitor/status (the public status page polls it every 60 s) */
  'monitor-status': perMinute(30),
  /** GET /api/monitor/heartbeat (the GitHub watchdog reads it every 5 minutes) */
  heartbeat: perMinute(30),
  /** GET /api/health (the daily health report reads it once a day) */
  health: perMinute(30),
  /** GET /api/spender */
  spender: perMinute(60),
  /** Every secret-gated admin and monitor route, one bucket (A110 P-12). */
  admin: perMinute(30),
  /** /api/v1/*: API-key lookups that failed (owner, 2026-12-09). */
  'v1-failed-key': perMinute(30),
} as const satisfies Record<string, RouteLimit>

export type RouteLimitName = keyof typeof ROUTE_LIMITS

/** The 429 every limit here answers. `no-store`: a refusal must never be cached and served to other clients. */
export function tooManyRequests(cfg: RouteLimit, resetAt: number, headers?: Record<string, string>): NextResponse {
  return NextResponse.json(
    { error: 'Rate limit exceeded. Try again in a minute.' },
    {
      status: 429,
      headers: {
        ...(headers ?? {}),
        'Cache-Control': 'no-store',
        'Retry-After': String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))),
        'X-RateLimit-Limit': String(cfg.limit),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(Math.ceil(resetAt / 1000)),
      },
    },
  )
}

/**
 * One request from this client against bucket `name`: null when it is allowed (go on, the request is answered exactly as
 * before), else the 429 to return. Call it first in the handler, before any database, KV or upstream work.
 */
export async function limitClient(req: Request, name: RouteLimitName, headers?: Record<string, string>): Promise<NextResponse | null> {
  const cfg = ROUTE_LIMITS[name]
  const rate = await checkRateLimitWithin(`${name}:${clientIpKey(req)}`, cfg.limit, cfg.windowMs)
  return rate.allowed ? null : tooManyRequests(cfg, rate.resetAt, headers)
}

/** [goal 144b §3] On a route that reads one wallet, a client gets this many times the limit it has for one of them. */
const WALLETS_PER_CLIENT = 5

/**
 * [goal 144b §3 / A120 S-3] The limit of a route that reads the wallet named in the query (history, analytics/personal,
 * analytics/export): null when it is allowed, else the level that refused, for the route's own 429. Call it after the wallet
 * is validated and before any other work.
 *
 * Two levels, because people share addresses (a carrier's NAT, one IPv6 /64), and both must allow the request:
 *  - `<route>:<client>`, five times the route's limit;
 *  - `<route>:<client>:<wallet's tag>`, the route's limit. Not consulted, so not charged, when the first refuses.
 * [goal 144c §3 / A120b R2-3] The first is a slot, given back when the second refuses: what one person is refused costs the others
 * behind the address nothing. Accepted: served requests for many different wallets still add up there, which is what it is for.
 * The wallet alone is never a key: anyone can name a victim's, and would spend the victim's allowance (A85 SEC-6).
 *
 * [goal 144c §1 / A120b R2-1, R2-2] The tag is the wallet's keyed hash, made as the client's token is (client-ip-key.ts): a key
 * that held the wallet beside the token said, to whoever reads Redis or a log, which wallets one client uses. Like the token,
 * it changes at 00:00 UTC, so an allowance starts again then: at most one extra window a day, an hour's worth on export.
 */
export async function limitClientAndWallet(req: Request, route: string, wallet: string, own: RouteLimit): Promise<{ limit: number; resetAt: number } | null> {
  const client = `${route}:${clientIpKey(req)}`
  const clientLimit = WALLETS_PER_CLIENT * own.limit
  const byClient = await reserveRateLimitWithin(client, clientLimit, own.windowMs)
  if (!byClient.allowed) return { limit: clientLimit, resetAt: byClient.resetAt }
  // One bucket per wallet however it is written: /api/history accepts it in capitals and without the 0x.
  const walletTag = hashClientIp(`0x${wallet.toLowerCase().replace('0x', '')}`)
  const byWallet = await checkRateLimitWithin(`${client}:${walletTag}`, own.limit, own.windowMs)
  if (byWallet.allowed) return null
  await byClient.release()
  return { limit: own.limit, resetAt: byWallet.resetAt }
}

/** [A110 P-12] The shared admin bucket, BEFORE the secret check of an admin or monitor route. */
export function limitAdminClient(req: Request, headers?: Record<string, string>): Promise<NextResponse | null> {
  return limitClient(req, 'admin', headers)
}

/**
 * [owner, 2026-12-09] monitor/tick and telegram/webhook: called only AFTER the request failed the secret. It is charged to
 * the same `admin:` bucket; the 429 when that bucket is spent, else null (answer the route's own refusal, as before).
 */
export function refuseFailedSecret(req: Request): Promise<NextResponse | null> {
  return limitClient(req, 'admin')
}

/** The answer a client gets once its failed key lookups are spent. Same envelope as the per-key 429 (api-auth.ts). */
const V1_FAILED_KEY_ERROR = 'Too many failed API key attempts. Retry in a minute.'

/**
 * [goal 144 §1, owner 2026-12-09: "failed lookups only"] verifyApiKey behind a per-client gate on the `v1-failed-key:` bucket.
 *
 * [goal 144b §2 / A120 S-2] The attempt is reserved before the lookup: over the client's allowance, 429 without touching the
 * database, also for requests sent together. A request whose key failed (401: missing, unknown, revoked, expired) keeps the
 * slot. A valid key, a per-key 429 and a failure of ours (a 503, a throw) give it back: none of them is ever charged.
 *
 * [goal 144b §1 / A120 S-1] The owner's rule: a key that authenticated in the last 24 hours never sees a 429 from the
 * failed-key gate. Such a key (known-valid-keys.ts) skips the gate, because the client's address may be one it shares with
 * strangers; its lookup still runs, so a revoked key is refused at once. A key not seen in that time, from a client whose
 * allowance is spent, gets the 429 until the window passes (accepted by the Architect): the gate exists to bound the
 * lookups of unknown keys, and only a lookup can tell a valid key never seen from an invented one.
 *
 * [goal 144c §5] The gate runs inside verifyApiKey, which reads the header and hashes the key once and hands the gate the digest.
 */
export async function verifyApiKeyLimited(req: Parameters<typeof verifyApiKey>[0]): Promise<ApiAuthResult> {
  const cfg = ROUTE_LIMITS['v1-failed-key']
  const bucket = `v1-failed-key:${clientIpKey(req)}`
  /** What this attempt holds: its slot, or the digest of a key known valid, which takes none. */
  const held: { slot: RateLimitReservation | null; knownKey: string | null } = { slot: null, knownKey: null }
  /** Take the slot; the 429 when the client has none left. */
  const reserve = async (): Promise<ApiAuthFailure | null> => {
    held.slot = await reserveRateLimitWithin(bucket, cfg.limit, cfg.windowMs)
    if (held.slot.allowed) return null
    const res = tooManyRequests(cfg, held.slot.resetAt)
    const rateLimitHeaders: Record<string, string> = {}
    for (const name of ['Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset']) rateLimitHeaders[name] = res.headers.get(name) ?? ''
    return { ok: false, status: 429, error: V1_FAILED_KEY_ERROR, rateLimitHeaders }
  }

  let auth: ApiAuthResult
  try {
    auth = await verifyApiKey(req, {
      beforeLookup: async (keyHash) => {
        if (!(await isKnownValidKey(keyHash))) return reserve()
        held.knownKey = keyHash
        return null
      },
      // Also for a key over its own tier limit, which is a valid key. Never on a 503 or a throw: they say nothing about the key.
      onAccepted: async (keyHash) => {
        await Promise.all([held.slot?.release(), rememberValidKey(keyHash)])
      },
    })
  } catch (err) {
    await held.slot?.release()
    throw err
  }
  if (auth.ok || auth.status === 429) return auth
  if (auth.status === 503) {
    await held.slot?.release()
    return auth
  }
  // Refused (401): the slot stays. A known key held none, so it is charged now, and it is not known any more.
  if (held.knownKey !== null) {
    await Promise.all([checkRateLimitWithin(bucket, cfg.limit, cfg.windowMs), forgetValidKey(held.knownKey)])
    return auth
  }
  // No key presented: verifyApiKey answered without asking the gate. It is a failed attempt like any other.
  return held.slot ? auth : ((await reserve()) ?? auth)
}
