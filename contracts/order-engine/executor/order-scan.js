// order-scan.js — ADR-028 §4.2 / goal 150 details B.2, B.3: read EVERY active row of the chain, and ask
// the TRUSTED ones all together.
//
// Before: the keeper read the 15 oldest active rows and asked canExecute row by row, so 15 rows that never
// become executable hid every newer order (SEC-4). Now:
//   - readActiveRows  every active row, keyset pages of 500 ordered by (created_at, id). A page error ends
//                     the reading for this cycle and keeps what was read; nothing here holds a position, so
//                     nothing can be reset by an error.
//   - askTrusted      canExecute of TRUSTED rows through Multicall3 aggregate3 (allowFailure), 100 per call,
//                     with no lock. A chunk that fails as a whole is asked once more as single calls; a row
//                     that still has no answer is UNKNOWN this cycle: never hostile, never counted.
//   - selectTrusted   at most 2,000 trusted rows per cycle; above that, the rows examined longest ago go first
//                     (a row never examined counts from the cycle it was first seen, so new rows cannot push
//                     ahead of rows that are already waiting).
//
// An UNTRUSTED row never passes through askTrusted (untrusted-scan.js asks it alone, with a gas limit).
// Pure of I/O: the Supabase page read and the eth_call are injected.

import { getAddress, zeroHash } from "viem"
import { MULTICALL3_ADDRESS, chunksOf, decodeAggregate3, encodeAggregate3 } from "./multicall3.js"

/** Rows per page of the active-orders read (details B.2). */
export const SCAN_PAGE_SIZE = 500
/** Trusted canExecute calls per Multicall3 call (details B.3). */
export const TRUSTED_CHUNK = 100
/** Trusted rows asked per cycle at most (details B.3). */
export const TRUSTED_CEILING = 2_000
/**
 * Live trusted orders per chain at most, enforced at creation by POST /api/orders (goal 150b R1.1, audit A114 S-2):
 * with it, honest growth never passes TRUSTED_CEILING and every trusted row is asked every cycle (ADR-028 §4.2).
 * TRUSTED_CEILING's turns stay as a backstop.
 */
export const TRUSTED_POOL_MAX = 2_000
/** The trusted pool size above which ops is alerted (goal 150b R1.4: half the creation ceiling). */
export const TRUSTED_POOL_ALERT_ABOVE = 1_000
/** Time limit of one scan read from Supabase (details B.7: scan reads only). */
export const SCAN_READ_TIMEOUT_MS = 10_000
/**
 * Cached canExecute calls at most (goal 150b R3.1, audit A114 S-1). Entries of rows no longer active go at every
 * complete read; above this, the oldest go first (a call is rebuilt from its row when needed again).
 */
export const CALL_CACHE_MAX = 3_000

/**
 * The on-chain Order struct of a row, from its order_data: the exact values that were EIP-712 signed.
 * Field for field what executor.js's execution path builds ("Use order_data directly"); pinned to it by
 * order-scan.test.mjs. Throws on a malformed order_data (the caller then cannot ask this row).
 */
export function buildOrderStruct(od, isV3) {
  return {
    owner: getAddress(od.owner),
    tokenIn: getAddress(od.tokenIn),
    tokenOut: getAddress(od.tokenOut),
    amountIn: BigInt(od.amountIn),
    minAmountOut: BigInt(od.minAmountOut),
    ...(isV3 ? { maxSlippageBps: Number(od.maxSlippageBps) } : {}),
    orderType: Number(od.orderType),
    condition: Number(od.condition),
    targetPrice: BigInt(od.targetPrice),
    priceFeed: getAddress(od.priceFeed),
    expiry: BigInt(od.expiry),
    nonce: BigInt(od.nonce),
    router: getAddress(od.router),
    routerDataHash: od.routerDataHash || zeroHash,
    dcaInterval: BigInt(od.dcaInterval),
    dcaTotal: BigInt(od.dcaTotal),
  }
}

const TS_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/

