import { NextResponse } from 'next/server'
import { getSupabase } from '@/lib/supabase'
import { PUBLIC_ORDER_STATUSES } from '@/lib/order-engine/read-auth'
import { publicSwaps } from '@/lib/swap-log/public-filter'
import { errorDetailForLog } from '@/lib/sanitize-error'
import { limitClient } from '@/lib/route-limits'
import { executionVolume, rawToHuman, swapVolume, type VolumeBasis } from '@/lib/swap-log/volume'

/**
 * GET /api/analytics
 *
 * Server-side analytics dashboard data.
 * Queries the `swaps` table (real transaction data) and computes
 * all metrics needed by the AnalyticsDashboard component.
 *
 * This replaces the broken client-side analytics-tracker approach
 * which tried to use localStorage + a non-existent `trade_events` table.
 */
export async function GET(req: Request) {
  // [goal 144 §1 / A85 SEC-6] Per-client limit before any database read.
  const limited = await limitClient(req, 'analytics')
  if (limited) return limited
  const supabase = getSupabase()

  if (!supabase) {
    // Return empty dashboard so the UI still renders gracefully
    return NextResponse.json({ enabled: false, dashboard: emptyDashboard() })
  }

  try {
    // Fetch only confirmed swaps for volume/fee metrics.
    // Excludes: pending (not yet mined or user cancelled), failed, abandoned.
    // This ensures cancelled wallet rejections are never counted as volume.
    //
    // [CHORE-ANALYTICS-DCA-EXECUTIONS] In parallel, fetch confirmed conditional-
    // order fills (DCA / limit / stop-loss) from order_executions. Keeper-driven
    // executions never flow through /api/log-swap, so they are absent from the
    // `swaps` table; merging them in here (vs the keeper writing a swaps row)
    // gives automatic backfill of already-executed chunks with no contract or
    // keeper change. The execution fetch is fail-soft: any error returns [] so a
    // problem there never regresses instant-swap analytics.
    // [ADR-029] With SWAPS_PUBLIC_VERIFIED_ONLY on, only swaps the server verified on-chain are counted and listed.
    const [{ data: swaps, error }, executions] = await Promise.all([
      publicSwaps(
        supabase
          .from('swaps')
          .select('*')
          .eq('status', 'confirmed'),
      )
        .order('created_at', { ascending: false })
        .limit(5000),
      fetchConfirmedExecutions(supabase),
    ])

    if (error) {
      // [goal 143 §2 / A85 SEC-7] Still a 200 with an empty dashboard, but a fixed text: the database's message goes to
      // the server log only (the clients read `dashboard`, never `error`).
      console.error('[analytics] Failed to query swaps:', errorDetailForLog(error))
      return NextResponse.json({ enabled: true, dashboard: emptyDashboard(), error: 'Could not read swaps.' })
    }

    if ((!swaps || swaps.length === 0) && executions.length === 0) {
      return NextResponse.json({ enabled: true, dashboard: emptyDashboard() })
    }

    const dashboard = computeDashboard(swaps ?? [], executions)
    return NextResponse.json(
      { enabled: true, dashboard },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        },
      },
    )
  } catch (err) {
    console.error('[analytics] Error:', errorDetailForLog(err))
    return NextResponse.json({ enabled: false, dashboard: emptyDashboard() })
  }
}

/**
 * [CHORE-ANALYTICS-DCA-EXECUTIONS] Fetch confirmed conditional-order fills with
 * their parent order embedded (wallet, token pair, chain, router live on the
 * order). Selects only columns that reliably exist (the live order_executions
 * table has diverged from contracts/order-engine/schema.sql — the keeper omits
 * execution_number/fee_amount and adds executed_at). Fail-soft: any error or
 * unconfigured client returns [] so instant-swap analytics never regress.
 */
async function fetchConfirmedExecutions(
  supabase: NonNullable<ReturnType<typeof getSupabase>>,
): Promise<Record<string, unknown>[]> {
  try {
    const { data, error } = await supabase
      .from('order_executions')
      .select(
        'id,created_at,tx_hash,amount_in,amount_out,status,order_id,' +
          // [A97 S-2] `status`: whether the parent order is finished decides if its fill may be listed in recentTrades.
          'orders(wallet,order_type,token_in,token_in_symbol,token_out,token_out_symbol,chain_id,router,dca_total,amount_in,status)',
      )
      .eq('status', 'confirmed')
      .order('created_at', { ascending: false })
      .limit(5000)

    if (error) {
      // [goal 143 §2] The detail goes to the log through the redaction, like the route's other lines.
      console.error('[analytics] order_executions query failed:', errorDetailForLog(error))
      return []
    }
    return (data as unknown as Record<string, unknown>[]) ?? []
  } catch (err) {
    console.error('[analytics] order_executions query error:', errorDetailForLog(err))
    return []
  }
}

