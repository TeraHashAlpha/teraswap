// [goal 184b §2, audit A127 S-2] The boot reconcile's ONE read, per process, of this chain's rows whose status is neither
// active nor executing and that the keeper marked `receipt-unavailable` (executor.js runBootReconcile `readMarked`): a fill
// the keeper's lost receipt left unrecorded on a row that got another party's status is found there. origin/main's keeper
// never makes it, so every differential against an origin/main copy takes it off this tree's requests (and counts it):
// CHANGED EXPECTATION (ROUND 2), named in capitals at each use.

/** The boot's marked-row read (a request of the fake database: { method, table, search }). */
export const isBootMarkedRead = (r) => r.method === "GET" && r.table === "orders" && String(r.search).includes("last_infra_miss_reason=eq.receipt-unavailable")

/** `requests` without the boot's marked-row reads. */
export const withoutBootMarkedReads = (requests) => requests.filter((r) => !isBootMarkedRead(r))
