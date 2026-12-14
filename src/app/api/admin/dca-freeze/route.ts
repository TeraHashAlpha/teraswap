/**
 * /api/admin/dca-freeze — Admin DCA circuit-breaker freeze toggle.
 *
 * The ONLY writer of the Supabase `circuit_breaker` row (id='dca'). When
 * frozen, the create-order API rejects new DCA orders and the keeper
 * (executor.js) skips execution of existing DCA orders this cycle; non-DCA
 * orders (limit/stop_loss) are unaffected. The on-chain pause() remains the
 * nuclear fail-safe — this flag is the application-layer brake.
 *
 * NO AUTO-FREEZE: nothing else sets this flag. The observability bot only
 * alerts ("consider freezing"); a human operator flips the switch here.
 *
 * Authentication: Bearer token (DCA_FREEZE_SECRET env var), verified with the
 * shared constant-time helper. The 0x9A38 admin wallet gates the client UI;
 * the server enforces this Bearer secret, mirroring api/admin/kill-switch.
 *
 *   POST { frozen: boolean, reason?: string }  → set state, return new state
 *   GET                                        → return current state
 *
 * Both verbs are auth-gated: a bad token and an unset secret both answer 401 (goal 143 §3).
 *
 * @internal — server-only route.
 */

import { NextRequest, NextResponse } from 'next/server'
import { bodySizeGuard, readJsonObject } from '@/lib/body-limit'
import { configuredSecret, verifyBearerToken } from '@/lib/auth'
import { limitAdminClient } from '@/lib/route-limits'
import { getDcaFreezeState, setDcaFreezeState } from '@/lib/dca-freeze'

export const dynamic = 'force-dynamic'

const UPDATED_BY = 'admin'

/**
 * Resolve and validate the configured secret + Bearer token.
 * Returns a NextResponse to short-circuit on failure, or null when authorised.
 */
function authorize(req: NextRequest): NextResponse | null {
  // [goal 143 §3 / A110 P-4] An unset DCA_FREEZE_SECRET answers exactly as a wrong token (it was a 503 "dca-freeze not
  // configured"); configuredSecret logs it once per process.
  if (!verifyBearerToken(req.headers.get('authorization'), configuredSecret('DCA_FREEZE_SECRET'))) {
    return NextResponse.json(
      { error: 'unauthorized' },
      { status: 401 },
    )
  }

  return null
}

// ── POST: set freeze state ──────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse> {
  // [goal 144 §3 / A110 P-12] Per-client admin bucket (30/min) BEFORE the secret check: guessing the secret is limited.
  const limited = await limitAdminClient(req)
  if (limited) return limited
  // [AUDIT-W6 / W6-L-01] Oversized body -> 413 before any other work.
  const tooLarge = bodySizeGuard(req)
  if (tooLarge) return tooLarge
  // ① Auth (401 for a bad token or an unset secret)
  const denied = authorize(req)
  if (denied) return denied

  // ② Parse & validate body
  // [SEC-8] Past the cap bodySizeGuard put on the request: 413. [goal 143 §1] `null` or any non-object: 400 (a
  // TypeError on `null.frozen`, Next's 500, before).
  const read = await readJsonObject(req, { invalidMessage: 'invalid JSON body' })
  if (!read.ok) return read.response
  const body: { frozen?: unknown; reason?: unknown } = read.body

  if (typeof body.frozen !== 'boolean') {
    return NextResponse.json(
      { error: 'frozen (boolean) is required' },
      { status: 400 },
    )
  }

  const reason = typeof body.reason === 'string' ? body.reason : ''

  // ③ Persist — admin is the sole writer (no auto-freeze)
  try {
    const state = await setDcaFreezeState(body.frozen, reason, UPDATED_BY)
    return NextResponse.json(state)
  } catch (err) {
    console.error(
      '[DCA-FREEZE] write failed:',
      err instanceof Error ? err.message : err,
    )
    return NextResponse.json(
      { error: 'failed to set freeze state' },
      { status: 503 },
    )
  }
}

// ── GET: read current freeze state ──────────────────────

export async function GET(req: NextRequest): Promise<NextResponse> {
  // [goal 144 §3 / A110 P-12] Per-client admin bucket (30/min) BEFORE the secret check: guessing the secret is limited.
  const limited = await limitAdminClient(req)
  if (limited) return limited
  const denied = authorize(req)
  if (denied) return denied

  // getDcaFreezeState is fail-open and never throws.
  const state = await getDcaFreezeState()
  return NextResponse.json(state)
}
