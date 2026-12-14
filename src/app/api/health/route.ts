import { NextRequest, NextResponse } from 'next/server'
import { getSupabase, isSupabaseEnabled } from '@/lib/supabase'
import { configuredSecret, verifyBearerToken } from '@/lib/auth'
import { publicSwaps } from '@/lib/swap-log/public-filter'
import { errorDetailForLog } from '@/lib/sanitize-error'
import { limitClient } from '@/lib/route-limits'

/** [goal 143 §2] What a failed table read shows in the authed diagnostics: the database's text goes to the log. */
const TABLE_READ_FAILED = 'read failed: detail in the server log'

/**
 * GET /api/health   (diagnostics with `Authorization: Bearer <HEALTH_TOKEN>`)
 *
 * Diagnostics endpoint — checks if analytics pipeline is working.
 * Tests: env vars → Supabase connection → tables exist → row count.
 *
 * [H-02] Protected by HEALTH_TOKEN env var to prevent data leakage.
 * Without a valid token, only returns basic status (no sample data).
 */
export async function GET(request: NextRequest) {
  // [goal 144 §1] Per-client limit, the sweep's rule for every public route (src/app/api/route-limits.sweep.test.ts).
  const limited = await limitClient(request, 'health')
  if (limited) return limited
  // ── Auth check ──
  // [goal 143 §5 / A85 SEC-16, A110 P-7] Bearer header only, through the shared constant-time check: the `?token=`
  // form is gone (a token in a URL lands in access logs and browser history), and so is safeCompare's length
  // short-circuit. [goal 143 §4] An unset or weak HEALTH_TOKEN: the public answer only, logged once by NAME.
  const isAuthed = verifyBearerToken(request.headers.get('authorization'), configuredSecret('HEALTH_TOKEN'))

  // Public check: return minimal health status without data
  if (!isAuthed) {
    const supabaseOk = isSupabaseEnabled()
    return NextResponse.json({
      status: supabaseOk ? 'OK' : 'DEGRADED',
      timestamp: new Date().toISOString(),
      hint: 'Send Authorization: Bearer <HEALTH_TOKEN> for detailed diagnostics.',
    }, { status: supabaseOk ? 200 : 503 })
  }

  // ── Authenticated: full diagnostics ────────────────────────
  const checks: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    supabaseUrlSet: !!process.env.SUPABASE_URL,
    supabaseKeySet: !!process.env.SUPABASE_SERVICE_ROLE_KEY,
    supabaseEnabled: isSupabaseEnabled(),
  }

  if (!isSupabaseEnabled()) {
    checks.status = 'FAIL'
    checks.error = 'Supabase env vars missing. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.'
    return NextResponse.json(checks, { status: 503 })
  }

  const supabase = getSupabase()
  if (!supabase) {
    checks.status = 'FAIL'
    checks.error = 'Supabase client could not be created'
    return NextResponse.json(checks, { status: 503 })
  }

  // Test 1: Can we query the swaps table?
  const { data: swapTest, error: swapErr } = await supabase
    .from('swaps')
    .select('id')
    .limit(1)

  checks.swapsTableExists = !swapErr
  if (swapErr) {
    // [goal 143 §2, owner 2026-12-08 "HTTP fixed"] A fixed text, also behind HEALTH_TOKEN; the detail is in the log.
    console.error('[health] swaps read failed:', errorDetailForLog(swapErr))
    checks.swapsTableError = TABLE_READ_FAILED
  } else {
    checks.swapsRowCount = '≥' + (swapTest?.length ?? 0)
  }

  // Test 2: Can we query the quotes table?
  const { data: _quoteTest, error: quoteErr } = await supabase
    .from('quotes')
    .select('id')
    .limit(1)

  checks.quotesTableExists = !quoteErr
  if (quoteErr) {
    console.error('[health] quotes read failed:', errorDetailForLog(quoteErr))
    checks.quotesTableError = TABLE_READ_FAILED
  }

  // [BUGFIX] Write test removed — inserting/deleting test rows into production tables
  // can contaminate data if the cleanup fails or is interrupted mid-operation.
  // Read-access verification (Tests 1–2) plus row count (Test 4) is sufficient
  // to confirm the analytics pipeline is functional.

  // Test 4: Count total swaps
  // [ADR-029] With SWAPS_PUBLIC_VERIFIED_ONLY on, the count and the sample below are of verified swaps only. Test 1
  // above stays as it is: it asks whether the table can be read, and returns no row.
  const { count, error: countErr } = await publicSwaps(
    supabase
      .from('swaps')
      .select('*', { count: 'exact', head: true }),
  )

  if (!countErr) {
    checks.totalSwaps = count
  }

  // Test 5: Sample raw data (for debugging format issues)
  const { data: sampleRows } = await publicSwaps(
    supabase
      .from('swaps')
      .select('id, wallet, source, token_in_symbol, token_out_symbol, amount_in, amount_out, amount_in_usd, amount_out_usd, status, fee_collected, fee_amount, chain_id, created_at'),
  )
    .order('created_at', { ascending: false })
    .limit(3)

  if (sampleRows) {
    checks.sampleSwaps = sampleRows
  }

  // Overall status
  const allOk = checks.swapsTableExists && checks.quotesTableExists
  checks.status = allOk ? 'OK' : 'FAIL'

  return NextResponse.json(checks, { status: allOk ? 200 : 503 })
}
