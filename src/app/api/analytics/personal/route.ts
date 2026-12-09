/**
 * [P98] GET /api/analytics/personal — per-wallet swap analytics.
 *
 * Returns a PersonalAnalytics aggregate for the wallet in `?wallet=0x…`.
 * Aggregation runs server-side via Supabase (filtered by wallet, scan
 * capped at 10k rows); a 5-minute Upstash KV cache absorbs repeated
 * dashboard refreshes from the same browser. Rate-limited at 10 req/min
 * per client (goal 144 §2: it was per wallet, which anyone could spend) to keep the endpoint cheap.
 *
 * Access model [13B-L-02]: the wallet parameter is treated as a public
 * key — anyone who knows a wallet address can query its swap analytics
 * (consistent with on-chain data visibility). The Supabase client uses
 * the service-role key and bypasses RLS; the `swaps` table has RLS
 * enabled but no policies defined. Rate limiting is the primary
 * abuse-prevention mechanism; the address validation here is
 * defence-in-depth for clean input. If a future change adds personally
 * identifiable data to `swaps`, this access model needs revisiting
 * (likely via SIWE-signed requests).
 */

import { NextResponse, type NextRequest } from 'next/server'
import {
  fetchPersonalAnalytics,
  type PersonalAnalytics,
} from '@/lib/personal-analytics'
import { isValidAddress } from '@/lib/validation'
import { checkRateLimitWithin } from '@/lib/kv-rate-limiter'
import { clientIpKey } from '@/lib/client-ip-key'
import { kv } from '@/lib/kv'
import { swapsPublicVerifiedOnly } from '@/lib/swap-log/public-filter'

export const dynamic = 'force-dynamic'

const CACHE_TTL_SECONDS = 300 // 5 minutes
const RATE_LIMIT = { limit: 10, windowMs: 60_000 }

function cacheKey(wallet: string): string {
  // [ADR-029] The aggregate is cached for five minutes. With SWAPS_PUBLIC_VERIFIED_ONLY on it is kept under its own
  // key, so an aggregate cached before the flag was turned on (it counted unverified rows) is not served after it.
  return swapsPublicVerifiedOnly()
    ? `analytics:personal:verified:${wallet.toLowerCase()}`
    : `analytics:personal:${wallet.toLowerCase()}`
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const wallet = req.nextUrl.searchParams.get('wallet')
  if (!wallet) {
    return NextResponse.json(
      { error: 'Missing required query param: wallet' },
      { status: 400 },
    )
  }
  if (!isValidAddress(wallet)) {
    return NextResponse.json(
      { error: 'wallet must be a valid 0x-prefixed 20-byte address.' },
      { status: 400 },
    )
  }

  // [goal 144 §2 / A85 SEC-6] Keyed by the CLIENT, never by the wallet the caller names: with the wallet as the key a new
  // wallet was a new bucket, and anyone could spend a victim's. Same number as before; bounded wait (checkRateLimitWithin).
  const walletLc = wallet.toLowerCase()
  const rate = await checkRateLimitWithin(
    `analytics-personal:${clientIpKey(req)}`,
    RATE_LIMIT.limit,
    RATE_LIMIT.windowMs,
  )
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please retry in a minute.' },
      {
        status: 429,
        headers: {
          'X-RateLimit-Limit': String(RATE_LIMIT.limit),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(Math.ceil(rate.resetAt / 1000)),
          'Retry-After': String(
            Math.max(1, Math.ceil((rate.resetAt - Date.now()) / 1000)),
          ),
        },
      },
    )
  }

  // Cache lookup — opportunistic. Any KV error falls through to a fresh
  // aggregation rather than returning a 5xx for the user.
  const key = cacheKey(walletLc)
  try {
    const cached = await kv.get<PersonalAnalytics>(key)
    if (cached && cached.wallet === walletLc) {
      return NextResponse.json(cached, {
        headers: {
          'X-Cache': 'HIT',
          'Cache-Control': 'private, max-age=60',
        },
      })
    }
  } catch (err) {
    console.warn('[analytics/personal] cache read failed:', err)
  }

  const analytics = await fetchPersonalAnalytics(walletLc)

  // Cache write — best-effort. Stale-on-write semantics are fine here.
  kv.set(key, analytics, { ex: CACHE_TTL_SECONDS }).catch((err) => {
    console.warn('[analytics/personal] cache write failed:', err)
  })

  return NextResponse.json(analytics, {
    headers: {
      'X-Cache': 'MISS',
      'Cache-Control': 'private, max-age=60',
    },
  })
}
