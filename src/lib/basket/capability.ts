/**
 * [goal 180] Server only. May a Split DCA be created on a chain now? The readers' rule of the keeper's live statement
 * (migration 20261116120000, EXECUTOR-OPERATIONS.md § 11), against THIS server's clock: the keeper's row says
 * `basket_capable`, its stamp is fresh, and the keeper does not report itself paused. Anything else, a failed read
 * included, is not capable.
 */
import { getSupabase } from '@/lib/supabase'

/** A stamp older than this is a keeper that stopped, crashed or lost its basket reads. */
export const CAPABLE_FRESH_MS = 300_000
/** The stamp is the keeper's clock: this far ahead of ours is tolerated, further is not believed. */
export const CAPABLE_FUTURE_MS = 60_000

export type BasketCapabilityReason = 'no-row' | 'not-capable' | 'stale' | 'future' | 'paused' | 'read-failed'
export type BasketCapability = { capable: true; reason: null } | { capable: false; reason: BasketCapabilityReason }

const not = (reason: BasketCapabilityReason): BasketCapability => ({ capable: false, reason })

/** Never throws. */
export async function readBasketCapability(chainId: number): Promise<BasketCapability> {
  const supabase = getSupabase()
  if (!supabase) return not('read-failed')
  try {
    const { data, error } = await supabase
      .from('keeper_runtime_config')
      .select('basket_capable, basket_capable_at, paused')
      .eq('chain_id', chainId)
      .maybeSingle()
    if (error) {
      // the code only: a database error's text can carry the request
      console.warn(`[basket] capability read failed (chain ${Number(chainId)}): ${String((error as { code?: unknown }).code ?? 'no code')}`)
      return not('read-failed')
    }
    if (!data) return not('no-row')
    const row = data as { basket_capable?: unknown; basket_capable_at?: unknown; paused?: unknown }
    if (row.basket_capable !== true) return not('not-capable')
    const at = typeof row.basket_capable_at === 'string' ? Date.parse(row.basket_capable_at) : Number.NaN
    if (!Number.isFinite(at)) return not('stale')
    const age = Date.now() - at
    if (age > CAPABLE_FRESH_MS) return not('stale')
    if (-age > CAPABLE_FUTURE_MS) return not('future')
    if (row.paused !== null) return not('paused')
    return { capable: true, reason: null }
  } catch {
    console.warn(`[basket] capability read threw (chain ${Number(chainId)})`)
    return not('read-failed')
  }
}
