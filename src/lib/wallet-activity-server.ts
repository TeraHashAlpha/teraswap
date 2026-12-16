// [goal 176] Server-only, so the static import is safe (lib/alert-inflight.ts loads it lazily because a client bundle reaches it).
import { after } from 'next/server'
// [P114/M-03] Insert-only logger client (instead of service-role) —
// limits the blast radius of a leaked key from this fire-and-forget
// path. See supabase/migrations/20260514_logger_role.sql.
import { getSupabaseLogger } from './supabase'

// ══════════════════════════════════════════════════════════
//  SERVER-SIDE WALLET ACTIVITY TRACKER
//
//  IMPORTANT: This module runs ONLY on the server (API routes).
//  Never import from client components.
//
//  All inserts are fire-and-forget (non-blocking).
//  Follows the same pattern as security-tracker.ts, and since goal 176
//  also hands the insert to after(), with one retry on a network error.
// ══════════════════════════════════════════════════════════

interface WalletActionParams {
  category: 'swap' | 'approval' | 'quote' | 'order' | 'ui' | 'error'
  action: string
  source?: string
  tokenIn?: string
  tokenOut?: string
  amountUsd?: number
  success?: boolean
  errorCode?: string
  errorMsg?: string
  txHash?: string
  orderId?: string
  durationMs?: number
  metadata?: Record<string, unknown>
}

/** [goal 176] A network failure is tried once more, this long after it. */
const RETRY_DELAY_MS = 500

/**
 * Fire-and-forget insert into wallet_activity (server-side only).
 * Called from API routes that already have wallet context.
 *
 * [goal 176] The function may be frozen once the response is sent, which cut inserts still on their way. Inside a request the
 * insert is handed to Next's `after()`, so the platform keeps the function alive until it ends; the response does not wait.
 */
export function trackWalletAction(wallet: string, params: WalletActionParams): void {
  const sb = getSupabaseLogger()
  if (!sb || !wallet) return

  const row = {
    wallet: wallet.toLowerCase(),
    session_id: null, // server-side has no session
    category: params.category,
    action: params.action,
    source: params.source ?? null,
    token_in: params.tokenIn ?? null,
    token_out: params.tokenOut ?? null,
    amount_usd: params.amountUsd ?? null,
    success: params.success ?? null,
    error_code: params.errorCode ?? null,
    error_msg: params.errorMsg ?? null,
    tx_hash: params.txHash ?? null,
    order_id: params.orderId ?? null,
    duration_ms: params.durationMs ?? null,
    metadata: params.metadata ?? {},
  }

  const task = insertWithRetry(() => sb.from('wallet_activity').insert(row), params)
  try {
    after(task)
  } catch {
    // No request scope (a script, a test): the insert is already on its way, as before.
  }
}

/** The insert, and once more 500 ms after a network failure (PostgREST reports one as status 0). Never rejects. */
async function insertWithRetry(
  send: () => PromiseLike<{ error: unknown; status: number }>,
  { category, action }: WalletActionParams,
): Promise<void> {
  // Tracking should never break the main flow: one line, with nothing of the row in it.
  const failed = (error: unknown) => console.warn(`[wallet-activity] insert failed action=${action} category=${category} code=${causeCodeOf(error)}`)
  try {
    let { error, status } = await send()
    if (error && status === 0) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
      ;({ error, status } = await send())
    }
    if (error) failed(error)
  } catch (err) {
    failed(err)
  }
}

/** The failure's code and nothing else of it: an error's text can quote the row, and the row carries the wallet. */
function causeCodeOf(error: unknown): string {
  const e = error as { code?: unknown; details?: unknown; cause?: { code?: unknown } } | null
  // For a network failure PostgREST leaves `code` empty and writes the cause's code at the end of a line of `details`:
  // "Caused by: Error: <message> (CODE)".
  const fromDetails = typeof e?.details === 'string' ? /Caused by: [\s\S]*?\(([A-Z][A-Z0-9_]*)\)$/m.exec(e.details)?.[1] : undefined
  const code = fromDetails ?? e?.cause?.code ?? e?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'unknown'
}
