/**
 * GET /api/monitor/heartbeat/admin — Detailed health data (auth required).
 *
 * [API-H-01] Full monitoring state including per-source status, quorum
 * outliers, and grace period info. Protected by MONITOR_CRON_SECRET bearer.
 */

import { NextRequest, NextResponse } from 'next/server'
import { kv } from '@/lib/kv'
import { getAllStatuses } from '@/lib/source-state-machine'
import { isInGracePeriodAsync } from '@/lib/grace-period'
import { configuredSecret, verifyBearerToken } from '@/lib/auth'
import { limitAdminClient } from '@/lib/route-limits'

export const dynamic = 'force-dynamic'

const HEARTBEAT_STALE_SECONDS = 180

export async function GET(req: NextRequest) {
  // [goal 144 §3 / A110 P-12] Per-client admin bucket (30/min) BEFORE the secret check: guessing the secret is limited.
  const limited = await limitAdminClient(req)
  if (limited) return limited
  // [goal 143 §3 / A110 P-4] An unset MONITOR_CRON_SECRET answers exactly as a wrong token (it was a 503 "not
  // configured", logged on every request); configuredSecret logs it once per process.
  if (!verifyBearerToken(req.headers.get('authorization'), configuredSecret('MONITOR_CRON_SECRET'))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  try {
    const [lastTickIso, tickCount, lastQuorum, lastTickWarmup] = await Promise.all([
      kv.get<string>('teraswap:monitor:lastTick'),
      kv.get<number>('teraswap:monitor:tickCount'),
      kv.get<{
        timestamp: string
        outliers: Array<{ sourceId: string; deviationPercent: number; classification: string; pairLabel: string }>
        correlatedOutlierCount: number
        skipped: boolean
        skipReason?: string
      }>('teraswap:monitor:lastQuorumResult'),
      kv.get<boolean>('teraswap:monitor:lastTickWarmup'),
    ])

    const statuses = await getAllStatuses()
    const sources = {
      active: statuses.filter(s => s.state === 'active').length,
      degraded: statuses.filter(s => s.state === 'degraded').length,
      disabled: statuses.filter(s => s.state === 'disabled').length,
    }

    const lastTickMs = lastTickIso ? new Date(lastTickIso).getTime() : 0
    const ageSeconds = lastTickMs > 0 ? Math.round((Date.now() - lastTickMs) / 1000) : null

    const grace = await isInGracePeriodAsync()
    const tickFresh = ageSeconds !== null && ageSeconds < HEARTBEAT_STALE_SECONDS
    const healthy = grace || tickFresh

    const quorumOutliers = lastQuorum?.outliers?.filter(
      o => o.classification === 'flagged' || o.classification === 'correlated',
    ) ?? []
    const quorumHealthy = lastQuorum ? lastQuorum.correlatedOutlierCount === 0 : true

    const body: Record<string, unknown> = {
      lastTick: lastTickIso || null,
      tickCount: tickCount ?? 0,
      ageSeconds,
      healthy,
      tickFresh,
      sources,
      lastQuorumCheck: lastQuorum?.timestamp ?? null,
      quorumOutliers: quorumOutliers.length,
      quorumHealthy,
    }

    if (grace) {
      body.grace = true
    }

    if (lastTickWarmup) {
      body.lastTickWarmup = true
    }

    return NextResponse.json(body, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (err) {
    console.error('[HEARTBEAT-ADMIN] KV read failed:', err instanceof Error ? err.message : err)
    return NextResponse.json(
      { error: 'KV unavailable', healthy: false },
      { status: 500 },
    )
  }
}
