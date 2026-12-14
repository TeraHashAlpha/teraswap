// reconcile.js — ADR-028 §4.7 / goal 150 details B.6: a fill the chain has is never lost to a failed write.
//
// After a transaction is sent, the keeper records the fill with two writes (the order_executions row and the
// order's status / dca_executed). There is NO time limit on them. When one of them fails, or when the
// transaction's receipt could not be read at all (owner answer 4a, 2026-11-30), the order goes on this list.
// At the start of the next cycle, before anything else touches the row, the keeper asks the chain what
// happened to that transaction and records exactly that:
//   1. the transaction's receipt, read again;
//   2. the executor's OrderExecuted events for that order hash in the receipt's block (the fill must be there,
//      under this transaction);
//   3. for a DCA, the executor's own count of executions for that order hash (dcaExecutions).
// Then the same two writes as the live path, both idempotent (the row is keyed by tx_hash; the order patch
// sets absolute values), so a fill is recorded exactly once however many times this runs.
//
// While an order is on the list it is HELD: not scanned, not executed, not expired, not unlocked.
//   - a write that keeps failing is retried every cycle with no limit (the fact is on the chain; only our
//     record of it is late);
//   - a receipt that does not exist yet (the transaction is still pending, or was dropped) holds the order
//     for RECONCILE_MAX_CYCLES cycles, then the order is released and ops is told;
//   - a receipt that says "reverted" records nothing: the order is released (ADR-026: that miss was not
//     counted, the next attempt decides).
//
// In memory: a restart loses the list (the chain still has the fill; list-missing-fills.mjs finds it).
// Pure of I/O: every read and write is injected.

import { buildExecutionRow, decodeOrderExecuted } from "./record-execution.js"
import { resetRetryStateFields } from "./retry-policy.js"

/** Cycles an order is held while its transaction has no receipt (owner answer 4a: 20). */
export const RECONCILE_MAX_CYCLES = 20

export const RECONCILE_FILL = "fill" // the fill was confirmed, a write that records it failed
export const RECONCILE_RECEIPT = "receipt" // the transaction was sent, its receipt could not be read

/** The list of orders whose record is owed, keyed by order id (one transaction per order at a time). */
export function createReconcileList() {
  const entries = new Map()
  return {
    /**
     * @param {{ orderId: string, txHash: string, kind: "fill"|"receipt", execAddress: string, atIso: string, nextBestOut?: string|null, nextBestSource?: string|null, executionNumber?: number }} e
     *   executionNumber: [goal 167 A.3] the fill's own number (a fill found behind the chain's count); else the chain's count
     *   hold: [goal 168c R2-1] true for a leg's found fill with more found fills after it: its patch keeps `executing`
     */
    add(e) {
      entries.set(e.orderId, { ...e, cycles: 0 })
    },
    remove(orderId) {
      entries.delete(orderId)
    },
    has(orderId) {
      return entries.has(orderId)
    },
    ids() {
      return [...entries.keys()]
    },
    entries() {
      return [...entries.values()]
    },
    get size() {
      return entries.size
    },
  }
}

const sameHash = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase()

/**
 * Reconcile ONE entry from the chain. Never throws.
 *
 * deps (every one may throw; a throw is "could not read / write this cycle" and the entry stays):
 *   fetchRow(orderId)                         the order row, fresh; null when there is none
 *   getReceipt(txHash)                        the receipt; null when the chain has none (yet)
 *   getOrderExecutedLogs({ address, orderHash, blockNumber })   the executor's OrderExecuted logs for that hash in that block
 *   readDcaExecutions({ address, orderHash })  the executor's count of executions for that hash
 *   recordExecution(row)                      → { recorded, reason?, error? } (record-execution.js recordExecutionRow)
 *   patchOrder(orderId, patch)                → a Response-like { ok }
 *
 * @returns {Promise<{ done: boolean, outcome: string, executionNumber?: number, status?: string }>}
 *   done true ⇒ the caller removes the entry. Outcomes:
 *     "recorded"    the fill is in order_executions and the order row says what the chain says
 *     "reverted"    the transaction reverted: nothing to record
 *     "gone"        the order row no longer exists
 *     "unresolved"  no receipt (or no fill event) after RECONCILE_MAX_CYCLES cycles: released, ops is told
 *     "pending"     no receipt / no fill event yet (done false)
 *     "unreadable"  the row or the chain could not be read this cycle (done false)
 *     "write-failed" the chain was read, a write did not land (done false; retried with no limit)
 */
