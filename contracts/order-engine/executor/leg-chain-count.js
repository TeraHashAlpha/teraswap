// leg-chain-count.js — goal 167 A: a Split DCA leg's stored pick is never sent twice.
//
// A leg's pick is checked against the DATABASE's count of its fills (basket-legs.js legRefusal). The database can be
// behind the chain: a transaction was sent, its receipt could not be read, and the process restarted before the next
// cycle (audit A121: the hold for reconcile lived in memory, the boot reconcile reads only rows left `executing`).
// So, immediately before a leg's transaction is sent, with the row locked, the V3 executor's own count for the order
// (`dcaExecutions(orderHash)`) is read and compared with the pick's count:
//   equal         the transaction is sent;
//   chain higher  nothing is sent; the fills the database misses are found on the chain (the executor's OrderExecuted
//                 logs of that order hash) and recorded through the reconcile path (reconcile.js), exactly once each;
//   chain lower   nothing is sent this cycle; one log line; one alert per order and process;
//   no answer     (an error, or no answer within LEG_CHAIN_READ_TIMEOUT_MS) nothing is sent this cycle; nothing is
//                 counted on the 8-miss ladder; the pick stays due in its tick.
//
// The search for the missing fills reads the order's logs from the block its last recorded fill was MINED in (the row's
// `tx_hash`, its receipt read once when the search starts) to the latest block: the next fill cannot be older than the
// last one recorded, and that fill's own log is in the range, so the fills after it are the missing ones. [goal 168
// S-2, A122] Not from `dca_last_exec`: that is when the fill was RECORDED, which for a fill recorded from the chain is
// the time of the search that found it, hours after it was mined. A row with no `tx_hash` (no fill recorded) starts from
// shortly before its `created_at`; a `tx_hash` with no receipt does too (wider, never narrower); a row with no
// `tx_hash` and fills recorded (not written by this keeper) keeps the time it was recorded, as before.
// 10 000 blocks per call, at most 20 calls per cycle; a longer range goes on next cycle from where it
// stopped. A range that reached its end without exactly the fills the database misses records nothing (`incomplete`).
//
// [goal 168d R3-1] createCountSearch: the fills made after a row's last recorded fill, found with no ranged log read (the
// executor's count at a block, bisected, and one block's log), for a leg the boot path holds (executor.js legRecount).
//
// Pure of I/O: every read is injected.

import { BOOT_LOG_CHUNK, BOOT_LOG_CHUNKS_PER_CYCLE, BOOT_LOOKBACK_MARGIN_S, MIN_BLOCK_TIME_S } from "./boot-reconcile.js"

/** The chain count read's own limit: no answer within it is a failed read. */
export const LEG_CHAIN_READ_TIMEOUT_MS = 5_000

const DEFAULT_MIN_BLOCK_TIME_S = 0.25
const lower = (v) => (typeof v === "string" ? v.toLowerCase() : "")

/**
 * @param {{ chainCount: unknown, pickCount: unknown }} p
 * @returns {"send"|"ahead"|"behind"|"unread"} `unread`: either count is not a whole number
 */
export function legChainVerdict({ chainCount, pickCount }) {
  if (!Number.isSafeInteger(chainCount) || !Number.isSafeInteger(pickCount) || chainCount < 0 || pickCount < 0) return "unread"
  if (chainCount > pickCount) return "ahead"
  if (chainCount < pickCount) return "behind"
  return "send"
}

/**
 * The fills the database misses, each with its execution number, from the order's OrderExecuted logs read since its
 * last recorded fill. The logs after the row's own transaction (`rowTxHash`; all of them when it is not among them)
 * are the missing ones, in chain order; there must be exactly `chainCount - rowCount` of them.
 * @returns {{ fills: { txHash: string, executionNumber: number }[] } | { fills: null, found: number, need: number }}
 */
export function missingFills({ logs, rowTxHash, rowCount, chainCount }) {
  const need = chainCount - rowCount
  const seen = new Set()
  const sorted = []
  for (const lg of Array.isArray(logs) ? logs : []) {
    const tx = lower(lg?.transactionHash)
    if (!tx || seen.has(tx)) continue
    seen.add(tx)
    sorted.push(lg)
  }
  sorted.sort((a, b) => {
    const ba = BigInt(a.blockNumber ?? 0)
    const bb = BigInt(b.blockNumber ?? 0)
    if (ba !== bb) return ba < bb ? -1 : 1
    return Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0)
  })
  const at = rowTxHash ? sorted.findIndex((lg) => lower(lg.transactionHash) === lower(rowTxHash)) : -1
  const after = sorted.slice(at + 1)
  if (need < 1 || after.length !== need) return { fills: null, found: after.length, need }
  return { fills: after.map((lg, k) => ({ txHash: lg.transactionHash, executionNumber: rowCount + 1 + k })) }
}

