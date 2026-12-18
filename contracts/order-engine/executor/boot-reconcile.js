// boot-reconcile.js — goal 150b R3.5 / audit A114 S-1: a restart never loses a fill's record, and never unlocks a row
// whose fill the chain may hold.
//
// The execution path locks a row (`executing`), sends a transaction, waits for its receipt and then writes the fill
// (reconcile.js covers a write that fails). A process that dies between the send and those writes (a crash, a kill,
// the process manager's memory restart) leaves the row `executing`, and its in-memory reconcile list dies with it.
// Before this, the next process unlocked such a row back to `active` after 60 s (unlockStaleOrders): the fill was on
// the chain and never recorded (A114: "chain filled, DB ends expired").
//
// Now, in a new process, BEFORE any unlock can touch them:
//   1. every row of this chain found `executing` is read (one read; while it has not succeeded, no unlock runs at all);
//   2. the executor's OrderExecuted events for those orders' hashes are read from the chain, from shortly before the
//      earliest lock to the latest block, in chunks (BOOT_LOG_CHUNK blocks, at most BOOT_LOG_CHUNKS_PER_CYCLE calls per
//      cycle; a chunk that fails is asked once more at half its size, then the cycle stops where it was);
//   3. a row whose fill is found goes to the reconcile list (reconcile.js) with that transaction: the existing reconcile
//      reads its receipt and records it, exactly once (the execution row is keyed by tx_hash, the order patch sets
//      absolute values);
//   4. a row with no fill: if this keeper's wallet still has a transaction pending (pending nonce above the latest), the
//      row stays held and the new blocks are read next cycle; otherwise it is released to the normal flow (the 60 s
//      stale-lock rule then unlocks it);
//   5. while this is not done the rows stay held; after RECONCILE_MAX_CYCLES cycles it is given up: every row still held
//      is released and the caller alerts ops.
//
// [goal 184b §2, audit A127 S-2] Also, when the caller gives `readMarked`: the rows whose status is someone else's (a
// cancel, an expiry, ...) written while the keeper's transaction was out, and whose receipt could not be read (the keeper
// kept that status and wrote only its miss: executor.js moveOrderStatus). The fill those hold lived only in the dead
// process's reconcile list; on 943e2bac nothing read them again. Their window starts shortly before the earlier of their
// last update and their miss (`last_infra_miss_at`), never later; they are looked up exactly as the executing rows are.
//
// Pure of I/O: every read is injected. In memory, for one process; it runs once, at the start.

import { RECONCILE_MAX_CYCLES } from "./reconcile.js"

/** How far before the earliest lock the events are read from (a clock skew and the lock-to-send time). */
export const BOOT_LOOKBACK_MARGIN_S = 600
/** Blocks per eth_getLogs call. */
export const BOOT_LOG_CHUNK = 10_000
/** eth_getLogs calls per cycle at most (the rest continue next cycle). */
export const BOOT_LOG_CHUNKS_PER_CYCLE = 20
/** The shortest block time of a chain, in seconds: the lookback in blocks is estimated with it (never too short). */
export const MIN_BLOCK_TIME_S = Object.freeze({ 1: 12, 8453: 2, 42161: 0.25 })
const DEFAULT_MIN_BLOCK_TIME_S = 0.25

const lower = (v) => (typeof v === "string" ? v.toLowerCase() : "")

/**
 * @param {{ chainId: number, maxCycles?: number, chunk?: number, chunksPerCycle?: number }} p
 */
