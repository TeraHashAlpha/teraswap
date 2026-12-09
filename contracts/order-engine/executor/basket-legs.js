// basket-legs.js — Split DCA: which rows are basket legs, which of them the scan may see this cycle, and the second
// check at the execution path's entry. Goal 158 details B.1 and B.2.
//
// A LEG is a row with basket_id set (any value), OR a row whose computed order hash (the struct hash the executor
// computes from the signed fields) is a leg hash of a basket of this chain (active, or created within 91 days: owner
// answer 4). The second form catches the same signed order stored again as an ordinary row (F.3): it can never run
// on the ordinary path.
//   [goal 158b §1, audit A118 S-1] The hash set is the LAST GOOD basket read's of this process. Before the first good
//   read it is empty (legHashes null): only the rows with basket_id are held, and a signed V3 DCA row without one is an
//   ordinary order and goes on (a failed or unanswered basket read never stops ordinary DCA). After a good read, a later
//   failed read keeps that set. Accepted by the Architect: until the first good read, a copy of a leg stored with
//   basket_id null is ordinary (production's UNIQUE(order_hash); only the owner's own wallet could store one).
//
// B.1  Legs are taken out of the scan's input before anything is asked. A leg the coordinator picked THIS cycle goes
//      in and is asked through the scan's own path (trusted or untrusted, exactly as any row). A leg past its expiry
//      goes in too: the scan marks it expired and never asks it (it is filtered out of the rows it asks). Every other
//      leg is never asked, never ready (it leaves the ready list), never struck, never counted.
// B.2  At the path's entry, before the lock: a leg runs only on a pick of THIS cycle whose tick is still the current
//      one by the basket clock read again, whose slot has come, on a leg the re-read row does not show complete. No
//      pick, a stale pick, tables that are not there, or any error: refused, with the reason.

/**
 * A row whose SIGNED order is a V3 DCA order (the only kind a leg can be: SPEC §3). Read from the signed fields, never
 * from the `order_type` column: a row stored as something else but signing a leg's struct is still that leg.
 */
export function isV3Dca(row) {
  const od = row?.order_data
  return od !== null && typeof od === "object" && od.maxSlippageBps !== undefined && od.maxSlippageBps !== null && Number(od.orderType) === 2
}

/**
 * The computed order hash of each row, cached by id while its signed fields are the same text (a re-read row is a new
 * object; hashing every active row of every cycle would be work for nothing). Bounded by `prune` to the rows read.
 *
 * The scan works on scan RECORDS (executor.js scanRecordOf), which keep a few fields of a row and not its signed order:
 * a record carries `basketLeg`, the row's leg key (keyOf), built while the whole row is in hand. A whole row (the path
 * re-reads its rows whole) gets its key here. A key is null for a row that can never be a leg (no basket_id and not a
 * signed V3 DCA order): almost every row, at no cost.
 * @param {{ orderHashOf: (row: object) => string|null, active?: () => boolean }} p
 *   `active`: whether leg hashes can matter now (the basket tables are there): no hash is computed otherwise
 */
