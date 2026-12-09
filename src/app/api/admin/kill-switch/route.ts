/**
 * POST /api/admin/kill-switch — Emergency source kill-switch.
 *
 * Force-disables a source with reason 'kill-switch-triggered' (P0).
 * The P0 designation means:
 *   - Alerts bypass grace period and fire to ALL channels immediately
 *   - Short dedup TTL (5 min) so repeated kills re-alert quickly
 *   - Auto-recovery is blocked — source stays disabled until manually re-activated
 *
 * Authentication: Bearer token (KILL_SWITCH_SECRET env var).
 * Uses constant-time comparison to prevent timing attacks.
 *
 * DESIGN DECISION — No re-activation endpoint:
 * Re-activating a P0-disabled source requires calling forceActivate() via code
 * deployment or a future admin panel. This friction is intentional — re-activation
 * after a kill-switch should require investigation, not a single curl.
 * See also: source-state-machine.ts forceActivate() comments.
 *
 * Rate limited: 10 requests/minute per IP (in-memory — emergency endpoint, not hot path).
 *
 * @internal — server-only route.
 */

import { NextRequest, NextResponse } from 'next/server'
import { bodySizeGuard, readJsonObject } from '@/lib/body-limit'
import { kv } from '@/lib/kv'
import { forceDisable, getStatus } from '@/lib/source-state-machine'
import { configuredSecret, verifyBearerToken } from '@/lib/auth'
import { clientIpKey } from '@/lib/client-ip-key'

export const dynamic = 'force-dynamic'

// ── Rate limiting (in-memory) ───────────────────────────

const RATE_LIMIT_WINDOW_MS = 60_000 // 1 minute
const RATE_LIMIT_MAX = 10

// [SEC-03] Hard cap prevents unbounded growth under sustained probing.
// Even though this endpoint is auth-gated, a compromised admin credential
// (or buggy client) could otherwise grow the map without bound until
// process restart. 1000 entries is far above any legitimate use.
const MAX_MAP_SIZE = 1000

const rateLimitMap = new Map<string, { count: number; windowStart: number }>()

function evictOldestEntry(): void {
  let oldestKey = ''
  let oldestTime = Infinity
  for (const [key, val] of rateLimitMap) {
    if (val.windowStart < oldestTime) {
      oldestTime = val.windowStart
      oldestKey = key
    }
  }
  if (oldestKey) rateLimitMap.delete(oldestKey)
}

function isRateLimited(ip: string): boolean {
  const now = Date.now()
  const entry = rateLimitMap.get(ip)

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    // [SEC-03] Evict the oldest entry before inserting a new one when at cap.
    if (!entry && rateLimitMap.size >= MAX_MAP_SIZE) {
      evictOldestEntry()
    }
    rateLimitMap.set(ip, { count: 1, windowStart: now })
    return false
  }

  entry.count++
  return entry.count > RATE_LIMIT_MAX
}

// Periodic cleanup to prevent memory leak (emergency endpoint — map stays tiny)
setInterval(() => {
  const now = Date.now()
  for (const [ip, entry] of rateLimitMap) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS * 2) {
      rateLimitMap.delete(ip)
    }
  }
}, RATE_LIMIT_WINDOW_MS * 5).unref?.()

// ── KV audit trail ──────────────────────────────────────

const AUDIT_KEY_PREFIX = 'teraswap:audit:kill-switch:'
const AUDIT_INDEX_KEY = 'teraswap:audit:kill-switch:index'
let auditSeq = 0 // monotonic counter to prevent same-ms key collisions

interface AuditEntry {
  sourceId: string
  reason: string
  triggeredBy: 'api'
  timestamp: string
  previousState: string
}

async function writeAuditEntry(entry: AuditEntry): Promise<void> {
  const auditKey = `${AUDIT_KEY_PREFIX}${entry.timestamp}:${++auditSeq}`
  try {
    const pipeline = kv.pipeline()
    pipeline.set(auditKey, entry)
    pipeline.sadd(AUDIT_INDEX_KEY, auditKey)
    await pipeline.exec()
  } catch (err) {
    // Audit write failure must not block the kill-switch operation.
    // Log prominently — the kill itself already succeeded at this point.
    console.error(
      '[KILL-SWITCH] Audit trail write failed:',
      err instanceof Error ? err.message : err,
    )
  }
}

// ── Route handler ───────────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse> {
  // [AUDIT-W6 / W6-L-01] Oversized body -> 413 before any other work.
  const tooLarge = bodySizeGuard(req)
  if (tooLarge) return tooLarge
  // ① Rate limit
  // [fix/user-ip-privacy] Was the raw LEFT-MOST x-forwarded-for token: client-writable (anyone could dodge the
  // limit or burn someone else's bucket — trusted-ip.ts) and stored / logged as a raw IP. Now the keyed hash of the
  // TRUSTED client IP.
  const ip = clientIpKey(req)
  if (isRateLimited(ip)) {
    return NextResponse.json(
      { error: 'rate limited' },
      { status: 429 },
    )
  }

  // ② + ③ Authenticate — constant-time comparison via the shared helper. [goal 143 §3 / A110 P-4] An unset
  // KILL_SWITCH_SECRET answers exactly as a wrong token (it was a 503 "kill-switch not configured", which told any
  // caller the route was unarmed); configuredSecret logs it once per process.
  if (!verifyBearerToken(req.headers.get('authorization'), configuredSecret('KILL_SWITCH_SECRET'))) {
    return NextResponse.json(
      { error: 'unauthorized' },
      { status: 401 },
    )
  }

  // ④ Parse & validate body
  // [SEC-8] Past the cap bodySizeGuard put on the request: 413. [goal 143 §1] `null` or any non-object: 400 (a
  // destructuring TypeError, Next's 500, before).
  const read = await readJsonObject(req, { invalidMessage: 'invalid JSON body' })
  if (!read.ok) return read.response
  const body: { sourceId?: string; reason?: string } = read.body

  const { sourceId, reason } = body
  if (!sourceId || typeof sourceId !== 'string') {
    return NextResponse.json(
      { error: 'sourceId is required' },
      { status: 400 },
    )
  }

  // ⑤ Verify source exists in KV index
  try {
    const knownSources = await kv.smembers('teraswap:source-state:index') as string[]
    if (!knownSources || !knownSources.includes(sourceId)) {
      return NextResponse.json(
        { error: 'source not found' },
        { status: 404 },
      )
    }
  } catch (err) {
    console.error('[KILL-SWITCH] KV read failed during source lookup:', err instanceof Error ? err.message : err)
    return NextResponse.json(
      { error: 'KV unavailable' },
      { status: 503 },
    )
  }

  // ⑥ Build full reason
  const fullReason = reason
    ? `kill-switch-triggered: ${reason}`
    : 'kill-switch-triggered'

  // ⑦ Get previous state for audit trail
  const previousStatus = await getStatus(sourceId)
  const previousState = previousStatus.state
  const timestamp = new Date().toISOString()

  // ⑧ Force-disable (idempotent — forceDisable always writes, transition() is a no-op if already disabled)
  await forceDisable(sourceId, fullReason)

  // ⑨ Write audit entry (even for idempotent calls)
  await writeAuditEntry({
    sourceId,
    reason: fullReason,
    triggeredBy: 'api',
    timestamp,
    previousState,
  })

  // ⑩ Return success
  return NextResponse.json({
    success: true,
    sourceId,
    state: 'disabled',
    reason: fullReason,
    timestamp,
  })
}

// ── Export for testing ──────────────────────────────────

export const _internal = {
  rateLimitMap,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
} as const
