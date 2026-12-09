import { NextResponse } from 'next/server'
import { getSupabase } from '@/lib/supabase'
import { isAllowedOrigin } from '@/lib/validation'
import { configuredSecret, verifyBearerToken } from '@/lib/auth'
import { limitAdminClient } from '@/lib/route-limits'
import { checkSourceHealthAlerts, type SourceHealthFinding } from '@/lib/source-health-monitor'
import { registrySourceNames } from '@/lib/adapters'
import { publicSwaps } from '@/lib/swap-log/public-filter'

// API-HIGH-03: CORS restricted to app domain (was wildcard *)
function corsHeaders(req: Request) {
  const origin = req.headers.get('origin')
  return {
    'Access-Control-Allow-Origin': isAllowedOrigin(origin) ? origin! : 'https://teraswap.app',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  }
}

/** Preflight handler for CORS */
export function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(req) })
}

interface SwapEvent {
  ts: number
  wallet: string
  source: string
  tokenIn: string
  tokenOut: string
  amountUsd: number
  status: string
  mevProtected: boolean
  feeCollected: boolean
}

/**
 * GET /api/monitor
 *
 * Advanced monitoring endpoint for the TeraSwap security dashboard.
 * Combines analytics data with security events, source health, and anomaly signals.
 *
 * Protected by `Authorization: Bearer <MONITOR_SECRET>` (header only, never a URL parameter).
 */