// ── Types matching DashboardData from analytics-types.ts ──

interface PeriodMetrics {
  totalVolume: number
  totalFees: number
  tradeCount: number
  uniqueWallets: number
}

interface SourceMetrics {
  source: string
  tradeCount: number
  volumeUsd: number
  winRate: number
}

interface PairMetrics {
  pair: string
  tradeCount: number
  volumeUsd: number
}

interface TradeEvent {
  id: string
  type: string
  wallet: string
  timestamp: number
  hour: number
  tokenIn: string
  tokenInAddress: string
  tokenOut: string
  tokenOutAddress: string
  amountIn: string
  amountOut: string
  volumeUsd: number
  feeUsd: number
  source: string
  txHash: string
  chainId: number
}

interface DashboardResponse {
  allTime: PeriodMetrics
  last24h: PeriodMetrics
  last7d: PeriodMetrics
  last30d: PeriodMetrics
  /** [goal 183] Counted trades that add 0 USD: no honest price on either side. Not shown on the page yet. */
  unpricedTradeCount: number
  /** [goal 183] Counted trades still valued by the typed estimate table. Not shown on the page yet. */
  estimatedTradeCount: number
  bySource: SourceMetrics[]
  byHour: Array<{ hour: number; volumeUsd: number; tradeCount: number }>
  topPairs: PairMetrics[]
  totalWallets: number
  recentTrades: TradeEvent[]
  dailyVolume: Array<{ date: string; volumeUsd: number; tradeCount: number }>
}

// ── Helpers ──

function emptyPeriod(): PeriodMetrics {
  return { totalVolume: 0, totalFees: 0, tradeCount: 0, uniqueWallets: 0 }
}

function emptyDashboard(): DashboardResponse {
  return {
    allTime: emptyPeriod(),
    last24h: emptyPeriod(),
    last7d: emptyPeriod(),
    last30d: emptyPeriod(),
    unpricedTradeCount: 0,
    estimatedTradeCount: 0,
    bySource: [],
    byHour: Array.from({ length: 24 }, (_, i) => ({ hour: i, volumeUsd: 0, tradeCount: 0 })),
    topPairs: [],
    totalWallets: 0,
    recentTrades: [],
    dailyVolume: [],
  }
}

/** Convert a Supabase swap row into a TradeEvent for the dashboard, with the basis its USD came from. */
function swapToEvent(row: Record<string, unknown>): { event: TradeEvent; basis: VolumeBasis } {
  const createdAt = row.created_at ? new Date(row.created_at as string) : new Date()
  const ts = createdAt.getTime()

  const tokenInSymbol = (row.token_in_symbol as string) || ''
  const tokenOutSymbol = (row.token_out_symbol as string) || ''
  const rawAmountIn = (row.amount_in as string) || '0'
  const rawAmountOut = (row.amount_out as string) || '0'

  // [goal 183 and 183b] The stored value of what was SOLD, else (until the owner has run the backfill script) the typed
  // estimate of it, else 0; the value of what was bought is never read here; see swap-log/volume.ts.
  const { usd: volumeUsd, basis } = swapVolume(row)

  // Fee: 0.1% of volume
  const feeCollected = row.fee_collected as boolean
  const feeUsd = feeCollected ? volumeUsd * 0.001 : 0

  // Convert raw wei to human-readable for display
  const humanIn = rawToHuman(rawAmountIn, tokenInSymbol)
  const humanOut = rawToHuman(rawAmountOut, tokenOutSymbol)

  const event: TradeEvent = {
    id: row.id as string,
    type: 'swap',
    wallet: row.wallet as string,
    timestamp: ts,
    hour: createdAt.getUTCHours(),
    tokenIn: tokenInSymbol,
    tokenInAddress: (row.token_in as string) || '',
    tokenOut: tokenOutSymbol,
    tokenOutAddress: (row.token_out as string) || '',
    amountIn: humanIn.toString(),
    amountOut: humanOut.toString(),
    volumeUsd,
    feeUsd,
    source: (row.source as string) || 'unknown',
    txHash: (row.tx_hash as string) || '',
    chainId: Number(row.chain_id) || 1,
  }
  return { event, basis }
}

// ── [CHORE-ANALYTICS-DCA-EXECUTIONS] Conditional-order executions ──
//
// order_executions rows reference an `orders` row (embedded via the order_id
// FK) for everything the swaps table carries inline: wallet, token pair, chain,
// and the committed router. We surface these executions as analytics trades so
// real protocol volume from DCA / limit / stop-loss fills is no longer invisible.

