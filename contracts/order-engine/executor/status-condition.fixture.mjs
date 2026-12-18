// status-condition.fixture.mjs — TEST-ONLY (not a test): goal 184 C2's one change to the requests an order makes when
// nobody else writes its status, for the differentials that compare this keeper with an origin/main keeper request for
// request.
//
// [goal 184 C2] CHANGED EXPECTATION FOR EVERY SUCH DIFFERENTIAL: A STATUS MOVE OF THE KEEPER'S (a PATCH of `orders` by id
// alone whose body carries a `status` other than the lock's `executing` and no `tx_hash`: the unlocks, the failure
// handler's patch, a leg's unfunded miss, the path's expiry check) NOW CARRIES THE STATUS IT MOVES THE ROW OUT OF
// (executor.js moveOrderStatus: `&status=eq.executing`; the path's expiry, `&status=eq.active`) and asks `count=exact`.
// The same body, one request as on main, when the row is still in that status. A differential takes that condition off
// (`undoStatusCondition`) and counts it (`conditionedMoves`): this keeper's count must be main's number of moves
// (`statusMoves`), so every move has it and nothing else differs. The second request (the attempt's record without the
// status, or the status read) is made only when the move changed no row: never in a run where nobody else writes.

/** The conditions a keeper status move carries on this tree. */
export const MOVE_CONDITIONS = Object.freeze(["&status=eq.executing", "&status=eq.active"])

const BY_ID = /^\?id=eq\.[^&]+$/

/** A keeper status move: a PATCH of `orders` by id (and at most one move condition), a `status` that is not the lock's. */
export function isStatusMove(r) {
  if (r.method !== "PATCH" || r.table !== "orders" || r.body === null || typeof r.body !== "object") return false
  if (typeof r.body.status !== "string" || r.body.status === "executing" || "tx_hash" in r.body) return false
  return BY_ID.test(withoutCondition(r.search))
}

function withoutCondition(search) {
  for (const c of MOVE_CONDITIONS) if (search.endsWith(c)) return search.slice(0, -c.length)
  return search
}

/** The request with its move condition taken off when it is a status move that ends with one; else the request. */
export function undoStatusCondition(r) {
  if (!isStatusMove(r)) return r
  const search = withoutCondition(r.search)
  return search === r.search ? r : { ...r, search }
}

/** How many status moves carry a condition. */
export const conditionedMoves = (requests) => requests.filter((r) => isStatusMove(r) && withoutCondition(r.search) !== r.search).length

/** How many status moves there are. */
export const statusMoves = (requests) => requests.filter(isStatusMove).length

// [goal 184 C4] CHANGED EXPECTATION FOR EVERY SUCH DIFFERENTIAL WITH BASKETS: A PICK'S ROW, READ AGAIN JUST BEFORE ITS
// LOCK (`GET orders?id=eq.<id>&status=eq.active&chain_id=eq.<chain>&select=*`, on main too), IS NOW FOLLOWED BY ONE READ
// OF ITS BASKET (`GET baskets?id=eq.<basket>&chain_id=eq.<chain>&select=id,status`). A differential takes each such read
// off this keeper's list (`takeBasketRereads`), after checking it sits right after a pick's row read, and checks there is
// exactly one per pick row read: nothing else differs.

const PICK_ROW_READ = /^\?id=eq\.[^&]+&status=eq\.active&chain_id=eq\.\d+&select=\*$/
const BASKET_REREAD = /^\?id=eq\.[^&]+&chain_id=eq\.\d+&select=id,status$/

/** A pick's row read again before its lock (main's request too). */
export const isPickRowRead = (r) => r.method === "GET" && r.table === "orders" && PICK_ROW_READ.test(r.search)

/** goal 184 C4's read of a pick's basket. */
export const isBasketReread = (r) => r.method === "GET" && r.table === "baskets" && BASKET_REREAD.test(r.search)

/**
 * The requests without goal 184 C4's basket reads: { kept, rereads, pickRowReads }. Throws when a basket read does not
 * sit right after a pick's row read, or when the two counts differ.
 */
export function takeBasketRereads(requests) {
  const kept = []
  let rereads = 0
  for (const r of requests) {
    if (!isBasketReread(r)) {
      kept.push(r)
      continue
    }
    const before = kept.at(-1)
    if (!before || !isPickRowRead(before)) throw new Error(`a basket read not right after a pick's row read: ${r.table}${r.search}`)
    rereads++
  }
  const pickRowReads = kept.filter(isPickRowRead).length
  if (rereads !== pickRowReads) throw new Error(`${rereads} basket reads for ${pickRowReads} pick row reads`)
  return { kept, rereads, pickRowReads }
}