export function createBootReconcile({ chainId, maxCycles = RECONCILE_MAX_CYCLES, chunk = BOOT_LOG_CHUNK, chunksPerCycle = BOOT_LOG_CHUNKS_PER_CYCLE }) {
  let done = false
  let read = false
  let cycles = 0
  /** id -> { orderHash, address, fill? } for the rows still held */
  const held = new Map()
  let earliestLockSec = Infinity
  let cursor = null // the next block to read (bigint)
  let toBlock = null // the latest block of the current pass (bigint); null: ask for it
  const minBlockTime = MIN_BLOCK_TIME_S[chainId] ?? DEFAULT_MIN_BLOCK_TIME_S

  return {
    done: () => done,
    /** null while the executing rows have not been read (nothing may be unlocked); else the ids still held. */
    heldIds: () => (done ? new Set() : read ? new Set(held.keys()) : null),
    /** For tests. */
    state: () => ({ done, read, cycles, held: [...held.keys()], cursor, toBlock }),

    /**
     * One cycle's work. Never throws.
     * deps:
     *   readExecuting()                               this chain's rows in status `executing` (whole rows)
     *   readMarked()                                  optional [goal 184b §2]: rows with another party's status whose fill
     *                                                 may be unrecorded (whole rows); a failure is a failure of the first read
     *   target(row)                                   { orderHash, address } of the order the row signs, or null
     *   getBlockNumber()                              the latest block (bigint or number)
     *   getLogs({ address, orderHashes, fromBlock, toBlock })   the executor's OrderExecuted logs for those hashes
     *   pendingTransactions()                         how many of this keeper's transactions are not mined yet
     *   nowSec()
     * @returns {Promise<{ fills: { orderId: string, txHash: string, execAddress: string, blockNumber?: bigint, logIndex?: number }[], released: string[], readErrors: number, outcome: string }>}
     *   outcome: "done" | "pending" (more blocks to read next cycle) | "waiting" (a transaction of ours is pending) |
     *            "error" (a read failed; held, tried again next cycle) | "unresolved" (given up after maxCycles: `released`
     *            are the rows never proven filled or not)
     */
    async step(deps) {
      const fills = []
      const released = []
      let readErrors = 0
      const out = (outcome) => ({ fills, released, readErrors, outcome })
      const giveUpIfDue = (outcome) => {
        if (cycles < maxCycles) return out(outcome)
        done = true
        released.push(...held.keys())
        held.clear()
        return out("unresolved")
      }
      if (done) return out("done")
      cycles++

      // 1. The rows left `executing`.
      if (!read) {
        let rows
        let marked = [] // [goal 184b §2]
        try {
          rows = await deps.readExecuting()
          if (!Array.isArray(rows)) throw new Error("the executing rows are not a list")
          if (typeof deps.readMarked === "function") {
            marked = await deps.readMarked()
            if (!Array.isArray(marked)) throw new Error("the marked rows are not a list")
          }
        } catch {
          readErrors++
          return giveUpIfDue("error")
        }
        read = true
        const hold = (row, sinceMs) => {
          let t = null
          try {
            t = deps.target(row)
          } catch {
            t = null
          }
          if (!t || !t.orderHash || !t.address) {
            released.push(row.id) // no order the path could have sent (no usable order_data): nothing to find
            return
          }
          earliestLockSec = Math.min(earliestLockSec, Number.isFinite(sinceMs) ? Math.floor(sinceMs / 1000) : 0)
          held.set(row.id, { orderHash: lower(t.orderHash), address: t.address, fill: null })
        }
        for (const row of rows) {
          if (!row || typeof row.id !== "string") continue
          hold(row, Date.parse(row.updated_at ?? ""))
        }
        for (const row of marked) {
          if (!row || typeof row.id !== "string" || held.has(row.id) || released.includes(row.id)) continue
          // [goal 184b §2] from the earlier of its last update and its miss: the transaction went out before the miss
          const times = [Date.parse(row.updated_at ?? ""), Date.parse(row.last_infra_miss_at ?? "")].filter(Number.isFinite)
          hold(row, times.length > 0 ? Math.min(...times) : Number.NaN)
        }
        if (held.size === 0) {
          done = true
          return out("done")
        }
      }

      // 2. The block range of this pass.
      if (toBlock === null) {
        try {
          const latest = BigInt(await deps.getBlockNumber())
          if (cursor === null) {
            const back = BigInt(Math.ceil((Math.max(0, deps.nowSec() - earliestLockSec) + BOOT_LOOKBACK_MARGIN_S) / minBlockTime))
            cursor = latest > back ? latest - back : 0n
          }
          toBlock = latest
        } catch {
          readErrors++
          return giveUpIfDue("error")
        }
      }

      // 3. The events, chunk by chunk, for every executor the held rows name.
      const byAddress = new Map()
      for (const h of held.values()) {
        const key = lower(h.address)
        if (!byAddress.has(key)) byAddress.set(key, { address: h.address, hashes: new Set() })
        byAddress.get(key).hashes.add(h.orderHash)
      }
      let calls = 0
      while (cursor <= toBlock && calls < chunksPerCycle) {
        let size = BigInt(chunk)
        let end = cursor + size - 1n > toBlock ? toBlock : cursor + size - 1n
        let logs = null
        for (let attempt = 0; attempt < 2 && logs === null; attempt++) {
          try {
            const got = []
            for (const { address, hashes } of byAddress.values()) {
              calls++
              const part = await deps.getLogs({ address, orderHashes: [...hashes], fromBlock: cursor, toBlock: end })
              if (!Array.isArray(part)) throw new Error("the logs are not a list")
              got.push(...part)
            }
            logs = got
          } catch {
            readErrors++
            // a provider's range limit: once more from the same block, half the size
            size = size / 2n > 0n ? size / 2n : 1n
            end = cursor + size - 1n > toBlock ? toBlock : cursor + size - 1n
          }
        }
        if (logs === null) return giveUpIfDue("error")
        for (const lg of logs) {
          const hash = lower(lg?.topics?.[1])
          for (const h of held.values()) {
            if (h.orderHash !== hash || lower(lg.address) !== lower(h.address)) continue
            if (!h.fill || BigInt(lg.blockNumber ?? 0) > BigInt(h.fill.blockNumber ?? 0)) h.fill = { txHash: lg.transactionHash, blockNumber: lg.blockNumber, logIndex: lg.logIndex }
          }
        }
        cursor = end + 1n
      }
      if (cursor <= toBlock) return giveUpIfDue("pending")

      // 4. This pass reached its latest block: every row with a fill goes to the reconcile list.
      for (const [id, h] of [...held]) {
        if (h.fill && typeof h.fill.txHash === "string") {
          // [goal 168d R3-1] with its place on the chain (block, log index): a Split DCA leg's boot search orders its fills by it
          fills.push({ orderId: id, txHash: h.fill.txHash, execAddress: h.address, blockNumber: h.fill.blockNumber, ...(Number.isSafeInteger(h.fill.logIndex) ? { logIndex: h.fill.logIndex } : {}) })
          held.delete(id)
        }
      }
      if (held.size === 0) {
        done = true
        return out("done")
      }
      // 5. Rows with no fill: is a transaction of ours still pending (sent, not mined)? Then read the next blocks too.
      toBlock = null
      let pending
      try {
        pending = Number(await deps.pendingTransactions())
        if (!Number.isFinite(pending)) throw new Error("not a number")
      } catch {
        readErrors++
        return giveUpIfDue("error")
      }
      if (pending > 0) return giveUpIfDue("waiting")
      done = true
      released.push(...held.keys())
      held.clear()
      return out("done")
    },
  }
}
