/**
 * [goal 188] Split DCA baskets (ADR-027, docs/Prompts/SPEC-BASKET-DCA.md §7).
 *   POST: a basket and its three signed leg orders, all or none (src/lib/basket/create.ts).
 *
 * Behind the server flag BASKET_DCA_ENABLED: exactly 'true' turns it on; unset (the default) or any other value answers
 * 503 before anything else is read or counted. It is a server variable, never NEXT_PUBLIC_. Phase 1 is Base only: the
 * chain is pinned here, beside the flag, whatever the keeper's capability row says.
 *
 * The gates, in the order they run: the flag; the body cap (a header-only check); the per-client rate limit, before any
 * read; the body; the pinned chain; then the capability, the freeze flag and the v3 executor (create.ts).
 */
import { NextRequest, NextResponse } from 'next/server'
import { bodySizeGuard, clientIp, readJsonObject } from '@/lib/body-limit'
import { BASKET_WORDS, createBasket, type CreateBasketDeps } from '@/lib/basket/create'
import { checkRateLimitWithin } from '@/lib/kv-rate-limiter'
import { getSupabase } from '@/lib/supabase'

// The checks of three orders (on-chain reads, signature recovery, prices) and the one database call.
export const maxDuration = 30

/** A.2: the one chain baskets are created and read on, pinned beside the flag (BASKET_DCA_ENABLED). */
const BASKET_CHAIN_ID = 8453
const WRONG_CHAIN = 'Split DCA is available on Base only (chainId=8453)'
/** A.4: POST, per client. */
const CREATE_RATE_LIMIT = { limit: 5, windowMs: 60_000 }
/** A.4: three signed orders and the basket's parameters. */
const CREATE_MAX_BODY_BYTES = 30_000

const rateLimited = (resetAt: number) =>
  NextResponse.json(
    { error: 'Rate limit exceeded. Try again in 60 seconds.' },
    { status: 429, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetAt) } },
  )

export async function POST(req: NextRequest) {
  // A.1 the flag: off, nothing else happens.
  if (process.env.BASKET_DCA_ENABLED !== 'true') return NextResponse.json({ error: BASKET_WORDS.notAvailable }, { status: 503 })
  const tooLarge = bodySizeGuard(req, CREATE_MAX_BODY_BYTES)
  if (tooLarge) return tooLarge
  // A.4 before any read.
  const rate = await checkRateLimitWithin(`baskets-create:${clientIp(req)}`, CREATE_RATE_LIMIT.limit, CREATE_RATE_LIMIT.windowMs)
  if (!rate.allowed) return rateLimited(rate.resetAt)
  const read = await readJsonObject(req)
  if (!read.ok) return read.response
  // A.2 the chain (in a POST it is in the body).
  if (read.body.chainId !== BASKET_CHAIN_ID) return NextResponse.json({ error: WRONG_CHAIN }, { status: 400 })
  const result = await createBasket(read.body, BASKET_CHAIN_ID, { db: getSupabase() as unknown as CreateBasketDeps['db'] })
  return NextResponse.json(result.body, { status: result.status })
}
