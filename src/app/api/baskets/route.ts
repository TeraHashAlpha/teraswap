/**
 * [goal 188] Split DCA baskets (ADR-027, docs/Prompts/SPEC-BASKET-DCA.md §7).
 *   POST: a basket and its three signed leg orders, all or none (src/lib/basket/create.ts).
 *   GET ?wallet=&chainId=: the wallet's 20 newest baskets with their legs, progress and journal (src/lib/basket/read.ts),
 *       only with the wallet's read signature, whatever the status (stricter than GET /api/orders).
 *
 * Behind the server flag BASKET_DCA_ENABLED: exactly 'true' turns it on; unset (the default) or any other value answers
 * 503 before anything else is read or counted. It is a server variable, never NEXT_PUBLIC_. Phase 1 is Base only: the
 * chain is pinned here, beside the flag, whatever the keeper's capability row says.
 *
 * The gates of POST, in the order they run: the flag; the body cap (a header-only check); the per-client rate limit,
 * before any read; the body; the pinned chain; then the capability, the freeze flag and the v3 executor (create.ts).
 * The gates of GET: the flag; the pinned chain (a query parameter); the per-client rate limit; the wallet; its read
 * signature; then the reads. Every GET answer is `private, no-store`, as the orders reads are.
 */
import { NextRequest, NextResponse } from 'next/server'
import { bodySizeGuard, clientIp, readJsonObject } from '@/lib/body-limit'
import { BASKET_WORDS, createBasket, type CreateBasketDeps } from '@/lib/basket/create'
import { readBaskets, type BasketsReadDb } from '@/lib/basket/read'
import { checkRateLimitWithin } from '@/lib/kv-rate-limiter'
import { ORDER_ADDRESS_RE, unixSeconds } from '@/lib/order-engine/order-create-checks'
import { ORDERS_READ_HEADER_ISSUED, ORDERS_READ_HEADER_SIGNATURE, verifyOrdersReadAccess } from '@/lib/order-engine/read-auth'
import { withOrdersReadCacheControl } from '@/app/api/orders/read-cache'
import { errorDetailForLog } from '@/lib/sanitize-error'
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
/** A.4: GET, per client. */
const READ_RATE_LIMIT = { limit: 60, windowMs: 60_000 }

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

export async function GET(req: NextRequest) {
  const answer = (body: Record<string, unknown>, status: number) => withOrdersReadCacheControl(NextResponse.json(body, { status }))
  // A.1 the flag: off, nothing else happens.
  if (process.env.BASKET_DCA_ENABLED !== 'true') return answer({ error: BASKET_WORDS.notAvailable }, 503)
  const params = req.nextUrl.searchParams
  // A.2 the chain, exactly as written: '8453'.
  if (params.get('chainId') !== String(BASKET_CHAIN_ID)) return answer({ error: WRONG_CHAIN }, 400)
  // A.4
  const rate = await checkRateLimitWithin(`baskets-read:${clientIp(req)}`, READ_RATE_LIMIT.limit, READ_RATE_LIMIT.windowMs)
  if (!rate.allowed) return withOrdersReadCacheControl(rateLimited(rate.resetAt))
  const wallet = params.get('wallet')
  if (wallet === null || !ORDER_ADDRESS_RE.test(wallet)) return answer({ error: BASKET_WORDS.invalidAddress, field: 'wallet' }, 400)
  // G: the read signature, for every basket whatever its status.
  const auth = await verifyOrdersReadAccess({
    wallet,
    issuedAt: req.headers.get(ORDERS_READ_HEADER_ISSUED),
    signature: req.headers.get(ORDERS_READ_HEADER_SIGNATURE),
  })
  if (!auth.ok) return answer({ error: `${BASKET_WORDS.readAuth}: ${auth.error}`, code: 'READ_AUTH_REQUIRED' }, 401)
  const db = getSupabase()
  if (!db) return answer({ error: BASKET_WORDS.readUnavailable }, 503)
  try {
    const baskets = await readBaskets(db as unknown as BasketsReadDb, wallet.toLowerCase(), BASKET_CHAIN_ID, unixSeconds())
    return answer({ baskets }, 200)
  } catch (err) {
    // G: a read failure is 503, whatever failed; the detail only in the log.
    console.error('[baskets] GET failed:', errorDetailForLog(err))
    return answer({ error: BASKET_WORDS.readUnavailable }, 503)
  }
}