// Committed router address → instant-swap source name, so a Velora DCA fill
// buckets together with instant `velora` swaps in Best Routes. MUST mirror
// contracts/order-engine/executor/swap-route.js `ROUTER_SOURCE` and the
// per-chain whitelist in src/lib/order-engine/config.ts. Keyed lowercased
// (addresses are globally unique → chain-agnostic).
const ROUTER_TO_SOURCE: Record<string, string> = {
  // Base (8453)
  '0x6a000f20005980200259b80c5102003040001068': 'velora',     // ParaSwap/Velora Augustus V6
  '0x2626664c2603336e57b271c5c0b26f421741e481': 'uniswapv3',  // Uniswap SwapRouter02
  // Mainnet (1)
  '0x111111125421ca6dc452d289314280a0f8842a65': '1inch',      // 1inch v6
  '0xdef1c0ded9bec7f1a1670819833240f027b25eff': '0x',         // 0x Exchange Proxy
  '0xdef171fe48cf0115b1d80b88dc8eab59176fee57': 'velora',     // Augustus v5 (ParaSwap) → group with velora
  '0xe592427a0aece92de3edee1f18e0157c05861564': 'uniswapv3',  // Uniswap V3 SwapRouter
}

// orders.order_type → the dashboard's TradeType (analytics-types.ts). The
// AnalyticsDashboard ActivityFeed already renders these labels/colours.
const ORDER_TYPE_EVENT: Record<string, string> = {
  dca: 'dca_buy',
  limit: 'limit_fill',
  stop_loss: 'sltp_trigger',
}

/**
 * Per-execution gross input amount, in raw token units.
 * The keeper records the FULL signed order amount on every execution row
 * (executor.js recordExecution → dbOrder.amount_in), so a single chunk is
 * orders.amount_in / dca_total. For limit/stop-loss orders dca_total is 1, so
 * this is the full amount (one execution). BigInt floor division, string in/out.
 */
function perChunkAmount(amountInRaw: unknown, dcaTotal: number): string {
  try {
    const total = BigInt(String(amountInRaw ?? '0').split('.')[0] || '0')
    const n = BigInt(Math.max(Math.floor(dcaTotal) || 1, 1))
    return (total / n).toString()
  } catch {
    // Non-numeric amount_in (DB stores it as free TEXT). Fall back to 0 — the
    // execution still counts as a trade but contributes $0, the same as an
    // instant swap with an unpriceable token. Warn so silent data corruption is
    // visible in logs rather than vanishing into a zero-volume row.
    console.warn('[analytics] perChunkAmount: invalid amount_in', { amountInRaw, dcaTotal })
    return '0'
  }
}

/**
 * Convert an order_executions row (with its `orders` parent embedded) into a
 * TradeEvent. Returns null when the parent order didn't embed (can't value or
 * attribute it). USD volume uses the SAME estimate path swaps fall back (swap-log/volume.ts)
 * to — no fabrication, no stored USD invented.
 */
function embeddedOrder(row: Record<string, unknown>): Record<string, unknown> | null | undefined {
  const orderRaw = (row as { orders?: unknown }).orders
  return (Array.isArray(orderRaw) ? orderRaw[0] : orderRaw) as Record<string, unknown> | null | undefined
}

/**
 * [A97 S-2, owner decision 2026-11-19] A fill may be listed in the public recent-trades feed only once its order is
 * FINISHED: the parent's status is in PUBLIC_ORDER_STATUSES, the same terminal set the orders routes gate on
 * (read-auth.ts). A live order's fill (active, executing, partially filled, a missing or unknown status: default-deny)
 * would show its unfinished strategy (tx, chunk size, timing) to anyone. It still counts in every total.
 */
function isFinishedOrderFill(row: Record<string, unknown>): boolean {
  const status = embeddedOrder(row)?.status
  return typeof status === 'string' && PUBLIC_ORDER_STATUSES.has(status)
}

export function executionToEvent(row: Record<string, unknown>): TradeEvent | null {
  return executionToEventWithBasis(row)?.event ?? null
}