export async function reconcileEntry(entry, deps) {
  const waiting = () => {
    entry.cycles++
    return entry.cycles >= RECONCILE_MAX_CYCLES ? { done: true, outcome: "unresolved" } : { done: false, outcome: "pending" }
  }

  let row
  let receipt
  try {
    row = await deps.fetchRow(entry.orderId)
    if (!row) return { done: true, outcome: "gone" }
    receipt = await deps.getReceipt(entry.txHash)
  } catch {
    return { done: false, outcome: "unreadable" }
  }
  if (!receipt) return waiting()
  if (receipt.status !== "success") return { done: true, outcome: "reverted" }

  const decoded = decodeOrderExecuted(receipt.logs, entry.execAddress)
  if (!decoded) return waiting() // a successful transaction with no fill of ours in it: nothing to record yet

  let executionNumber = 1
  let status = "executed"
  const isDca = row.order_type === "dca"
  try {
    const logs = await deps.getOrderExecutedLogs({ address: entry.execAddress, orderHash: decoded.orderHash, blockNumber: receipt.blockNumber })
    if (!Array.isArray(logs) || !logs.some((lg) => sameHash(lg?.transactionHash, entry.txHash))) return waiting()
    if (isDca) {
      const count = Number(await deps.readDcaExecutions({ address: entry.execAddress, orderHash: decoded.orderHash }))
      if (!Number.isInteger(count) || count < 1) return waiting()
      // [goal 167 A.3] A fill found behind the chain's count (the database missed more than one) carries its own
      // number, from its place among the order's fills; never above the chain's count.
      const own = Number.isSafeInteger(entry.executionNumber) && entry.executionNumber >= 1 ? entry.executionNumber : null
      if (own !== null && own > count) return waiting()
      executionNumber = own ?? count
      // [goal 168c R2-1, A123b] `hold`: a Split DCA leg's found fill with more found fills after it keeps the row
      // `executing` (where a restart's boot reconcile reads it) until the last of them is recorded; `active` released it
      // after the first, and a later one held for a failed write then lived only in memory
      status = executionNumber >= Math.max(Number(row.dca_total) || 1, 1) ? "executed" : entry.hold === true ? "executing" : "active"
    }
  } catch {
    return { done: false, outcome: "unreadable" }
  }

  try {
    const rec = await deps.recordExecution(
      buildExecutionRow({ dbOrder: row, txHash: entry.txHash, receipt, decoded, executionNumber, nextBestOut: entry.nextBestOut, nextBestSource: entry.nextBestSource }),
    )
    if (!rec || !(rec.recorded === true || rec.reason === "duplicate")) return { done: false, outcome: "write-failed" }
    // [goal 168c R2-1] a `hold` patch keeps the row's updated_at (its lock): a restart's boot reconcile looks back from
    // it (boot-reconcile.js), as origin/main's does, so its window still holds the latest of the found fills
    const keepsLock = status === "executing"
    const patch = {
      status,
      tx_hash: entry.txHash,
      ...(keepsLock ? {} : { updated_at: entry.atIso }),
      ...resetRetryStateFields(),
      ...(isDca ? { dca_executed: executionNumber, dca_last_exec: entry.atIso } : {}),
      ...(status === "executed" ? { executed_at: entry.atIso } : {}),
    }
    const res = await deps.patchOrder(entry.orderId, patch)
    if (!res || res.ok !== true) return { done: false, outcome: "write-failed" }
  } catch {
    return { done: false, outcome: "write-failed" }
  }
  return { done: true, outcome: "recorded", executionNumber, status }
}