/** A row's created_at as [epoch seconds, microseconds], or null when it is not a timestamp. */
export function parseCreatedAt(text) {
  if (typeof text !== "string") return null
  const m = TS_RE.exec(text)
  if (!m) return null
  let zone = m[4] ?? "Z"
  if (/^[+-]\d{2}$/.test(zone)) zone += ":00"
  else if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`
  const ms = Date.parse(`${m[1]}T${m[2]}${zone}`)
  if (!Number.isFinite(ms)) return null
  return [ms / 1000, Number((m[3] ?? "").padEnd(6, "0").slice(0, 6))]
}

/**
 * Order of two rows in the scan: created_at as a timestamp, then id (lower case, as Postgres orders a uuid).
 * @returns {number} negative, zero or positive
 */
export function compareRowKeys(a, b) {
  const ta = parseCreatedAt(a.created_at)
  const tb = parseCreatedAt(b.created_at)
  if (ta && tb) {
    if (ta[0] !== tb[0]) return ta[0] - tb[0]
    if (ta[1] !== tb[1]) return ta[1] - tb[1]
  } else if (a.created_at !== b.created_at) {
    return String(a.created_at) < String(b.created_at) ? -1 : 1
  }
  const ia = String(a.id).toLowerCase()
  const ib = String(b.id).toLowerCase()
  return ia < ib ? -1 : ia > ib ? 1 : 0
}

/**
 * The PostgREST path of one page of live rows of a chain, oldest first. `after` is the last row of the
 * previous page (its created_at exactly as the server wrote it): the page holds the rows strictly after it.
 * [goal 150b R4.1 / A114 S-4] Live = `active` or `executing`: a row the execution path holds locked is still an
 * order of the chain, so its absence never removes it from the ready list (nor drops its streaks). Only `active`
 * rows are examined; an `executing` row only counts as present.
 */
export function activeOrdersPath({ chainId, after = null, limit = SCAN_PAGE_SIZE }) {
  let path = `orders?status=in.(active,executing)&chain_id=eq.${Number(chainId)}&select=*&order=created_at.asc,id.asc&limit=${Number(limit)}`
  if (after) {
    const at = encodeURIComponent(`"${after.created_at}"`)
    const id = encodeURIComponent(String(after.id))
    path += `&or=(created_at.gt.${at},and(created_at.eq.${at},id.gt.${id}))`
  }
  return path
}

/**
 * Every active row, page by page. Never throws.
 * `complete` is true only when the last page came back short: the rows are then the whole active set.
 * On a page error the rows read so far are returned with `complete: false` and the error.
 *
 * [goal 150b R3.1 / audit A114 S-1] `keep(row)` turns each row of a page into what the caller holds for the rest of the
 * cycle (only the fields the scan needs), so a page's full rows are dropped as soon as the next page is asked for:
 * the memory held by the read is ONE page of full rows plus the kept records, not every full row of the chain. The
 * kept record must carry the row's `id` and `created_at` (the keyset). Without `keep` the rows are kept as read.
 *
 * @param {{ fetchPage: (after: { created_at: string, id: string }|null) => Promise<object[]>, pageSize?: number, keep?: (row: object) => object }} deps
 * @returns {Promise<{ rows: object[], complete: boolean, pages: number, error: unknown }>}
 */
export async function readActiveRows({ fetchPage, pageSize = SCAN_PAGE_SIZE, keep = (row) => row }) {
  const rows = []
  const seen = new Set()
  let after = null
  let pages = 0
  for (;;) {
    let page
    try {
      page = await fetchPage(after)
      if (!Array.isArray(page)) throw new Error("the active-orders page is not a list")
      for (const row of page) {
        if (!row || typeof row.id !== "string" || typeof row.created_at !== "string") {
          throw new Error("an active-orders row has no id or created_at")
        }
      }
    } catch (error) {
      return { rows, complete: false, pages, error }
    }
    pages++
    for (const row of page) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      rows.push(keep(row))
    }
    if (page.length < pageSize) return { rows, complete: true, pages, error: null }
    const last = page[page.length - 1]
    // A full page that does not move past the previous one would be read forever: stop, as an error.
    if (after && compareRowKeys(last, after) <= 0) {
      return { rows, complete: false, pages, error: new Error("the active-orders read did not advance") }
    }
    after = { created_at: last.created_at, id: last.id }
  }
}

/**
 * The trusted rows to ask this cycle. Up to the ceiling: all of them, in read order. Above it: the rows that
 * have waited longest first, read order breaking ties. A row waits since the cycle it was last examined; a
 * row never examined waits since the cycle it was FIRST SEEN (`firstSeen`), ranked just before the rows
 * examined in that same cycle. So a new row goes behind every row that has waited longer, and a flood of new
 * rows cannot keep a waiting row from being examined. (A never-examined row with no first-seen cycle ranks
 * first.)
 * @param {{ rows: object[], lastExamined: Map<string, number>, firstSeen?: Map<string, number>, ceiling?: number }} p
 * @returns {{ selected: object[], over: number }}  `over` = how many trusted rows were left for a later cycle
 */
export function selectTrusted({ rows, lastExamined, firstSeen = new Map(), ceiling = TRUSTED_CEILING }) {
  if (rows.length <= ceiling) return { selected: rows, over: 0 }
  const waitingSince = (id) => lastExamined.get(id) ?? (firstSeen.has(id) ? firstSeen.get(id) - 0.5 : -1)
  const ranked = rows.map((row, i) => ({ row, i, at: waitingSince(row.id) }))
  ranked.sort((a, b) => a.at - b.at || a.i - b.i)
  return { selected: ranked.slice(0, ceiling).map((r) => r.row), over: rows.length - ceiling }
}

/**
 * Ask canExecute for trusted rows. `items` are `{ id, to, data }` (the row's own canExecute call).
 * Answers: id → `{ returnData }` when the call returned, `{ reverted: true }` when that one call failed
 * inside the batch (allowFailure) or, asked alone, with proof that the contract reverted. A row missing from
 * the map has NO answer this cycle.
 *
 * `isRevert(err)` says whether a single call's error is the contract's (else it is a read error).
 * `onCall(kind)` is told of every eth_call made: "multicall" or "single".
 *
 * @returns {Promise<{ answers: Map<string, { returnData?: string, reverted?: boolean }>, multicalls: number, singles: number, failedChunks: number, unanswered: number }>}
 */
export async function askTrusted({ items, call, isRevert = () => false, chunkSize = TRUSTED_CHUNK, onCall = () => {} }) {
  const answers = new Map()
  let multicalls = 0
  let singles = 0
  let failedChunks = 0
  for (const chunk of chunksOf(items, chunkSize)) {
    let results = null
    try {
      multicalls++
      onCall("multicall")
      const res = await call({ to: MULTICALL3_ADDRESS, data: encodeAggregate3(chunk.map((c) => ({ target: c.to, callData: c.data }))) })
      results = decodeAggregate3(res?.data, chunk.length)
    } catch {
      results = null
    }
    if (results) {
      results.forEach((r, i) => answers.set(chunk[i].id, r.success ? { returnData: r.returnData } : { reverted: true }))
      continue
    }
    // The chunk failed as a whole (transport, or an answer that is not ours): once more, one row per call.
    failedChunks++
    for (const item of chunk) {
      try {
        singles++
        onCall("single")
        const res = await call({ to: item.to, data: item.data })
        if (typeof res?.data === "string" && res.data.length > 2) answers.set(item.id, { returnData: res.data })
      } catch (err) {
        if (isRevert(err)) answers.set(item.id, { reverted: true })
        // else: no answer for this row this cycle (unknown, never hostile)
      }
    }
  }
  return { answers, multicalls, singles, failedChunks, unanswered: items.length - answers.size }
}

// ─── Why a single canExecute call failed ───────────────────────────────────────────────────────────────

export const ASK_ANSWERED = "answered"
export const ASK_EXECUTION = "execution"
export const ASK_READ = "read"

const MAX_CAUSE_DEPTH = 10
const TRANSPORT_NAME = /^(?:HttpRequestError|TimeoutError|WebSocketRequestError|SocketClosedError)$/
const REVERT_TEXT = /execution reverted/
const OUT_OF_GAS_TEXT = /out of gas|out-of-gas|outofgas|gas required exceeds allowance/

/** Names, codes, HTTP statuses and text of an error and its causes. Never throws; depth-bounded. */
function errorMeta(err) {
  const names = []
  const codes = []
  const statuses = []
  const parts = []
  const seen = new Set()
  let e = err
  try {
    for (let depth = 0; e != null && depth < MAX_CAUSE_DEPTH; depth++) {
      if (typeof e !== "object") {
        parts.push(String(e))
        break
      }
      if (seen.has(e)) break
      seen.add(e)
      if (typeof e.name === "string") names.push(e.name)
      if (typeof e.code === "number" || typeof e.code === "string") codes.push(e.code)
      if (typeof e.status === "number") statuses.push(e.status)
      for (const k of ["shortMessage", "details", "reason"]) if (typeof e[k] === "string") parts.push(e[k])
      e = e.cause
    }
  } catch {
    /* an error that cannot be read is classified on what was read so far */
  }
  return { names, codes, statuses, text: parts.join(" \n ").toLowerCase() }
}

/**
 * Why a single canExecute call failed.
 *   "execution"  proof that the contract ran and failed: the node's "execution reverted" (JSON-RPC code 3,
 *                viem ExecutionRevertedError) or its out-of-gas words. For an untrusted row this is the
 *                only kind that can count a strike (untrusted-scan.js).
 *   "read"       everything else: a transport or HTTP error, a timeout, a provider page (whatever it says),
 *                a provider-internal error, an error that cannot be read. Never a strike.
 * `message` is not read: viem puts the request URL and body in it; `shortMessage` and `details` carry the
 * node's own words.
 * @returns {"execution"|"read"}
 */
export function classifyAskError(err) {
  const m = errorMeta(err)
  if (m.statuses.length > 0) return ASK_READ
  if (m.names.some((n) => TRANSPORT_NAME.test(n))) return ASK_READ
  const reverted = m.codes.includes(3) || m.names.includes("ExecutionRevertedError") || REVERT_TEXT.test(m.text)
  const outOfGas = OUT_OF_GAS_TEXT.test(m.text)
  return reverted || outOfGas ? ASK_EXECUTION : ASK_READ
}