function executionToEventWithBasis(row: Record<string, unknown>): { event: TradeEvent; basis: VolumeBasis } | null {
  const order = embeddedOrder(row)
  if (!order) return null

  const createdAt = row.created_at ? new Date(row.created_at as string) : new Date()
  const ts = createdAt.getTime()

  const tokenInSymbol = (order.token_in_symbol as string) || ''
  const tokenOutSymbol = (order.token_out_symbol as string) || ''
  const dcaTotal = Math.max(Number(order.dca_total) || 1, 1)
  const chunkRaw = perChunkAmount(order.amount_in, dcaTotal)

  // An execution stores no USD value (the route selects none): the typed estimate is its only valuation. [goal 183]
  const { usd: volumeUsd, basis } = executionVolume(chunkRaw, tokenInSymbol)
  const humanIn = rawToHuman(chunkRaw, tokenInSymbol)

  const router = ((order.router as string) || '').toLowerCase()
  const orderType = (order.order_type as string) || ''

  const event: TradeEvent = {
    id: (row.id as string) || (row.tx_hash as string) || '',
    type: ORDER_TYPE_EVENT[orderType] || 'order',
    wallet: (order.wallet as string) || '',
    timestamp: ts,
    hour: createdAt.getUTCHours(),
    tokenIn: tokenInSymbol,
    tokenInAddress: (order.token_in as string) || '',
    tokenOut: tokenOutSymbol,
    tokenOutAddress: (order.token_out as string) || '',
    amountIn: humanIn.toString(),
    // The keeper does not parse output logs (execution.amount_out is '0'), so we
    // leave the per-chunk output blank rather than display a wrong/zero figure.
    amountOut: '',
    volumeUsd,
    // Order fees are taken on-chain; we don't have a confirmed per-chunk fee and
    // won't fabricate one. Fees aren't a dashboard KPI, so 0 is safe here.
    feeUsd: 0,
    source: ROUTER_TO_SOURCE[router] || 'order',
    txHash: (row.tx_hash as string) || '',
    chainId: Number(order.chain_id) || 1,
  }
  return { event, basis }
}

function filterByPeriod(events: TradeEvent[], ms: number): TradeEvent[] {
  const cutoff = Date.now() - ms
  return events.filter(e => e.timestamp >= cutoff)
}

function computePeriodMetrics(events: TradeEvent[]): PeriodMetrics {
  const wallets = new Set(events.map(e => e.wallet))
  return {
    totalVolume: events.reduce((s, e) => s + e.volumeUsd, 0),
    totalFees: events.reduce((s, e) => s + e.feeUsd, 0),
    tradeCount: events.length,
    uniqueWallets: wallets.size,
  }
}

/**
 * [CHORE-ANALYTICS-DCA-EXECUTIONS] Merge instant swaps with conditional-order
 * executions into a single, de-duplicated, newest-first event stream, then
 * aggregate. Executions are valued by the SAME functions as swaps (see
 * executionToEvent → executionVolume), never fabricated. A tx that somehow
 * appears in both tables is counted exactly once (the swaps row wins), so
 * volume / trade counts can never double-count.
 */
export function computeDashboard(
  swaps: Record<string, unknown>[],
  executions: Record<string, unknown>[],
): DashboardResponse {
  const swapRows = swaps.map(swapToEvent)
  const swapEvents = swapRows.map((r) => r.event)
  // [goal 183] Where each event's USD came from, for estimatedTradeCount and unpricedTradeCount.
  const basisOf = new Map<TradeEvent, VolumeBasis>(swapRows.map((r) => [r.event, r.basis]))
  // [A97 S-2] Fills of orders that are not finished: counted below like every other event, never listed in recentTrades.
  const liveOrderFills = new Set<TradeEvent>()
  const execEvents: TradeEvent[] = []
  for (const row of executions) {
    const converted = executionToEventWithBasis(row)
    if (!converted) continue
    const e = converted.event
    basisOf.set(e, converted.basis)
    if (!isFinishedOrderFill(row)) liveOrderFills.add(e)
    execEvents.push(e)
  }

  const seenTx = new Set<string>()
  const events: TradeEvent[] = []
  // Swaps first so a tx present in both tables resolves to the swap row.
  for (const e of [...swapEvents, ...execEvents]) {
    if (e.txHash) {
      if (seenTx.has(e.txHash)) continue
      seenTx.add(e.txHash)
    }
    events.push(e)
  }
  events.sort((a, b) => b.timestamp - a.timestamp)

  return buildDashboard(events, liveOrderFills, basisOf)
}