export async function GET(req: Request) {
  // [goal 144 §3 / A110 P-12] Per-client admin bucket (30/min) BEFORE the secret check: guessing the secret is limited.
  const limited = await limitAdminClient(req, corsHeaders(req))
  if (limited) return limited
  // Auth via Authorization header (never URL query params — those leak in logs/history)
  // API-CRITICAL-01 / [goal 143 §5, A85 SEC-16]: the shared constant-time check (no length short-circuit).
  // [goal 143 §4] Unset or weak MONITOR_SECRET: refused, logged once by NAME (configuredSecret).
  if (!verifyBearerToken(req.headers.get('authorization'), configuredSecret('MONITOR_SECRET'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders(req) })
  }

  const supabase = getSupabase()
  if (!supabase) {
    return NextResponse.json({ error: 'Supabase not configured' }, { status: 503, headers: corsHeaders(req) })
  }

  // ── Wallet Lookup mode: ?wallet=0x... returns per-wallet timeline ──
  const url = new URL(req.url)
  const walletQuery = url.searchParams.get('wallet')?.toLowerCase()

  if (walletQuery && /^0x[a-f0-9]{40}$/i.test(walletQuery)) {
    try {
      const [activityRes, walletSwapsRes, walletQuotesRes, walletSecurityRes] = await Promise.all([
        Promise.resolve(
          supabase
            .from('wallet_activity')
            .select('created_at, category, action, source, token_in, token_out, amount_usd, success, error_code, error_msg, tx_hash, order_id, duration_ms, metadata')
            .eq('wallet', walletQuery)
            .order('created_at', { ascending: false })
            .limit(200)
        ).catch(() => ({ data: null, error: { message: 'wallet_activity table not found' } })),
        // [ADR-029] With SWAPS_PUBLIC_VERIFIED_ONLY on, verified swaps only (details D names this reader).
        publicSwaps(
          supabase
            .from('swaps')
            .select('created_at, source, token_in_symbol, token_out_symbol, amount_in_usd, status, tx_hash, mev_protected')
            .eq('wallet', walletQuery),
        )
          .order('created_at', { ascending: false })
          .limit(100),
        supabase
          .from('quotes')
          .select('created_at, token_in_symbol, token_out_symbol, best_source, response_time_ms, sources_queried, sources_responded')
          .eq('wallet', walletQuery)
          .order('created_at', { ascending: false })
          .limit(100),
        Promise.resolve(
          supabase
            .from('security_events')
            .select('type, severity, timestamp, message, amount_usd, deviation')
            .eq('wallet', walletQuery)
            .order('timestamp', { ascending: false })
            .limit(50)
        ).catch(() => ({ data: null, error: null })),
      ])

      const activity = activityRes.data || []
      const swaps = walletSwapsRes.data || []
      const quotes = walletQuotesRes.data || []
      const security = walletSecurityRes.data || []

      // Summary stats
      const totalSwaps = swaps.length
      const successfulSwaps = swaps.filter((s: Record<string, unknown>) => s.status === 'confirmed').length
      const failedSwaps = swaps.filter((s: Record<string, unknown>) => s.status === 'failed').length
      const totalVolume = swaps.reduce((acc: number, s: Record<string, unknown>) => acc + (Number(s.amount_in_usd) || 0), 0)
      const lastActive = activity.length > 0 ? activity[0].created_at : (swaps.length > 0 ? (swaps[0] as Record<string, unknown>).created_at : null)

      return NextResponse.json({
        wallet: walletQuery,
        summary: {
          totalSwaps,
          successfulSwaps,
          failedSwaps,
          successRate: totalSwaps > 0 ? Math.round((successfulSwaps / totalSwaps) * 10000) / 100 : 0,
          totalVolume: Math.round(totalVolume),
          totalQuotes: quotes.length,
          securityEvents: security.length,
          lastActive,
        },
        activity,
        swaps,
        quotes,
        security,
      }, { headers: corsHeaders(req) })
    } catch (err) {
      console.error('[monitor] Wallet lookup error:', err)
      return NextResponse.json({ error: 'Wallet lookup failed' }, { status: 500, headers: corsHeaders(req) })
    }
  }

  try {
    // Parallel fetch — select ONLY needed columns (never select('*') for security & performance)
    const [swapsRes, quotesRes, securityRes] = await Promise.all([
      // [ADR-029] With SWAPS_PUBLIC_VERIFIED_ONLY on, every metric below is over verified swaps only.
      publicSwaps(
        supabase
          .from('swaps')
          .select('created_at, wallet, source, token_in_symbol, token_out_symbol, amount_in_usd, status, mev_protected, fee_collected'),
      )
        .order('created_at', { ascending: false })
        .limit(5000),
      supabase
        .from('quotes')
        .select('sources_queried, sources_responded, best_source, response_time_ms')
        .order('created_at', { ascending: false })
        .limit(2000),
      Promise.resolve(
        supabase
          .from('security_events')
          .select('type, severity, timestamp, message, wallet, amount_usd, deviation')
          .order('timestamp', { ascending: false })
          .limit(1000)
      ).catch(() => ({ data: null, error: { message: 'security_events table not found' } })),
    ])

    const swaps = swapsRes.data || []
    const quotes = quotesRes.data || []
    const securityEvents = securityRes.data || []

    // ── 1. Trade metrics ──
    const now = Date.now()
    const h24 = now - 24 * 3600_000
    const d7 = now - 7 * 24 * 3600_000
    const d30 = now - 30 * 24 * 3600_000

    const swapEvents: SwapEvent[] = swaps.map((s: Record<string, unknown>) => ({
      ts: new Date(s.created_at as string).getTime(),
      wallet: s.wallet as string,
      source: s.source as string,
      tokenIn: s.token_in_symbol as string,
      tokenOut: s.token_out_symbol as string,
      amountUsd: Number(s.amount_in_usd) || 0,
      status: s.status as string,
      mevProtected: s.mev_protected as boolean,
      feeCollected: s.fee_collected as boolean,
    }))

    function periodStats(cutoff: number) {
      const filtered = swapEvents.filter(s => s.ts >= cutoff)
      const wallets = new Set(filtered.map(s => s.wallet))
      const volume = filtered.reduce((acc, s) => acc + s.amountUsd, 0)
      const fees = filtered.filter(s => s.feeCollected).reduce((acc, s) => acc + s.amountUsd * 0.001, 0)
      const failed = filtered.filter(s => s.status === 'failed').length
      return {
        trades: filtered.length,
        volume,
        fees,
        wallets: wallets.size,
        failed,
        avgTradeSize: filtered.length > 0 ? volume / filtered.length : 0,
      }
    }

    // ── 2. Source health ──
    const sourceHealth: Record<string, {
      quotes: number
      wins: number
      failures: number
      avgResponseMs: number
      responseTimes: number[]
      volume: number
    }> = {}

    for (const q of quotes) {
      // [SEC-3, fix/log-routes-bounded-input] Stored arrays are read through the registry filter /api/log-quote writes
      // with: a name outside the adapter registry (in rows written before the fix) gets no counter, no snapshot, no
      // key-value command and no alert, and each row counts a registry source at most once.
      const sources = registrySourceNames(q.sources_queried)
      const responded = registrySourceNames(q.sources_responded)
      const best = q.best_source as string
      const responseMs = Number(q.response_time_ms) || 0

      for (const src of sources) {
        if (!sourceHealth[src]) {
          sourceHealth[src] = { quotes: 0, wins: 0, failures: 0, avgResponseMs: 0, responseTimes: [], volume: 0 }
        }
        sourceHealth[src].quotes++
        if (!responded.includes(src)) sourceHealth[src].failures++
        if (src === best) sourceHealth[src].wins++
        sourceHealth[src].responseTimes.push(responseMs)
      }
    }

    // Add volume from swaps
    for (const s of swapEvents) {
      if (sourceHealth[s.source]) {
        sourceHealth[s.source].volume += s.amountUsd
      }
    }

    // Compute avg response times
    for (const [, stats] of Object.entries(sourceHealth)) {
      if (stats.responseTimes.length > 0) {
        stats.avgResponseMs = Math.round(
          stats.responseTimes.reduce((a, b) => a + b, 0) / stats.responseTimes.length
        )
      }
    }

    const sourceHealthArr = Object.entries(sourceHealth)
      .map(([source, s]) => ({
        source,
        quoteCount: s.quotes,
        winCount: s.wins,
        winRate: s.quotes > 0 ? ((s.wins / s.quotes) * 100).toFixed(1) : '0',
        failureCount: s.failures,
        failureRate: s.quotes > 0 ? ((s.failures / s.quotes) * 100).toFixed(1) : '0',
        avgResponseMs: s.avgResponseMs,
        volumeUsd: Math.round(s.volume),
      }))
      .sort((a, b) => b.volumeUsd - a.volumeUsd)

    // ── 2b. [CHORE-QUOTE-QUORUM / W7-L-02] Source-health alerting ──
    // Detect silence/outlier/drift over this windowed snapshot and page (one
    // rate-limited informational alert per source·kind per window). Best-effort:
    // an alerting failure never breaks the monitor response.
    let sourceHealthFindings: SourceHealthFinding[] = []
    try {
      sourceHealthFindings = await checkSourceHealthAlerts(
        sourceHealthArr.map(s => ({ source: s.source, quoteCount: s.quoteCount, winCount: s.winCount })),
      )
    } catch { /* fail-open — findings stay empty */ }

    // ── 3. Security summary ──
    const securitySummary: Record<string, number> = {}
    const recentSecurity = securityEvents.slice(0, 100).map((e: Record<string, unknown>) => ({
      type: e.type,
      severity: e.severity,
      timestamp: e.timestamp,
      message: e.message,
      wallet: e.wallet,
      amountUsd: e.amount_usd,
      deviation: e.deviation,
    }))

    for (const e of securityEvents) {
      const type = e.type as string
      securitySummary[type] = (securitySummary[type] || 0) + 1
    }

    // ── 4. Anomaly signals ──
    // Volume Z-score: compare last hour vs rolling 24h average
    const lastHourSwaps = swapEvents.filter(s => s.ts >= now - 3600_000)
    const last24hSwaps = swapEvents.filter(s => s.ts >= h24)
    const hourlyVolumes: number[] = []
    for (let h = 0; h < 24; h++) {
      const start = now - (h + 1) * 3600_000
      const end = now - h * 3600_000
      hourlyVolumes.push(
        last24hSwaps.filter(s => s.ts >= start && s.ts < end).reduce((a, s) => a + s.amountUsd, 0)
      )
    }
    const avgHourlyVol = hourlyVolumes.reduce((a, b) => a + b, 0) / (hourlyVolumes.length || 1)
    const stdHourlyVol = Math.sqrt(
      hourlyVolumes.reduce((a, v) => a + (v - avgHourlyVol) ** 2, 0) / (hourlyVolumes.length || 1)
    )
    const currentHourVol = lastHourSwaps.reduce((a, s) => a + s.amountUsd, 0)
    const volumeZScore = stdHourlyVol > 0 ? (currentHourVol - avgHourlyVol) / stdHourlyVol : 0

    // Trade frequency anomaly
    const lastHourTrades = lastHourSwaps.length
    const avgHourlyTrades = last24hSwaps.length / 24
    const tradeFreqZScore = avgHourlyTrades > 0 ? (lastHourTrades - avgHourlyTrades) / Math.max(avgHourlyTrades * 0.5, 1) : 0

    // Single wallet dominance
    const walletVolumes: Record<string, number> = {}
    for (const s of last24hSwaps) {
      walletVolumes[s.wallet] = (walletVolumes[s.wallet] || 0) + s.amountUsd
    }
    const totalVol24h = last24hSwaps.reduce((a, s) => a + s.amountUsd, 0)
    const topWalletVol = Math.max(0, ...Object.values(walletVolumes))
    const walletDominance = totalVol24h > 0 ? topWalletVol / totalVol24h : 0

    // Failed tx rate
    const failedLast24h = last24hSwaps.filter(s => s.status === 'failed').length
    const failRate24h = last24hSwaps.length > 0 ? failedLast24h / last24hSwaps.length : 0

    // ── 5. Daily volume timeseries ──
    const dailyMap = new Map<string, { volume: number; trades: number; wallets: Set<string>; fees: number }>()
    for (const s of swapEvents) {
      if (s.ts < d30) continue
      const date = new Date(s.ts).toISOString().split('T')[0]
      const entry = dailyMap.get(date) || { volume: 0, trades: 0, wallets: new Set<string>(), fees: 0 }
      entry.volume += s.amountUsd
      entry.trades++
      entry.wallets.add(s.wallet)
      if (s.feeCollected) entry.fees += s.amountUsd * 0.001
      dailyMap.set(date, entry)
    }
    const dailyTimeseries = Array.from(dailyMap.entries())
      .map(([date, d]) => ({ date, volume: Math.round(d.volume), trades: d.trades, wallets: d.wallets.size, fees: Math.round(d.fees * 100) / 100 }))
      .sort((a, b) => a.date.localeCompare(b.date))

    // ── Response ──
    return NextResponse.json({
      timestamp: new Date().toISOString(),
      metrics: {
        allTime: periodStats(0),
        last24h: periodStats(h24),
        last7d: periodStats(d7),
        last30d: periodStats(d30),
      },
      sourceHealth: sourceHealthArr,
      sourceHealthFindings,
      security: {
        summary: securitySummary,
        recentEvents: recentSecurity,
      },
      anomalies: {
        volumeZScore: Math.round(volumeZScore * 100) / 100,
        tradeFreqZScore: Math.round(tradeFreqZScore * 100) / 100,
        walletDominance: Math.round(walletDominance * 10000) / 100, // %
        failRate24h: Math.round(failRate24h * 10000) / 100, // %
        currentHourVolume: Math.round(currentHourVol),
        avgHourlyVolume: Math.round(avgHourlyVol),
        alerts: [
          ...(Math.abs(volumeZScore) > 2 ? [{
            level: volumeZScore > 0 ? 'warn' : 'info',
            message: `Volume Z-score ${volumeZScore.toFixed(1)} — ${volumeZScore > 0 ? 'unusual spike' : 'unusually low'}`,
          }] : []),
          ...(walletDominance > 0.5 ? [{
            level: 'warn',
            message: `Single wallet accounts for ${(walletDominance * 100).toFixed(0)}% of 24h volume`,
          }] : []),
          ...(failRate24h > 0.1 ? [{
            level: 'critical',
            message: `${(failRate24h * 100).toFixed(0)}% of swaps failed in last 24h`,
          }] : []),
          ...(tradeFreqZScore > 3 ? [{
            level: 'warn',
            message: `Trade frequency ${tradeFreqZScore.toFixed(1)}x above average this hour`,
          }] : []),
        ],
      },
      dailyTimeseries,
      // Usage analytics are not collected: the site no longer records page views,
      // clicks, sessions, devices or user agents. Kept as an explicit marker so any
      // consumer shows "not collected" rather than failing on a missing key.
      // (Legacy table `usage_events` is not read; its retention is the owner's call.)
      usage: { collected: false, note: 'not collected' },
    }, {
      headers: {
        ...corsHeaders(req),
        'Cache-Control': 'private, s-maxage=15, stale-while-revalidate=30',
      },
    })
  } catch (err) {
    console.error('[monitor] Error:', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500, headers: corsHeaders(req) })
  }
}
