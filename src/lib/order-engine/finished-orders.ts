/**
 * [fix/dca-finished-order-shown-incomplete] The server row is the truth for an order's status and fill count (goal 154).
 *
 * The browser keeps its own copy of each order (`teraswap_orders_v4`). On origin/main that copy was corrected only by SIGNED reads
 * (the list at load, the by-hash poll); with no read signature in the session both came back empty and the copy was shown as fact,
 * and once the copy said `cancelled` nothing asked again. The owner's DCA stayed "1 of 3 buys" with a Cancel button while the
 * database held it `executed`, 3 of 3.
 *
 * Pure decisions only (useOrderEngine does the reads): which DB statuses are finished and how a server row overwrites a copy. The
 * words the screens print are in ./finished-copy.ts (no runtime imports, so a component can take them without this module's).
 */
import type { AutonomousOrder, AutonomousOrderStatus } from './types'
import type { OrderRow } from './supabase'
import { PUBLIC_ORDER_STATUSES } from './read-auth'
import { isLiveOrderStatus } from './executions-client'

/** A bytes32 order hash, as the by-hash reads take it (route.ts ORDER_HASH_RE). Legacy UUID hashes cannot be asked about. */
export const ORDER_HASH_RE = /^0x[0-9a-fA-F]{64}$/

/** Map DB status strings to UI status strings. DB uses 'executed'/'failed', UI uses 'filled'/'error'. (Was useOrderEngine's.) */
export function mapDbStatus(dbStatus: string): AutonomousOrderStatus {
  if (dbStatus === 'executed') return 'filled'
  if (dbStatus === 'failed') return 'error'
  return dbStatus as AutonomousOrderStatus
}

/** A DB status no keeper or user action leaves again: the same set the routes serve without a read signature. */
export function isServerFinished(dbStatus: string): boolean {
  return PUBLIC_ORDER_STATUSES.has(dbStatus)
}

export interface AppliedRows {
  /** `prev` itself when no row changed anything (no re-render, no write). */
  orders: AutonomousOrder[]
  /** Orders this answer moved from a live status into `filled` (the fill event fires for these, as the poll always did). */
  filled: Array<{ id: string; txHash: string; chainId?: number }>
}

/** No copy is held cancelled against a live row: the default of the two functions below. */
const NONE: ReadonlySet<string> = new Set()

/**
 * Overwrite each copy that has a server row with that row's status, fill count, tx hash, amount out, error and execution time,
 * whatever the copy said; a copy cancelled here keeps `cancelled` against a row that is still live only when its hash is in
 * `keepCancelled` (below). Copies with no row in `rows` are left exactly as they were.
 */
export function applyServerRows(
  prev: AutonomousOrder[],
  rows: readonly OrderRow[],
  keepCancelled: ReadonlySet<string> = NONE,
): AppliedRows {
  if (rows.length === 0) return { orders: prev, filled: [] }
  const byHash = new Map(rows.map((r) => [r.order_hash, r]))
  const filled: AppliedRows['filled'] = []
  let changed = false
  const next = prev.map((current) => {
    const row = byHash.get(current.orderHash)
    if (!row) return current
    // [R2, A115 S-2] A copy cancelled here keeps `cancelled` against a LIVE row only when the chain says the order is cancelled
    // (keepCancelled: useOrderEngine's chain read, chain-cancelled.ts; or a cancel this tab sent less than a minute ago, owner
    // answer 3). confirmCancel writes `cancelled` once the wallet returns the transaction's hash, with no receipt, and the row can
    // stay live after that (cancelOrderInSupabase skips its PATCH without a read signature, the keeper never writes `cancelled`):
    // trusting the copy alone showed "Cancelled" for a cancel that never landed, while the keeper kept buying. Otherwise the
    // live row wins, and Cancel is offered. Its fill count and the other fields are the server's either way.
    const keep = current.status === 'cancelled' && !isServerFinished(row.status as string) && keepCancelled.has(current.orderHash)
    const status = keep ? current.status : mapDbStatus(row.status as string)
    const executedAt = row.executed_at ? new Date(row.executed_at).getTime() : current.executedAt
    // [round 3, T1, A115b R2-1] The row's id replaces the copy's own (confirmOrder's crypto.randomUUID) the first time a read sees
    // the row: one order, one id, as the signed list at load already gives it (rowToOrder).
    const id = row.id || current.id
    const same =
      current.id === id &&
      current.status === status &&
      current.dcaExecuted === row.dca_executed &&
      current.txHash === row.tx_hash &&
      current.amountOut === row.amount_out &&
      current.error === row.error &&
      current.executedAt === executedAt
    if (same) return current
    changed = true
    if (status === 'filled' && isLiveOrderStatus(current.status)) {
      filled.push({ id, txHash: row.tx_hash ?? '', chainId: current.chainId })
    }
    return { ...current, id, status, dcaExecuted: row.dca_executed, txHash: row.tx_hash, amountOut: row.amount_out, error: row.error, executedAt }
  })
  return { orders: changed ? next : prev, filled }
}

/**
 * The signed list read at load (and after "Sign to view") replaces the copies with the server's rows. The same rule as
 * applyServerRows holds there: a copy cancelled here keeps `cancelled` while its row is still live only when its hash is in
 * `keepCancelled` (the chain confirmed it); the rest is the row's.
 */
export function keepCancelledCopies(
  prev: readonly AutonomousOrder[],
  remote: AutonomousOrder[],
  keepCancelled: ReadonlySet<string> = NONE,
): AutonomousOrder[] {
  const cancelled = new Set(prev.filter((o) => o.status === 'cancelled' && keepCancelled.has(o.orderHash)).map((o) => o.orderHash))
  if (cancelled.size === 0) return remote
  return remote.map((o) => (isLiveOrderStatus(o.status) && cancelled.has(o.orderHash) ? { ...o, status: 'cancelled' } : o))
}

/** [R2] The copies cancelled here whose server row is still live: the chain decides those (useOrderEngine). */
export function cancelledAgainstLive(copies: readonly AutonomousOrder[], rows: readonly OrderRow[]): AutonomousOrder[] {
  const live = new Set(rows.filter((r) => !isServerFinished(r.status as string)).map((r) => r.order_hash))
  return copies.filter((o) => o.status === 'cancelled' && live.has(o.orderHash))
}