function buildDashboard(events: TradeEvent[], liveOrderFills: ReadonlySet<TradeEvent>, basisOf: ReadonlyMap<TradeEvent, VolumeBasis>): DashboardResponse {
  // Period metrics
  const allTime = computePeriodMetrics(events)
  const last24h = computePeriodMetrics(filterByPeriod(events, 24 * 60 * 60 * 1000))
  const last7d = computePeriodMetrics(filterByPeriod(events, 7 * 24 * 60 * 60 * 1000))
  const last30d = computePeriodMetrics(filterByPeriod(events, 30 * 24 * 60 * 60 * 1000))

  // Source metrics. tradeCount + volume include every event (so order
  // executions show up in Best Routes), but `winRate` keeps its original
  // meaning — "% of times this source won the QUOTE" — by using a swaps-only
  // numerator and denominator. Conditional-order fills have no quote contest to
  // win, so they neither inflate nor dilute win rates: instant-swap win-rate
  // numbers are byte-identical to before this change. [CHORE-ANALYTICS-DCA-EXECUTIONS]
  const sourceMap = new Map<string, { count: number; volume: number; swapCount: number }>()
  let swapTotal = 0
  for (const e of events) {
    const entry = sourceMap.get(e.source) || { count: 0, volume: 0, swapCount: 0 }
    entry.count++
    entry.volume += e.volumeUsd
    if (e.type === 'swap') {
      entry.swapCount++
      swapTotal++
    }
    sourceMap.set(e.source, entry)
  }
  const swapDenom = swapTotal || 1
  const bySource = Array.from(sourceMap.entries())
    .map(([source, data]) => ({
      source,
      tradeCount: data.count,
      volumeUsd: data.volume,
      winRate: (data.swapCount / swapDenom) * 100,
    }))
    .sort((a, b) => b.volumeUsd - a.volumeUsd)

  // Hourly volume
  const byHour = Array.from({ length: 24 }, (_, i) => ({ hour: i, volumeUsd: 0, tradeCount: 0 }))
  for (const e of events) {
    byHour[e.hour].volumeUsd += e.volumeUsd
    byHour[e.hour].tradeCount++
  }

  // Top pairs
  const pairMap = new Map<string, { count: number; volume: number }>()
  for (const e of events) {
    if (!e.tokenIn || !e.tokenOut) continue
    const pair = `${e.tokenIn}/${e.tokenOut}`
    const entry = pairMap.get(pair) || { count: 0, volume: 0 }
    entry.count++
    entry.volume += e.volumeUsd
    pairMap.set(pair, entry)
  }
  const topPairs = Array.from(pairMap.entries())
    .map(([pair, data]) => ({ pair, tradeCount: data.count, volumeUsd: data.volume }))
    .sort((a, b) => b.volumeUsd - a.volumeUsd)
    .slice(0, 10)

  // Unique wallets
  const totalWallets = new Set(events.map(e => e.wallet)).size

  // Recent trades (latest 50) — API-MED-07: strip wallet addresses from public response
  // [A97 S-2] The same 50 newest events as before, minus the fills of orders that are not finished (order kept).
  const recentTrades = events.slice(0, 50).filter(e => !liveOrderFills.has(e)).map(e => ({
    ...e,
    wallet: e.wallet ? `${e.wallet.slice(0, 6)}...${e.wallet.slice(-4)}` : '',
  }))

  // Daily volume (last 30 days), oldest → newest: the order Volume Trend draws left → right.
  // [fix/functional-chain-ui F4] `events` arrive newest-first, so map insertion order put today on
  // the LEFT edge. The "24 Jun" label carries no year and does not sort, so each bucket keeps its
  // earliest timestamp as the sort key.
  const dailyMap = new Map<string, { volume: number; count: number; firstTs: number }>()
  const cutoff30d = Date.now() - 30 * 24 * 60 * 60 * 1000
  for (const e of events) {
    if (e.timestamp < cutoff30d) continue
    const date = new Date(e.timestamp).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })
    const entry = dailyMap.get(date) || { volume: 0, count: 0, firstTs: e.timestamp }
    entry.volume += e.volumeUsd
    entry.count++
    entry.firstTs = Math.min(entry.firstTs, e.timestamp)
    dailyMap.set(date, entry)
  }
  const dailyVolume = Array.from(dailyMap.entries())
    .sort(([, a], [, b]) => a.firstTs - b.firstTs)
    .map(([date, data]) => ({ date, volumeUsd: data.volume, tradeCount: data.count }))

  // [goal 183] Events that add 0 (a trade nobody could price, or an ETH-in router row whose USD was withheld) and events still
  // valued by the typed table. The page does not show them yet.
  let unpricedTradeCount = 0
  let estimatedTradeCount = 0
  for (const e of events) {
    const basis = basisOf.get(e)
    if (basis === 'none') unpricedTradeCount++
    else if (basis === 'estimate') estimatedTradeCount++
  }

  return {
    allTime,
    last24h,
    last7d,
    last30d,
    unpricedTradeCount,
    estimatedTradeCount,
    bySource,
    byHour,
    topPairs,
    totalWallets,
    recentTrades,
    dailyVolume,
  }
}