/**
 * The searches in progress, one per order, across cycles (in memory: a restart starts them again).
 * @param {{ chainId: number, chunk?: number, chunksPerCycle?: number }} p
 */
export function createFillSearch({ chainId, chunk = BOOT_LOG_CHUNK, chunksPerCycle = BOOT_LOG_CHUNKS_PER_CYCLE }) {
  const minBlockTime = MIN_BLOCK_TIME_S[chainId] ?? DEFAULT_MIN_BLOCK_TIME_S
  const searches = new Map() // orderId -> { key, cursor, toBlock, logs }
  return {
    has: (orderId) => searches.has(orderId),
    forget: (orderId) => searches.delete(orderId),
    get size() {
      return searches.size
    },
    /**
     * One cycle's part of the search for `orderId`. Never throws.
     * want: { fromSec, rowTxHash, rowCount, chainCount, createdSec }   fromSec: the time the range starts from (before
     *   the margin) when the row has no transaction; createdSec: the row's creation, when its transaction has no receipt
     * deps: getBlockNumber(), getLogs({ fromBlock, toBlock }) (this order's OrderExecuted logs), nowSec(),
     *   blockOf(txHash) (the block of the row's transaction; null when the chain has no receipt for it)
     * @returns {Promise<{ outcome: "found", fills: { txHash: string, executionNumber: number }[], calls: number }
     *   | { outcome: "pending"|"error", calls: number } | { outcome: "incomplete", found: number, need: number, calls: number }>}
     */
    async step(orderId, want, deps) {
      const key = `${want.rowCount}:${want.chainCount}:${lower(want.rowTxHash)}`
      let s = searches.get(orderId)
      if (!s || s.key !== key) {
        s = { key, cursor: null, toBlock: null, logs: [] }
        searches.set(orderId, s)
      }
      let calls = 0
      if (s.toBlock === null) {
        try {
          calls++
          const latest = BigInt(await deps.getBlockNumber())
          // [goal 168 S-2] from the block the row's last fill was mined in (one receipt read, when the search starts)
          let mined = null
          let fromSec = want.fromSec
          if (want.rowTxHash) {
            calls++
            const block = await deps.blockOf(want.rowTxHash)
            if (block !== null && block !== undefined) mined = BigInt(block)
            else fromSec = Number.isFinite(want.createdSec) ? Math.min(want.createdSec, want.fromSec) : want.fromSec
          }
          const back = BigInt(Math.ceil((Math.max(0, deps.nowSec() - fromSec) + BOOT_LOOKBACK_MARGIN_S) / minBlockTime))
          s.cursor = mined !== null ? (mined < latest ? mined : latest) : latest > back ? latest - back : 0n
          s.toBlock = latest
        } catch {
          return { outcome: "error", calls }
        }
      }
      let chunks = 0
      while (s.cursor <= s.toBlock && chunks < chunksPerCycle) {
        let size = BigInt(chunk)
        let end = s.cursor + size - 1n > s.toBlock ? s.toBlock : s.cursor + size - 1n
        let got = null
        for (let attempt = 0; attempt < 2 && got === null; attempt++) {
          chunks++
          calls++
          try {
            const part = await deps.getLogs({ fromBlock: s.cursor, toBlock: end })
            if (!Array.isArray(part)) throw new Error("the logs are not a list")
            got = part
          } catch {
            // a provider's range limit: once more from the same block, half the size
            size = size / 2n > 0n ? size / 2n : 1n
            end = s.cursor + size - 1n > s.toBlock ? s.toBlock : s.cursor + size - 1n
          }
        }
        if (got === null) return { outcome: "error", calls }
        s.logs.push(...got)
        s.cursor = end + 1n
      }
      if (s.cursor <= s.toBlock) return { outcome: "pending", calls }
      searches.delete(orderId)
      const m = missingFills({ logs: s.logs, rowTxHash: want.rowTxHash, rowCount: want.rowCount, chainCount: want.chainCount })
      return m.fills ? { outcome: "found", fills: m.fills, calls } : { outcome: "incomplete", found: m.found, need: m.need, calls }
    },
  }
}

/** [goal 168d R3-1] The reads of one step of a count search, at most: a longer search goes on next cycle from there. */
export const COUNT_SEARCH_READS_PER_CYCLE = 32

