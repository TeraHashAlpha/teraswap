/**
 * POST /api/monitor/tick — Run one monitoring tick.
 *
 * Called every 60s by Cloudflare Worker (teraswap-monitor-tick-cron).
 * Protected by MONITOR_CRON_SECRET bearer token (constant-time comparison).
 *
 * [API-C-01] GET handler removed — all invocations require auth.
 * Manual debugging: curl -X POST -H "Authorization: Bearer $TOKEN" /api/monitor/tick
 *
 * Returns health check results and any state transitions.
 */

import { NextRequest, NextResponse } from 'next/server'
import { bodySizeGuard } from '@/lib/body-limit'
import { runMonitoringTick } from '@/lib/monitoring-loop'
import { configuredSecret, verifyBearerToken } from '@/lib/auth'
import { refuseFailedSecret } from '@/lib/route-limits'
import { runWithAlertsSettled } from '@/lib/alert-inflight'
import { errorDetailForLog } from '@/lib/sanitize-error'

export const dynamic = 'force-dynamic'
export const maxDuration = 30 // Allow up to 30s for all health checks

/**
 * The response goes out by this point (ms after the request arrived), leaving 3 s of the 30 s `maxDuration` for
 * serialising and sending it. The tick waits for the alerts it caused only until then (and never longer than
 * ALERT_SETTLE_MAX_MS): see `runWithAlertsSettled`.
 */
const TICK_RESPONSE_DEADLINE_MS = 27_000

export async function POST(req: NextRequest) {
  const requestedAt = Date.now()
  // [AUDIT-W6 / W6-L-01] Oversized body -> 413 before any other work.
  const tooLarge = bodySizeGuard(req)
  if (tooLarge) return tooLarge
  // [API-C-01] Auth is mandatory. [goal 143 §3 / A110 P-4] An unset MONITOR_CRON_SECRET answers exactly as a wrong
  // token (it was a 503 "not configured", logged on every request); configuredSecret logs it once per process.
  if (!verifyBearerToken(req.headers.get('authorization'), configuredSecret('MONITOR_CRON_SECRET'))) {
    // [goal 144 §3, owner 2026-12-09 "secret first, failures limited"] The caller shares its address with strangers (a
    // Cloudflare Worker subrequest; Telegram's servers): a correct secret is never limited. A failed one is charged to the
    // per-client admin bucket (30/min) and answered 429 once that is spent.
    const refused = await refuseFailedSecret(req)
    if (refused) return refused
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  try {
    // Nobody waits on this cron call, so the alerts the tick caused (state-machine transitions are fire-and-forget) are
    // awaited, bounded, before the response: a frozen function must not cut a Telegram message in flight.
    const result = await runWithAlertsSettled(() => runMonitoringTick(), { deadlineAt: requestedAt + TICK_RESPONSE_DEADLINE_MS })

    // [API-M-03] Skipped tick (concurrent lock) — 200 OK, not an error
    if (result.skipped) {
      return NextResponse.json(
        { ok: true, skipped: true, reason: result.reason },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }

    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (err) {
    // [goal 143 §2, owner 2026-12-08 "HTTP fixed"] A fixed text, also behind MONITOR_CRON_SECRET; the detail is in the
    // server log, redacted (it used to log the whole error object).
    console.error('[MONITOR-TICK] Error:', errorDetailForLog(err))
    return NextResponse.json({ error: 'tick failed' }, { status: 500 })
  }
}
