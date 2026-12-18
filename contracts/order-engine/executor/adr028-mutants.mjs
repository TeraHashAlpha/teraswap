// adr028-mutants.mjs — mutation proof for ADR-028 / goal 150 details D.5 (a tool, not a test: `node --test`
// does not pick it up).
//
// Each mutant is ONE planted fault: an exact piece of shipped text replaced by another. The script applies it,
// runs the tests named for it and expects them to FAIL (the mutant is "killed"). A mutant whose tests still
// pass "survived": the fault it plants would ship unnoticed. The five faults the details name come first
// (batch an untrusted row; strike on an unhealthy RPC; reset the rotation on a read error; drop the reconcile
// step; freeze error read as not frozen), then at least one per commit of the change.
//
//   node contracts/order-engine/executor/adr028-mutants.mjs            every mutant; exit 1 if one survived
//   node contracts/order-engine/executor/adr028-mutants.mjs M3a A2     only those
//
// Keeper mutants run in a scratch COPY of this directory (the rest of the repo is linked beside it, so the
// tests that read ../../../ files still find them); nothing in the working tree is touched. App mutants (ids
// starting with A) need the project's vitest, so the file is changed in place and restored right after, also
// when the run is interrupted by an error.
//
// [goal 150b] A mutant with `needs` plants a fault only one test can see that runs on a real database (the
// creation function's SQL): with that variable unset it is listed NOT RUN, counted apart, never as killed.
// A mutant whose text is no longer in its file stops the run with that message: retarget it, never drop it.
//
// [goal 158] Split DCA wired into the keeper: ids B1 to B6 are the six faults goal 158's details F.6 name; B7 on are
// at least one per commit of that change (the commit is in each `what`).
//
// [goal 162] The Split DCA owner decisions and audit A118c R3-1: ids D1 to D7 are the seven faults that goal names, in
// its order; D8 and D9 plant the same decisions' other half (a stored pick of a stopped leg; the refresh of a slow step).
// [goal 162 round 2, audit A121] D10 to D15 are S-1's lines: the reference branch of isDue, then each member of STILL_DUE
// removed in turn; D16 is S-5's other line (the journal read of the cycle not kept for isDue). S-5's :181 is D12.
//
// [goal 167] E1 to E10: part A (a stored pick never sent twice); F1 to F5: part C (a closed row keeps its status); G1 to
// G6: part B, the six faults 164-details.md names, in its order (G1b: G1 against the ordinary-order differential alone); G7
// to G9: B's own guards.
//
// [goal 167 round 2, audit A122] H1: S-1, the router's text inside SwapFailed read by the shortfall rule again. H2 to H4:
// S-6, the Auditor's surviving mutants MA1, MA5 and MC2 (its own texts), which have a realistic input; FEEDBACK (Round 2)
// says why MA2, MA3 and MB3 have none, so no test plants them here.
//
// [goal 168] I1 and on: the follow-ups of A122 and A122b, at least one per commit (the commit is in each `what`).
//
// [goal 168b] K1 and on: round 2 of goal 168 after audit A123, at least one per commit.
//
// [goal 168c] N1 and on: round 3 of goal 168 after audit A123b, at least one per commit (the commit is in each `what`).
//
// [goal 168d] Q1 and on: round 4 of goal 168 after audit A123c, at least one per commit (the commit is in each `what`).
// Retargeted in round 4, each planting the same fault in the text that now carries it (the round's commit 1 changed
// that text; a stale mutant stops the whole run): N2, N5, N9, N12, K13; and I6, K5, stale already on f12409b8 (round 3
// changed their text), K6 in commit 3.

import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, "../../..")
const KEEPER = "contracts/order-engine/executor"

const MIGRATION_FILE = "supabase/migrations/20261201180000_add_create_order_within_ceilings.sql"
const SQL_TEST = "src/lib/order-engine/create-order-within-ceilings.pg.test.ts"
const SQL_DSN = "ORDERS_SQL_TEST_DSN" // a THROWAWAY local Postgres; the test's header says how

