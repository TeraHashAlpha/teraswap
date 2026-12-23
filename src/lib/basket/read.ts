/**
 * [goal 188 G] What GET /api/baskets reads and answers: a wallet's newest baskets on the chain, each in the F shape
 * (view.ts) plus, per leg, what its order row says now, the basket's progress on the keeper's own timeline
 * (basketTimeline, through params.ts), and its journal (`basket_ticks`).
 *
 * Every column is named in a literal list written in the select call itself (orders-read-select-guard.test.ts and the
 * production-column check read them there; never `*`): never a signature, never `order_data`. Every read carries a
 * timeout; any read error is the caller's 503.
 */
import { basketView, legOrderOf, type BasketLegView, type BasketView } from './view'
import { LEG_COUNT, REFERENCE_TICK, STOPPED_LEG_STATUSES, basketTimeline, type FirstBuy } from './params'

/** At most this many baskets, newest first (G). */
export const BASKET_READ_LIMIT = 20
/** The journal rows of a basket, its last ones (G). Every row of a basket this API can create fits: the 90-day expiry
 * bounds the cycles (at most 85 at the shortest cadence), so a journal holds at most cycles + 4 rows. */
export const JOURNAL_LIMIT = 200
/** The bound on each read: the same as the signature lookup and the ceilings function (3 s). */
export const BASKET_READ_TIMEOUT_MS = 3_000

/** The keeper's stored reason for an unfunded leg (contracts/order-engine/executor/leg-unfunded.js UNFUNDED_PREFIX). */
export const UNFUNDED_PREFIX = 'unfunded:'
export type Unfunded = 'balance' | 'allowance'

type Row = Record<string, unknown>
type Answer = { data: unknown; error: unknown }
interface ReadChain extends PromiseLike<Answer> {
  eq(column: string, value: unknown): ReadChain
  in(column: string, values: unknown[]): ReadChain
  order(column: string, opts: { ascending: boolean }): ReadChain
  limit(n: number): ReadChain
  abortSignal(signal: AbortSignal): PromiseLike<Answer>
}
export interface BasketsReadDb {
  from(table: string): { select(columns: string): ReadChain }
}

export interface BasketLegRead extends BasketLegView {
  executed: number | null
  lastFillAt: string | null
  stopped: boolean
  unfunded: Unfunded | null
}
export interface BasketProgress {
  ticksDecided: number
  chunksBought: number
  chunksTotal: number
  /** unix seconds; null once the basket is not active or its last tick has started */
  nextTickAt: number | null
  /** unix seconds: the end of the basket's last tick (grace ticks included) */
  endsAt: number
}
export interface JournalEntry {
  tick: unknown
  decidedAt: unknown
  prices: unknown[]
  priceSources: unknown[]
  picks: unknown
  idleReason: unknown
}
export interface BasketRead extends Omit<BasketView, 'legs'> {
  legs: BasketLegRead[]
  progress: BasketProgress | null
  journal: JournalEntry[]
}

export class BasketReadError extends Error {
  constructor(readonly table: string) {
    super(`basket read failed: ${table}`)
    this.name = 'BasketReadError'
  }
}

const legIndexes = (): number[] => Array.from({ length: LEG_COUNT }, (_, i) => i)
const timeout = () => AbortSignal.timeout(BASKET_READ_TIMEOUT_MS)

function rowsOf(table: string, answer: Answer): Row[] {
  if (answer.error || !Array.isArray(answer.data)) throw new BasketReadError(table)
  return answer.data.filter((r): r is Row => r !== null && typeof r === 'object' && !Array.isArray(r))
}

/**
 * The shortfall a leg's row records, while it is current: the keeper's own rule (leg-unfunded.js unfundedReasonOf, which
 * the site cannot import: its module reaches node:fs). Only `unfunded:balance` / `unfunded:allowance`; current while the
 * miss is later than the leg's last fill. The keeper never clears this reason: the next recorded fill (`dca_last_exec`
 * at or after the miss) ends it, and so does a later miss of another kind, which replaces the reason.
 * Equal to the keeper's on every row of read.unfunded.test.ts.
 */
export function unfundedOf(row: Row | null): Unfunded | null {
  const reason = row?.last_infra_miss_reason
  if (typeof reason !== 'string' || !reason.startsWith(UNFUNDED_PREFIX)) return null
  const cause = reason.slice(UNFUNDED_PREFIX.length)
  if (cause !== 'balance' && cause !== 'allowance') return null
  const at = Date.parse(typeof row?.last_infra_miss_at === 'string' ? row.last_infra_miss_at : '')
  if (!Number.isFinite(at)) return null
  const last = Date.parse(typeof row?.dca_last_exec === 'string' ? row.dca_last_exec : '')
  return Number.isFinite(last) && last >= at ? null : cause
}

