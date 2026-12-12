// fill-condition.fixture.mjs — TEST-ONLY (not a test): goal 167 C's one change to the requests an ordinary order makes,
// for the differentials that compare this keeper with an origin/main keeper request for request.
//
// [goal 167 C] CHANGED EXPECTATION FOR EVERY SUCH DIFFERENTIAL: A FILL'S ORDER PATCH (a PATCH of `orders` carrying
// `tx_hash`: the order loop's DCA and Limit / Stop-Loss patches, the reconcile's) NOW CARRIES THE CONDITION
// FILL_CONDITION (executor.js patchFillRow): the same body, one request as on main, landing only on a row still `active`
// or `executing`. A differential takes that condition off (`undoFillCondition`) and counts it (`conditionedFillPatches`):
// this keeper's count must be main's number of fill patches (`fillPatches`), so every fill patch has it and nothing else
// differs. A second request (the fill on a row that left `active` / `executing`) never happens in a run with no such row.

/** The condition a fill's order patch carries on this tree. */
export const FILL_CONDITION = "&status=in.(active,executing)&select=id"

/** A fill's order patch: a PATCH of `orders` whose body carries `tx_hash`. */
export const isFillPatch = (r) => r.method === "PATCH" && r.table === "orders" && r.body !== null && typeof r.body === "object" && "tx_hash" in r.body

/** The request with FILL_CONDITION taken off its search when it is a fill patch that ends with it; else the request. */
export function undoFillCondition(r) {
  if (!isFillPatch(r) || !r.search.endsWith(FILL_CONDITION)) return r
  return { ...r, search: r.search.slice(0, -FILL_CONDITION.length) }
}

/** How many fill patches carry the condition. */
export const conditionedFillPatches = (requests) => requests.filter((r) => isFillPatch(r) && r.search.endsWith(FILL_CONDITION)).length

/** How many fill patches there are. */
export const fillPatches = (requests) => requests.filter(isFillPatch).length
