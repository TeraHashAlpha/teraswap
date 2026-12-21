/**
 * [goal 193] POST /api/baskets/[id]/cancel { wallet, chainId, signature }: cancel a Split DCA basket (ADR-027,
 * docs/Prompts/SPEC-BASKET-DCA.md §7) with ONE signature of its owner. The basket and its live leg orders become
 * `cancelled` in one database transaction and the keeper stops; the answer holds what the wallet needs for the three
 * optional on-chain cancels (src/lib/basket/cancel.ts). The server sends and prepares no transaction.
 *
 * NOT behind the server flag BASKET_DCA_ENABLED (goal 193b): the flag gates creation only, so an owner can always leave,
 * flag on or off. Base only, pinned here.
 *
 * The gates, in the order they run: the body cap (a header-only check here, enforced while reading); this
 * route's own per-client rate limit, before any read; the body; the pinned chain (it is in the body, so it cannot be asked
 * earlier); then the signature and the write (cancel.ts). NOT a gate: the flag, the keeper's capability, `paused`, the DCA
 * freeze flag. A repeated cancel answers 200 again and writes nothing; only the FIRST answer can say `wasExecuting: true`.
 */
import { NextRequest, NextResponse } from 'next/server'
import { bodySizeGuard, clientIp, readJsonObject } from '@/lib/body-limit'
import { cancelBasket } from '@/lib/basket/cancel'
import type { OrdersRpcDb } from '@/lib/order-engine/order-ceilings'
import { checkRateLimitWithin } from '@/lib/kv-rate-limiter'
import { getSupabase } from '@/lib/supabase'

/** A.1: the one chain, as in POST and GET /api/baskets. */
const BASKET_CHAIN_ID = 8453
const WRONG_CHAIN = 'Split DCA is available on Base only (chainId=8453)'
/** A.1: per client, its own bucket. */
const CANCEL_RATE_LIMIT = { limit: 20, windowMs: 60_000 }
/** A.1: a wallet, a chain and one signature. */
const CANCEL_MAX_BODY_BYTES = 2_000

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const tooLarge = bodySizeGuard(req, CANCEL_MAX_BODY_BYTES)
  if (tooLarge) return tooLarge
  const rate = await checkRateLimitWithin(`baskets-cancel:${clientIp(req)}`, CANCEL_RATE_LIMIT.limit, CANCEL_RATE_LIMIT.windowMs)
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Try again in 60 seconds.' },
      { status: 429, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(rate.resetAt) } },
    )
  }
  const read = await readJsonObject(req)
  if (!read.ok) return read.response
  if (read.body.chainId !== BASKET_CHAIN_ID) return NextResponse.json({ error: WRONG_CHAIN }, { status: 400 })
  const { id } = await params
  const result = await cancelBasket(id, read.body, BASKET_CHAIN_ID, { db: getSupabase() as unknown as OrdersRpcDb | null })
  return NextResponse.json(result.body, { status: result.status })
}
