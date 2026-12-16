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
// The search for the missing fills reads the order's logs from shortly before its last recorded fill (the row's
// `dca_last_exec`, or its `created_at` when it has none) to the latest block: the next fill cannot be older than the
// last one recorded. 10 000 blocks per call, at most 20 calls per cycle; a longer range goes on next cycle from where it
// stopped. A range that reached its end without exactly the fills the database misses records nothing (`incomplete`).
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
     * want: { fromSec, rowTxHash, rowCount, chainCount }   fromSec: the time the range starts from (before the margin)
     * deps: getBlockNumber(), getLogs({ fromBlock, toBlock }) (this order's OrderExecuted logs), nowSec()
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
          const back = BigInt(Math.ceil((Math.max(0, deps.nowSec() - want.fromSec) + BOOT_LOOKBACK_MARGIN_S) / minBlockTime))
          s.cursor = latest > back ? latest - back : 0n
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