const asCount = (x: unknown): number | null => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null)

/** The basket's progress on the keeper's timeline; null when the stored row is one the timeline refuses. */
export function progressOf(basket: Row, orders: Row[], journal: Row[], nowS: number): BasketProgress | null {
  let timeline
  try {
    timeline = basketTimeline({
      t0: basket.t0 as number,
      cadence_s: basket.cadence_s as number,
      cycles: basket.cycles as number,
      first_buy: basket.first_buy as FirstBuy,
    })
  } catch {
    return null
  }
  let chunksBought = 0
  let chunksTotal = 0
  for (const i of legIndexes()) {
    chunksTotal += asCount(basket[`leg${i}_n`]) ?? 0
    chunksBought += asCount(legOrderOf(basket, orders, i)?.dca_executed) ?? 0
  }
  const current = timeline.tickAt(nowS)
  const next = current === null ? 0 : current + 1
  return {
    ticksDecided: journal.filter((r) => typeof r.tick === 'number' && r.tick > REFERENCE_TICK).length,
    chunksBought,
    chunksTotal,
    nextTickAt: basket.status === 'active' && next <= timeline.lastTick ? timeline.tickTime(next) : null,
    endsAt: timeline.end,
  }
}

export function journalEntryOf(r: Row): JournalEntry {
  return {
    tick: r.tick,
    decidedAt: r.decided_at,
    prices: legIndexes().map((i) => r[`leg${i}_price`] ?? null),
    priceSources: legIndexes().map((i) => r[`leg${i}_price_source`] ?? null),
    picks: r.picks ?? null,
    idleReason: r.idle_reason ?? null,
  }
}

export function basketReadOf(basket: Row, orders: Row[], journal: Row[], nowS: number): BasketRead {
  const view = basketView(basket, orders)
  return {
    ...view,
    legs: view.legs.map((leg) => {
      const order = legOrderOf(basket, orders, leg.index)
      return {
        ...leg,
        executed: asCount(order?.dca_executed),
        lastFillAt: typeof order?.dca_last_exec === 'string' ? order.dca_last_exec : null,
        stopped: typeof order?.status === 'string' && STOPPED_LEG_STATUSES.includes(order.status),
        unfunded: unfundedOf(order),
      }
    }),
    progress: progressOf(basket, orders, journal, nowS),
    journal: [...journal]
      .sort((a, b) => Number(a.tick) - Number(b.tick))
      .map(journalEntryOf),
  }
}

/** A wallet's baskets on the chain, newest first. Throws BasketReadError when any read fails. */
export async function readBaskets(db: BasketsReadDb, wallet: string, chainId: number, nowS: number): Promise<BasketRead[]> {
  const baskets = rowsOf(
    'baskets',
    await db.from('baskets').select(
      'id, created_at, status, chain_id, wallet, token_in, capital, cadence_s, cycles, t0, first_buy, mode, threshold_bps, stable_leg, band_bps, ' +
      'leg0_token_out, leg0_n, leg0_weight_num, leg0_weight_den, leg0_order_hash, ' +
      'leg1_token_out, leg1_n, leg1_weight_num, leg1_weight_den, leg1_order_hash, ' +
      'leg2_token_out, leg2_n, leg2_weight_num, leg2_weight_den, leg2_order_hash',
    ).eq('wallet', wallet).eq('chain_id', chainId)
      .order('created_at', { ascending: false }).limit(BASKET_READ_LIMIT).abortSignal(timeout()),
  )
  if (baskets.length === 0) return []
  const ids = baskets.map((b) => b.id)
  const [orders, journals] = await Promise.all([
    db.from('orders')
      .select('id, basket_id, order_hash, status, token_out_symbol, amount_in, dca_total, dca_executed, dca_last_exec, last_infra_miss_reason, last_infra_miss_at').in('basket_id', ids).eq('wallet', wallet).abortSignal(timeout())
      .then((answer) => rowsOf('orders', answer)),
    Promise.all(ids.map((id) =>
      db.from('basket_ticks')
        .select('tick, decided_at, leg0_price, leg0_price_source, leg1_price, leg1_price_source, leg2_price, leg2_price_source, picks, idle_reason').eq('basket_id', id)
        .order('tick', { ascending: false }).limit(JOURNAL_LIMIT).abortSignal(timeout())
        .then((answer) => rowsOf('basket_ticks', answer)),
    )),
  ])
  return baskets.map((b, k) => basketReadOf(b, orders.filter((o) => o.basket_id === b.id), journals[k], nowS))
}
