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

/** [goal 187 §2] The miss reason the failed path writes when a sent transaction's receipt could not be read. */
const RECEIPT_UNAVAILABLE = "receipt-unavailable"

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
     *   numberAtBlock: [goal 168d R3-1] a Split DCA leg's fill with no number of its own (the boot reconcile's, the boot
     *     search's give-up): numbered from the chain at its own block, never by the count read when the write lands
     *   recount: [goal 168d R3-1] a Split DCA leg's fill found by a boot path: the last of them (no `hold`) reads the
     *     executor's count too; a count beyond the row after this fill (fills made later, by another executor) keeps the
     *     row `executing` and the result carries `chainAhead` (that count) and `row` (the row after the patch)
     *   numberIfUnread: [goal 168e R4-4] a numberAtBlock fill of a leg's boot search that gave up: when its block's state
     *     is not served, this number (the executor's count read at the boot that found it: origin/main's number for it)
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
 *   readDcaExecutions({ address, orderHash, blockNumber? })  the executor's count of executions for that hash (at
 *                                             that block when one is given: [goal 168d R3-1] numberAtBlock)
 *   recordExecution(row)                      → { recorded, reason?, error? } (record-execution.js recordExecutionRow)
 *   patchOrder(orderId, patch)                → a Response-like { ok }
 *
 * @returns {Promise<{ done: boolean, outcome: string, executionNumber?: number, status?: string }>}
 *   done true ⇒ the caller removes the entry. Outcomes:
 *     "recorded"    the fill is in order_executions and the order row says what the chain says ([goal 168d R3-1]
 *                   `counted`: a numberAtBlock fill the row already counts; its execution row only, the row not patched)
 *     "reverted"    the transaction reverted: nothing to record
 *     "gone"        the order row no longer exists
 *     "unresolved"  no receipt (or no fill event) after RECONCILE_MAX_CYCLES cycles: released, ops is told
 *     "pending"     no receipt / no fill event yet (done false)
 *     "unreadable"  the row or the chain could not be read this cycle (done false)
 *     "write-failed" the chain was read, a write did not land (done false; retried with no limit)
 *     "moved"       [goal 168e R4-4] a numberAtBlock fill whose block's state the node does not serve, with the chain two
 *                   or more fills beyond the row (done false, nothing written; `chainCount`, `row`, `blockNumber`,
 *                   `logIndex`: executor.js hands the row to a leg boot search)
 *   [goal 168e R4-4] `numberedNow`: a numberAtBlock fill numbered by the count now (its block's state not served)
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
  let counted = false
  let numberedNow = false // [goal 168e R4-4] a numberAtBlock fill numbered by the count now (its block's state not served)
  let chainAhead = null // [goal 168d R3-1] `recount`: the executor's count, when beyond the row after this fill
  const isDca = row.order_type === "dca"
  try {
    const logs = await deps.getOrderExecutedLogs({ address: entry.execAddress, orderHash: decoded.orderHash, blockNumber: receipt.blockNumber })
    if (!Array.isArray(logs) || !logs.some((lg) => sameHash(lg?.transactionHash, entry.txHash))) return waiting()
    if (isDca) {
      // [goal 167 A.3] A fill found behind the chain's count (the database missed more than one) carries its own
      // number, from its place among the order's fills; never above the chain's count.
      const own = Number.isSafeInteger(entry.executionNumber) && entry.executionNumber >= 1 ? entry.executionNumber : null
      if (own === null && entry.numberAtBlock === true) {
        // [goal 168d R3-1, A123c] A Split DCA leg's fill with no number of its own: the executor's count AT ITS OWN BLOCK
        // (the receipt's), less this order's fills later in that block, is its place on the chain. Never the count read
        // now when that one answers: a fill made since by another executor would give it that fill's number.
        const mine = logs.find((lg) => sameHash(lg?.transactionHash, entry.txHash))
        const later = logs.filter((lg) => Number(lg?.logIndex) > Number(mine?.logIndex)).length
        let atBlock = null
        try {
          atBlock = Number(await deps.readDcaExecutions({ address: entry.execAddress, orderHash: decoded.orderHash, blockNumber: receipt.blockNumber }))
        } catch {
          atBlock = null
        }
        executionNumber = atBlock === null ? null : atBlock - later
        if (!Number.isSafeInteger(executionNumber) || executionNumber < 1) {
          // [goal 168e R4-4, A123d] That read is an improvement when the node serves it, never a requirement. A node
          // without archive state (it keeps about its last 128 blocks) refuses it, and on dc887eba the fill was then held
          // for good where origin/main records it (main numbers it by the count now and reads no past block). Whatever
          // made it fail, the count now decides (a throw here: "unreadable", as any read):
          //   - the fill is the row's own last recorded one: the row's number (counted, never patched);
          //   - `numberIfUnread` (the boot search's give-up): that number, the executor's count read at the boot that found
          //     the fill (what origin/main numbers it by, at its boot); never a number the row counts, never above the count now;
          //   - the chain counts exactly one fill beyond the row: this fill, the only one the row misses;
          //   - else the chain moved further: "moved", nothing written (executor.js hands the row to a leg boot search:
          //     its fills from the logs, by position; its give-up records this one under the count now).
          const now = Number(await deps.readDcaExecutions({ address: entry.execAddress, orderHash: decoded.orderHash }))
          if (!Number.isSafeInteger(now) || now < 1) return waiting()
          const rowCount = Number(row.dca_executed)
          if (sameHash(entry.txHash, row.tx_hash) && Number.isSafeInteger(rowCount) && rowCount >= 1) executionNumber = rowCount
          else if (Number.isSafeInteger(entry.numberIfUnread)) {
            executionNumber = entry.numberIfUnread
            if (!(executionNumber > rowCount) || executionNumber > now) return waiting()
          } else if (now === rowCount + 1) executionNumber = now
          else return { done: false, outcome: "moved", chainCount: now, row, blockNumber: receipt.blockNumber, ...(Number.isSafeInteger(Number(mine?.logIndex)) ? { logIndex: Number(mine.logIndex) } : {}) }
          if (!Number.isSafeInteger(executionNumber) || executionNumber < 1) return waiting()
          numberedNow = true
          if (entry.recount === true) chainAhead = now
        }
        // the row already counts it (its own last fill, or an older one): its execution row is written (idempotent, by
        // transaction), the row is never patched back to an older fill
        counted = executionNumber <= Number(row.dca_executed)
      } else {
        const count = Number(await deps.readDcaExecutions({ address: entry.execAddress, orderHash: decoded.orderHash }))
        if (!Number.isInteger(count) || count < 1) return waiting()
        if (own !== null && own > count) return waiting()
        executionNumber = own ?? count
        if (entry.recount === true) chainAhead = count
      }
      // [goal 168c R2-1, A123b] `hold`: a Split DCA leg's found fill with more found fills after it keeps the row
      // `executing` (where a restart's boot reconcile reads it) until the last of them is recorded; `active` released it
      // after the first, and a later one held for a failed write then lived only in memory
      status = executionNumber >= Math.max(Number(row.dca_total) || 1, 1) ? "executed" : entry.hold === true ? "executing" : "active"
      // [goal 168d R3-1] `recount`: the last fill a boot path found. The executor's count now (read above, or here) beyond
      // the row after it: fills were made after it (by another executor, while the row was held). The row stays
      // `executing` and the keeper records them from the chain, by transaction (executor.js legRecount); released here,
      // a basket over or a cancel would leave them unrecorded (origin/main counted them: it numbered the found fill by
      // that count). A failed read: "unreadable", nothing written, read again next cycle.
      if (entry.recount === true && entry.hold !== true && status !== "executed") {
        if (chainAhead === null) chainAhead = Number(await deps.readDcaExecutions({ address: entry.execAddress, orderHash: decoded.orderHash }))
        const after = counted ? Number(row.dca_executed) : executionNumber
        if (Number.isSafeInteger(chainAhead) && chainAhead > after) {
          if (!counted) status = "executing"
        } else chainAhead = null
      } else chainAhead = null
    }
  } catch {
    return { done: false, outcome: "unreadable" }
  }

  const how = numberedNow ? { numberedNow: true } : {} // [goal 168e R4-4]
  try {
    const rec = await deps.recordExecution(
      buildExecutionRow({ dbOrder: row, txHash: entry.txHash, receipt, decoded, executionNumber, nextBestOut: entry.nextBestOut, nextBestSource: entry.nextBestSource }),
    )
    if (!rec || !(rec.recorded === true || rec.reason === "duplicate")) return { done: false, outcome: "write-failed" }
    if (counted) return { done: true, outcome: "recorded", executionNumber, status: null, counted: true, ...how, ...(chainAhead !== null ? { chainAhead, row } : {}) }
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
      // [goal 187 §2, audit A127b R2-1] The receipt-unavailable mark (retry-policy.js `infra("receipt-unavailable")`, written
      // by the failed path after the hold, so a few milliseconds AFTER entry.atIso) is cleared in this same write: its fill
      // is recorded now. Kept, its time stayed later than the dca_last_exec written here (entry.atIso), so a restart within
      // 48 h looked the row up again (executor.js fillLostToReceipt), wrote dca_last_exec again and said "is recorded now",
      // and every such row took one of the boot read's 100 places. The row read above says whether it carries the mark: no
      // extra request. A database without the two columns: patchOrderRow sends the patch without them (ADR-026).
      ...(row.last_infra_miss_reason === RECEIPT_UNAVAILABLE ? { last_infra_miss_reason: null, last_infra_miss_at: null } : {}),
    }
    const res = await deps.patchOrder(entry.orderId, patch)
    if (!res || res.ok !== true) return { done: false, outcome: "write-failed" }
    if (chainAhead !== null) return { done: true, outcome: "recorded", executionNumber, status, ...how, chainAhead, row: { ...row, ...patch } } // [goal 168d R3-1]
  } catch {
    return { done: false, outcome: "write-failed" }
  }
  return { done: true, outcome: "recorded", executionNumber, status, ...how }
}
