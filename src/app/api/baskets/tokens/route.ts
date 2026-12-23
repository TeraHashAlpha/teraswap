/**
 * GET /api/baskets/tokens?chainId=8453 — what a Split DCA may use today and whether one can be created. Public and
 * read-only: no wallet in or out, nothing written. Phase 1 is Base.
 *
 * `legs` are the config's enabled rows the chain confirms (src/lib/basket/legs.ts); `capability` is the keeper's live
 * statement (src/lib/basket/capability.ts); `enabled` is the server flag BASKET_DCA_ENABLED, which gates creation only:
 * an interface hides CREATION by it, never the list of baskets or the cancel; `params` are the shared numbers, so both
 * interfaces read them from here. 503 when the registry cannot be read. Cached 60 s.
 */
import { NextRequest, NextResponse } from 'next/server'
import { checkRateLimitWithin, QUOTE_RATE_LIMIT } from '@/lib/kv-rate-limiter'
import { clientIp } from '@/lib/body-limit'
import { readBasketCapability } from '@/lib/basket/capability'
import { readBasketTokens } from '@/lib/basket/legs'
import { BAND_DEFAULT_BPS, BAND_WARNING_BPS, CADENCES_S, MIN_CYCLES, SPLITS } from '@/lib/basket/params'

const CACHE = { 'Cache-Control': 'public, max-age=60' }
const PHASE_1_CHAIN = '8453'

export async function GET(req: NextRequest) {
  // the floor-cap route's limit and window on a bucket of its own, with the bounded wait (src/app/api/CLAUDE.md)
  const rate = await checkRateLimitWithin(`baskets-tokens:${clientIp(req)}`, QUOTE_RATE_LIMIT.limit, QUOTE_RATE_LIMIT.windowMs)
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Try again in 60 seconds.' },
      { status: 429, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(rate.resetAt) } },
    )
  }
  if (req.nextUrl.searchParams.get('chainId') !== PHASE_1_CHAIN) {
    return NextResponse.json({ error: 'Split DCA is available on Base only (chainId=8453)' }, { status: 400 })
  }
  const chainId = Number(PHASE_1_CHAIN)
  const [tokens, capability] = await Promise.all([readBasketTokens(chainId), readBasketCapability(chainId)])
  if (!tokens) {
    return NextResponse.json(
      { error: 'The token list cannot be read right now. Try again in a minute.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  return NextResponse.json(
    {
      tokenIn: tokens.tokenIn,
      legs: tokens.legs,
      capability,
      enabled: process.env.BASKET_DCA_ENABLED === 'true',
      params: {
        splits: SPLITS,
        cadencesS: CADENCES_S,
        minCycles: MIN_CYCLES,
        bandDefaultBps: BAND_DEFAULT_BPS,
        bandWarningBps: BAND_WARNING_BPS,
      },
    },
    { headers: CACHE },
  )
}