export function createLegIndex({ orderHashOf, active = () => true }) {
  const cache = new Map() // id -> { text, hash }

  function hashOf(row) {
    let text
    try {
      text = JSON.stringify(row.order_data)
    } catch {
      return null
    }
    const hit = cache.get(row.id)
    if (hit && hit.text === text) return hit.hash
    let hash = null
    try {
      const h = orderHashOf(row)
      hash = typeof h === "string" ? h.toLowerCase() : null
    } catch {
      hash = null
    }
    cache.set(row.id, { text, hash })
    return hash
  }

  /** A whole row's leg key: null, or { basketId, v3Dca, hash } (hash only for a signed V3 DCA order, when `active`). */
  function keyOf(row) {
    const basketId = row?.basket_id !== null && row?.basket_id !== undefined ? row.basket_id : null
    const v3Dca = isV3Dca(row)
    if (basketId === null && !v3Dca) return null
    return { basketId, v3Dca, hash: v3Dca && active() ? hashOf(row) : null }
  }

  /**
   * Is this row (or scan record) a leg? `legHashes`: the leg hashes of the last GOOD basket read of this process (a Set;
   * null = no good read yet, the same as an empty set). A row with basket_id is a leg in every state; any other row only
   * by its computed hash in that set (158b §1).
   * @returns {boolean}
   */
  function isLeg(rowOrRecord, legHashes) {
    const key = rowOrRecord && Object.hasOwn(rowOrRecord, "basketLeg") ? rowOrRecord.basketLeg : keyOf(rowOrRecord)
    if (key === null || key === undefined) return false
    if (key.basketId !== null) return true
    if (!(legHashes instanceof Set) || legHashes.size === 0) return false
    // a leg signs a V3 DCA struct: no other signed struct can hash to a leg's
    return key.v3Dca === true && key.hash !== null && legHashes.has(key.hash)
  }

  return {
    isLeg,
    keyOf,
    hashOf,
    /** Keep only the rows read this cycle. */
    prune(presentIds) {
      for (const id of [...cache.keys()]) if (!presentIds.has(id)) cache.delete(id)
    },
    get size() {
      return cache.size
    },
  }
}

/**
 * B.1: the scan's input of this cycle. Returns the rows the scan may see and the legs among the rows read.
 * @param {object[]} rows     the active rows read this cycle (what the scan would get on origin/main)
 * @param {{ picks: Map<string, object>, legHashes: Set<string>|null }} answer  the basket step's answer of THIS cycle
 * @param {object} index      createLegIndex(...)
 * @param {number} nowSec     the scan's own clock (its overdue test: `Number(expiry) < nowSec`)
 * @returns {{ rows: object[], legIds: Set<string>, held: number }} `rows` is `rows` itself (the same array) when no row is
 *   a leg; `held` the legs kept out of the scan (not a pick of this cycle, not past their expiry) [goal 158b §2]
 */
export function scanInput(rows, answer, index, nowSec) {
  const legIds = new Set()
  const kept = []
  let held = 0
  for (const row of rows) {
    if (!index.isLeg(row, answer.legHashes)) {
      kept.push(row)
      continue
    }
    legIds.add(row.id)
    if (answer.picks.has(row.id) || Number(row.expiry) < nowSec) kept.push(row)
    else held++
  }
  return { rows: legIds.size === 0 ? rows : kept, legIds, held }
}

/** Why a leg may not run now, or null when it may (or the row is not a leg). Throws only on a broken answer. */
export function legRefusal(row, { answer, index, tables, nowSec }) {
  // no answer this cycle: no good read to go by (null), so only a row with basket_id is a leg (158b §1)
  const legHashes = answer ? answer.legHashes : null
  if (!index.isLeg(row, legHashes)) return null
  if (tables.refusesBasketRows()) return `the basket tables are ${tables.state}: a leg never runs`
  if (!answer) return "no basket step ran this cycle"
  if (answer.legHashes === null) return "no basket read has answered yet"
  const pick = answer.picks.get(row.id)
  if (!pick) return "not a pick of this cycle"
  if (pick.cycle !== answer.cycle) return "a pick of another cycle"
  if (row.basket_id !== null && row.basket_id !== undefined && row.basket_id !== pick.basketId) return "the pick is another basket's"
  const tick = pick.timeline.tickAt(nowSec)
  if (tick !== pick.tick) return `tick ${pick.tick} has ended (the clock says ${tick === null ? "before the first tick" : `tick ${tick}`})`
  if (nowSec < pick.timeline.slotTime(pick.tick, pick.slot)) return `slot ${pick.slot} of tick ${pick.tick} has not come`
  if (!Number.isSafeInteger(row.dca_executed) || !Number.isSafeInteger(row.dca_total) || row.dca_executed >= row.dca_total) return "the leg is complete"
  // The pick was offered on the leg's executed count of this cycle's read. A row that says otherwise had a fill in
  // between (another keeper process ran this very pick): the slot is used, the pick is stale.
  if (row.dca_executed !== pick.done) return `the pick has run already (dca_executed is ${row.dca_executed}, the pick was made at ${pick.done})`
  return null
}