/** @type {{ id: string, what: string, file: string, edits: [string, string][], tests: string[], needs?: string }[]} */
const MUTANTS = [
  // ── the five the details name ──
  { id: "M1a", what: "D.5 batch an untrusted row: every row is classed trusted", file: "executor.js",
    edits: [["for (const o of live) (registry.classify(o.order_data) === TRUSTED ? trusted : untrusted).push(o)", "for (const o of live) (true ? trusted : untrusted).push(o)"]],
    tests: ["scan-untrusted-cycle.test.mjs", "scan-trusted-cycle.test.mjs"] },
  { id: "M1b", what: "D.5 batch an untrusted row: ONE untrusted row is put in the trusted batch", file: "executor.js",
    edits: [["  for (const o of trusted) if (!scanState.firstSeen.has(o.id)) scanState.firstSeen.set(o.id, scanState.cycle)", "  if (untrusted.length > 0) trusted.push(untrusted[0])\n  for (const o of trusted) if (!scanState.firstSeen.has(o.id)) scanState.firstSeen.set(o.id, scanState.cycle)"]],
    tests: ["scan-untrusted-cycle.test.mjs", "scan-property.test.mjs"] },
  { id: "M2a", what: "D.5 strike on an unhealthy RPC: a failed call always counts", file: "untrusted-scan.js",
    edits: [["const healthy = trustedAnswered || [...answeredTokens].some((t) => t !== token)", "const healthy = true"]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  { id: "M2b", what: "D.5 strike on an unhealthy RPC: a read error is read as the contract failing", file: "order-scan.js",
    edits: [["  return reverted || outOfGas ? ASK_EXECUTION : ASK_READ", "  return ASK_EXECUTION"]],
    tests: ["order-scan.test.mjs", "scan-untrusted-cycle.test.mjs", "scan-property.test.mjs"] },
  { id: "M3a", what: "D.5 reset the rotation on a read error: the row loses its place", file: "untrusted-scan.js",
    edits: [["            keptTurns.set(id, n) // its place in the line is unchanged: asked first next cycle", "            toBack(id)"]],
    tests: ["untrusted-scan.test.mjs"] },
  { id: "M3b", what: "D.5 reset the rotation on a read error: an outage moves the line", file: "untrusted-scan.js",
    edits: [["      if (!nodeResponded && !trustedAnswered && rpcDown) return { toFail: [], struck: 0, readErrors, moved: false }", ""]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  { id: "M3c", what: "D.5 a read error clears the ready list: an incomplete read removes absent rows", file: "executor.js",
    // [goal 150b] retargeted: since R4.1 the scan is handed `present`, and the ready list's update reads it here
    edits: [["    present: complete ? present : null,", "    present: present,"]],
    tests: ["ready-queue-cycle.test.mjs"] },
  { id: "M3d", what: "D.5 a scan call with no answer is read as `not executable` (drops the row from the ready list)", file: "executor.js",
    edits: [["    if (!answer) continue // no answer this cycle: unknown, never hostile; asked again next cycle", "    if (!answer) { notReady.push(it.id); continue }"]],
    tests: ["ready-queue-cycle.test.mjs", "scan-trusted-cycle.test.mjs"] },
  // [goal 150b R4.2] Since R4.2 a row on the ready list is never among the untrusted picks, so the single edit below is
  // an EQUIVALENT mutant (a read error can only reach a row that is not on the list; removing it removes nothing:
  // it survived the round-2 run). The read-error branch still guards the list if the picks ever include a waiting
  // row, so the mutant plants both: the picks include ready rows AND a read error is read as `not executable`.
  { id: "M3e", what: "D.5 an untrusted row's read error is read as `not executable` (drops the row from the ready list), with ready rows asked again", file: "executor.js",
    edits: [
      ["  const picks = scanState.rotation.select(askable.filter((o) => !scanState.ready.has(o.id)))", "  const picks = scanState.rotation.select(askable)"],
      ["    else if (outcome?.kind === ASK_ANSWERED || outcome?.kind === ASK_EXECUTION) notReady.push(row.id)", "    else notReady.push(row.id)"],
    ],
    tests: ["ready-queue-cycle.test.mjs"] },
  // [goal 150c R2-2 / audit A114b] The filter ALONE (A114b's mutant C4): round 2 had no test that failed without it.
  { id: "M3f", what: "150c R2-2 a row waiting on the ready list takes rotation turns again (executor.js:1356 reverted)", file: "executor.js",
    edits: [["  const picks = scanState.rotation.select(askable.filter((o) => !scanState.ready.has(o.id)))", "  const picks = scanState.rotation.select(askable)"]],
    tests: ["ready-queue-cycle.test.mjs"] },
  { id: "M4a", what: "D.5 drop the reconcile step", file: "executor.js",
    edits: [["  if (scanState.reconcile.size > 0) await reconcilePending(publicClient)", ""]],
    tests: ["reconcile-cycle.test.mjs"] },
  { id: "M4b", what: "D.5 a failed write after a fill is not handed to reconcile", file: "executor.js",
    edits: [["        if (!fill.ok()) holdForReconcile(", "        if (false) holdForReconcile("]],
    tests: ["reconcile-cycle.test.mjs"] },
  { id: "M4c", what: "a sent transaction with an unread receipt is not held (owner answer 4a)", file: "executor.js",
    edits: [["      if (sentTxHash !== null) holdForReconcile(", "      if (false) holdForReconcile("]],
    tests: ["reconcile-cycle.test.mjs"] },
  { id: "M5a", what: "D.5 freeze error read as not frozen (the read)", file: "freeze-read.js",
    edits: [["const closed = (why) => ({ frozen: true,", "const closed = (why) => ({ frozen: false,"]],
    tests: ["freeze-read.test.mjs", "scan-visibility-cycle.test.mjs"] },
  { id: "M5b", what: "D.5 freeze error read as not frozen (the cycle)", file: "executor.js",
    edits: [["    ctx.frozen = flag.frozen !== false // only a readable `frozen: false` lets DCA through", "    ctx.frozen = flag.frozen === true && flag.unreadable !== true"]],
    tests: ["scan-visibility-cycle.test.mjs", "freeze-read.test.mjs"] },
  // ── commit 1: trust class ──
  { id: "M6", what: "c1 the priceFeed is not part of the class", file: "trust-class.js",
    edits: [["  return priceFeed === ZERO_ADDRESS || priceFeed === feed ? TRUSTED : UNTRUSTED", "  return TRUSTED"]],
    tests: ["trust-class.test.mjs"] },
  { id: "M7", what: "c1 a failed registry read drops the last good answer", file: "trust-class.js",
    edits: [["        if (!a || typeof a.registered !== \"boolean\") continue", "        if (!a || typeof a.registered !== \"boolean\") { answers.delete(token); continue }"]],
    tests: ["trust-class.test.mjs"] },
  // ── commit 2: one cycle at a time, watchdog ──
  { id: "M8", what: "c2 a tick starts while another runs", file: "cycle-loop.js",
    edits: [["    if (running) return false\n", ""], ["    nextTimer = setTimer(async () => {\n      await tick()\n      schedule()\n    }, delay)", "    nextTimer = setTimer(() => {\n      tick()\n      schedule()\n    }, intervalMs)"]],
    tests: ["cycle-loop.test.mjs"] },
  { id: "M9", what: "c2 the watchdog is never armed", file: "cycle-loop.js",
    edits: [["    arm(watchdogMs)\n", ""]],
    tests: ["cycle-loop.test.mjs"] },
  // ── commit 3: the read and the trusted batch ──
  { id: "M10", what: "c3 a page error drops the rows already read", file: "order-scan.js",
    edits: [["      return { rows, complete: false, pages, error }\n    }\n    pages++", "      return { rows: [], complete: false, pages, error }\n    }\n    pages++"]],
    tests: ["order-scan.test.mjs", "scan-trusted-cycle.test.mjs"] },
  { id: "M11", what: "c3 a failed batch is not asked again as single calls", file: "order-scan.js",
    edits: [["    failedChunks++\n    for (const item of chunk) {", "    failedChunks++\n    for (const item of []) {"]],
    tests: ["order-scan.test.mjs", "scan-trusted-cycle.test.mjs"] },
  { id: "M12", what: "c3 only the first page is read", file: "order-scan.js",
    edits: [["    if (page.length < pageSize) return { rows, complete: true, pages, error: null }", "    return { rows, complete: true, pages, error: null }"]],
    tests: ["order-scan.test.mjs", "scan-trusted-cycle.test.mjs"] },
  // ── commit 4 and the line fix ──
  { id: "M13", what: "c4 an untrusted row is asked with no gas limit", file: "untrusted-scan.js",
    edits: [["const res = await call({ to: item.to, data: item.data, gas: UNTRUSTED_GAS_LIMIT })", "const res = await call({ to: item.to, data: item.data })"]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  { id: "M14", what: "c4b a new row joins the FRONT of the line", file: "untrusted-scan.js",
    edits: [["      for (const row of fresh) toBack(row.id)", "      for (const row of fresh) place.set(row.id, started && place.size > 0 ? -(nextPlace++) : nextPlace++)"]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  { id: "M15", what: "c4 strikes need not be consecutive (an answer does not reset them)", file: "untrusted-scan.js",
    // [goal 150b] retargeted: since R4.2 the answered branch also decides the row's place in the line
    edits: [["        if (kind === ASK_ANSWERED) {\n          strikes.delete(id)\n", "        if (kind === ASK_ANSWERED) {\n"]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  // ── commit 5: ready list, reconcile ──
  { id: "M16", what: "c5 a row the path tried and did not execute keeps the front of the list", file: "ready-queue.js",
    edits: [["        if (!filled.has(id) && !notReady.has(id)) queue.set(id, true) // tried, not executed: to the back", "        if (!filled.has(id) && !notReady.has(id)) continue\n        queue.delete(id)"], ["        if (!queue.has(id)) continue\n        queue.delete(id)\n", "        if (!queue.has(id)) continue\n"]],
    tests: ["ready-queue.test.mjs", "ready-queue-cycle.test.mjs"] },
  { id: "M17", what: "c5 reconcile records without the chain's events for that order hash", file: "reconcile.js",
    edits: [["    if (!Array.isArray(logs) || !logs.some((lg) => sameHash(lg?.transactionHash, entry.txHash))) return waiting()", ""]],
    tests: ["reconcile.test.mjs"] },
  { id: "M18", what: "c5 a write limit on EVERY Supabase request (also after a transaction was sent)", file: "executor.js",
    edits: [["  const res = await fetch(url, {\n    ...options,\n    headers: {\n      apikey: SUPABASE_KEY,", "  const res = await fetch(url, {\n    signal: AbortSignal.timeout(10_000),\n    ...options,\n    headers: {\n      apikey: SUPABASE_KEY,"]],
    tests: ["scan-visibility-cycle.test.mjs", "execution-path-unchanged.test.mjs"] },
  { id: "M19", what: "c5 the path's loop is changed (one gate removed: the floor breach no longer stops a fill)", file: "executor.js",
    edits: [["        if (!floorDecision.ok) {", "        if (false) {"]],
    tests: ["execution-path-unchanged.test.mjs", "execution-path-differential.test.mjs"] },
  // ── commit 6: pruning, line, alerts, redaction ──
  { id: "M20", what: "c6 state is dropped after ONE read without the order", file: "scan-housekeeping.js",
    edits: [["        else if (!absentOnce.has(id)) {", "        else if (false) {"]],
    tests: ["scan-housekeeping.test.mjs", "scan-visibility-cycle.test.mjs"] },
  { id: "M21", what: "c6 an incomplete read prunes the ADR-026 streaks", file: "executor.js",
    edits: [["  if (scanRead.complete) {\n    const keep = scanState.absence.infra.keep(", "  if (true) {\n    const keep = scanState.absence.infra.keep("]],
    tests: ["scan-visibility-cycle.test.mjs", "infra-miss-prune.test.mjs"] },
  { id: "M22", what: "c6 an ops alert goes out every cycle", file: "scan-housekeeping.js",
    edits: [["      if (last !== undefined && t - last < cooldownMs) return false", ""]],
    tests: ["scan-housekeeping.test.mjs", "scan-visibility-cycle.test.mjs"] },
  { id: "M23", what: "c6 a failed read logs the provider's body", file: "executor.js",
    edits: [["      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }), { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })\n      if (!res.ok) throw new Error(`HTTP ${res.status}`)", "      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }), { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })\n      if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`)"]],
    tests: ["scan-trusted-cycle.test.mjs", "scan-visibility-cycle.test.mjs"] },
  { id: "M24", what: "c6 the scan reads have no time limit", file: "executor.js",
    edits: [["      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }), { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })", "      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }))"]],
    tests: ["scan-visibility-cycle.test.mjs"] },
  // ── [goal 150c / audit A114b] round 3 (M3f, above, is R2-2) ──
  { id: "M25", what: "150c R2-1(b) first contact fails only round 2's v2 zero-hash rows (A114b's real-hash rows reach the path)", file: "pinned-route.js",
    edits: [["  const signed = orderData.routerDataHash || ZERO_HASH\n  if (typeof signed !== \"string\") return false\n  const route = resolvePinnedRouterData({ orderType, orderData, signedRouterDataHash: signed })\n  return route.pinned && !route.ok",
      "  if (Object.hasOwn(orderData, \"maxSlippageBps\")) return false\n  const hash = typeof orderData.routerDataHash === \"string\" ? orderData.routerDataHash.toLowerCase() : \"\"\n  return hash === \"\" || hash === ZERO_HASH"]],
    tests: ["pinned-route.test.mjs", "own-refusals-cycle.test.mjs", "execution-path-differential.test.mjs"] },
  { id: "M26", what: "150c R2-1(b) an alert per row at first contact", file: "executor.js",
    edits: [["    stats.failedRouteNotCommitted += chunk.length\n", "    stats.failedRouteNotCommitted += chunk.length\n    for (const r of chunk) await alertOps({ kind: \"pinned-route-unusable\", detail: `order ${r.id} failed: route_not_committed` }, 7)\n"]],
    tests: ["own-refusals-cycle.test.mjs"] },
  { id: "M27", what: "150c R2-1(c) the DCA freeze is sent as failed-exec again (held back by its cooldown)", file: "executor.js",
    edits: [["{ kind: \"dca-frozen\", detail: `DCA execution is FROZEN", "{ kind: \"failed-exec\", detail: `DCA execution is FROZEN"]],
    tests: ["scan-visibility-cycle.test.mjs", "own-refusals-cycle.test.mjs"] },
  { id: "M28", what: "150c R2-1(c) failed-exec (one per order at the ladder's cap) is never held back again", file: "alert.js",
    edits: [["Object.freeze([\"dca-frozen\", ", "Object.freeze([\"failed-exec\", \"dca-frozen\", "]],
    tests: ["ops-alert-cooldown.test.mjs", "own-refusals-cycle.test.mjs"] },
  { id: "M29", what: "150c R2-1(c) the DCA freeze follows the cooldown", file: "alert.js",
    edits: [["Object.freeze([\"dca-frozen\", \"pinned-route-revert\", ", "Object.freeze([\"pinned-route-revert\", "]],
    tests: ["ops-alert-cooldown.test.mjs", "own-refusals-cycle.test.mjs"] },
  { id: "M30", what: "150c R2-3 dca-deviation follows the cooldown", file: "alert.js",
    edits: [["\"pinned-route-revert\", \"dca-deviation\", \"reconcile-pending\"", "\"pinned-route-revert\", \"reconcile-pending\""]],
    tests: ["ops-alert-cooldown.test.mjs"] },
  // ── app: commits 1 and 7 (changed in place, vitest) ──
  { id: "A1", what: "c1 app: the priceFeed is not part of the class", file: "src/lib/order-engine/trust-class.ts",
    edits: [["  return priceFeed === ZERO_ADDRESS || priceFeed === feed ? TRUSTED : UNTRUSTED", "  return TRUSTED"]],
    tests: ["src/lib/order-engine/trust-class.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  // [goal 150b R2] Since R2 the counts and the insert are one database function: A2, A3, A4 and A7 plant the same
  // faults where that logic now lives (the migration, the call's answer mapping, the class the route passes).
  { id: "A2", what: "c7 / 150b R2 the wallet ceiling counts `active` only (in the function)", file: MIGRATION_FILE,
    edits: [["   WHERE wallet = v_wallet AND chain_id = v_chain AND status IN ('active', 'executing');", "   WHERE wallet = v_wallet AND chain_id = v_chain AND status IN ('active');"]],
    tests: ["src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A3", what: "c7 / 150b R2.2 an error of the function is read as created (fail open)", file: "src/lib/order-engine/order-ceilings.ts",
    edits: [["    return { kind: 'unavailable' }\n  }\n  if (!data", "    return { kind: 'created', order: p.row }\n  }\n  if (!data"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A4", what: "c7 / 150b R2.1 a trusted order is refused by the untrusted ceiling (the route passes every order as untrusted)", file: "src/app/api/orders/route.ts",
    edits: [["trust: orderTrust.trust, registry: orderTrust.countRegistry", "trust: 'untrusted', registry: orderTrust.countRegistry"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts"] },
  { id: "A5", what: "c7 the wallet ceiling is 37", file: "src/lib/order-engine/order-ceilings.ts",
    edits: [["export const MAX_LIVE_ORDERS_PER_WALLET = 36", "export const MAX_LIVE_ORDERS_PER_WALLET = 37"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A6", what: "c7 the untrusted ceiling is 401", file: "src/lib/order-engine/order-ceilings.ts",
    edits: [["export const MAX_LIVE_UNTRUSTED_ORDERS = 400", "export const MAX_LIVE_UNTRUSTED_ORDERS = 401"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  // The three below change the function's logic, which only the Postgres test runs (`needs`): without
  // ORDERS_SQL_TEST_DSN they are reported NOT RUN, never killed or survived.
  { id: "A7", what: "c7 / 150b R2 the wallet ceiling is never enforced (in the function)", file: MIGRATION_FILE, needs: SQL_DSN,
    edits: [["  IF v_live >= c_max_wallet THEN", "  IF false THEN"]],
    tests: [SQL_TEST] },
  { id: "A8", what: "150b R2.1 no locks: count, then insert, with nothing held (the A114 S-3 race)", file: MIGRATION_FILE, needs: SQL_DSN,
    edits: [["  PERFORM pg_advisory_xact_lock(28001, v_chain);\n  PERFORM pg_advisory_xact_lock(28002, hashtext(v_chain::text || ':' || v_wallet));\n", ""]],
    tests: [SQL_TEST] },
  { id: "A9", what: "150b R2.1 the untrusted ceiling ignores the class (a trusted order refused by a full untrusted pool)", file: MIGRATION_FILE, needs: SQL_DSN,
    edits: [["    IF p_trust = 'untrusted' AND v_live - v_trusted >= c_max_untrusted THEN", "    IF v_live - v_trusted >= c_max_untrusted THEN"]],
    tests: [SQL_TEST] },
  // ── [goal 150c / audit A114b] round 3 ──
  { id: "A10", what: "150c R2-1(a) a v2 non-DCA order without its stored route is accepted again (the checks v3-only)", file: "src/app/api/orders/route.ts",
    edits: [["    const nonDcaOrder = pinnedOrder || nonDcaV2\n", "    const nonDcaOrder = pinnedOrder\n"]],
    tests: ["src/app/api/orders/orders-create.validation.test.ts", "src/app/api/orders/orders-order-data-differential.test.ts", "src/app/api/orders/orders-server-builds-order-data.test.ts"] },
  { id: "A11", what: "150c R2-1(a) a v2 non-DCA order whose stored route does not hash to the signed hash is accepted (presence only)", file: "src/app/api/orders/route.ts",
    edits: [["    if (nonDcaOrder && !routerDataMatchesSigned) {", "    if (pinnedOrder && !routerDataMatchesSigned) {"]],
    tests: ["src/app/api/orders/orders-create.validation.test.ts", "src/app/api/orders/orders-server-builds-order-data.test.ts"] },
  // R2-4 (owner answer 2026-12-03): each fault twice, the migration's text (runs) and the SQL on Postgres (`needs`)
  { id: "A12", what: "150c R2-4 no lock_timeout in the function (the text)", file: MIGRATION_FILE,
    edits: [["  SET LOCAL lock_timeout = '2s';\n", ""]],
    tests: ["src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A13", what: "150c R2-4 no lock_timeout: a call behind a chain lock held 3 s waits it out and inserts", file: MIGRATION_FILE, needs: SQL_DSN,
    edits: [["  SET LOCAL lock_timeout = '2s';\n", ""]],
    tests: [SQL_TEST] },
  { id: "A14", what: "150c R2-4 no elapsed check before the insert (the text)", file: MIGRATION_FILE,
    edits: [["  IF clock_timestamp() - v_started > interval '2 seconds' THEN", "  IF false THEN"]],
    tests: ["src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A15", what: "150c R2-4 no elapsed check: a call whose two lock waits add up past 2 s inserts", file: MIGRATION_FILE, needs: SQL_DSN,
    edits: [["  IF clock_timestamp() - v_started > interval '2 seconds' THEN", "  IF false THEN"]],
    tests: [SQL_TEST] },
  // ── [goal 158] Split DCA wiring: the six faults details F.6 name ──
  { id: "B1", what: "158 F.6 pre-ask filter removed: the scan gets every row, legs that are not picks included", file: "executor.js",
    edits: [["const { batch: readyRecords } = await scanOrders(publicClient, scanRows, scanRead.complete, present)", "const { batch: readyRecords } = await scanOrders(publicClient, orders, scanRead.complete, present)"]],
    tests: ["basket-legs.test.mjs", "basket-legs-cycle.test.mjs"] },
  { id: "B2", what: "158 F.6 pre-lock check removed", file: "executor.js",
    edits: [["      if ((await basketRefusal(dbOrder)) !== null) { skipped++; continue }", "      if (false) { skipped++; continue }"]],
    tests: ["basket-legs.test.mjs", "basket-legs-cycle.test.mjs"] },
  { id: "B3", what: "158 F.6 unique-violation read-back removed: a second process's insert of a decided tick is a failure", file: "basket-db.js",
    edits: [['      if (body && body.code === "23505") return readTick(row.basket_id, row.tick)\n', ""]],
    tests: ["basket-db.test.mjs"] },
  { id: "B4", what: "158 F.6 clock clamp removed: the basket clock may step back", file: "basket-wiring.js",
    edits: [["    if (s > last) last = s", "    last = s"]],
    tests: ["basket-step.test.mjs"] },
  { id: "B5", what: "158 F.6 in-flight list defaulting to empty before the boot reconcile has read its rows", file: "basket-wiring.js",
    edits: [["const inFlight = bootHeldIds === null ? null : new Set(", "const inFlight = bootHeldIds === null ? new Set() : new Set("]],
    tests: ["basket-step.test.mjs"] },
  // [goal 158b commit 2] retargeted: the probe asks each table through one helper (the same column lists as the reads)
  { id: "B6", what: "158 F.6 a missing table treated as an error (not 'missing': the keeper reads and probes for nothing, the line never comes)", file: "basket-db.js",
    edits: [['if (kind === "missing-table") return { state: "missing", table,', 'if (kind === "missing-table") return { state: "error", table,']],
    tests: ["basket-db.test.mjs", "basket-tables-missing.test.mjs"] },
  // ── [goal 158] at least one per commit ──
  { id: "B7", what: "158 commit 2 the journal's counted read not checked (a short read taken as the whole journal)", file: "basket-db.js",
    edits: [['      if (read !== expected) throw new BasketDbError("journal read is partial")', ""]],
    tests: ["basket-db.test.mjs"] },
  { id: "B8", what: "158 commit 2 tables missing: a row with basket_id allowed at the gate", file: "basket-legs.js",
    edits: [["  if (tables.refusesBasketRows()) return `the basket tables are ${tables.state}: a leg never runs`", ""]],
    tests: ["basket-legs.test.mjs", "basket-legs-cycle.test.mjs", "basket-tables-missing.test.mjs"] },
  { id: "B9", what: "158 commit 3 R2-1 a pick on a complete leg is offered", file: "basket-wiring.js",
    edits: [["        if (row && Number.isSafeInteger(row.dca_executed) && Number.isSafeInteger(row.dca_total) && row.dca_executed < row.dca_total) kept.push(pick)", "        if (row) kept.push(pick)"]],
    tests: ["basket-step.test.mjs"] },
  { id: "B10", what: "158 commit 3 a database transport error does not stop the cycle's remaining decisions", file: "basket-wiring.js",
    edits: [['        if (name !== "resolvePrice" && isTransportOrTimeout(err)) dbTrouble ??= `${name}: ${describe(err)}`', ""]],
    tests: ["basket-step.test.mjs"] },
  { id: "B11", what: "158 commit 3 a leg whose stored order_hash is not the hash of its signed fields is decided", file: "basket-wiring.js",
    edits: [["          return orderHashOf(r) !== String(r.order_hash).toLowerCase()", "          return false"]],
    tests: ["basket-step.test.mjs"] },
  { id: "B12", what: "158 commit 4 the pre-lock check without the clock read again (an ended tick's pick runs)", file: "basket-legs.js",
    edits: [["  if (tick !== pick.tick) return", "  if (false) return"]],
    tests: ["basket-legs.test.mjs", "basket-legs-cycle.test.mjs"] },
  { id: "B13", what: "158 commit 4 a leg known by basket_id only (a copy of a signed leg runs on the ordinary path)", file: "basket-legs.js",
    edits: [["    return key.v3Dca === true && key.hash !== null && legHashes.has(key.hash)", "    return false"]],
    tests: ["basket-legs.test.mjs", "basket-legs-cycle.test.mjs"] },
  { id: "B14", what: "158 commit 4 legs that are not picks stay on the ready list", file: "executor.js",
    edits: [["if (scanState.ready.has(row.id) && !answer.picks.has(row.id) && basketLegs.isLeg(row, answer.legHashes)) scanState.ready.remove(row.id)", "if (false) scanState.ready.remove(row.id)"]],
    tests: ["basket-legs.test.mjs", "basket-legs-cycle.test.mjs"] },
  { id: "B15", what: "158 commit 4 another basket's row taken as this basket's leg", file: "basket-wiring.js",
    edits: [[" && r.basket_id === basket.id)", ")"]],
    tests: ["basket-legs.test.mjs", "basket-legs-cycle.test.mjs", "basket-step.test.mjs", "basket-cycle.test.mjs"] },
  { id: "B16", what: "158 commit 5 basket_capable published true when the self-check failed", file: "executor.js",
    edits: [["  if (!check.ok) why.push(`the coordinator's self-check failed: ${check.reason}`)", ""]],
    tests: ["basket-visibility.test.mjs"] },
  // [goal 158b commit 2] retargeted: the numbers are on the line in every state the basket code runs in (active())
  { id: "B17", what: "158 commit 5 basket numbers on the scan line with the tables missing", file: "executor.js",
    edits: [["const baskets = basketTables.active() ? (basketStatsNow", "const baskets = true ? (basketStatsNow"]],
    tests: ["basket-visibility.test.mjs"] },
  { id: "B18", what: "158 commit 5 no journal read again before the no-pick alert (a pick stored and filled by another process alerts)", file: "basket-wiring.js",
    edits: [["      const again = await db.readJournals([basket.id])\n      if (late()) return // [goal 158c §2] answered after the step's deadline: the step has returned; checked next cycle\n      picks = picksOf(again.get(basket.id) ?? [])", ""]],
    tests: ["basket-visibility.test.mjs"] },
  { id: "B19", what: "158 commit 5 basket-leg-without-pick held back by the ops-alert cooldown", file: "alert.js",
    // [goal 167 A] RETARGETED: goal 167 adds its kinds after this one in OPS_ALERT_NEVER_SUPPRESSED
    edits: [['"long-cycle", "basket-leg-without-pick", ', '"long-cycle", ']],
    tests: ["basket-visibility.test.mjs"] },
  { id: "B20", what: "158 commit 5 the legs of a new basket announced as DCA positions (three alerts, not one)", file: "executor.js",
    edits: [["  for (const id of legIds) seenDcaOrderIds.add(id)", ""]],
    tests: ["basket-visibility.test.mjs"] },
  { id: "B21", what: "158 commit 6 a pick's row is not read again before the lock (another process ran the pick)", file: "executor.js",
    edits: [["if (reason === null && basketCycle !== null && basketCycle.picks.has(dbOrder.id)) {", "if (false) {"]],
    tests: ["basket-legs-cycle.test.mjs"] },
  { id: "B22", what: "158 commit 6 the executed count is not compared with the pick's", file: "basket-legs.js",
    edits: [["  if (row.dca_executed !== pick.done) return", "  if (false) return"]],
    tests: ["basket-legs.test.mjs", "basket-legs-cycle.test.mjs"] },
  { id: "B23", what: "158 commit 6 a pick's row that cannot be read again lets the pick through", file: "executor.js",
    edits: [["reason = again.row === null ? again.reason : legRefusal(", "reason = again.row === null ? null : legRefusal("]],
    tests: ["basket-legs-cycle.test.mjs"] },
  { id: "B24", what: "158 commit 6 the pick records a wrong executed count (every pick of a later tick refused)", file: "basket-wiring.js",
    edits: [["done: rows.find((r) => r.id === pick.orderId).dca_executed })", "done: 0 })"]],
    tests: ["basket-property-control.test.mjs"] },
  // ── [goal 158b] round 2 after audit A118: the five faults the goal names (C1 to C5), each killed by the tests named ──
  { id: "C1", what: "158b S-1 the hold on v3Dca restored: before the first good read every signed V3 DCA row is held", file: "basket-legs.js",
    edits: [["    if (!(legHashes instanceof Set) || legHashes.size === 0) return false\n    // a leg signs", "    if (legHashes === null) return key.v3Dca === true\n    if (!(legHashes instanceof Set) || legHashes.size === 0) return false\n    // a leg signs"]],
    tests: ["basket-read-failing-503.test.mjs", "basket-legs.test.mjs", "basket-legs-cycle.test.mjs"] },
  { id: "C2", what: "158b S-2 the refresh removed: while capable the stamp is never written again (it expires on a live keeper)", file: "basket-capability.js",
    edits: [[": capable === true && since >= CAPABILITY_REFRESH_MS", ": false"]],
    tests: ["basket-capability-keeper.test.mjs", "basket-capability.test.mjs"] },
  { id: "C3a", what: "158b S-2 shutdown not publishing false: the shutdown is not given the capability's stop()", file: "executor.js",
    edits: [[", beforeExit: () => basketCapability.stop() })", " })"]],
    tests: ["basket-capability-keeper.test.mjs", "shutdown.test.mjs"] },
  { id: "C3b", what: "158b S-2 shutdown not publishing false: stop() writes nothing", file: "basket-capability.js",
    edits: [["const res = await write(false, { timeoutMs: CAPABILITY_STOP_LIMIT_MS })", "const res = { ok: true }"]],
    tests: ["basket-capability-keeper.test.mjs", "basket-capability.test.mjs"] },
  { id: "C4a", what: "158b S-2 the chain list ignored: the keeper is capable on any chain", file: "executor.js",
    edits: [["const BASKET_CHAIN_LISTED = BASKET_CHAINS.chains.includes(CHAIN_ID)", "const BASKET_CHAIN_LISTED = true"]],
    tests: ["basket-capability-keeper.test.mjs"] },
  { id: "C4b", what: "158b S-2 the chain list ignored by the step: an unlisted chain decides baskets while it says false", file: "executor.js",
    edits: [["      chainListed: BASKET_CHAIN_LISTED,\n", ""]],
    tests: ["basket-capability-keeper.test.mjs"] },
  { id: "C5a", what: "158b S-3 a failed read not counted: the run of failed cycles never grows (no alert, /health 0)", file: "basket-wiring.js",
    edits: [["      failingCycles++\n", ""]],
    tests: ["basket-read-failing-503.test.mjs", "basket-step.test.mjs"] },
  { id: "C5b", what: "158b S-3 a failed read not counted: basket_read_errors stays 0 on the line", file: "basket-wiring.js",
    edits: [["      out.stats.basketReadErrors++\n      const why = failureText(err)", "      const why = failureText(err)"]],
    tests: ["basket-read-failing-503.test.mjs", "basket-step.test.mjs"] },
  { id: "C5c", what: "158b S-3 a failed read not counted: a failed probe (tables unknown or drift) is not on the line", file: "basket-wiring.js",
    edits: [["        out.stats.basketReadErrors++\n        const why = `${probe.kind", "        const why = `${probe.kind"]],
    tests: ["basket-read-failing-503.test.mjs", "basket-step.test.mjs"] },
  { id: "C6a", what: "158b S-4 the basket step not run on the no-active-orders path (a finished basket stays active)", file: "executor.js",
    edits: [["    basketCycle = await runBasketStep(publicClient, scanRead.rows, { pricing: false })\n    basketStatsNow = basketCycle.stats\n    await basketAlerts(basketCycle.events ?? [], obsCtx)\n", ""]],
    tests: ["basket-idle-path.test.mjs"] },
  { id: "C6b", what: "158b S-4 prices asked on the no-active-orders path", file: "executor.js",
    edits: [["runBasketStep(publicClient, scanRead.rows, { pricing: false })", "runBasketStep(publicClient, scanRead.rows, { pricing: true })"]],
    tests: ["basket-idle-path.test.mjs"] },
  { id: "C6c", what: "158b S-5 tables missing at boot: the capability's second line restored", file: "basket-capability.js",
    edits: [["      if (state === \"missing\" || state === \"off\") return\n", "      if (state === \"missing\" || state === \"off\") return log(`  baskets: basket_capable NOT published on chain ${chainId} (the basket tables are ${state})`)\n"]],
    tests: ["basket-idle-path.test.mjs", "basket-visibility.test.mjs"] },
  // ── goal 162: three owner decisions and audit A118c R3-1 ──
  { id: "D1", what: "162 A the band tested against 1 for EURC", file: "basket-scheduler.js",
    edits: [["Math.abs(px[s] / (peg ?? 1) - 1) + add > band", "Math.abs(px[s] / 1 - 1) + add > band"]],
    tests: ["basket-peg.test.mjs", "basket-scheduler.test.mjs"] },
  { id: "D2", what: "162 A bandAdd without the peg's own deviation", file: "basket-prices.js",
    edits: [["{ ...answer, bandAdd: answer.bandAdd + pegged.bandAdd, peg: pegged.peg }", "{ ...answer, peg: pegged.peg }"]],
    tests: ["basket-peg.test.mjs", "basket-prices.test.mjs"] },
  { id: "D3", what: "162 B the decision's 3 600 s leaking into the ordinary quote context", file: "price-sources.js",
    edits: [["const maxAgeSec = givenMaxAgeSec ?? getMaxPriceAgeSec(env)", "const maxAgeSec = givenMaxAgeSec ?? 3_600"]],
    tests: ["basket-decision-age.test.mjs", "price-sources.test.mjs"] },
  { id: "D4", what: "162 C a stopped leg picked", file: "basket-scheduler.js",
    edits: [["    if (state[i].stopped) return LEG_REASONS.STOPPED\n", ""]],
    tests: ["basket-scheduler.test.mjs", "basket-coordinator.property.test.mjs", "basket-stopped-leg.test.mjs"] },
  { id: "D5", what: "162 C a stopped leg still counted in the calendar", file: "basket-scheduler.js",
    edits: [["const live = state.filter((leg) => !leg.stopped)", "const live = state"]],
    tests: ["basket-scheduler.test.mjs", "basket-coordinator.property.test.mjs"] },
  { id: "D6", what: "162 C a stopped leg refusing the basket", file: "basket-coordinator.js",
    edits: [["if (order.done >= basket.legs[i].n || order.stopped) return", "if (order.done >= basket.legs[i].n) return"]],
    tests: ["basket-coordinator.test.mjs", "basket-coordinator.property.test.mjs", "basket-stopped-leg.test.mjs"] },
  { id: "D7", what: "162 D the R3-1 clock replaced by a count (11 hits: the same as 5 minutes at one cycle every 30 s)", file: "basket-wiring.js",
    edits: [
      ["  let slowLast = null\n", "  let slowLast = null\n  let slowHits = 0\n"],
      ["slowSince !== null && slowLast - slowSince >= BASKET_STEP_SLOW_MS", "slowSince !== null && slowHits >= 11"],
      ["      slowLast = null\n      slowAlerted = false\n", "      slowLast = null\n      slowAlerted = false\n      slowHits = 0\n"],
      ["    slowLast = nowMs\n", "    slowLast = nowMs\n    slowHits++\n"],
    ],
    tests: ["basket-step-slow.test.mjs"] },
  { id: "D8", what: "162 C a pick stored before its leg stopped is still offered", file: "basket-coordinator.js",
    edits: [["    if (orders[pick.leg].stopped) {", "    if (false) {"]],
    tests: ["basket-coordinator.test.mjs", "basket-coordinator.property.test.mjs"] },
  { id: "D9", what: "162 D basket_capable refreshed while the basket step is slow", file: "basket-capability.js",
    edits: [["return !stepSlow && lastRead !== null", "return lastRead !== null"]],
    tests: ["basket-step-slow.test.mjs"] },
  // ── goal 162 round 2: audit A121 S-1 and S-5 ──
  { id: "D10", what: "162 D (A121 S-1) a basket in `reference` mode before its first tick never due", file: "basket-wiring.js",
    edits: [["tick === null ? timeline.referenceDeadline !== null && now < timeline.referenceDeadline :", "tick === null ? false :"]],
    tests: ["basket-step-slow.test.mjs"] },
  { id: "D11", what: "162 D (A121 S-1) STILL_DUE without the step's deadline", file: "basket-wiring.js",
    edits: [["const STILL_DUE = new Set([\n  WIRING_REASONS.STEP_DEADLINE,\n", "const STILL_DUE = new Set([\n"]],
    tests: ["basket-step-slow.test.mjs"] },
  { id: "D12", what: "162 D (A121 S-1, S-5 :181) STILL_DUE without db_trouble", file: "basket-wiring.js",
    edits: [["  WIRING_REASONS.DB_TROUBLE,\n  COORDINATOR_REASONS.PRICE_ERROR,\n", "  COORDINATOR_REASONS.PRICE_ERROR,\n"]],
    tests: ["basket-step-slow.test.mjs"] },
  { id: "D13", what: "162 D (A121 S-1) STILL_DUE without price_error", file: "basket-wiring.js",
    edits: [["  COORDINATOR_REASONS.PRICE_ERROR,\n  COORDINATOR_REASONS.JOURNAL_UNREADABLE,\n", "  COORDINATOR_REASONS.JOURNAL_UNREADABLE,\n"]],
    tests: ["basket-step-slow.test.mjs"] },
  { id: "D14", what: "162 D (A121 S-1) STILL_DUE without journal_unreadable", file: "basket-wiring.js",
    edits: [["  COORDINATOR_REASONS.JOURNAL_UNREADABLE,\n  COORDINATOR_REASONS.JOURNAL_WRITE_FAILED,\n", "  COORDINATOR_REASONS.JOURNAL_WRITE_FAILED,\n"]],
    tests: ["basket-step-slow.test.mjs"] },
  { id: "D15", what: "162 D (A121 S-1) STILL_DUE without journal_write_failed", file: "basket-wiring.js",
    edits: [["  COORDINATOR_REASONS.JOURNAL_WRITE_FAILED,\n])", "])"]],
    tests: ["basket-step-slow.test.mjs"] },
  { id: "D16", what: "162 D (A121 S-5 :493) the cycle's journal read not kept for isDue (every open tick read as due)", file: "basket-wiring.js",
    edits: [["      seen.journals = journals\n", ""]],
    tests: ["basket-step-slow.test.mjs"] },
  // [goal 167 A] a leg's send path: the five faults 167-details names (E1 to E5), then the rest of A (E6 to E10).
  { id: "E1", what: "167 A the chain count read removed (a leg is sent on the database's count)", file: "executor.js",
    // [goal 167 B] RETARGETED: the gate moved into legSendRefusal before A's commit (its first table ran on the tree before that)
    edits: [["  const verdict = await legChainGate(publicClient, dbOrder, execAddress)\n  return verdict === \"send\" ? null : verdict\n", "  return null\n"]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "E2", what: "167 A `>=` for `>` in rule 3 (an equal count read as the chain ahead)", file: "leg-chain-count.js",
    edits: [["if (chainCount > pickCount) return \"ahead\"", "if (chainCount >= pickCount) return \"ahead\""]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "E3", what: "167 A sent on a failed read", file: "executor.js",
    edits: [["    await legNotSent(dbOrder, \"chain-count-unread\")\n    return \"unread\"", "    return \"send\""]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "E4", what: "167 A a missing fill recorded twice (the fills already recorded counted among the missing)", file: "leg-chain-count.js",
    edits: [["  const after = sorted.slice(at + 1)", "  const after = sorted"]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "E5", what: "167 A the failed read counted on the 8-miss ladder", file: "executor.js",
    edits: [["  await updateOrderStatus(dbOrder.id, \"active\")\n  recordInfraMiss(orderInfraMisses, dbOrder.id, { reason, nowMs: Date.now() })", "  await handleExecutionFailure(dbOrder, { err: Object.assign(new Error(`execution reverted ${reason}`), { name: \"ContractFunctionExecutionError\" }) })"]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "E6", what: "167 A the missing fills numbered with the chain's count (reconcile.js ignores a fill's own number)", file: "reconcile.js",
    edits: [["      executionNumber = own ?? count\n", "      executionNumber = count\n"]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "E7", what: "167 A the lost-receipt catch-up removed (a leg's last chunk stays unrecorded)", file: "executor.js",
    edits: [["  await catchUpLegFills(publicClient, legRowsNow ?? [], readyBatch)\n", ""]],
    tests: ["basket-leg-chain-count.test.mjs", "basket-leg-send.property.test.mjs"] },
  { id: "E8", what: "167 A a leg's fill: the order patch before the execution row (as an ordinary order's)", file: "executor.js",
    // [goal 167 B] RETARGETED: the leg's row-first order moved into legRowFirst before A's commit
    edits: [["  if (!basketLegs.isLeg(dbOrder, basketCycle ? basketCycle.legHashes : null)) return patch()\n", "  return patch()\n"]],
    tests: ["basket-leg-chain-count.test.mjs", "basket-leg-send.property.test.mjs"] },
  { id: "E9", what: "167 A the chain behind alerted at every attempt", file: "executor.js",
    edits: [["  if (legChainAlerted.has(key)) return\n", ""]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "E10", what: "167 A the gate applied to ordinary orders too", file: "executor.js",
    // [goal 167 B] RETARGETED: the gate moved into legSendRefusal before A's commit
    edits: [["  if (!basketLegs.isLeg(dbOrder, basketCycle ? basketCycle.legHashes : null)) return null\n  if (!isV3) {\n", "  if (!(dbOrder.order_type === \"dca\" || basketLegs.isLeg(dbOrder, basketCycle ? basketCycle.legHashes : null))) return null\n  if (!isV3) {\n"]],
    tests: ["leg-send-ordinary-differential.test.mjs"] },
  // [goal 167 C] recording a fill never moves a row out of cancelled, expired or failed: the two faults 167-details
  // names (F1, F2), then each writer of a fill taken back to the unconditioned patch (F3, F4, F5).
  { id: "F1", what: "167 C a fill moving a cancelled row to active (a fill that is not the last lands with its status)", file: "executor.js",
    edits: [["async function patchFillRow(orderId, patch) {\n", "async function patchFillRow(orderId, patch) {\n  if (patch.status === \"active\") return patchOrderRow(orderId, patch)\n"]],
    tests: ["fill-keeps-closed-status.test.mjs"] },
  { id: "F2", what: "167 C a fill moving a cancelled row to executed (the last fill lands with its status)", file: "executor.js",
    edits: [["async function patchFillRow(orderId, patch) {\n", "async function patchFillRow(orderId, patch) {\n  if (patch.status === \"executed\") return patchOrderRow(orderId, patch)\n"]],
    tests: ["fill-keeps-closed-status.test.mjs"] },
  { id: "F3", what: "167 C the reconcile's fill patch unconditioned (as on main)", file: "executor.js",
    edits: [["    patchOrder: (orderId, patch) => patchFillRow(orderId, patch),", "    patchOrder: (orderId, patch) => patchOrderRow(orderId, patch),"]],
    tests: ["fill-keeps-closed-status.test.mjs"] },
  { id: "F4", what: "167 C the order loop's Limit fill patch unconditioned (as on main)", file: "executor.js",
    edits: [["          await fill.patch(patchFillRow(dbOrder.id, {", "          await fill.patch(patchOrderRow(dbOrder.id, {"]],
    tests: ["fill-keeps-closed-status.test.mjs"] },
  { id: "F5", what: "167 C a row that left active or executing: its fill not recorded at all (the second request removed)", file: "executor.js",
    edits: [["  return patchOrderRow(orderId, kept, { where: FILL_KEEPS_STATUS })\n", "  return res\n"]],
    tests: ["fill-keeps-closed-status.test.mjs"] },
  // [goal 167 B] G1 to G6 are the six faults 164-details.md names, in its order; G7 to G9 plant B's own guards.
  { id: "G1", what: "167 B the rule applied to an ordinary order (the leg check removed)", file: "executor.js",
    edits: [["  if (!basketLegs.isLeg(dbOrder, basketCycle ? basketCycle.legHashes : null)) return null\n  const cause = unfundedCauseOf(", "  const cause = unfundedCauseOf("]],
    tests: ["basket-leg-unfunded.test.mjs", "leg-send-ordinary-differential.test.mjs"] },
  { id: "G1b", what: "167 B G1 again, seen by the ordinary-order differential alone (errors at the send, head = main)", file: "executor.js",
    edits: [["  if (!basketLegs.isLeg(dbOrder, basketCycle ? basketCycle.legHashes : null)) return null\n  const cause = unfundedCauseOf(", "  const cause = unfundedCauseOf("]],
    tests: ["leg-send-ordinary-differential.test.mjs"] },
  { id: "G2", what: "167 B the miss counted on the 8-miss ladder", file: "executor.js",
    // [goal 184 C2] the line now moves the row only out of `executing` (moveOrderStatus); the mutant plants the same count
    edits: [["    await moveOrderStatus(dbOrder.id, \"executing\", buildInfraMissPatch(new Date().toISOString(), reason)) // [goal 184 C2] only out of the keeper's own lock\n", "    await moveOrderStatus(dbOrder.id, \"executing\", { ...buildInfraMissPatch(new Date().toISOString(), reason), consecutive_failures: Number(dbOrder.consecutive_failures ?? 0) + 1 })\n"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  { id: "G3", what: "167 B the leg marked failed after 3 unfunded misses in a row", file: "executor.js",
    edits: [["  if (basketStatsNow) basketStatsNow.unfunded = (basketStatsNow.unfunded ?? 0) + 1\n", "  if (infra.streak >= 3) await patchOrderRow(dbOrder.id, { status: \"failed\", error: `insufficient_${cause}` })\n  if (basketStatsNow) basketStatsNow.unfunded = (basketStatsNow.unfunded ?? 0) + 1\n"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  { id: "G4", what: "167 B the rule widened to every other permanent cause (a nonce text read as a shortfall)", file: "leg-unfunded.js",
    edits: [["  if (terminal && reason === FAILURE_REASON.INSUFFICIENT_ALLOWANCE) return \"allowance\"\n", "  if (terminal && reason === FAILURE_REASON.INSUFFICIENT_ALLOWANCE) return \"allowance\"\n  if (terminal) return \"balance\"\n"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  { id: "G5", what: "167 B the alert sent once per basket and CYCLE (not per process)", file: "executor.js",
    edits: [["  if (pick && !legUnfundedAlerted.has(pick.basketId)) {\n    legUnfundedAlerted.add(pick.basketId)\n", "  if (pick && !legUnfundedAlerted.has(`${pick.basketId}:${pick.cycle}`)) {\n    legUnfundedAlerted.add(`${pick.basketId}:${pick.cycle}`)\n"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  { id: "G6", what: "167 B the stored reason never cleared (a later fill does not end it)", file: "leg-unfunded.js",
    edits: [["  return Number.isFinite(last) && last >= at ? null : cause\n", "  return cause\n"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  { id: "G7", what: "167 B a sent transaction read as unfunded (the txSent guard removed)", file: "leg-unfunded.js",
    edits: [["  if (txSent || err == null) return null", "  if (err == null) return null"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  { id: "G8", what: "167 B an expired leg read as unfunded (expiry first removed)", file: "leg-unfunded.js",
    edits: [["  if (Number.isFinite(expiry) && expiry > 0 && Number.isFinite(nowSec) && expiry < nowSec) return null", "  if (false) return null"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  { id: "G9", what: "167 B the two selectors swapped (a balance shortfall stored as allowance)", file: "leg-unfunded.js",
    edits: [["  [selectorOf(\"InsufficientBalance()\")]: \"balance\",\n  [selectorOf(\"InsufficientAllowance()\")]: \"allowance\",\n", "  [selectorOf(\"InsufficientBalance()\")]: \"allowance\",\n  [selectorOf(\"InsufficientAllowance()\")]: \"balance\",\n"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  // [goal 167 round 2, audit A122 S-1]
  // [goal 168 commit 2] H1 RETARGETED: since R2-1's guard (SwapFailed data answers null first) `swapReason` reaches the text
  // rules only without that guard (the loop sets it only for SwapFailed data), so S-1's fault is planted with the guard removed.
  { id: "H1", what: "167 B r2 (A122 S-1) the router's text inside SwapFailed (`swapReason`) read by the shortfall rule again", file: "leg-unfunded.js",
    edits: [["    if (selector === SWAP_FAILED) return null", "    if (false) return null"], ["  const { terminal, reason } = classifyFailure({ err, swapReason: null })\n", "  const { terminal, reason } = classifyFailure({ err, swapReason })\n"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  // [goal 167 round 2, audit A122 S-6]
  { id: "H2", what: "167 A r2 (A122 MA1) the missing fills not put in chain order (the sort removed)", file: "leg-chain-count.js",
    edits: [["  sorted.sort((a, b) => {\n", "  if (false) sorted.sort((a, b) => {\n"]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "H3", what: "167 A r2 (A122 MA5) A's two alerts deduplicated per order only (one kind hides the other)", file: "executor.js",
    edits: [["  const key = `${kind}:${dbOrder.id}`\n  if (legChainAlerted.has(key)) return", "  const key = `${dbOrder.id}`\n  if (legChainAlerted.has(key)) return"]],
    tests: ["basket-leg-chain-count.test.mjs"] },
  { id: "H4", what: "167 C r2 (A122 MC2) an unreadable answer to the fill's first PATCH taken as landed (no second request)", file: "executor.js",
    edits: [["  if (Array.isArray(rows) && rows.length > 0) return res\n", "  if (!Array.isArray(rows) || rows.length > 0) return res\n"]],
    tests: ["fill-keeps-closed-status.test.mjs"] },
  // ── [goal 168] ──
  { id: "I1", what: "168 commit 2 (A122b R2-1) SwapFailed data read by the text rules again (the selector check removed)", file: "leg-unfunded.js",
    edits: [["    if (selector === SWAP_FAILED) return null", "    if (false) return null"]],
    tests: ["basket-leg-unfunded.test.mjs"] },
  { id: "I2", what: "168 commit 3 (A122 S-2) the search's range starts at dca_last_exec again (the row's transaction's block not read)", file: "leg-chain-count.js",
    edits: [["          if (want.rowTxHash) {\n", "          if (false) {\n"]],
    tests: ["basket-leg-fill-search.test.mjs"] },
  { id: "I3", what: "168 commit 3 (A122 S-2) a held fill drops the fills found after it (no `rest`)", file: "executor.js",
    edits: [["      scanState.reconcile.add(rest.length > 0 ? { ...entry, rest } : entry)\n", "      scanState.reconcile.add(entry)\n"]],
    tests: ["basket-leg-fill-search.test.mjs"] },
  { id: "I4", what: "168 commit 3 (A122 S-2) the reconcile records the held fill but not the fills after it", file: "executor.js",
    edits: [["      if (Array.isArray(entry.rest) && entry.rest.length > 0) await recordFoundFills(", "      if (false) await recordFoundFills("]],
    tests: ["basket-leg-fill-search.test.mjs"] },
  { id: "I5", what: "168 commit 3 (A122 S-2) a row's transaction with no receipt: the range from dca_last_exec, not before the row's creation", file: "leg-chain-count.js",
    edits: [["            else fromSec = Number.isFinite(want.createdSec) ? Math.min(want.createdSec, want.fromSec) : want.fromSec\n", "            else fromSec = want.fromSec\n"]],
    tests: ["basket-leg-fill-search.test.mjs"] },
  { id: "I6", what: "168 commit 3 (S-2, found by the property) a leg left executing, more than one fill behind: the boot reconcile records only the latest, as the count", file: "executor.js",
    edits: [["    const leg = bootLegRows.has(f.orderId) ? await legBootFill(", "    const leg = false && bootLegRows.has(f.orderId) ? await legBootFill("]], // [goal 168d] retargeted
    tests: ["basket-leg-fill-search.test.mjs"] },
  { id: "I7", what: "168 commit 4 (A122 pre-existing) a picked leg the scan did not find ready: its count never read", file: "executor.js",
    edits: [["      await legPickCount(publicClient, row)\n", "      if (false) await legPickCount(publicClient, row)\n"]],
    tests: ["basket-leg-pick-count.test.mjs"] },
  { id: "I8", what: "168 commit 4 the picked leg's count read every cycle, not once per pick", file: "executor.js",
    edits: [["  if (legPickRead.get(row.id) === key) return\n", "  if (false) return\n"]],
    tests: ["basket-leg-pick-count.test.mjs"] },
  { id: "I9", what: "168 commit 4 the picked leg's count read, the chain ahead not recorded", file: "executor.js",
    edits: [["  if (legChainVerdict({ chainCount, pickCount: row.dca_executed }) !== \"ahead\") {\n    legPickRead.set(row.id, key)\n", "  if (true) {\n    legPickRead.set(row.id, key)\n"]],
    tests: ["basket-leg-pick-count.test.mjs"] },
  { id: "I10", what: "168 commit 5 (A122 S-5) the mark of an earlier process never consulted: once per process again (RETARGETED in 168b S-2)", file: "executor.js",
    edits: [["    sent = Boolean(parsed) && Number.isFinite(parsed.lastSentAt) && parsed.lastSentAt <= Date.now()\n", "    sent = false\n"]],
    tests: ["basket-leg-alert-restart.test.mjs", "basket-stopped-leg.test.mjs"] },
  { id: "I11", what: "168 commit 5 the mark expires after the boot alert's hour (cooldown 1 h, not none) (RETARGETED in 168b S-2)", file: "executor.js",
    edits: [["parsed.lastSentAt <= Date.now()\n", "parsed.lastSentAt <= Date.now() && Date.now() - parsed.lastSentAt < 3_600_000\n"]],
    tests: ["basket-leg-alert-restart.test.mjs"] },
  { id: "I12", what: "168 commit 5 one mark per alert kind, not per basket or order (the id left out of the file's name)", file: "executor.js",
    edits: [["update(`${CHAIN_ID}:${kind}:${id}`)", "update(`${CHAIN_ID}:${kind}`)"]],
    tests: ["basket-leg-alert-restart.test.mjs"] },
  { id: "I13", what: "168 commit 5 basket-leg-stopped left out: once per process again (RETARGETED in 168b S-2: sent without asking the mark)", file: "executor.js",
    edits: [["        await sendLegAlert(\"basket-leg-stopped\", e.basketId, ", "        await tryLegAlert(\"basket-leg-stopped\", e.basketId, "]],
    tests: ["basket-leg-alert-restart.test.mjs", "basket-stopped-leg.test.mjs"] },
  // ── [goal 168b] round 2 of goal 168 (audit A123): K1 and on, at least one per commit (the commit is in each `what`) ──
  { id: "K1", what: "168b commit 1 (A123 S-1) the boot search runs once, at boot: not continued every cycle", file: "executor.js",
    edits: [["  if (legBootSearches.size > 0) await continueLegBootSearches(publicClient)\n", "  if (false) await continueLegBootSearches(publicClient)\n  if (legBootSearches.size > 0 && !scanState.boot.done()) await continueLegBootSearches(publicClient)\n"]],
    tests: ["basket-leg-boot-search.test.mjs"] },
  { id: "K2", what: "168b commit 1 the row of a boot search not held: unlocked to active while the search goes on", file: "executor.js",
    edits: [["...bootHeld, ...legBootSearches.keys()])]", "...bootHeld])]"]],
    tests: ["basket-leg-boot-search.test.mjs"] },
  { id: "K3", what: "168b commit 1 giving up hands nothing to the ordinary reconcile (the latest fill never recorded)", file: "executor.js",
    edits: [["  scanState.reconcile.add({ orderId: id, txHash: s.fill.txHash,", "  if (false) scanState.reconcile.add({ orderId: id, txHash: s.fill.txHash,"]],
    tests: ["basket-leg-boot-search.test.mjs"] },
  { id: "K4", what: "168b commit 1 no back-off between a boot search's failed steps (10 failures in 10 cycles)", file: "executor.js",
    edits: [["    if (legSearchWaits(id, nowMs)) continue\n", "    if (false) continue\n"]],
    tests: ["basket-leg-boot-search.test.mjs"] },
  { id: "K5", what: "168b commit 1 a failing search gives up at once (168d: retargeted to the bound round 3 made of it, 1 ms not 2 hours)", file: "executor.js",
    edits: [["const LEG_BOOT_SEARCH_GIVE_UP_MS = 2 * 3_600_000\n", "const LEG_BOOT_SEARCH_GIVE_UP_MS = 1\n"]],
    tests: ["basket-leg-boot-search.test.mjs"] },
  { id: "K6", what: "168b commit 2 (A123 S-2) the mark written before the answer is known (a failed send marked as sent)", file: "executor.js",
    // [goal 168d] retargeted (round 3 changed this text; commit 3 of round 4 again)
    edits: [["  if (!delivered) {\n    const r = legAlertRetry.get(key)", "  if (!delivered) {\n    try { writeOwnedState(legAlertFile(kind, id), JSON.stringify({ lastSentAt: Date.now(), suppressed: 0 })) } catch {}\n    const r = legAlertRetry.get(key)"]],
    tests: ["basket-leg-alert-telegram.test.mjs"] },
  { id: "K7", what: "168b commit 2 Telegram's answer not read: any send counts as delivered", file: "executor.js",
    edits: [["  const delivered = outcome === TELEGRAM_OUTCOMES.delivered\n", "  const delivered = true\n"]], // [goal 168d] retargeted (commit 3)
    tests: ["basket-leg-alert-telegram.test.mjs"] },
  { id: "K8", what: "168b commit 2 a failed leg alert never tried again by the same process", file: "executor.js",
    edits: [["  if (legAlertRetry.size > 0) await retryLegAlerts()\n", "  if (false) await retryLegAlerts()\n"]],
    tests: ["basket-leg-alert-telegram.test.mjs"] },
  { id: "K9", what: "168b commit 2 a failed leg alert tried again every cycle (no 10 minutes)", file: "executor.js",
    edits: [["    if (nowMs - r.lastTryMs < legAlertRetryDelayMs(r.timeouts)) continue // [goal 168d R3-2] the timeout ladder\n", "    if (false) continue\n"]], // [goal 168d] retargeted (commit 3)
    tests: ["basket-leg-alert-telegram.test.mjs"] },
  { id: "K10", what: "168b commit 2 sendTelegramAlert does not read the HTTP status (a 429 or a 502 is delivered)", file: "alert.js",
    edits: [["    if (!res || !res.ok) {\n", "    if (!res) {\n"]],
    tests: ["alert-send-failed.test.mjs", "basket-leg-alert-telegram.test.mjs"] },
  { id: "K11", what: "168b commit 2 the failed send's line does not name the basket or order", file: "alert.js",
    edits: [["id=${id ?? \"none\"}", "id=none"]],
    tests: ["alert-send-failed.test.mjs", "basket-leg-alert-telegram.test.mjs"] },
  { id: "K18", what: "168b commit 3 (A123 S-3) a picked leg that is not ready reads again every cycle after a failed search (no back-off)", file: "executor.js",
    edits: [["  if (legSearchWaits(row.id, Date.now())) return // [goal 168b S-3]", "  if (false) return // [goal 168b S-3]"]],
    tests: ["basket-leg-search-backoff.test.mjs"] },
  { id: "K19", what: "168b commit 3 the lost-receipt catch-up reads again every cycle after a failed search (no back-off)", file: "executor.js",
    edits: [["    if (legSearchWaits(row.id, Date.now())) continue // [goal 168b S-3]", "    if (false) continue // [goal 168b S-3]"]],
    tests: ["basket-leg-search-backoff.test.mjs"] },
  { id: "K20", what: "168b commit 3 the not-ready search's failures never noted (the back-off never starts)", file: "executor.js",
    edits: [["  if (backoff) legSearchNoted(dbOrder.id, r.outcome, Date.now())", "  if (false) legSearchNoted(dbOrder.id, r.outcome, Date.now())"]],
    tests: ["basket-leg-search-backoff.test.mjs"] },
  // [goal 168b commit 4, A123 S-6] round 1's surviving mutants, each killed by a named test of basket-leg-s6-mutants.test.mjs
  { id: "K12", what: "168b S-6 a picked leg's count read once per row count, not per pick (database 0, chain 3: never read again)", file: "executor.js",
    edits: [["  const key = `${pick.basketId}:${pick.tick}:${pick.slot}:${row.dca_executed}`", "  const key = `${row.dca_executed}`"]],
    tests: ["basket-leg-s6-mutants.test.mjs"] },
  { id: "K13", what: "168b S-6 a pending search reused after the row or the chain moved (its key not compared)", file: "leg-chain-count.js",
    edits: [["      if (!s || s.key !== key) {\n        s = { key, cursor: null, toBlock: null, logs: [] }", "      if (!s) {\n        s = { key, cursor: null, toBlock: null, logs: [] }"]], // [goal 168d] retargeted (the count search has the same line)
    tests: ["basket-leg-s6-mutants.test.mjs"] },
  { id: "K14", what: "168b S-6 one block skipped between two chunks of a search", file: "leg-chain-count.js",
    edits: [["        s.cursor = end + 1n", "        s.cursor = end + 2n"]],
    tests: ["basket-leg-s6-mutants.test.mjs"] },
  { id: "K15", what: "168b S-6 a mark that cannot be read (not a missing file) treated as sent", file: "executor.js",
    edits: [["  } catch {\n    sent = false\n  }\n  if (sent && !quiet)", "  } catch (e) {\n    sent = e?.code !== \"ENOENT\"\n  }\n  if (sent && !quiet)"]],
    tests: ["basket-leg-s6-mutants.test.mjs"] },
  { id: "K16", what: "168b S-6 the mark keyed by a short digest (4 hex: two baskets share one mark)", file: "executor.js",
    edits: [['digest("hex").slice(0, 32)', 'digest("hex").slice(0, 4)']],
    tests: ["basket-leg-s6-mutants.test.mjs"] },
  { id: "K17", what: "168b S-6 the SwapFailed selector compared in the data's own case (upper-case hex read as a shortfall)", file: "leg-unfunded.js",
    edits: [["    if (selector === SWAP_FAILED) return null", "    if (data.slice(0, 10) === SWAP_FAILED) return null"]],
    tests: ["basket-leg-s6-mutants.test.mjs"] },
  // ── [goal 168c] round 3 of goal 168 (audit A123b): N1 and on, at least one per commit ──
  { id: "N1", what: "168c commit 1 (A123b R2-1) a held fill's patch releases the row (`active`) before the fills after it are recorded", file: "reconcile.js",
    edits: [[': entry.hold === true ? "executing" : "active"', ': "active"']],
    tests: ["basket-leg-held-fill-restart.test.mjs"] },
  { id: "N2", what: "168c commit 1 the found fills never marked `hold` (every one but the last)", file: "executor.js",
    edits: [["hold: k < fills.length - 1, ...(recount ? { recount: true } : {}) }", "hold: false, ...(recount ? { recount: true } : {}) }"]], // [goal 168d] retargeted
    tests: ["basket-leg-held-fill-restart.test.mjs"] },
  { id: "N3", what: "168c commit 1 a not-ready pick's row not locked before its found fills are recorded", file: "executor.js",
    edits: [["  if (lock) {\n    let locked = false", "  if (false) {\n    let locked = false"]],
    tests: ["basket-leg-held-fill-restart.test.mjs"] },
  { id: "N4", what: "168c commit 1 a leg the boot reconcile releases (no fill in its window) never has its count read", file: "executor.js",
    edits: [["  for (const id of r.released) if (bootLegRows.has(id)) legBootCount(bootLegRows.get(id))\n", ""]],
    tests: ["basket-leg-held-fill-restart.test.mjs"] },
  { id: "N5", what: "168c commit 1 a leg one fill behind at boot: its fill numbered by the count its write meets, not its own", file: "executor.js",
    // [goal 168d] retargeted: the plain entry of a leg without `numberAtBlock` is numbered by the count its write meets
    edits: [["...(bootLegRows.has(f.orderId) ? { numberAtBlock: true, recount: true } : {})", "...(bootLegRows.has(f.orderId) ? { recount: true } : {})"]],
    tests: ["basket-leg-held-fill-restart.test.mjs", "basket-leg-boot-fill-number.test.mjs"] },
  { id: "N6", what: "168c commit 1 a hold patch moves the row's lock (updated_at): the next boot's window misses the found fills", file: "reconcile.js",
    edits: [["      ...(keepsLock ? {} : { updated_at: entry.atIso }),", "      updated_at: entry.atIso,"]],
    tests: ["basket-leg-held-fill-restart.test.mjs"] },
  { id: "N7", what: "168c commit 2 (A123b R2-2) no wall-clock give-up: a failing boot search goes on for good", file: "executor.js",
    edits: [["    if (nowMs - s.startedAt >= LEG_BOOT_SEARCH_GIVE_UP_MS) {", "    if (false) {"]],
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
  { id: "N8", what: "168c commit 2 the stored start never used: every process starts the bound again", file: "executor.js",
    edits: [["    s.startedAt = kept ? Math.min(e.startedAt, nowMs) : nowMs", "    s.startedAt = nowMs"]],
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
  { id: "N9", what: "168c commit 2 the fill the first boot found not kept: a restart's newer fill alone is recorded", file: "executor.js",
    edits: [["      if (first && !sameTx(first.txHash, s.row.tx_hash)) {", "      if (false) {"]], // [goal 168d] retargeted
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
  { id: "N10", what: "168c commit 2 a stored entry used whatever its lock (an older episode's start)", file: "executor.js",
    edits: [["      const same = e !== null && e.lock === lock\n", "      const same = e !== null\n"]],
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
  { id: "N11", what: "168c commit 2 the give-up drops the stored entry before its fill is recorded", file: "executor.js",
    edits: [["  if (!s.fill) forgetLegBootSearchStored(id)\n", "  forgetLegBootSearchStored(id)\n"]],
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
  { id: "N12", what: "168c commit 2 the given-up fill numbered by the count its write meets, not its own", file: "executor.js",
    // [goal 168d] retargeted: the given-up fill's entry without `numberAtBlock` (the count its write meets)
    edits: [["execAddress: s.fill.execAddress, atIso, nextBestOut: null, nextBestSource: null, numberAtBlock: true, recount: true })", "execAddress: s.fill.execAddress, atIso, nextBestOut: null, nextBestSource: null, recount: true })"]],
    tests: ["basket-leg-boot-search-bound.test.mjs", "basket-leg-boot-fill-number.test.mjs"] },
  { id: "N13", what: "168c commit 2 a search that found every fill (one held for a failed write) keeps its stored start: a restart gives up", file: "executor.js",
    edits: [["  legBootSearchStored.set(id, { ...e, startedAt: null })\n", "  legBootSearchStored.set(id, { ...e })\n"]],
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
  { id: "N14", what: "168c commit 2 a search whose found fill is held drops its entry: the first boot's fill is lost on a restart", file: "executor.js",
    edits: [["      else endLegBootSearchBound(id)\n", "      else forgetLegBootSearchStored(id)\n"]],
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
  { id: "N16", what: "168c commit 3 (A123b R2-3) a pending leg alert never written to disk", file: "executor.js",
    edits: [["    writeOwnedState(legAlertPendingFile(), JSON.stringify(out))\n", "    void out\n"]],
    tests: ["basket-leg-alert-pending.test.mjs"] },
  { id: "N17", what: "168c commit 3 the pending file never read at a new process's first cycle", file: "executor.js",
    edits: [["  if (!legAlertPendingLoaded) loadLegAlertPending()\n  if (legAlertRetry.size > 0) await retryLegAlerts()\n", "  if (legAlertRetry.size > 0) await retryLegAlerts()\n"]],
    tests: ["basket-leg-alert-pending.test.mjs"] },
  { id: "N18", what: "168c commit 3 a loaded alert waits 10 minutes instead of being sent at boot", file: "executor.js",
    edits: [["detail: r.detail, lastTryMs: -Infinity })", "detail: r.detail, lastTryMs: Date.now() })"]],
    tests: ["basket-leg-alert-pending.test.mjs"] },
  { id: "N19", what: "168c commit 3 a delivered alert stays in the pending file", file: "executor.js",
    edits: [["  legAlertRetry.delete(key)\n  saveLegAlertPending()\n}\n", "  legAlertRetry.delete(key)\n}\n"]],
    tests: ["basket-leg-alert-pending.test.mjs"] },
  { id: "N20", what: "168c commit 3 a pending alert whose mark is on disk is sent again", file: "executor.js",
    edits: [["    if (legAlertSentBefore(r.kind, r.id, { quiet: true })) {", "    if (false) {"]],
    tests: ["basket-leg-alert-pending.test.mjs"] },
  { id: "N21", what: "168c commit 3 the path's raise sends an alert that is pending already (two tries in a cycle)", file: "executor.js",
    edits: [["  if (legAlertRetry.has(`${kind}:${id}`)) return // [goal 168c R2-3] pending already: its retry sends it\n", ""]],
    tests: ["basket-leg-alert-pending.test.mjs"] },
  { id: "N22", what: "168c commit 3 the pending entry written after the first send, not before", file: "executor.js",
    edits: [
      // [goal 168d] retargeted (commit 3 changed both texts)
      ["    legAlertRetry.set(key, { kind, id, detail, lastTryMs: Date.now(), timeouts: 0 })\n    saveLegAlertPending()\n", "    legAlertRetry.set(key, { kind, id, detail, lastTryMs: Date.now(), timeouts: 0 })\n"],
      ["anything else ends it\n    }\n    return\n", "anything else ends it\n    }\n    saveLegAlertPending()\n    return\n"],
    ],
    tests: ["basket-leg-alert-pending.test.mjs"] },
  { id: "N23", what: "168c commit 4 (A123b R2-4) the due pending leg alerts sent one after another (a hang holds the cycle P x 10 s)", file: "executor.js",
    edits: [["  await Promise.allSettled(due.map((r) => tryLegAlert(r.kind, r.id, r.detail)))\n", "  for (const r of due) await tryLegAlert(r.kind, r.id, r.detail)\n"]],
    tests: ["basket-leg-alert-hang.test.mjs"] },
  { id: "N24", what: "168c commit 5 (A123b R2-5) the backfill's old default RPC (Base's public one) in place of the env file's RPC_URL", file: "backfill-execution.mjs",
    edits: [["  const RPC_URL = process.env.BACKFILL_RPC_URL || process.env.RPC_URL || \"\"\n", "  const RPC_URL = process.env.BACKFILL_RPC_URL || \"https://mainnet.base.org\"\n"]],
    tests: ["backfill-chain-rpc.test.mjs"] },
  { id: "N25", what: "168c commit 5 the backfill runs against an RPC that answers another chain id", file: "backfill-execution.mjs",
    edits: [["  if (rpcChainId !== CHAIN_ID) {\n", "  if (false) {\n"]],
    tests: ["backfill-chain-rpc.test.mjs"] },
  { id: "N26", what: "168c commit 5 the backfill defaults CHAIN_ID to Base when it is missing", file: "backfill-execution.mjs",
    edits: [["  if (!chainIdResult.ok) {\n    sayErr(`FATAL: ${chainIdResult.reason}`)\n    throw new CliExit(1)\n  }\n  const CHAIN_ID = chainIdResult.chainId\n", "  const CHAIN_ID = chainIdResult.ok ? chainIdResult.chainId : 8453\n"]],
    tests: ["backfill-chain-rpc.test.mjs"] },
  { id: "N27", what: "168c commit 5 the env file's RPC_URL wins over BACKFILL_RPC_URL", file: "backfill-execution.mjs",
    edits: [["  const RPC_URL = process.env.BACKFILL_RPC_URL || process.env.RPC_URL || \"\"\n", "  const RPC_URL = process.env.RPC_URL || process.env.BACKFILL_RPC_URL || \"\"\n"]],
    tests: ["backfill-chain-rpc.test.mjs"] },
  { id: "N28", what: "168c verify fix (CodeQL http-to-file-access) the pending file stores a leg alert's detail as the database gave it", file: "executor.js",
    edits: [["    out[`${r.kind}:${id}`] = { kind: r.kind, id, detail: storableText(r.detail, 8000) }\n", "    out[`${r.kind}:${id}`] = { kind: r.kind, id, detail: r.detail }\n"]],
    tests: ["basket-leg-alert-storable.test.mjs"] },
  { id: "N29", what: "168c verify fix an id the filter changes is stored (under the changed id: its mark never found)", file: "executor.js",
    edits: [["    if (id.length === 0 || id !== r.id) {\n", "    if (id.length === 0) {\n"]],
    tests: ["basket-leg-alert-storable.test.mjs"] },
  { id: "N30", what: "168c verify fix the filter keeps every character", file: "executor.js",
    edits: [["  for (const ch of String(s).slice(0, max)) out += LEG_ALERT_STORABLE.has(ch) ? ch : \"?\"\n", "  for (const ch of String(s).slice(0, max)) out += ch\n"]],
    tests: ["basket-leg-alert-storable.test.mjs"] },
  { id: "N31", what: "168c verify fix the alphabet without the section sign (every runbook pointer stored as '?')", file: "executor.js",
    edits: [["String.fromCharCode(32 + i)), \"§\"])", "String.fromCharCode(32 + i))])"]],
    tests: ["basket-leg-alert-storable.test.mjs"] },
  // ── [goal 168d] round 4 of goal 168 (audit A123c): Q1 and on, at least one per commit ──
  { id: "Q1", what: "168d commit 1 (A123c R3-1) a leg's boot-found fill numbered by the latest count, not the count at its own block", file: "reconcile.js",
    edits: [["orderHash: decoded.orderHash, blockNumber: receipt.blockNumber }))", "orderHash: decoded.orderHash }))"]],
    tests: ["reconcile.test.mjs", "basket-leg-boot-fill-number.test.mjs"] },
  { id: "Q2", what: "168d commit 1 this order's later fills in that block not subtracted", file: "reconcile.js",
    edits: [["        executionNumber = atBlock - later\n", "        executionNumber = atBlock\n"]],
    tests: ["reconcile.test.mjs"] },
  { id: "Q3", what: "168d commit 1 a fill the row counts already patches the row back to it", file: "reconcile.js",
    edits: [["        counted = executionNumber <= Number(row.dca_executed)\n", "        counted = false\n"]],
    tests: ["reconcile.test.mjs", "basket-leg-boot-fill-number.test.mjs"] },
  { id: "Q4", what: "168d commit 1 a node that cannot serve the state at the block: numbered by the latest count (a guess)", file: "reconcile.js",
    edits: [["        const atBlock = Number(await deps.readDcaExecutions({ address: entry.execAddress, orderHash: decoded.orderHash, blockNumber: receipt.blockNumber }))",
      "        const atBlock = Number(await deps.readDcaExecutions({ address: entry.execAddress, orderHash: decoded.orderHash, blockNumber: receipt.blockNumber }).catch(() => deps.readDcaExecutions({ address: entry.execAddress, orderHash: decoded.orderHash })))"]],
    tests: ["reconcile.test.mjs", "basket-leg-boot-fill-number.test.mjs"] },
  { id: "Q5", what: "168d commit 1 the recount releases the row while the fills after its last are searched", file: "reconcile.js",
    edits: [["          if (!counted) status = \"executing\"\n", ""]],
    tests: ["reconcile.test.mjs", "basket-leg-boot-fill-number.test.mjs"] },
  { id: "Q6", what: "168d commit 1 no recount: the last boot-path fill releases the row with the chain beyond it", file: "reconcile.js",
    edits: [["      if (entry.recount === true && entry.hold !== true && status !== \"executed\") {", "      if (false) {"]],
    tests: ["reconcile.test.mjs", "basket-leg-boot-fill-number.test.mjs"] },
  { id: "Q7", what: "168d commit 1 the stored first fill dropped when this boot found another (kept only when it is this boot's)", file: "executor.js",
    edits: [["        else if (!sameTx(first.txHash, s.fill.txHash)) {", "        else if (false) {"]],
    tests: ["basket-leg-boot-fill-number.test.mjs", "basket-leg-boot-search-bound.test.mjs"] },
  { id: "Q8", what: "168d commit 1 the stored first fill and this boot's recorded out of chain order", file: "executor.js",
    edits: [["          if (chainBefore(first, s.fill)) s.firstFill = first", "          if (!chainBefore(first, s.fill)) s.firstFill = first"]],
    tests: ["basket-leg-boot-fill-number.test.mjs", "basket-leg-boot-search-bound.test.mjs"] },
  { id: "Q9", what: "168d commit 1 a recount's stored start taken from any entry of the row (the given-up search's: it gives up at once)", file: "executor.js",
    edits: [["  const kept = Boolean(e) && e.recount === true && e.lock === lock", "  const kept = Boolean(e) && e.lock === lock"]],
    tests: ["basket-leg-boot-fill-number.test.mjs"] },
  { id: "Q10", what: "168d commit 1 a boot search's recount dropped by the search's own clean-up", file: "executor.js",
    edits: [["    if (r.outcome === \"recorded\" && legBootSearches.get(id) !== s) continue\n", ""]],
    tests: ["basket-leg-boot-fill-number.test.mjs"] },
  { id: "Q11", what: "168d commit 1 the recount searches by ranged logs (the node refusing them: never found)", file: "executor.js",
    edits: [["      r = s.recount === true ? await legFillsByCount(", "      r = false ? await legFillsByCount("]],
    tests: ["basket-leg-boot-fill-number.test.mjs"] },
  { id: "Q12", what: "168d commit 1 the count search's bisection stops at a block past the count", file: "leg-chain-count.js",
    edits: [["            if ((await countAt(mid)) >= s.k) s.hi = mid", "            if ((await countAt(mid)) > s.k) s.hi = mid"]],
    tests: ["basket-leg-count-search.test.mjs"] },
  { id: "Q13", what: "168d commit 1 the count search trusts a row's fill the chain counts otherwise at its block", file: "leg-chain-count.js",
    edits: [["          if (atFrom !== want.rowCount) return stop(", "          if (false) return stop("]],
    tests: ["basket-leg-count-search.test.mjs"] },
  { id: "Q14", what: "168d commit 1 the count search takes a block holding two logs of the order", file: "leg-chain-count.js",
    edits: [["          if (logs.length !== 1 || typeof logs[0]?.transactionHash !== \"string\")", "          if (logs.length < 1 || typeof logs[0]?.transactionHash !== \"string\")"]],
    tests: ["basket-leg-count-search.test.mjs"] },
  { id: "Q15", what: "168d commit 1 the count search's progress lost on a failed read", file: "leg-chain-count.js",
    edits: [["      } catch {\n        return { outcome: \"error\", reads }", "      } catch {\n        searches.delete(orderId)\n        return { outcome: \"error\", reads }"]],
    tests: ["basket-leg-count-search.test.mjs"] },
  { id: "Q16", what: "168d commit 1 the boot window's fill handed out without its block", file: "boot-reconcile.js",
    edits: [["blockNumber: h.fill.blockNumber, ...(Number.isSafeInteger(h.fill.logIndex)", "blockNumber: undefined, ...(Number.isSafeInteger(h.fill.logIndex)"]],
    tests: ["boot-reconcile.test.mjs", "basket-leg-boot-search-bound.test.mjs"] },
  { id: "Q17", what: "168d commit 2 (A123c R3-3) a state file written in place: its temporary name is the file itself", file: "rpc-auth.js",
    edits: [["export const stateTempName = (f) => `${f}.tmp`", "export const stateTempName = (f) => f"]],
    tests: ["rpc-auth-state-atomic.test.mjs"] },
  { id: "Q18", what: "168d commit 2 the temporary file renamed over the state file before it is flushed to disk", file: "rpc-auth.js",
    edits: [["    writeFileSync(fd, s)\n    fsyncSync(fd)\n", "    writeFileSync(fd, s)\n"]],
    tests: ["rpc-auth-state-atomic.test.mjs"] },
  { id: "Q19", what: "168d commit 2 a crash's leftover at the temporary name not removed (every later write refused)", file: "rpc-auth.js",
    edits: [["    unlinkSync(tmp) // a crash's leftover (a link is removed, never followed)", "    void tmp"]],
    tests: ["rpc-auth-state-atomic.test.mjs"] },
  { id: "Q20", what: "168d commit 2 a failed write leaves its temporary file", file: "rpc-auth.js",
    edits: [["      if (st !== null && left.dev === st.dev && left.ino === st.ino) unlinkSync(tmp) // ours only", "      void left"]],
    tests: ["rpc-auth-state-atomic.test.mjs"] },
  { id: "Q21", what: "168d commit 2 the folder not checked again before the rename", file: "rpc-auth.js",
    edits: [["      throw new Error(\"state directory changed while the file was written\")", "      void 0"]],
    tests: ["rpc-auth-state-atomic.test.mjs", "rpc-auth-state-fd.test.mjs"] },
  { id: "Q31", what: "168d verify run 1 (CodeQL js/file-system-race fix) a directory at the temporary name no longer named: the unlink's own error escapes", file: "rpc-auth.js",
    edits: [['    if (e?.code === "EISDIR" || e?.code === "EPERM") throw new Error("state file\'s temporary name is a directory (or cannot be removed)")\n', ""]],
    tests: ["rpc-auth-state-atomic.test.mjs"] },
  { id: "Q22", what: "168d commit 2 the state file not checked again before the rename (a link planted there is replaced, not refused)", file: "rpc-auth.js",
    edits: [["    if ((target === null) !== (now === null) || (now !== null && (now.isSymbolicLink() || now.dev !== target.dev || now.ino !== target.ino))) {", "    if (false) {"]],
    tests: ["rpc-auth-state-atomic.test.mjs", "rpc-auth-state-fd.test.mjs"] },
  { id: "Q23", what: "168d commit 3 (A123c R3-2) no ladder: a timed-out leg alert retried every 10 minutes", file: "executor.js",
    edits: [["    if (nowMs - r.lastTryMs < legAlertRetryDelayMs(r.timeouts)) continue", "    if (nowMs - r.lastTryMs < LEG_ALERT_RETRY_MS) continue"]],
    tests: ["basket-leg-alert-backoff.test.mjs"] },
  { id: "Q24", what: "168d commit 3 a refusal or a 429 climbs the ladder too", file: "executor.js",
    edits: [["      r.timeouts = outcome === TELEGRAM_OUTCOMES.timeout ? (r.timeouts ?? 0) + 1 : 0", "      r.timeouts = (r.timeouts ?? 0) + 1"]],
    tests: ["basket-leg-alert-backoff.test.mjs"] },
  { id: "Q25", what: "168d commit 3 a refusal does not end the ladder", file: "executor.js",
    edits: [["      r.timeouts = outcome === TELEGRAM_OUTCOMES.timeout ? (r.timeouts ?? 0) + 1 : 0", "      r.timeouts = outcome === TELEGRAM_OUTCOMES.timeout ? (r.timeouts ?? 0) + 1 : (r.timeouts ?? 0)"]],
    tests: ["basket-leg-alert-backoff.test.mjs"] },
  { id: "Q26", what: "168d commit 3 the ladder stops at 40 minutes, never hourly", file: "executor.js",
    edits: [["Object.freeze([10 * 60_000, 20 * 60_000, 40 * 60_000, 60 * 60_000])", "Object.freeze([10 * 60_000, 20 * 60_000, 40 * 60_000, 40 * 60_000])"]],
    tests: ["basket-leg-alert-backoff.test.mjs"] },
  { id: "Q27", what: "168d commit 3 a send ended by the 10 s limit not told apart (failed, not timeout)", file: "alert.js",
    edits: [["    return timedOut ? TELEGRAM_OUTCOMES.timeout : TELEGRAM_OUTCOMES.failed", "    return TELEGRAM_OUTCOMES.failed"]],
    tests: ["alert-send-outcome.test.mjs", "basket-leg-alert-backoff.test.mjs"] },
  { id: "Q28", what: "168d commit 3 every failed request taken for a timeout", file: "alert.js",
    edits: [["    return timedOut ? TELEGRAM_OUTCOMES.timeout : TELEGRAM_OUTCOMES.failed", "    return TELEGRAM_OUTCOMES.timeout"]],
    tests: ["alert-send-outcome.test.mjs"] },
  { id: "Q29", what: "168d commit 3 a 429 not told apart from a refusal", file: "alert.js",
    edits: [["      if (status === 429) return TELEGRAM_OUTCOMES.rateLimited\n", ""]],
    tests: ["alert-send-outcome.test.mjs"] },
  { id: "Q30", what: "168d commit 4 (A123c R3-5, the Auditor's P12) a give-up whose count was never read alerts anyway", file: "executor.js",
    edits: [["  if (s.chainCount === null) return\n  await legChainAlert(", "  await legChainAlert("]],
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
  { id: "N15", what: "168c commit 2 a handout writes only the searches begun: the entries of rows not handed out yet are dropped", file: "executor.js",
    edits: [["    if (e && !legBootSearches.has(id) && e.lock === String(row.updated_at ?? \"\")) legBootSearchStored.set(id, e)\n", "    void e\n"]],
    tests: ["basket-leg-boot-search-bound.test.mjs"] },
]

function applyEdits(text, mutant) {
  let out = text
  for (const [from, to] of mutant.edits) {
    const at = out.indexOf(from)
    if (at < 0) throw new Error(`${mutant.id}: text to mutate not found in ${mutant.file}: ${from.slice(0, 70)}`)
    if (out.indexOf(from, at + 1) >= 0) throw new Error(`${mutant.id}: text to mutate occurs more than once in ${mutant.file}`)
    out = out.slice(0, at) + to + out.slice(at + from.length)
  }
  return out
}

/** A copy of the keeper directory inside a tree whose every other entry links back to the repo. */
function scratchKeeper() {
  const root = mkdtempSync(join(tmpdir(), "adr028-mutants-"))
  for (const name of readdirSync(REPO)) {
    if (name === "contracts" || name === ".git" || name === "node_modules") continue
    symlinkSync(join(REPO, name), join(root, name))
  }
  mkdirSync(join(root, "contracts/order-engine"), { recursive: true })
  for (const name of readdirSync(join(REPO, "contracts"))) if (name !== "order-engine") symlinkSync(join(REPO, "contracts", name), join(root, "contracts", name))
  for (const name of readdirSync(join(REPO, "contracts/order-engine"))) if (name !== "executor") symlinkSync(join(REPO, "contracts/order-engine", name), join(root, "contracts/order-engine", name))
  cpSync(join(REPO, KEEPER), join(root, KEEPER), { recursive: true, filter: (src) => !src.includes(`${KEEPER}/node_modules`) })
  symlinkSync(join(REPO, KEEPER, "node_modules"), join(root, KEEPER, "node_modules"))
  return root
}

/** A planted fault can leave a test waiting forever (M8 does): with this limit it fails by itself instead of holding the run. */
const TEST_TIMEOUT_MS = 120_000

function runKeeperTests(dir, tests) {
  const r = spawnSync(process.execPath, ["--test", `--test-timeout=${TEST_TIMEOUT_MS}`, ...tests], { cwd: dir, encoding: "utf8", timeout: 900_000 })
  const out = r.stdout ?? ""
  // the spec reporter prints `ℹ pass N`; piped (as here) node --test prints TAP's `# pass N` (round 1 read only the
  // first, so every count read 0 and a killed mutant showed "1 failing" from the exit status alone)
  const count = (word) => Number(new RegExp(`^(?:ℹ|#) ${word} (\\d+)`, "m").exec(out)?.[1] ?? 0)
  const fail = count("fail") + count("cancelled") || (r.status === 0 ? 0 : 1)
  const timedOut = (out.match(/test timed out after/g) ?? []).length
  // [goal 167 B] the failing tests by name (TAP's `not ok N - name`, the innermost first: a describe's own line comes after its tests)
  const failing = [...new Set([...out.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((m) => m[1].trim()))]
  return { fail, pass: count("pass"), timedOut, ok: r.status === 0, failing }
}

function runAppTests(tests) {
  const r = spawnSync("npx", ["vitest", "run", ...tests], { cwd: REPO, encoding: "utf8", timeout: 600_000, env: { ...process.env, CI: "true" } })
  const out = `${r.stdout}\n${r.stderr}`
  const fail = Number(/Tests\s+(\d+) failed/.exec(out)?.[1] ?? (r.status === 0 ? 0 : 1))
  const pass = Number(/Tests\s+(?:\d+ failed \| )?(\d+) passed/.exec(out)?.[1] ?? 0)
  return { fail, pass, ok: r.status === 0 }
}

const only = new Set(process.argv.slice(2))
const chosen = MUTANTS.filter((m) => only.size === 0 || only.has(m.id))
const head = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim()
console.log(`ADR-028 mutation proof at ${head}, Node ${process.version}: ${chosen.length} mutant(s)\n`)
console.log("| id | fault planted | file | tests run | result |")
console.log("|---|---|---|---|---|")

// Every chosen mutant's text must be in its file, exactly once, BEFORE any test runs (a stale one used to stop the
// run halfway, after minutes of tests).
for (const m of chosen) applyEdits(readFileSync(m.id.startsWith("A") ? join(REPO, m.file) : join(REPO, KEEPER, m.file), "utf8"), m)

const scratch = scratchKeeper()
let survived = 0
let notRun = 0
try {
  // control: the tests every keeper mutant names pass on the unmutated copy
  const keeperTests = [...new Set(chosen.filter((m) => !m.id.startsWith("A")).flatMap((m) => m.tests))]
  if (keeperTests.length > 0) {
    const control = runKeeperTests(join(scratch, KEEPER), keeperTests)
    if (!control.ok) throw new Error(`control run failed: ${control.fail} failing test(s) on unmutated code`)
    console.log(`| control | none | - | ${keeperTests.length} keeper test file(s) | ${control.pass} pass, 0 fail |`)
  }
  for (const m of chosen) {
    let result
    if (m.needs && !process.env[m.needs]) {
      notRun++
      console.log(`| ${m.id} | ${m.what} | ${m.file} | ${m.tests.join(", ")} | NOT RUN (needs ${m.needs}) |`)
      continue
    }
    if (m.id.startsWith("A")) {
      const path = join(REPO, m.file)
      const original = readFileSync(path, "utf8")
      try {
        writeFileSync(path, applyEdits(original, m))
        result = runAppTests(m.tests)
      } finally {
        writeFileSync(path, original)
      }
    } else {
      const path = join(scratch, KEEPER, m.file)
      const original = readFileSync(join(REPO, KEEPER, m.file), "utf8")
      try {
        writeFileSync(path, applyEdits(original, m))
        result = runKeeperTests(join(scratch, KEEPER), m.tests)
      } finally {
        writeFileSync(path, original)
      }
    }
    const killed = !result.ok && result.fail > 0
    if (!killed) survived++
    const named = result.failing && result.failing.length > 0 ? `: ${result.failing.slice(0, 3).map((n) => n.replace(/\|/g, "/").slice(0, 90)).join("; ")}${result.failing.length > 3 ? "; ..." : ""}` : ""
    const how = killed ? `KILLED (${result.fail} failing${result.timedOut ? `; a test hangs and was ended by the ${TEST_TIMEOUT_MS / 1000} s limit` : ""}${named})` : "SURVIVED"
    console.log(`| ${m.id} | ${m.what} | ${m.file} | ${m.tests.join(", ")} | ${how} |`)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
console.log(`\n${chosen.length - survived - notRun} of ${chosen.length} killed${survived ? `, ${survived} SURVIVED` : ""}${notRun ? `, ${notRun} NOT RUN (their variable is unset)` : ""}`)
process.exitCode = survived === 0 ? 0 : 1
