import { NextResponse } from 'next/server'
// [P114/M-03] Fire-and-forget batch insert → INSERT-only logger client.
import { getSupabaseLogger } from '@/lib/supabase'
import { getAllowedOrigin } from '@/lib/cors'
import { checkRateLimitWithin, LOG_RATE_LIMIT } from '@/lib/kv-rate-limiter'
import { bodySizeGuard, bodyTooLargeResponse, clientIp, isJsonObject, readJsonBody } from '@/lib/body-limit'

// CORS — the exact origins of cors.ts (EXT-L-01; goal 144 §5: no longer any *.vercel.app or localhost in production).
function corsHeaders(request: Request) {
  const origin = getAllowedOrigin(request) || 'https://teraswap.app'
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  }
}

export function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(request) })
}

// Allowed categories — anything else gets rejected
const VALID_CATEGORIES = new Set(['swap', 'approval', 'quote', 'order', 'ui', 'error'])

// Max string lengths to prevent abuse
const MAX_STR = 500
function cap(s: unknown, max = MAX_STR): string | null {
  if (typeof s !== 'string') return null
  return s.slice(0, max) || null
}

/**
 * POST /api/log-activity
 *
 * Lightweight endpoint for per-wallet activity tracking.
 * Accepts a JSON body with one or more events.
 * No auth required — wallet addresses are public on-chain.
 *
 * Body: { events: Array<WalletActivityEvent> }
 */
export async function POST(req: Request) {
  const headers = corsHeaders(req)

  // [AUDIT-W6 / W6-L-01] Oversized body → 413 (header-only, before any read).
  const tooLarge = bodySizeGuard(req, undefined, headers)
  if (tooLarge) return tooLarge

  // [AUDIT-W6 / W6-M-02] Per-IP budget shared by all log-* routes, BEFORE
  // any Supabase work (unbounded unauthenticated inserts were the finding).
  const rate = await checkRateLimitWithin(`log:${clientIp(req)}`, LOG_RATE_LIMIT.limit, LOG_RATE_LIMIT.windowMs)
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      { status: 429, headers: { ...headers, 'X-RateLimit-Reset': String(rate.resetAt) } },
    )
  }

  const supabase = getSupabaseLogger()
  if (!supabase) {
    return NextResponse.json({ ok: true }, { headers }) // silently succeed
  }

  // [SEC-8] Past the cap bodySizeGuard put on the request: 413, as for a declared over-cap body. [goal 143 §1] Not JSON
  // or not an object: the same silent 200 as before (it used to get there through a thrown error).
  const read = await readJsonBody(req)
  if (!read.ok && read.reason === 'too_large') return bodyTooLargeResponse(headers)
  if (!read.ok || !isJsonObject(read.body)) return NextResponse.json({ ok: true }, { headers })

  try {
    const body = read.body
    const events: unknown[] = Array.isArray(body.events) ? body.events : (body.wallet ? [body] : [])

    if (events.length === 0) {
      return NextResponse.json({ ok: true }, { headers })
    }

    // Cap at 50 events per batch to prevent abuse
    const batch = events.slice(0, 50)

    const rows = batch
      .filter((e): e is Record<string, unknown> => {
        if (!e || typeof e !== 'object') return false
        const ev = e as Record<string, unknown>
        return typeof ev.wallet === 'string' &&
          typeof ev.category === 'string' &&
          VALID_CATEGORIES.has(ev.category as string) &&
          typeof ev.action === 'string'
      })
      .map(e => ({
        wallet:      (e.wallet as string).toLowerCase().slice(0, 42),
        // No session id is stored (privacy: no per-visit identifier). Old cached
        // bundles may still send one; it is ignored here.
        session_id:  null,
        category:    cap(e.category, 20),
        action:      cap(e.action, 60),
        source:      cap(e.source, 30),
        token_in:    cap(e.token_in, 20),
        token_out:   cap(e.token_out, 20),
        amount_usd:  typeof e.amount_usd === 'number' ? Math.min(Math.max(0, e.amount_usd), 1_000_000_000) : null,
        success:     typeof e.success === 'boolean' ? e.success : null,
        error_code:  cap(e.error_code, 60),
        error_msg:   cap(e.error_msg, 500),
        tx_hash:     cap(e.tx_hash, 66),
        order_id:    cap(e.order_id, 200),
        duration_ms: typeof e.duration_ms === 'number' ? Math.min(Math.max(0, Math.round(e.duration_ms)), 86_400_000) : null,
        metadata:    (e.metadata && typeof e.metadata === 'object') ? e.metadata : {},
      }))

    if (rows.length > 0) {
      // Fire-and-forget insert — don't block the response
      Promise.resolve(supabase.from('wallet_activity').insert(rows)).catch(() => {})
    }

    return NextResponse.json({ ok: true, count: rows.length }, { headers })
  } catch {
    return NextResponse.json({ ok: true }, { headers })
  }
}