/**
 * [goal 168d R3-1, A123c] The fills of an order made AFTER its row's last recorded fill, found with NO ranged log read:
 * by the V3 executor's count of the order at a block (the chain's state at that block) and the logs of one block. For
 * each number from `rowCount + 1` to the count at the latest block, the first block whose count reaches it (a bisection
 * between the block of the row's fill and the latest block), then that block's log of the order: the fill's transaction;
 * its number is that count, its place on the chain. The executor refuses a second fill of an order within its interval
 * (dcaInterval > 0), so one block never holds two fills of one order. A block holding any other number of the order's
 * logs, a row's fill whose block does not count `rowCount`, or a row's fill with no receipt stops the search
 * (`incomplete`, never a number by guess). A read that fails: `error`, the progress kept (the next step goes on from it).
 * In memory, one search per order; `want` changing (the row moved) starts it again.
 */
export function createCountSearch({ readsPerCycle = COUNT_SEARCH_READS_PER_CYCLE } = {}) {
  const searches = new Map() // orderId -> { key, toBlock, toCount, k, lo, hi, fills }
  return {
    has: (orderId) => searches.has(orderId),
    forget: (orderId) => searches.delete(orderId),
    /**
     * One cycle's part of the count search for `orderId`. Never throws.
     * want: { rowTxHash, rowCount }   the row's last recorded fill and its number
     * deps: getBlockNumber(), blockOf(txHash) (null: the chain has no receipt for it), countAt(block) (the executor's
     *   count of the order at that block), logsAt(block) (the order's OrderExecuted logs of that one block)
     * @returns {Promise<{ outcome: "found", fills: { txHash: string, executionNumber: number, blockNumber: bigint }[], reads: number }
     *   | { outcome: "pending"|"error", reads: number } | { outcome: "incomplete", why: string, reads: number }>}
     */
    async step(orderId, want, deps) {
      const key = `${want.rowCount}:${lower(want.rowTxHash)}`
      let s = searches.get(orderId)
      if (!s || s.key !== key) {
        s = { key, toBlock: null, toCount: null, k: null, lo: null, hi: null, fills: [] }
        searches.set(orderId, s)
      }
      let reads = 0
      const stop = (why) => {
        searches.delete(orderId)
        return { outcome: "incomplete", why, reads }
      }
      const countAt = async (block) => {
        reads++
        const c = Number(await deps.countAt(block))
        if (!Number.isSafeInteger(c) || c < 0) throw new Error("the count is not a whole number")
        return c
      }
      try {
        if (s.toBlock === null) {
          if (!Number.isSafeInteger(want.rowCount) || want.rowCount < 1 || typeof want.rowTxHash !== "string") return stop("the row has no recorded fill to start from")
          reads++
          const latest = BigInt(await deps.getBlockNumber())
          reads++
          const mined = await deps.blockOf(want.rowTxHash)
          if (mined === null || mined === undefined) return stop("the row's fill has no receipt")
          const from = BigInt(mined)
          const atFrom = await countAt(from)
          if (atFrom !== want.rowCount) return stop(`the row's fill is the chain's #${atFrom} at its block, the row counts ${want.rowCount}`)
          const toCount = await countAt(latest)
          if (toCount < want.rowCount) return stop(`the chain counts ${toCount} at its latest block, the row ${want.rowCount}`)
          Object.assign(s, { toBlock: latest, toCount, k: want.rowCount + 1, lo: from + 1n, hi: latest })
        }
        while (s.k <= s.toCount) {
          // the count at `hi` reaches k, the count at `lo - 1` does not: the first block that reaches it is in [lo, hi]
          while (s.lo < s.hi) {
            if (reads >= readsPerCycle) return { outcome: "pending", reads }
            const mid = (s.lo + s.hi) / 2n
            if ((await countAt(mid)) >= s.k) s.hi = mid
            else s.lo = mid + 1n
          }
          if (reads >= readsPerCycle) return { outcome: "pending", reads }
          reads++
          const logs = await deps.logsAt(s.lo)
          if (!Array.isArray(logs)) throw new Error("the logs are not a list")
          if (logs.length !== 1 || typeof logs[0]?.transactionHash !== "string") return stop(`block ${s.lo} holds ${logs.length} log(s) of the order, not one`)
          s.fills.push({ txHash: logs[0].transactionHash, executionNumber: s.k, blockNumber: s.lo })
          s.k++
          s.lo = s.lo + 1n
          s.hi = s.toBlock
        }
        searches.delete(orderId)
        return { outcome: "found", fills: s.fills, reads }
      } catch {
        return { outcome: "error", reads }
      }
    },
  }
}
