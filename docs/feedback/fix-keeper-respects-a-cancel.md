# fix/keeper-respects-a-cancel — goal 184: the keeper respects a cancel

Specification (BINDING): `~/Desktop/teraswap-architect-pack/goals/184-details.md`; ground: `audits/177-split-dca-api-ground.md` §7
(measured on main 8057f21c). Branch cut from origin/main `20e1d1a5` (PR #792), worktree `~/ts-worktrees/keeper-respects-a-cancel`.
Node 22 first on PATH (`v22.23.5`), `npm ci` at the root and in `contracts/order-engine/executor`.

## Owner decision (2026-12-18, asked once before building)

Commit 3's read: the details file says the read is made "when canExecute refuses" and that an on-chain-only cancel "is seen at
the next attempt". On this tree the SCAN asks canExecute first (every trusted order and every picked basket leg, every cycle) and a
refused row never reaches the path's own canExecute, so a read at the path only would never see an on-chain cancel of a trusted
order or a leg. Asked; the owner chose **"Path + scan, cancel text"**: the keeper reads `cancelledOrders(orderHash)` at every
refusal of the path's canExecute, and in the scan for each refused row whose canExecute answer is the contract's own
"Order cancelled". That text only chooses which rows get the read; the mapping read alone decides; a false or failed read changes
nothing. No extra RPC when nothing is cancelled.

## Checklist

- [x] 0. The list of every keeper write that sets or changes `orders.status`, with its filter (this file, below)
- [x] 1. The lock knows whether it took the row
- [x] 2. The keeper moves a row only out of the state it put it in
- [x] 3. A cancel made on the chain becomes a cancelled row
- [x] 4. A pick is not sent when its basket was cancelled after the decision
- [x] 5. Tests, the property and the differential
- [x] Verify: `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on the last code commit (load gate first): PASS on `f3573624`
- [x] Evidence 1-5 below, push, compare link, STOP (no PR action: the owner opens it as DRAFT, Auditor required)

## Evidence 1-5 (one screen; the details are in each commit's section)

1. **Commit 0's list.** Before (20e1d1a5): table "Commit 0" below.
   9 of its 15 keeper rows were filtered by id only. After (HEAD): table "Commit 0, after" below. Every keeper write of
   `orders.status` carries the status it moves out of, and the lock counts its row.
2. **Per commit.**

   | Commit | Where | Tests | Failing first |
   |---|---|---|---|
   | 1 `452df0c6` | `executor.js:2609` lockOrder, `order-status.js` | `lock-takes-the-row` 11 | 6/11 fail on main's executor |
   | 2 `1b092b67` | `executor.js:2647` moveOrderStatus, `:2632`, `:2852`, `:1743` | `status-kept` 44 | 36/44 on commit 1; the 8 others fail with F1's filter removed |
   | 3 `2832feee` | `executor.js:2905` cancelledOnChain, `:2586` (scan), `:4199` (path) | `cancel-on-chain` 11 | 10/11 on commit 2; the 11th by a mutant |
   | 4 `5efefce0` | `executor.js:3055-3081`, `basket-db.js:422` | `basket-cancelled-after-decision` 13 | 5/5 on commit 3's executor, 8/8 on its basket-db |
   | 5 `0af7c821`, `baa75212` | the property, the differential | 3 tests, 340 seeds each | fail on main, commits 1, 2, 3 and 4 mutants (table in "Commit 5") |

   Follow-up `1f4b82c2`: the column guard's floor, 8 → 7 keeper PATCH sites (CHANGED EXPECTATION).
3. **Property** (340 seeds, both trees, every seed; seeds, draws and plan in "Commit 5"):

   | | overwritten | sends after a cancel seen at the lock (row / chain / basket) | fills lost | rows left executing | chain cancels left open |
   |---|---|---|---|---|---|
   | HEAD | **0** | **0 / 0 / 0** | 5, all "held, then restart" (main loses each one too) | 0 | **0** |
   | main 20e1d1a5 | 70 | 87 / 0 / 2 | 6, all "held, then restart" | 0 | 38 |

   **Differential** (340 seeds, no cancel, expiry or outside failure; 196 ordinary, 144 Split DCA): identical but for the
   lock's Prefer, the 257 conditioned moves (same requests, one more filter), the lock line text (34) and 5 unlock failures
   now logged. In addition: 500 basket GETs (exactly one per leg pick attempt: 24265 vs 23765 database requests) and 11
   `cancelledOrders` reads (one per refusal of the path's canExecute: 23372 vs 23361 RPC). An ordinary order's attempt sends
   **0 more database requests**, and 1 more RPC read only when the path's canExecute refuses.
4. **Ordinary orders: what the keeper now does differently** (table "Ordinary orders" below, 8 rows).
5. **Verify:** PASS, one run on `f3573624` (origin/main `09ee531e` merged), `node -v` v22.23.5, CodeQL 0 new, keeper
   3675/0 on Node 20 and 22. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-respects-a-cancel.
   What is NOT verified: section "Verify" below.

## Commit 0. Every keeper write of `orders.status` (origin/main 20e1d1a5, before)

Found by searching the whole keeper folder (`contracts/order-engine/executor`, every `.js` / `.mjs` that is not a test or a
fixture) for `PATCH`, `supabaseFetch(` and `status:`. `E` = `executor.js`, `RP` = `retry-policy.js`.

| # | Where (20e1d1a5) | Writer | From → to | Filter today | Keeps a status someone else wrote? |
|---|---|---|---|---|---|
| L1 | `E:2552-2570` (request `:2557`) | `lockOrder` (order loop `E:3896`; a picked leg's found fills `E:1849`) | active → executing | `id=eq&status=eq.active&chain_id=eq`, `Prefer: return=headers-only` | filter yes; but returns true on `*/*` (no row): **commit 1** |
| U1 | `E:2572-2578` (request `:2573`) | `updateOrderStatus(id, status)` | any → `status` | `id=eq` ONLY | **no** (commit 2) |
| U1a | `E:3869` | path, expiry pre-filter (before the lock) | active → expired | via U1: id only | **no** |
| U1b | `E:3907, 3921, 3950, 3966, 4028, 4207, 4242, 4275, 4334, 4381, 4410` | path unlocks: no order_data, DCA freeze, v3 unset, v2 unset, canExecute false, no quorum, floor breach, single-source cap, deviation defer, gas tier, submission refused | executing → active | via U1: id only | **no** |
| U1c | `E:4613` | path catch: pinned-route revert | executing → active | via U1: id only | **no** |
| U1d | `E:1473` | `legSendRefusal`: a leg not on V3 | executing → active | via U1: id only | **no** |
| U1e | `E:1718` | `legNotSent` (count unread / chain behind / ahead not recorded) | executing → active | via U1: id only | **no** |
| P1 | `E:2601-2671` (request `:2604`) | `patchOrderRow(id, patch, { where = "" })` | patch's status | `id=eq` + `where` (default `""`) | default: **no** |
| P1a | `E:2761` | `handleExecutionFailure` → `planFailureHandling` (`RP:781-875`): `RP:84` infra (active), `RP:739` retry (active), `RP:728` fail (failed), `RP:802` expired | executing → active / failed / expired | via P1: id only | **no** |
| P1b | `E:1703` | `legUnfundedMiss` → `buildInfraMissPatch` (`RP:84`) | executing → active | via P1: id only | **no** |
| F1 | `E:2686-2699` | `patchFillRow` (order loop DCA `E:4481`, Limit `E:4484`; reconcile `E:1240` → `reconcile.js:221`) | active/executing → active/executing/executed | `status=in.(active,executing)&select=id`, then the rest without `status`/`executed_at` on `status=not.in.(active,executing)` | yes (PR #773): unchanged |
| S1 | `E:1078-1101` (request `:1081`) | `expireOverdueOrders` (scan) | active → expired | `status=eq.active&chain_id=eq&expiry=lt&id=not.in.(held)` | yes: unchanged |
| S2 | `E:919-946` (request `:924`) | `failRouteNotCommitted` (scan) | active → failed | `id=in.(…)&status=eq.active&chain_id=eq` | yes: unchanged |
| S3 | `E:2366-2392` (request `:2368`) | `failUnexecutable` (scan) | active → failed | `id=eq&status=eq.active&chain_id=eq` | yes: unchanged |
| S4 | `E:3040-3069` (request `:3050`) | `unlockStaleOrders` (cycle start) | executing → active | `status=eq.executing&chain_id=eq&updated_at=lt&id=not.in.(held)` | yes: unchanged |
| X1 | `backfill-execution.mjs:327` | operator CLI (`BACKFILL_APPLY=1`, run by hand), not the keeper process | sets `status` only when the row it read was active/executing/null (`computeOrderPatch`) | `id=eq` | not the keeper: unchanged, listed for completeness |

Not `orders.status`: `basket-db.js:367` `setBasketStatus` writes `baskets.status` (active → completed/expired, `status=eq.active`);
`basket-selfcheck.js:36,52` are in-memory fixture rows; `runtime-config.js` writes `keeper_runtime_config`; `record-execution.js`
inserts `order_executions` (its `nextOrderStatus` only computes the fill patch's status, written by F1).

The work list of commits 1 and 2: L1 (commit 1); U1 with U1a-U1e, P1a, P1b (commit 2). F1, S1-S4 already carry the status they
move out of.

## Commit 0, after (HEAD, before the merge of main; `E` = `executor.js`)

| # | Where (HEAD) | From → to | Filter now | Someone else's status |
|---|---|---|---|---|
| L1 | `E:2609` lockOrder (loop `E:4067`, a leg's found fills `E:1889`) | active → executing | unchanged, plus `Prefer: …,count=exact` | lock only when exactly one row changed (C1) |
| M | `E:2647` moveOrderStatus: first write `E:2648` | `from` → patch's status | `id=eq&status=eq.<from>`, `count=exact` | kept; the record without status by `E:2656` (`&select=status`), or only read (`E:2655`) |
| U1 | `E:2632` updateOrderStatus → M (`MOVES_FROM`) | executing → active; active → expired | via M | kept |
| U1a | `E:4040` path expiry before the lock | active → expired | `status=eq.active` | kept |
| U1b-e | the same 15 call sites, text unchanged (15 `await updateOrderStatus(` on main, 15 here) | executing → active | `status=eq.executing` | kept |
| P1a | `E:2852` handleExecutionFailure → M | executing → active / failed / expired | `status=eq.executing` | kept |
| P1b | `E:1743` legUnfundedMiss → M | executing → active | `status=eq.executing` | kept |
| C3 | `E:2905` cancelledOnChain → M; scan `E:2586`, path `E:4199` | active / executing → cancelled | `status=eq.active` / `status=eq.executing` | kept (no alert) |
| P1 | `E:2692` patchOrderRow | no status write of its own any more: its only callers are M (`E:2648`, `E:2656`) and F1 (`E:2778`, `E:2789`) | | |
| F1 | `E:2777` patchFillRow | unchanged | unchanged | yes |
| S1-S4 | `E:1118`, `E:933`, `E:2406`, `E:3211` | unchanged | unchanged | yes |

## Ordinary orders (DCA and Limit): what the keeper now does differently (evidence 4)

| # | When | origin/main 20e1d1a5 | HEAD |
|---|---|---|---|
| O1 | Every lock | `Prefer: return=headers-only` | `…,count=exact` (same query string) |
| O2 | The lock is answered 2xx with `*/*`, no content-range, or an unreadable one | taken as a lock: the order is sent | not a lock: not sent; the line says why |
| O3 | The lock took no row | log `already locked` | log `not locked: <why>` |
| O4 | Any status move (unlock, retry, infra miss, fail, expiry before the lock) | `id=eq` only | `&status=eq.<from>` and `count=exact`: the same request with no outside write |
| O5 | That move finds the row no longer `<from>` (cancelled, expired, failed or completed by someone else) | overwrites it (a cancel becomes `active` and is sent again) | keeps it; writes the attempt's record without `status`/`error` (a second request), or only reads the status; logs `status kept: <status>` |
| O6 | An unlock's PATCH is refused | nothing logged (the answer was not read) | `orders PATCH FAILED (…) — patch keys: status,updated_at` (patchOrderRow's existing line) |
| O7 | The path's canExecute refuses | unlock, asked again every cycle | one `cancelledOrders(hash)` read (5 s): true → `cancelled`, `error` `cancelled`, one `order-cancelled-on-chain` alert, never asked again; false or failed → as main |
| O8 | The scan's canExecute answers exactly "Order cancelled" | the row stays `active` for ever | the same read; true → `active` → `cancelled`, the same alert |

Unchanged for ordinary orders: which rows are executable, the retry ladder, the floor, the freeze flag, every existing alert
text, the fill write (F1), the scan's own writes (S1-S4), and every transaction the keeper sends (none is added: O2 and O5
only remove sends).

## Commit 1. The lock knows whether it took the row

- `order-status.js` (new): `rowsChanged(contentRange)`, `lockAnswer(res)` and `shownRange`. `executor.js` `lockOrder` now sends
  `Prefer: return=headers-only,count=exact` and returns `{ locked, why }`. The order loop logs `not locked: <why>` (it used to log
  "already locked"); `legFillsFromChain` uses `.locked`.
- Choice: `count=exact` in the Prefer header, not a returned row. The query string stays the same, and PostgREST counts the rows
  it changed in a header, not in a body that can arrive cut short (A122 S-6 C1b). The range and the total must agree:
  - `0-0/1` is the only lock;
  - `0-0/*` (the shape if the count were ignored) is still one row;
  - `*/0`, `*/*`, a missing header, an unreadable header, any non-2xx answer and more than one row all mean no send.
  A thrown fetch still goes to the path's catch, as on main.
- Test double (`executor-cycle.fixture.mjs`): before, every PATCH was answered `0-N/*` or `*/*` whatever the Prefer (`*/*` with no
  row was the shape main read as "locked"). Now the total is the count when `count=exact` is asked, as PostgREST does. A `db.fail`
  verdict can carry headers, and a 204 has no body.
- Tests: `lock-takes-the-row.test.mjs` has 11 tests: unit tests of the three functions, plus tests through the shipped keeper. In
  those, a cancel is written between the scan's read and the lock, for a DCA and for a limit order; and the lock is answered with
  each shape PostgREST gives (`0-0/1`, `*/0`, `*/*`, a missing content-range, 503).
- Failing first: the test file, the fixture and `order-status.js` were run against HEAD's `executor.js`: **6 fail, 5 pass**. The 6
  are the shipped-keeper tests: the count not asked, the cancel sent, and `*/0`, `*/*`, missing and 503 each sent or logged
  "already locked". With the change: 11/11.
- `execution-path-unchanged.test.mjs`: CHANGED EXPECTATION in capitals. `lockOrder` left the unchanged list, and its two rewritten
  lines are named; undoing them gives main's text, byte for byte. The loop's three lock lines are rewritten. 20/20.
- Whole keeper suite (`node --test`, Node 22): 3605 tests, 3603 pass, 0 fail, 2 skipped (`BASKET_DOUBLES_DSN` and
  `BASE_FORK_RPC_URL` unset).

## Commit 2. The keeper moves a row only out of the state it put it in

- `executor.js` `moveOrderStatus(orderId, from, patch)` (new, beside `updateOrderStatus`). The first write is the whole patch on
  `orders?id=eq.<id>&status=eq.<from>`, with `Prefer: return=minimal,count=exact`, read by `rowsChanged`.
  - One row: done, as on main.
  - No row: the status is someone else's and is KEPT. The attempt's record (`order-status.js recordOf`: the patch without
    `status`, `error` and `executed_at`) is written by a SECOND PATCH on the row without `status` (`&select=status`,
    `return=representation`), which also returns the status. With nothing left to record (an unlock, an expiry), the status is
    only read (one GET). The line is `Order <id8>... status kept: <status> (the keeper's <from> -> <to> found the row no
    longer <from>...)`.
  - An unreadable answer: the same second request, and a line that says the answer could not be read.
  - A refused request: patchOrderRow logs it, as on main, and nothing more is asked.
  - Choice: two requests, not one split patch. The first is main's request plus the filter, so with nobody else writing,
    the requests are main's requests apart from that filter (see the differential).
  - `error` goes only with the status: v2 shows any row with a non-null `error` as failed (`DcaOrdersList.tsx:110`).
- `updateOrderStatus(id, status)` passes the status the move comes from (`order-status.js MOVES_FROM`): `active` comes from
  `executing` (every unlock), `expired` from `active` (only the path's expiry check before the lock). Any other status throws
  (none is passed: all 15 calls are listed above). The text of the 15 call sites is unchanged.
- `handleExecutionFailure` (P1a) and `legUnfundedMiss` (P1b) call `moveOrderStatus(id, "executing", patch)` in place of
  `patchOrderRow(id, patch)`.
- Unchanged: `patchFillRow` (F1, PR #773) and the scan's own writes (S1-S4), which already carried their status.
- Tests: `status-kept.test.mjs`, 44 tests, all through the shipped keeper. The other party writes `cancelled`, `expired` or
  `failed` (with its `error`) at each point:
  - after the lock (the path's canExecute, then the unlock);
  - during the gas read (unlock);
  - during the gas estimate (retry write);
  - after the send, the tx reverting (retry write);
  - during the receipt wait, receipt unreadable (infra-miss write, then the reconcile's fill);
  - during the receipt wait, receipt read (the fill);
  - during the fill write;
  - during an infra-miss write (swap API 503);
  - during the retry write (NO_ROUTE);
  - during the fail write (the 8th miss);
  - during a held leg search (goal 168b's boot search);
  - during a leg's unfunded miss write;
  - during a leg's count read with the row locked (the not-sent unlock);
  - the path's expiry check (a second row whose expiry passed while the path handled the first).

  At the end, every test checks that the other party's status and error are still there, that a fill that landed is recorded
  once, that nothing is sent again (two more cycles, an hour apart), that the attempt's record columns are written, and that
  the line "status kept: <status>" appears. The file also has the move's own answer: unreadable (204 with no content-range)
  and refused (503).
- Failing first:
  - Against commit 1's `executor.js` (`452df0c6`), **36 of the 44 fail**. 33 fail on "the other party's status is still
    there"; the other 3 on the `error` kept or on the move's own answer.
  - The 8 that pass on commit 1 are the fill points: receipt read and fill write, x3, plus the held leg search, x3. They pass
    there because PR #773's fill condition (F1) already protects them. Proof that they can fail: with
    `FILL_MAY_MOVE = "&select=id"` (F1's condition removed), **all 6 fill-point tests and all 3 held-search tests fail**.
  - With commit 2: 44/44.
- CHANGED EXPECTATION (in capitals in each file):
  - `execution-path-unchanged.test.mjs`: `updateOrderStatus` left the unchanged list (its new text is pinned whole, and its
    15 call sites are pinned); `handleExecutionFailure` has one rewritten line; the `patchOrderRow` calls with `where` now
    include moveOrderStatus's two.
  - `retry-cap-restart.test.mjs`: its two source anchors now read `moveOrderStatus(...)`.
  - New `status-condition.fixture.mjs` (`undoStatusCondition`, `conditionedMoves`, `statusMoves`), used by
    `execution-path-differential`, `leg-send-ordinary-differential` and `basket-leg-unfunded` (the S1 tests). Each takes the
    condition off and checks that every move carries it.
    - In `execution-path-differential` it is counted on this keeper's own moves: main 03308a89's path also unlocked a
      not-ready row that this tree's scan never hands to the path, which the per-order comparison already allows for.
- `adr028-mutants.mjs` G2 retargeted to the rewritten line (same fault planted). Separately, a check of every keeper mutant's
  text: 224 edits, **7 do not occur once (N9, N12, Q2, Q4, Q7, Q8, Q11): the same 7 on origin/main 20e1d1a5**. Pre-existing,
  not touched here.
- Whole keeper suite before the expectation edits: 3649 tests, 16 failing, all in the five files above (request text or
  source anchors). After them, those five files plus `status-kept`: all pass (see the runs list).

## Commit 3. A cancel made on the chain becomes a cancelled row

- The read: the executor's public mapping `cancelledOrders(bytes32) -> bool`, the same in v2 (`TeraSwapOrderExecutor.sol:146`,
  set by `cancelOrder` at `:576-581`) and v3 (`TeraSwapOrderExecutorV3.sol:173`, set at `:636-641`). It is read through
  `CANCELLED_ORDERS_ABI` (`executor.js`, beside `DCA_EXECUTIONS_ABI`, outside the two executor ABIs, which stay main's), within
  `LEG_CHAIN_READ_TIMEOUT_MS` (5 s). The order hash is the executor's own (EIP-712 hashStruct over canExecute's Order):
  - at the path, from the struct the path just asked about;
  - in the scan, decoded from the canExecute call the scan made (`orderTargetOfCall`), so the hash is that of the order whose
    refusal chose it. A scan record keeps no whole `order_data`.
- When the mapping is read (owner decision, above):
  - at EVERY refusal of the path's canExecute, the row locked: `executing` -> `cancelled`;
  - in the scan, only for a refused row whose answer is exactly "Order cancelled" (`order-status.js saysCancelled`;
    `decodeCanExecuteReason` on the trusted batch's return data, and inside the untrusted single call's decode): `active` ->
    `cancelled`.
  - Never matched on revert text. The reason text only chooses which rows are read; the mapping alone decides.
- `cancelledOnChain` (`executor.js`): when the read is true, `moveOrderStatus(id, from, { status: "cancelled", error:
  FAILURE_REASON.CANCELLED, updated_at })`.
  - The error is the existing code `"cancelled"` (`retry-policy.js:30`), which the site already labels: "This order was
    cancelled. No further funds were moved." (`src/lib/order-engine/failed-reason.ts`).
  - Why not a new `cancelled_on_chain` code: it has no label, so v2's failed banner would show it raw (`DcaOrdersList.tsx:110`
    shows any non-null error), and `src/` is out of scope.
  - The API never writes `error` on a cancel, so `cancelled` + `error = "cancelled"` is exactly "found cancelled on the chain".
  - The row leaves the ready list and the in-memory retry and infra state, and is never asked again (the scan reads `active`
    rows only).
  - One alert, `order-cancelled-on-chain`, through `alertOps`, added to `OPS_ALERT_NEVER_SUPPRESSED`: one per order. It is
    sent only when the keeper moved the row. A row found in another status: `status kept`, no alert.
  - A false read, a failed one or one that timed out changes nothing: the path unlocks as before, the scan leaves the row as
    it was, and the read is asked again at the next refusal.
- Runbook `EXECUTOR-OPERATIONS.md` § 9: a row for `order-cancelled-on-chain`, and the kind added to the never-held-back list.
- A Split DCA leg so cancelled is a stopped leg: the coordinator sees a `cancelled` leg and sends its unchanged
  `basket-leg-stopped` alert, once.
- Fixtures:
  - the fake chain answers `cancelledOrders` (`chain.cancelledHashes`);
  - `cancelOnChain(world, row)` (`basket-leg-send.fixture.mjs`);
  - `contractGate` answers "Order cancelled" first for a cancelled DCA row, as the contract does (V3 `:364`).
- Tests: `cancel-on-chain.test.mjs`, 11 tests, through the shipped keeper:
  - a trusted Limit order, a trusted DCA order and an untrusted Limit order, each cancelled on the chain only: cancelled, `error`
    `cancelled`, one alert, one read, one write `&status=eq.active`, never read again, nothing sent;
  - at the path, cancelled after the scan found it ready: `&status=eq.executing`, never unlocked;
  - two orders in one cycle: two alerts;
  - a failed read: unchanged, no alert, moved at the next refusal;
  - a read that never answers: given up at 5 s, the cycle goes on;
  - "Order cancelled" with the mapping false: nothing changes;
  - any other refusal: no read;
  - on the chain first, then in the database just before the keeper's write: the database's cancel kept, `error` null, no
    alert;
  - a Split DCA leg: cancelled, never sent, one `order-cancelled-on-chain`, one `basket-leg-stopped`.
- Failing first: against commit 2's `executor.js` (`1b092b67`), with the fixtures above, **10 of 11 fail**. The one that passes
  is the negative control "any other refusal: the mapping is not read" (nothing reads it on commit 2). Its proof is a mutant:
  with the trusted scan reading the mapping at every refusal, it fails. With commit 3: 11/11.
- Moved out of this file: "cancelled in the database first, then on the chain". Such a row is never asked (the scan reads
  `active` rows only), on main as here; the property (commit 5) runs it against main.
- CHANGED EXPECTATION:
  - `execution-path-unchanged.test.mjs`: one more ADDED line in the loop (the read at the path's refusal, marked
    `[ADR-028 / goal 184 C3]`);
  - `ops-alert-cooldown.test.mjs`: the never-suppressed list has `order-cancelled-on-chain`.
- The redact source guard (`redact.test.mjs`) flagged `errorName(err)` written inside the two new log lines. Fixed as in goal
  158c: the kind goes through a `kind` name. The alert detail names the order id and the executor address only, no other
  database text.
- Concern: the first cycles after this ships send one `order-cancelled-on-chain` for EVERY row the database missed so far
  (never held back: one per order). Their number is not known here (no production read). The runbook row says to look at who
  cancelled them first.

### Commit 2, follow-up: the column guard's floor (found after commit 3)

- `scripts/orders/production-columns.test.ts` (vitest, not run before commit 2): its vacuity floor counts the keeper's PATCH
  sites, **8 on commit 1, 7 from commit 2 on**, because `updateOrderStatus` no longer sends its own PATCH (its body reaches
  `patchOrderRow`'s site through `moveOrderStatus`). The test also checks that each of the 11 columns (`status`, `error`,
  `consecutive_failures`, ...) is found, and that check is unchanged and passes: the collector follows `moveOrderStatus`'s
  `patch` to every caller. CHANGED EXPECTATION (capitals in the file): `>= 7`. A new commit, as commit 2 is not amended.

## Commit 4. A pick is not sent when its basket was cancelled after the decision

- `executor.js:3064-3068` (basketRefusal): a pick's row is read again before its lock (goal 168, readPickRowAgain), and
  now its basket with it, the two reads at once (`Promise.all`: no added wait on the path). The row's reason, when there is
  one, comes first; else a basket not `active` gives its own.
- `executor.js:3081` readPickBasketAgain: never throws. Reasons, in the cycle's existing refusal line:
  `its basket is <status> since the decision: the pick is not sent` (a status outside `[a-z_]{1,24}` is printed as
  "no longer active"), `its basket cannot be read again (<error kind>): the pick is not sent`.
- `basket-db.js:422` readBasketStatus: `baskets?id=eq.<id>&chain_id=eq.<chain>&select=id,status`, under the adapter's
  time limit (`page`). Rejects for a non-UUID id (before any request), a failed answer, and anything but exactly that one
  row with a string status (none, two, another id, not a list). Columns: `id`, `status`, `chain_id`, all already read by the
  scan's page (the column guard above passes).
- Not changed: the decision, the journal (never rewritten), the legs' rows, the coordinator's handling of the basket's new
  status at the next cycle.
- Tests: `basket-cancelled-after-decision.test.mjs`, 13 tests:
  - the basket made `cancelled`, `expired` or `completed` in the database between the decision and the lock: nothing sent,
    the line says why, the journal is as decided, the legs stay `active`;
  - the basket read answers 503: nothing sent, the line says why;
  - control: the basket still `active`: the picks are sent as before, one basket read per pick, beside its row's;
  - readBasketStatus: the status and the exact request; rejects for no row, two rows, another basket's row, no status,
    not a list, a 503, and a non-id (no request).
- Failing first: against commit 3's `executor.js` (`2832feee`), **all 5 cycle tests fail** (the control too: it counts the
  basket reads). Against commit 3's `basket-db.js`, **all 8 readBasketStatus tests fail**. With commit 4: 13/13.
- CHANGED EXPECTATION, from the full keeper suite (3673 tests, 2 failed before these edits):
  - `leg-followups-differential.test.mjs` (goal 168's head-against-main 08c697db with no fault): the basket reads are
    taken off head's requests by `takeBasketRereads` (`status-condition.fixture.mjs`), which checks that each sits right
    after a pick's row read and that there is exactly one per pick row read; main is checked to make none. Everything
    else is compared whole, as before. Result: **1325 basket reads for 1325 picks**, database requests 33814 on main and
    35139 here (the difference is those reads), RPC 27440 both, identical otherwise.
  - `basket-scale.test.mjs` (F.2, 100 baskets): "one page of baskets" now counts the scan's pages without those reads;
    new bounds: one basket read per pick row read in every cycle, each under a time limit, and more than zero in the run.
- Cost: one GET per pick attempt (a pick attempt already made one GET of its row). An ordinary order: nothing.

## Command guard refusal (commit 4)

- 2026-12-18 13:2x: a Bash command holding a heredoc that appended `takeBasketRereads` (with `kept.push(r)`) to
  `status-condition.fixture.mjs` and ran a Python edit of two tests was refused by `.claude/hooks/command-guard.mjs`
  (layer 0 raw-text scan: "push +", read as a force-push refspec). It ran nothing (checked: `git status` unchanged). That
  step was stopped there. The same edits were then made with the Edit tool, which is how the memory note on this guard
  says branch files are edited (commits 0 to 3 here had been edited through Python scripts run from Bash, against that
  note). No command was reworded to pass the guard.

## Commit 5. Tests, the property and the differential (`0af7c821`, then `baa75212`)

- Main's keeper, frozen: `fixtures/main-20e1d1a5/` holds main's text of the three modules this branch changes (`executor.js`,
  `basket-db.js`, `alert.js`) and of every keeper module that imports one of them (`basket-wiring.js`, `basket-capability.js`,
  `event-watcher.js`, `monitor.js`). Without the importers, main's executor got this tree's basket-db through basket-wiring,
  and `instanceof` failed across the two copies. Each copy was written by `git show` and checked by sha256 (64-char sentinels):
  the changed ones equal 20e1d1a5, the importers equal this tree. `main-copy.test.mjs` [184] pins all of that. It checks that
  the set is closed (no keeper module importing a copied module lacks a copy), that main's executor imports no
  `order-status.js`, and that it never names `cancelledOrders`. origin/main at the time of the verify (`09ee531e`) has the same
  `contracts/` as 20e1d1a5 (`git diff --quiet`).
- `cancel-respected.property.fixture.mjs`: `drawSeed(seed)` (mulberry32, `seed*7919+184`), `runSeed(draw, tree)`,
  `compareRuns`.
  - The subject: a DCA order (35%), a Limit order (20%) or a leg of a three-leg Split DCA basket (45%). For an ordinary
    order, a second order of the other type runs beside it.
  - The event: none, a database cancel, a database expiry, a database failure (`failed` with its `error`), a chain cancel,
    chain then database, database then chain, or, for a leg, a basket cancel.
  - The point (commit 2's list): between cycles, before the lock (on the lock's own request), after the lock, during the gas
    read, the gas estimate, after the send (the tx reverting), during the receipt wait (receipt unreadable), during the fill
    write, the infra-miss write (not for Limit: its route is pinned), the retry write, the fail write (8th miss), a held leg
    search, and, for a basket cancel, after the decision.
  - The second write of a two-sided event lands in the cycle after the first. Database and RPC faults at 0, 0, 5% or 20%,
    keyed by the request with the status condition undone, so both trees meet the same faults. A restart (30%) or a death
    while a fill is held (15%).
- What a run measures, after every cycle:
  - an outside status the keeper overwrote;
  - every send after an outside write that landed before its lock (a row or chain cancel) or before its pick's row read (a
    basket cancel);
  - every fill on the chain that the database does not record;
  - rows left `executing`;
  - chain cancels the keeper asked about and left open (and those it never asked, the accepted limit).
- Property (`cancel-respected.property.test.mjs`): seeds 1 to 340, each on both trees. Per seed, HEAD must have:
  - 0 overwritten;
  - 0 sends after a cancel it could have seen;
  - every lost fill held for the next cycle and then taken by a restart (the pre-existing finding below), and none that main
    records;
  - no row left `executing` where main's is not;
  - 0 chain cancels left open.

  Controls: main overwrites, sends after a row cancel and after a basket cancel, and leaves chain cancels open; HEAD sent
  and filled more than 300 times; each point's first write landed in its cycle in at least 3 seeds. A first test checks
  that every point is drawn at least 5 times with an outside write, every event 15 times, and that a seed always draws the
  same thing.
- Draws: points between-cycles 25, before-lock 19, after-lock 27, gas-read 28, gas-estimate 30, after-send 29, receipt-wait 17,
  fill-write 26, infra-miss-write 10, retry-write 32, fail-write 30, held-search 11, after-decision 8. Events none 48,
  db-cancelled 42, db-expired 48, db-failed 38, chain-cancel 47, chain-then-db 52, db-then-chain 46, basket-cancel 19.
  Where the first write landed (in its cycle / late): between 25/0, before-lock 18/1, after-lock 23/4, gas-read 20/8,
  gas-estimate 25/5, after-send 17/12, receipt-wait 11/6, fill-write 19/7, infra-miss 9/1, retry 26/6, fail 23/7,
  held-search 11/0, after-decision 8/0.
- Totals:
  - HEAD: `{"overwritten":0,"sendsAfterRow":0,"sendsAfterChain":0,"sendsAfterBasket":0,"fillsLost":5,"lostHeldThenRestart":5,
    "executing":0,"chainCancelOpen":0,"chainCancelNeverAsked":5,"landed":800,"sends":785}`
  - main: `{"overwritten":70,"sendsAfterRow":87,"sendsAfterChain":0,"sendsAfterBasket":2,"fillsLost":6,"lostHeldThenRestart":6,
    "executing":0,"chainCancelOpen":38,"chainCancelNeverAsked":5,"landed":890,"sends":875}`
  - What main does on the same seeds: it overwrites 70 outside statuses (a cancel back to `active`, then sent: 87 sends after a
    cancel the lock could have seen), sends 2 picks of a basket cancelled after the decision, and leaves 38 chain cancels
    `active`.
  - `sendsAfterChain` is 0 on both: the contract refuses a cancelled order, which is why none of this is exploitable today.
  - HEAD lands 90 fewer fills than main (800 vs 890). 89 of main's sends came after a cancel the lock could have seen
    (87 + 2); the 90th was not traced.
- Differential (`cancel-respected.differential.test.mjs`): the same 340 draws with no outside write, both trees. Per seed, it
  compares the requests whole, after taking off:
  - each basket re-read (right after its pick row read; counted);
  - each `cancelledOrders` read (right after a refused `readContract:path`; counted);
  - the lock's Prefer and the status condition, after checking that every move carries it and that the conditioned moves
    are main's moves.

  It also compares fills, orders, executions, baskets, the journal, alerts and logs. Log differences allowed: the lock line
  (`already locked` / `not locked: <why>`), and the unlock-failure line (main never has one). Per seed: database requests in
  addition = basket reads, RPC in addition = cancel reads. Numbers: `{"basketReads":500,"cancelReads":11,"conditioned":257,
  "lockLines":34,"unlockFailLines":5,"requestsHead":24265,"requestsMain":23765,"rpcHead":23372,"rpcMain":23361,
  "legSeeds":144,"ordinarySeeds":196}`, identical otherwise.
- Failing first, on the committed tree (`git archive` of `baa75212` into a scratch directory, never the worktree), both tests
  run with an earlier keeper put in place (`executor.js`, `basket-db.js`, `alert.js`, `order-status.js` of that revision) or
  with one mutant planted in `executor.js`:

  | Keeper | Property | Differential |
  |---|---|---|
  | main 20e1d1a5 | FAIL: overwritten 70, after a row cancel 87, after a basket cancel 2, chain left open 38 | FAIL (no basket re-read) |
  | commit 1 `452df0c6` | FAIL: 68, 78, 2, 38 | FAIL (same) |
  | commit 2 `1b092b67` | FAIL: after a basket cancel 2, chain left open 38 | FAIL (same) |
  | commit 3 `2832feee` | FAIL: after a basket cancel 2 | FAIL (same) |
  | mutant C1: any 2xx is a lock | FAIL: after a row cancel 6 | pass: with no outside write the lock always finds its row |
  | mutant C2: the move's filter removed | FAIL: overwritten 68, after a row cancel 78 | FAIL: "every status move carries its condition" |
  | mutant C3: the mapping never read | FAIL: chain left open 38 | FAIL: "control: no path refusal" |
  | mutant C4: the basket re-read ignored | FAIL: after a basket cancel 2 | pass: the basket is always active |
  | HEAD `baa75212` | pass | pass |
- `baa75212`, two fixes found by those runs (a new commit; `0af7c821` is not amended):
  - The C1 mutant passed the property of `0af7c821`: a point's write was numbered after the request it lands on, so a cancel
    written as the lock was asked counted as later than the lock. The write now lands first. Main's count went from 81 to 87,
    and the mutant is caught (6).
  - The differential under the C1 mutant failed once at seed 238 and passed on the next run, and seed 238 was identical when
    run alone. The cause is a race in the SHARED fake chain:
    - `executor-cycle.fixture.mjs:609` stamps a Chainlink round with the real clock's current second;
    - the basket's own-feed read takes its "now" before the read (`basket-prices.js:130`) and refuses a round from the
      future with no skew (`:61`);
    - so a second boundary between the two gives the stable leg's own feed on one tree and the quorum price on the other.

    Fixed here only: every round in this property is 60 s old (`chain.priceAgeSec`, the chain kept across restarts). Proof,
    with a real clock that steps 700 ms per read, seeds 200-260: 16 of 61 differ with `0af7c821`'s fixture, 0 with
    `baa75212`'s.
- Kept unchanged: the 19 test files of PR #775's leg follow-ups (its 7 property tests, `basket-leg-count-search`,
  `basket-leg-pick-count`, `basket-leg-fill-search`, `basket-leg-boot-search(-bound)`, `basket-leg-search-backoff`, their
  fixtures `basket-leg-search` and `basket-leg-restart.property`), plus `basket-leg-chain-count.test.mjs` and the
  `basket-leg-send.property` pair. `git diff --name-only 20e1d1a5 HEAD` on the 19: none. They import two shared fixtures this
  branch changed:
  - `executor-cycle.fixture.mjs`: commit 1's Content-Range by `count=exact`, commit 3's `cancelledOrders` answer;
  - `basket-leg-send.fixture.mjs`: commit 3's `cancelOnChain`, and "Order cancelled" for a cancelled row.

  All pass in the whole keeper suite (runs below).

### Pre-existing findings (not changed here: outside the goal)

- **P-1, a held fill lost on restart (main and HEAD):** a transaction that landed but whose receipt could not be read, or
  whose fill write did not land, is held in memory for the next cycle. A restart before that cycle loses it for good. The
  boot reconcile does not see it, and `catchUpLegFills` (`executor.js:1411-1460`) only runs for a leg picked again. Seeds
  analysed: 89, 103, 147 and 159 (147 is a leg whose basket was cancelled, so it is never picked again). The property counts
  these (`lostHeldThenRestart`) and checks that HEAD loses none that main records: 5 on HEAD, 6 on main.
- **P-2, the shared fake chain's clock race:** described above. Any test that compares two runs of a basket with a stable
  leg can flip on a second boundary. `executor-cycle.fixture.mjs` is shared with many tests and was not changed.
- **P-3, keeper:** `basket-prices.js:61` refuses a Chainlink round whose `updatedAt` is even one second ahead of the
  keeper's clock, where `price-sources.js:212-214` allows `FUTURE_SKEW_SEC`. A keeper clock behind the chain turns the
  stable leg's own feed into the quorum price, with `bandAdd` 0. Not changed (the basket decision is out of scope).

### Accepted limits (from the details file)

- A cancel written after the send cannot stop it: the fill is recorded, and the row keeps `cancelled` (F1).
- The keeper does not scan the chain for cancels of rows it is not trying. `chainCancelNeverAsked` is 5 on both trees: rows
  cancelled on the chain whose next canExecute the run never reached.
- The second-whitelisted-executor cases were accepted by the owner on 2026-12-16.

### Read beyond the goal's list (read or searched)

- Keeper modules: `order-status.js` (new), `alert.js`, `reconcile.js`, `revert-decode.js`, `leg-unfunded.js`,
  `basket-capability.js`, `basket-coordinator.js`, `basket-prices.js`, `price-sources.js`, `order-floor.js`,
  `dca-price-quorum.js`, `runtime-config.js`, `record-execution.js`, `basket-selfcheck.js`, `monitor.js`, `event-watcher.js`,
  `backfill-execution.mjs`. Reasons: commit 0's search, the importers of the frozen copies, the alert, and the race above.
- The v2 contract `TeraSwapOrderExecutor.sol` (`cancelledOrders :146`, `cancelOrder :576-581`).
- Other tests and fixtures of the keeper:
  - fixtures: `executor-cycle`, `basket-cycle`, `basket`, `basket-leg-send(.property)`, `basket-leg-search`,
    `basket-leg-restart.property`, `fill-condition`, `main-copy`;
  - `adr028-mutants.mjs`;
  - tests: `redact`, `ops-alert-cooldown`, `alert(-send-failed)`, `runbook-scan-section`, `runbook-basket-section`,
    `execution-path-*`, `leg-send-ordinary-differential`, `leg-followups-differential`, `basket-scale`, `retry-cap-restart`,
    `fill-keeps-closed-status`, `basket-leg-unfunded`, `basket-leg-chain-count`, `basket-leg-boot-search`,
    `script-stdout-exit-guard`.
- Outside the keeper:
  - `src/lib/order-engine/failed-reason.ts`, `DcaOrdersList.tsx`, `DCAPanel.tsx`, `LimitOrderPanel.tsx`,
    `positions-model.ts`: how a cancelled row and its `error` show; nothing changed;
  - the vitest tests that read keeper source (`scripts/orders/production-columns.test.ts`, `orders-columns.ts`, and others
    found by grep);
  - `docs/Runbooks/EXECUTOR-OPERATIONS.md`, `.github/workflows/ci.yml`, `scripts/agent-verify.sh`, `scripts/goal-lint.mjs`,
    `package.json`.

### Every run (Node v22.23.5, `/opt/homebrew/opt/node@22/bin` first)

| What | Tree | Result |
|---|---|---|
| keeper suite `node --test` | commit 1 | 3605 tests, 3603 pass, 0 fail, 2 skipped (`BASKET_DOUBLES_DSN`, `BASE_FORK_RPC_URL` unset) |
| keeper suite | commit 2, before its expectation edits | 3649 tests, 16 fail (5 files: request text, source anchors); after the edits those files + `status-kept` pass |
| keeper suite | commit 3, before the redact fix | 3660 tests, 3657 pass, 1 fail (`redact`), 2 skipped; fixed, then the targeted 68/68 |
| keeper suite | commit 4, before its expectation edits | 3673 tests, 3669 pass, 2 fail (`basket-scale`, `leg-followups-differential`), 2 skipped; after: 20/20 targeted |
| vitest `production-columns.test.ts` | commit 4 | 25/25 (after `1f4b82c2`; "expected 7 to be >= 8" before) |
| vitest, the 8 files that read keeper source | commit 4 | 172/172 |
| keeper suite | commit 5 (`0af7c821` content, before commit) | **3677 tests, 3675 pass, 0 fail, 2 skipped** |
| property + differential | `0af7c821` | 3/3 (twice: first run, then in the suite) |
| property + differential | `baa75212` (worktree, before commit) | 3/3, numbers above |
| failing first and mutants | `baa75212` archive | the table above (9 runs) |
| clock probe (stepping clock, seeds 200-260) | `0af7c821` / `baa75212` fixtures | 16/61 differ / 0/61 |
| C1 mutant, twice | `0af7c821` archive | property pass both times (the numbering fix above); differential FAIL at seed 238, then pass (the race above) |
| `agent-verify.sh --codeql --keeper`, the one verify | `f3573624` | **PASS** (section "Verify") |

Probes ran only in the scratch directory; each mutant ran in its own `git archive` copy, never in the worktree.

## Verify (evidence 5)

- Before it: origin/main fetched (`09ee531e`, PR #794, UI v2 files only, no file in common with this branch; `contracts/`
  identical to 20e1d1a5) and merged as `f3573624`, the last code commit.
- The load gate: `LC_ALL=C sysctl -n vm.loadavg | LC_ALL=C awk '{ exit !($2+0 < 10) }'` (field 2 is the 1-minute load,
  after `{`). Tested first: `{ 15.66 3.00 3.00 }` → wait, `{ 9.5 3.00 3.00 }` → go. A first self-test used field 3 by
  mistake; it was redone on field 2 before the gate was used. Load at the start: `{ 9.66 17.82 14.22 }`. Nothing else of
  mine ran beside it (no probe, mutant or test from the start to the end).
- `caffeinate -i scripts/agent-verify.sh --codeql --keeper`, ONE run, 2026-12-18 14:14:40Z to 14:42:56Z, `node -v` =
  `v22.23.5` (`/opt/homebrew/opt/node@22/bin/node`), exit 0:

  ```
  branch: fix/keeper-respects-a-cancel @ f3573624 (base origin/main @ 09ee531e)
  suite:       PASS 13660 tests passed, 0 failed, 652 files
  lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1369 files; head 0 err/87 warn, base 0 err/87 warn)
  tsc:         PASS 0 errors
  build:       PASS next build ok
  v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
  v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
  rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
  codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
  keeper:      PASS node20:3675-pass/0-fail/0-cancelled node22:3675-pass/0-fail/0-cancelled
  RESULT: PASS
  ```
- SHAs: verified `f357362402ed795fa9c40c27d6be469abe4d3df6`, base origin/main `09ee531e4d450554760f67f9446b9069b72efe95`.
  The pushed head is this file's commit (docs only, on top of `f3573624`).
- Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-respects-a-cancel

### NOT verified

- No production, no RPC, no key:
  - how many rows the database still shows `active` though they were cancelled on the chain (each sends one
    `order-cancelled-on-chain` after the deploy);
  - a real PostgREST's Content-Range under `count=exact`: the shapes are taken from PostgREST's documented behaviour and
    pinned in the fake;
  - a real chain's `cancelledOrders` answer.
- `BASKET_DOUBLES_DSN` and `BASE_FORK_RPC_URL` unset: the two skipped keeper tests (the doubles' database half, the Base
  fork) did not run.
- CI: not run, not read (no polling). The Auditor's pass: not done (draft PR, Auditor required).
- Not traced: the 90th of main's extra fills in the property. Not fixed: P-1, P-2, P-3 above.
- CHANGED EXPECTATIONS, all named in capitals in their files:
  - `execution-path-unchanged`, `retry-cap-restart`, `execution-path-differential`, `leg-send-ordinary-differential`,
    `basket-leg-unfunded` (commit 2);
  - `ops-alert-cooldown` (commit 3);
  - `scripts/orders/production-columns.test.ts` (`1f4b82c2`);
  - `leg-followups-differential` and `basket-scale` (commit 4).

---

# Round 2 — goal 184b (audit A127: blocked 0C/4H)

Specification (BINDING): `~/Desktop/teraswap-architect-pack/goals/184b-details.md`; findings:
`audits/A127-pr796-round1-findings.md`; round 1's `goals/184-details.md` re-read. Worktree `~/ts-worktrees/keeper-respects-a-cancel`
(the branch's own; only this session in it: `lsof` showed no other process with its cwd there). origin/main `91e9005b` (PRs #793,
#795; 22 files, none under `contracts/order-engine/executor`, this file or the runbook) merged first as `1f9f886f` (signed, no
conflict). Node 22 first on PATH (`v22.23.5`, npm 10.9.9), `npm ci` at the root and in `contracts/order-engine/executor`: exit 0 both.

## Owner decision (2026-12-18, asked once before building)

One question, four points; the owner chose **"Name every order"**:

1. M-1: 5 reads at a time, each with its 5 s limit, take 40 s for 38 reads that never answer, over the binding 30 s. Accepted:
   the scan starts no new cancel read once 15 s have passed (`CANCEL_READS_BUDGET_MS`); the rows left are read at their next
   refusal, next cycle.
2. S-2 seeds: the Auditor's rig and draws were deleted (`~/ts-worktrees/a127.logs` holds logs only). With round 1's fixture the
   seeds 5278, 5310, 5437, 5473 and 5545 draw other cases (probe in commit 2's section). Accepted: those five seeds run with the
   S-2 shape forced (the receipt unreadable, another party's status written while the row is `executing`, the process dying
   before the next cycle), plus a direct test.
3. The batch: **not** "and N more". More than 30 due at once are split into several messages of at most 30, so every order is
   named in a message (the specification's "at most 30 lines, then and N more" is superseded by this answer).
4. Known residual (section "Known"): when the write that puts the receipt-unavailable mark on the row itself fails AND the keeper
   restarts before the next cycle, nothing on the row identifies it (P-1's family; it would need a new file or column).

## Round 2 checklist

- [x] 1. S-1 and M-1: `order-cancelled-on-chain` through the durable leg-alert machinery; batch; 5 reads at a time
- [x] 2. S-2: the boot reconcile records a landed fill on a row that carries someone else's status
- [x] 3. S-3: `cancelledOrders` read at a confirmed depth, one constant per chain
- [x] 4. S-4: backfill-execution.mjs conditions its PATCH on the status it read
- [x] 5. Lows L-1, L-2, L-4 and runbook § 9
- [x] 6. Property, differential, mutants; evidence 1-7
- [ ] Verify: ONE `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on the last code commit (load gate first)
- [ ] Push, compare link, STOP (no PR action)

## Command guard refusals (round 2)

- Before building: reading this session's memory notes with a `cd` into the home `.claude/projects` folder was refused by the
  repo's command guard (layer 0 raw-text scan). Stopped there, not retried, not done with another tool; nothing here depends on it.
- Commit 1: a Bash heredoc that appended this round's first FEEDBACK lines (header, owner decision, checklist) was refused by the
  command guard (layer 0 raw-text scan: the text named the harness's hooks folder, in a sentence about the first refusal). It
  wrote nothing (`git status` and this file's 546 lines unchanged). That step was stopped there. As in round 1 (section "Command
  guard refusal (commit 4)"), the FEEDBACK text was then written with the Edit tool, the tool the memory note on this guard names
  for branch files, without the path. Until then this round had made three small edits through Python run from Bash (one rename in
  `executor.js`, two test fixes in `cancel-alert-durable.test.mjs`), against that note; every later edit uses the Edit tool.

## R2 commit 1. S-1 and M-1: the cancel alert is durable; the scan's cancel reads 5 at a time

`executor.js`:
- `order-cancelled-on-chain` goes through the Split DCA leg alerts' machinery (`legAlertRetry`, the pending file
  `pending-leg-alerts-<chain>.json`, `legAlertFile` marks, `tryLegAlert`, `retryLegAlerts`, the 10-minute retry and the timeout
  ladder). The kind is admitted by `isPendingAlertKind` (`LEG_ALERT_KIND` unchanged). A cancel entry carries two more fields in
  the file, `address` (the executor) and `settled`; a leg entry stays exactly `{ kind, id, detail }` (`basket-leg-alert-storable`
  unchanged and green). The loader skips a cancel entry whose address is not 40 hex digits or whose `settled` is not a boolean.
- `cancelledOnChain` = `cancelReadAndMove` + `flushCancelAlerts`. In `cancelReadAndMove`, after a true read:
  `pendCancelAlert` puts the entry on disk BEFORE `moveOrderStatus`. `settled = true` only when the move says moved AND its
  Content-Range says one row changed. A throw, a refused request, a kept status or an answer that cannot be read leave it not
  settled.
- `sendCancelAlerts`: the entries not settled are settled by ONE read (`orders?id=in.(..)&chain_id=eq.<chain>&select=id,status,error`,
  ids checked as UUIDs). `cancelled` with error `cancelled` is sent; any other row, or no row, is dropped with one line ("no
  order-cancelled-on-chain alert: the row is <status>"); a failed read keeps them, read again 10 minutes later. Then fewer than 4:
  one message each, as round 1; 4 or more: one message per 30 orders (`tryCancelBatch`), all sent together; the marks only on
  Telegram's OK.
- A machine never delivers two for one order: a mark found before the move means no entry ("delivered by a keeper process on
  this machine already").
- `readScanCancels` (M-1): the scan's "Order cancelled" rows, 5 reads at a time, none started once 15 s have passed (a timer;
  owner decision 1), the rest at their next refusal with one line; then `flushCancelAlerts`. `retryLegAlerts` sends due cancel
  entries beside the leg alerts (the pinned `Promise.allSettled(due.map(...tryLegAlert...))` line unchanged).

Sample batch text (from `cancel-alert-durable.test.mjs`, 4 orders, Base fixture; the host line left out here):

```
🚨 <b>TeraSwap Executor Alert</b>
Chain: 8453
🛠️ <b>Ops issue: order-cancelled-on-chain</b>
Detail: 4 orders on chain 8453 are cancelled on the chain (their executor's cancelledOrders says so) while their rows were not: each row is now cancelled (cancelled) and is not tried again. The database had missed those cancels. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.
00000000-0000-4000-8000-00000000000a chain 8453 executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0
00000000-0000-4000-8000-00000000000b chain 8453 executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0
00000000-0000-4000-8000-00000000000c chain 8453 executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0
00000000-0000-4000-8000-00000000000d chain 8453 executor 0x686b4f812291F4De238E59ED00BA6dD6129e60a0
Freeze-urgency: 8/20 (warn)
⚠️ consider freezing — POST /api/admin/dca-freeze
```

No wallet (each row's `wallet` is checked absent) and no secret (the fixture's Telegram token checked absent); 30 lines stay under
`ALERT_TEXT_MAX` (4,000), uncut (checked for 30, 31 and 38).

`cancel-alert-durable.test.mjs` (new, 23 tests), the same file on both trees (943e2bac: a `git archive` copy with this file added):

| Test | 943e2bac | this commit |
|---|---|---|
| 429 / 502 / network / hang at the first send; 3 cycles, a restart, 3 cycles (30 s and 11 min apart; 8 tests) | delivered **0** each | **1** each, and 1 after one more restart |
| the move commits, its answer lost | 0 alerts | **1** (one settle read) |
| answer lost, no send, the process dies | 0 | **1** from the next process |
| CONTROL: a row cancelled in the database by someone else meanwhile | 0 | 0 (and a separate test: dropped with one line) |
| a refused move (500): row still active | — | 0, then 1 when the next refusal moves it |
| 3 / 4 / 30 / 31 / 38 cancels in one cycle | 3 / 4 / 30 / 31 / 38 messages | 3 / **1 / 1 / 2 / 2** messages, every order named once |
| 38 in one cycle, Telegram takes 20 then 429 for an hour (A127's shape) | 20 alerted, **18 lost**, 0 twice | **38 alerted once, 0 lost, 0 twice** (2 messages) |
| 38 two per cycle, same Telegram, a restart while 18 wait | 20 alerted, **18 lost** | **38 once, 0 lost, 0 twice** (21 messages) |
| 38 cancels, Telegram hangs: time added to the cycle (faked) | **380,000 ms** | **10,000 ms** (38 rows moved; the ordinary order sent) |
| 38 cancels, the cancelledOrders reads hang | **190,000 ms** | **15,000 ms** (none moved; the ordinary order sent) |
| at most 5 reads at once, 4 s reads | 1 at a time | 5 at most; 20 read in the cycle (rounds at 0, 4, 8, 12 s), "18 of the 38 ... not read this cycle", the 18 at the next |

On 943e2bac: 21 of 23 fail, the CONTROL and "3 cancels: 3 messages" pass. Here: 23/23. "Added" is the cycle's faked time with
the 38 rows cancelled on the chain minus the same world with the 38 refused for another reason (0 ms).

Keeper suite runs for this commit (Node v22.23.5, `node --test` in the executor folder; B and C in a `git archive` of the
staged tree, node_modules linked):
- run A (17:28): **does not count**. It ran in the worktree while commit 2's edits were being written into executor.js beside
  it: 3,700 tests, 3,698 pass, 0 fail, 2 skipped, 342 s, on no tree that is committed.
- run B (17:34), an archive of the index tree 4d7a5d77 holding `contracts/` only: 3,604 tests, 24 fail, every one `ENOENT` on a
  file outside `contracts/` (`docs/Runbooks/EXECUTOR-OPERATIONS.md`, `docs/Reports/ARBITRUM-ADDRESS-MANIFEST.json`, …) that
  the archive had left out. My archive's error, not the commit's.
- run C (17:41), archive of the whole index tree 4d7a5d77: **3,700 tests, 3,698 pass, 0 fail, 2 skipped, 368 s**, exit 0
  (load at start 5.59).

## R2 commit 2. S-2: the boot reconcile records a fill lost under another party's status

The mechanism (probe on round 1's fixture, and A127's description): the receipt of the keeper's transaction cannot be read; while
it waits, someone else writes `cancelled`, `expired` or `failed` on the `executing` row; the keeper's infra-miss move keeps that
status (round 1) and writes only its record, `last_infra_miss_reason` = `receipt-unavailable` and `last_infra_miss_at`; the
landed fill is held in the process's reconcile list (memory). The process dies before its next cycle. On origin/main the miss
move wrote `active` over the status, the row was locked again and the next boot reconcile read it `executing`; on 943e2bac the
boot read `executing` rows only, and the fill was never recorded.

`boot-reconcile.js`: an optional `readMarked()` beside `readExecuting()` (a failure of either is the first read's failure: the
executing rows stay held, no unlock). A marked row is looked up exactly as an executing row, its window from 600 s before the
earlier of its `updated_at` and its `last_infra_miss_at` (only the finite ones).

`executor.js` `runBootReconcile`:
- `readMarked`: ONE request,
  `orders?chain_id=eq.<chain>&status=not.in.(active,executing)&last_infra_miss_reason=eq.receipt-unavailable&last_infra_miss_at=gte.<now − 48 h>&select=*&order=last_infra_miss_at.desc&limit=100`,
  10 s time limit, once per process (at its boot). Existing columns only (all in `supabase/production-columns/orders.json`).
- In code, `fillLostToReceipt`: a DCA row whose miss is after its `dca_last_exec` (or none), catchUpLegFills' own rule; any
  other row with no `tx_hash` yet.
- A fill found: the reconcile list (`patchFillRow` keeps the status), a Split DCA leg with `numberAtBlock` (its number from
  the chain at its own block), never `recount` (no boot search starts on a row whose status is not the keeper's); one line
  "is <status> (not the keeper's status) and the chain holds the fill its lost receipt left unrecorded ... the status kept".
- None found: one line, nothing released (the status was never the keeper's). Given up after 20 cycles: said in the same
  `boot-reconcile-unresolved` alert, as a second sentence; the alert's text for executing rows alone is unchanged.

**The bound.** Window 48 hours, limit 100 rows, newest first. Why no row of the S-2 seeds falls outside them, measured (probe
`probe-s2-age.mjs` in the scratch folder, on this tree): the new process's boot read comes **3,640 s** after the mark for the
DCA and limit seeds (5437, 5473, 5545: the property's next cycle, an hour later) and **86,400 s** after it for the two legs
(5278, 5310: their basket's next daily tick); each run holds exactly one marked row, against a limit of 100. A first draft had
24 hours: the two legs sat exactly on its edge (`gte` takes the equal), so it was widened before this commit to 48 hours, which
leaves them half the window. A row marked more than 48 hours before a boot is not read (test "49 hours"): its fill is recorded by
`backfill-execution.mjs`. A full answer (100) is said in one line. Cost: the logs are read back to the oldest marked row, as for
an executing row (Arbitrum, 0.25 s blocks: 48 h ≈ 691,200 blocks ≈ 70 calls of 10,000, 4 cycles at 20 a cycle, while the
executing rows stay held; Base ≈ 9 calls; Ethereum ≈ 2).

**The S-2 seeds** (`boot-reconcile-marked.test.mjs`; `cancel-respected.property.fixture.mjs` `forceS2(seed)`: round 1's draw for
the seed with S-2's shape forced, owner decision 2), fills lost that origin/main records:

| Seed | Case | 943e2bac | this commit |
|---|---|---|---|
| 5278 | leg, expired | **1** (head 1, main 0) | **0** (0, 0) |
| 5310 | leg, cancelled | **1** (1, 0) | **0** (0, 0) |
| 5437 | DCA, expired | **1** (2, 1) | **0** (1, 1) |
| 5473 | DCA, expired | **1** (2, 1) | **0** (1, 1) |
| 5545 | limit, expired | **1** (2, 1) | **0** (1, 1) |

The fill both trees lose in 5437, 5473 and 5545 is a second order's: its row `executed` with its `tx_hash` written and no
execution row (the fill write's half that failed, held, then the restart): P-1's family, not S-2.

Direct tests (same file, 14 in all; on 943e2bac 13 fail, the CONTROL passes): a DCA order cancelled, a limit order expired and a
DCA order failed by someone else while the receipt was lost, then a restart: recorded once by the next process, the status kept,
never sent again (943e2bac: never recorded); CONTROL: the same process records it at its next cycle (both trees); a row whose fill
was already recorded is read but not looked up and not written; a transaction that never landed: nothing recorded, one line; the
request's exact bound; a row marked 49 hours before the boot is not read (corrected after commit 5: this line said 25 hours,
the test of the 24-hour first draft); a failed read keeps the executing rows held and is read
again next cycle.

**P-1 does not close.** Its rows are `active` (the keeper's own miss move landed, no other status), which this read leaves out on
purpose: the specification says not to fix P-1 unless this change closes it by itself, and reading `active` rows would change runs
with no outside write. Its other half (a fill write that failed, the row then `executed` with its `tx_hash`) is not a marked row
either (the second order above). The count, round 1's 340 seeds: fills lost held-then-restarted, head **5** on commit 1, **4**
on this commit (main 6). The one now recorded sat on a row with another party's status (the only rows this read finds), so it
was S-2's kind. Each of the 4 left is a held fill a restart took and a fill main loses too (the property checks both per
seed); which half of P-1 each one is was not looked at seed by seed.

**CHANGED EXPECTATIONS** (in capitals in each file). The new read is one more database request at every boot, so every test
that compares this tree's requests with origin/main's, or says a boot makes no `not.in` read, now takes it off. The predicate is
shared (`boot-marked-read.fixture.mjs` `isBootMarkedRead`), and each site also checks that main makes none:
- `cancel-respected.property.fixture.mjs` `compareRuns`: taken off and counted. Each one is right after a read of the executing
  rows, and there are never more of them than of those reads: that read is made again when it fails, the marked read only once
  it has answered. A first draft asserted one each; run 1 below refuted it (seed 3: 2 for 3).
- `cancel-respected.differential.test.mjs`: the requests in addition are `basketReads + markedReads`; control: at least one
  marked read per seed.
- `leg-followups-differential.test.mjs` (goal 168), `leg-send-ordinary-differential.test.mjs` (goal 167, 167 B: at most one per
  seed, because one loaded keeper runs every seed of a block), `basket-read-failing.fixture.mjs` (`runCycles`, used by
  158b § 5 and the restarted-keeper tests), `basket-scale.test.mjs` (F.2) and `basket-idle-path.test.mjs`: taken off this
  tree's requests.
- `reconcile-cycle.test.mjs` "no row is held when every write lands": no `not.in` read but the boot's one marked read.
- `main-copy.test.mjs` [184]: goal 184 now changes `boot-reconcile.js` too. Its 20e1d1a5 copy is added
  (`fixtures/main-20e1d1a5/boot-reconcile.js.txt`, from `git show 20e1d1a5:…`, identical to 943e2bac's), and so is
  `leg-chain-count.js`'s, which imports it (the closure rule; identical to this tree's).

Keeper suite runs for this commit (Node v22.23.5, archive of the staged tree):
- run 1 (17:48, tree 2f092597): **3,714 tests, 20 fail**. Every failure is the new boot read: the exact-request differentials
  of goals 158b, 167, 168, F.2 and the restarted-keeper tests; `reconcile-cycle`'s `not.in` check; `main-copy`; and my own
  `compareRuns` equality. The S-2 seeds and round 1's 340-seed property passed in it (head 4 fills lost, all held then
  restarted, main 6).
- run 2 (18:00, tree 924e0b4a, the take-offs above): **3,714 tests, 3,711 pass, 1 fail, 2 skipped**. The failure was round 1's
  differential, seed 8 (faults at 0.2): the fault draw hit the new marked read. Head then held the boot's executing rows one
  cycle (as a failed read of them does), and main's stale unlock in that cycle had no match. The fixture never faults a
  request only this tree makes in the differential (`onlyHere`: the basket re-read and the move's second request); the marked
  read is added to it, and is still faulted in the property. Then the three files importing that fixture, on the commit's tree:
  **17/17** (`cancel-respected.differential`, `cancel-respected.property`, `boot-reconcile-marked`). Differential: 340 seeds,
  `markedReads` 478 (restarts add processes), identical otherwise.

## R2 commit 3. S-3: the cancel is read at a confirmed depth

`CANCEL_READ_DEPTH_BLOCKS` (executor.js): Ethereum 1: **12**, Base 8453: **60**, Arbitrum One 42161: **480** blocks, about two
minutes each (12 s, 2 s and 0.25 s blocks, the figures of `boot-reconcile.js` `MIN_BLOCK_TIME_S`); the testnets as their
mainnets (Sepolia 12, Base Sepolia 60); a chain with no entry takes the deepest, 480. Where they came from: the specification's
numbers. The keeper had no per-chain confirmation depth to reuse: its code has no `confirmations`, depth, finality, `safe` or
`finalized` setting, and its receipts are waited at viem's default of one confirmation.

- `cancelledOrders` is read with `blockNumber` = latest − depth (0 if the chain is shorter). The latest block is read ONCE a
  cycle (`cancelReadBlock`, a promise kept for the cycle, reset by `executeCycle`, within `LEG_CHAIN_READ_TIMEOUT_MS`); the
  scan's step reads it before its reads and inside its 15 s.
- A read the node refuses at that block (pruned, unknown block): the existing "could not be read ... nothing changed" line.
  The latest block not readable: no cancel read at all this cycle (never at `latest` instead), one line, read next cycle.
- The fake chain models a cancel's block and a reorg (`executor-cycle.fixture.mjs` `cancelledAt`: the mapping at a block is
  true only from the cancel's block; `basket-leg-send.fixture.mjs` `cancelOnChain(world, row, { block })`, `dropCancel`). A
  cancel given no block counts as older than any block, so every existing test reads it as before.

`cancel-read-depth.test.mjs` (new, 11 tests; on 943e2bac with the two fixtures above, 9 fail, the CONTROL and the refused-read
test pass):

| Test | 943e2bac | this commit |
|---|---|---|
| a cancel in block 2,000, chain at 2,000, 2,059, 2,060 (Base) | **cancelled at 2,000** (read at latest) | active, active, **cancelled at 2,060**; reads at 1,940, 1,999, 2,000 |
| a cancel in block 2,000 that a reorg drops at 2,010, the node still saying "Order cancelled" (the Auditor's P2b) | **cancelled for good** | **never cancelled**, no alert, read at each refusal |
| CONTROL: a cancel 60 blocks deep at the first refusal | cancelled | cancelled |
| the node refuses the read at that block | unchanged, line | unchanged, line, moved next cycle |
| the latest block unreadable | (reads at latest) | no read, one line, moved next cycle |
| one getBlockNumber per cycle for 3 cancels, none with no "Order cancelled" | — | 1, 0 |
| the depth per chain (1, 8453, 42161, an unknown chain) | — | 12, 60, 480, 480 |

**CHANGED EXPECTATION** (capitals in the files): `cancel-respected.property.fixture.mjs` `compareRuns` takes off the
`getBlockNumber` that gives a path refusal's cancel read its block (right after a path canExecute, once a cycle), counted as
`cancelBlockReads`; `cancel-respected.differential.test.mjs`: the RPC calls in addition are `cancelReads + cancelBlockReads`.

Suite runs on this commit's tree (Node v22.23.5, in a `git archive` of the staged tree):
- run 1 (18:07, tree b41f5768, load 4.89): **3,725 tests, 3,721 pass, 2 fail, 2 skipped**.
  - `redact.test.mjs` source guard: `errorName(err)` written inside the new log line (the guard wants it read into a name
    first, as round 1's lines do). Fixed: `const kind = errorName(err)`.
  - Round 1's differential, seed 312 (`limit`, `after-lock`, RPC faults at 0.2): the fault draw hit the new block read, so
    head counted a read error main did not have. As for commit 2's marked read, the differential never faults a call only
    this tree makes: the block read right after a path canExecute joins `cancelledOrders` in that rule (still faulted in the
    property).
- An intermediate restage put the guard fix's inserted line in the wrong place (a `-N,0` hunk applied with
  `--unidiff-zero`; 39 failures in 7 files). It was replaced by staging the whole file, made from b41f5768's copy plus the
  fix, before any commit. The 7 affected files on tree d2c20c07: **85/85**.
- run 2 (18:16, tree d2c20c07, load 3.57): **3,725 tests, 3,723 pass, 0 fail, 2 skipped**, 359 s. Round 1's property, 340
  seeds: this tree overwritten 0, sends after a cancel 0, fills lost 4 (all held then restarted), main 70 / 87 / 6.

## R2 commit 4. S-4: backfill-execution.mjs conditions its order PATCH

The PATCH is `orders?id=eq.<id>&status=in.(active,executing)&select=id` with `Prefer: return=representation` (the statuses
computeOrderPatch moves from, the keeper's fill write's condition). Its answer is the rows changed. If none changed, the
status is read again and printed (`status kept: <status> (read again; ...)`) and nothing else is written to the row. If
the answer cannot be read, the status is read again and printed.

`backfill-chain-rpc.test.mjs`, 3 new cases:
- A cancel written between the read and the PATCH stays cancelled (943e2bac: active again).
- CONTROL, no write in between: patched (both trees).
- A row read already `cancelled`: nothing is written to it (943e2bac: its `dca_executed` advanced).

On 943e2bac, 2 of the 3 fail and the CONTROL passes.

**CHANGED BEHAVIOUR**: a row read already `cancelled`, `expired` or `failed` no longer gets its `dca_executed` or
`dca_last_exec` from the backfill (the PATCH carried no status for such a row, only those two fields). The specification's
condition is `status=in.(active,executing)`, and "when it changes no row ... writes nothing else to that row". The
execution row itself is still recorded (`order_executions`, written before the PATCH, unchanged).

**CHANGED EXPECTATION** (in capitals in the file): the RB test (§ 11's recovery steps, run as written) now expects that
path. Its PostgREST stub keeps the row's status and answers a conditioned PATCH as PostgREST does.

Note: checklist item 4's box was ticked with `sed -i` run from Bash, not with the Edit tool every other edit of this branch
used (one character, this file only).

Suite run on this commit's tree: run 1 (18:23, tree d8e0fb7a, Node v22.23.5, load 3.48): **3,728 tests, 3,726 pass, 0 fail,
2 skipped**, 381 s.

## R2 commit 5. The lows and runbook § 9

- **L-1** (`cancel-on-chain.test.mjs`): 4 tests added, none changed. The mapping answers `1n`, `"true"`, `"0x01"` or
  `0n` instead of a boolean: nothing changes, one "is not a yes or a no" line, no alert. They also pass on 943e2bac (its
  guard is there); what they add is that they kill the loosened guard (mutant C1m, commit 6).
- **L-2** (executor.js, the retry cap):
  - The status move comes first. The one-shot `failed-exec` alert is sent only when the row moved to the keeper's
    `failed`; it now says "flagged FAILED". The `FAILED — reason=` line is likewise written only then.
  - A row that kept another party's status, or a move the database refused, gets no alert. Instead it gets one line:
    `not moved to failed (reason=… cause=…, after N attempt(s)), no failed-exec alert -- the row keeps cancelled, a status
    another party wrote` (or `-- the move was refused (HTTP 500), the row is not flagged`).
  - `moveOrderStatus` also returns `now`, the status it found. This is an addition only: its requests, its condition and
    its lines are unchanged.
  - `failed-exec-after-move.test.mjs` (new, 4 tests). On 943e2bac, 3 fail: the alert went while the row was still
    `executing`; it went for a row someone else cancelled; it went for a refused move. The CONTROL (one alert when the move
    lands) passes.
- **L-3**: unchanged, as the specification says; it is listed under "Known" below.
- **L-4**: the four items are in "NOT verified" (evidence 7).
- **Runbook § 9** (EXECUTOR-OPERATIONS.md). The never-held-back list now says the cancel alert is kept on disk until
  Telegram takes it. Its row says:
  - the read is about two minutes deep (12 / 60 / 480 blocks), and a reorged cancel is never applied;
  - the pending file, and the 10-minute and 10-20-40-60 retries;
  - a machine never sends two alerts for one order;
  - a row someone else changed gets none;
  - 4 or more due at once are batched, 30 orders a message.

  "One alert per order, never held back", which A127 showed false under a Telegram fault, now reads "never held back by the
  cooldown, and never lost", followed by how.

**CHANGED EXPECTATIONS** (L-2; in capitals in each file):
- `execution-path-unchanged.test.mjs`, the handleExecutionFailure test (origin/main's function, byte for byte, but the
  named rewrites). It first undoes exactly L-2's four rewrites, each found once: the move before the alert plus `notMoved`;
  "flagged" → "flagging"; the move back after the alert; the fail's two lines back to one. Then it applies round 1's steps
  as before.
- `cancel-respected.property.fixture.mjs` `compareRuns`, round 1's differential:
  - Head's cap alert says "flagged FAILED" where main's says "flagging FAILED". This is taken off and counted
    (`failedExecWording`).
  - A fail whose move the database refused gets head's "not moved to failed" line where main wrote "FAILED —". Main also
    sent a failed-exec alert there, which head does not. Both are taken off and counted (`failsNotMoved`,
    `failedExecNotSent`).
  - `cancel-respected.differential.test.mjs` adds the control `failedExecWording > 0`.

Suite runs on this commit's tree:
- run 1 (18:31, tree b210baa2, load 4.71): **3,736 tests, 3,732 pass, 2 fail, 2 skipped**. The 2 failures are the 2
  expectations above, before they were changed:
  - round 1's differential, seed 7: "flagged" against "flagging";
  - `execution-path-unchanged`: handleExecutionFailure is not round 1's.

  Then, on the worktree: `execution-path-unchanged` **20/20**; round 1's differential **1/1**. Its 340 seeds:
  `failedExecWording` 25, `failsNotMoved` 0 (no seed's fault fell on a cap's move), identical otherwise.
- run 2 (18:40, tree 9a8a1fcb, load 2.77): **3,736 tests, 3,734 pass, 0 fail, 2 skipped**, 356 s.

## R2 commit 2b. S-2, corrected: the marked rows' lookup holds nothing

**Found by round 2's new property seeds** (commit 6's files, run on tree d83982ff = e29bcbf3 + those files, 18:46):
- Seeds 441-540: 0 violations.
- Seeds 341-440: 1 violation, `seed 394 ["leg","db-then-chain","gas-read",false]: a fill lost that main recorded`.

The differential was identical on both blocks. Seed 394 alone, on each tree (fills lost head / main):

| Tree | Head / main |
|---|---|
| 943e2bac | 0 / 0 |
| e1bb980b (commit 1) | 0 / 0 |
| 39641321 (commit 2) | **1** / 0 |
| e6e73599, 858c3921, e29bcbf3 | **1** / 0 |

**Root cause** (seed 394: DB faults at 0.05; the process dies once):
1. Commit 2 made the marked rows' read part of the boot reconcile's first read, so its failure counted as a failure of the
   executing rows' read.
2. The fault fell on it at the boot: `Boot reconcile: error -- the orders left executing stay held`. The basket's
   `inFlight` was unreadable (`BLOCKED in_flight_unreadable`).
3. So the leg was decided and sent one cycle later (00:01:00, not 00:00:00). Its fill's record write failed (the fault drawn
   for that request), and the fill was held for the next cycle.
4. That cycle now came after the process's death. On e1bb980b it came before it, at 00:01:00, and recorded the fill.

The loss itself is P-1's (a held fill lost to a restart). What commit 2 added was the delay that a failed read of rows the
keeper never holds put on everything else.

**Fix** (executor.js `runBootReconcile`): the marked rows have their own lookup, `scanState.bootMarked`, a second
`createBootReconcile` (boot-reconcile.js unchanged). Its read is made right after the executing rows' read has answered. A
failure of that read holds nothing:
- the executing rows' lookup is origin/main's again (its deps, its lines, its alert text), and it alone feeds `heldIds()`,
  the unlocks and the baskets' `inFlight`;
- the read is made again next cycle;
- after `RECONCILE_MAX_CYCLES` it is given up with the same `boot-reconcile-unresolved` alert, which names it.

The keeper stays in its active cadence until the lookup is done, as for the executing rows. Runbook § 9 "Boot" says so in
one sentence.

**CHANGED EXPECTATION** (in capitals in the file): `boot-reconcile-marked.test.mjs`, commit 2's "the read fails: the
executing rows stay held". It is now "the executing rows are not held by it (released in the boot's cycle, as on main), the
marked rows read again next cycle".

Added tests:
- the read fails at the boot and answers next cycle: the fill is still recorded once, the status kept (passes on e29bcbf3
  too: the old design recorded it a cycle later);
- seed 394 pinned: head loses no fill main records.

On e29bcbf3, 2 of the 16 tests in the file fail (the changed one and seed 394); here 16/16. On the worktree: runbook,
reconcile-cycle, main-copy and source-guard files 73/73.

Suite run on this commit's tree: run 1 (18:54, tree df5aaa37, Node v22.23.5, load 1.79): **3,738 tests, 3,736 pass, 0 fail,
2 skipped**, 365 s. Round 1's property, 340 seeds: this tree overwritten 0, sends after a cancel 0, fills lost 4 (all held
then restarted), main 70 / 87 / 6.

## Round 2 evidence (184b § 6)

Commits (all SSH-signed):

| Commit | What |
|---|---|
| merge `1f9f886f` | origin/main 91e9005b |
| R2-1 `e1bb980b` | S-1 / M-1 |
| R2-2 `39641321` | S-2 |
| R2-3 `e6e73599` | S-3 |
| R2-4 `858c3921` | S-4 |
| R2-5 `e29bcbf3` | the lows, runbook § 9 |
| R2-2b `df337e42` | S-2 corrected, found by the property below |
| R2-6 | the 200 new seeds and this section |

Round 1's head was 943e2bac.

1. **S-1** (`cancel-alert-durable.test.mjs`, 23 tests: on 943e2bac 21 fail, here 23/23).
   - The four faults at the first send (429, 502, network, hang), cycles 30 s and 11 min apart: delivered 0 → **1** each,
     and 1 after one more restart.
   - A127's shape, 38 cancels with Telegram taking 20 then answering 429 for an hour: 20 alerted, 18 lost → **38 alerted
     once, 0 lost, 0 twice** (2 messages).
   - Sample batch text: commit 1's section (the count, then one line per order: `<id> chain 8453 executor <address>`).
   - The two worst cycle times with 38 cancels, both under 30 s: Telegram hanging **10,000 ms** (943e2bac: 380,000), the
     `cancelledOrders` reads hanging **15,000 ms** (943e2bac: 190,000).
2. **S-2** (seeds 5278, 5310, 5437, 5473, 5545, S-2's shape forced; fills lost that main records): **1 each on 943e2bac
   → 0 each** on the final code (head / main lost: 0/0, 0/0, 1/1, 1/1, 1/1; the shared one is P-1's).
   - The bound: 48 hours, 100 rows, newest first. The seeds' marks are 3,640 s (DCA, limit) and 86,400 s (legs) old at
     the boot, one marked row each.
   - Round 2's property found commit 2 losing a fill main records (seed 394); df337e42 corrects it, and the seed is pinned.
   - P-1: not closed (its rows are `active`). Round 1's 340 seeds, fills lost held then restarted: head 5 (R2-1) → 4,
     main 6.
3. **S-3**: `CANCEL_READ_DEPTH_BLOCKS` = Ethereum 12, Base 60, Arbitrum One 480 blocks (testnets as their mainnets, an
   unknown chain 480): the specification's numbers, since the keeper had no confirmation depth to reuse. Tests:
   - a cancel newer than the depth: 943e2bac cancels at once; here it is cancelled 60 blocks deep;
   - a cancel a reorg drops (P2b): 943e2bac cancels for good; here never.
4. **S-4** and the lows, one line each:
   - S-4: the backfill PATCH carries `status=in.(active,executing)`; a cancel between the read and the PATCH stays
     cancelled (943e2bac: active again).
   - L-1: 4 tests on non-boolean answers kill C1m (6.).
   - L-2: the failed-exec alert comes after the move, only when the row moved (943e2bac fails 3 of 4).
   - L-3: Known, below.
   - L-4: NOT verified, below.
   - Runbook § 9: the cancel alert's depth, pending file, retries and batch; the boot's lookup of marked rows.
5. **Property and differential** (final code). Round 1's rules, unchanged.
   - Round 1's 340 seeds (tree df5aaa37). Head: overwritten 0, sends after a cancel 0 / 0 / 0, rows left executing 0,
     chain cancels left open 0, fills lost 4, all held then restarted and none that main records. Main: overwritten 70,
     sends after a cancel 87 / 0 / 2, open 38, fills lost 6.
   - The 200 new seeds, 341-540 (tree 194940b0). Head: overwritten 0, sends after 0 / 0 / 0, executing 0, open 0, fills
     lost 1, held then restarted, and main loses it too. Main: overwritten 43, sends after 64 / 0 / 2, open 22, fills lost 1.
   - Violations: **0** in 540 seeds.
   - Differential, no outside write, 340 + 200 seeds: identical to origin/main but the counted differences, which are:
     - 832 basket re-reads, 773 marked-row reads;
     - 18 cancel reads and 18 block reads;
     - 391 conditioned moves, 51 lock lines, 5 unlock-fail lines;
     - 36 failed-exec wordings, 0 refused cap moves.
6. **Mutants**, each in its own `git archive` copy of tree 194940b0 with one site changed and the named file run there.
   All are killed:

   | Mutant | Change | Killed by |
   |---|---|---|
   | M1 § 1 | `pendCancelAlert` does not write the pending file before the move | `cancel-alert-durable`: "the answer lost, then the process dies before any send: the next process reads the row and sends one" |
   | M2 § 2 | the marked read finds no row (`lost = []`) | `boot-reconcile-marked`: the 5 S-2 seeds, the 3 "recorded by the next process", "the read fails at the boot, answers next cycle", "a transaction that never landed" (10 of 16) |
   | M3 § 3 | `cancelledOrders` read with no `blockNumber` | `cancel-read-depth`: "a cancel newer than the depth", "a cancel a reorg drops", "the latest block cannot be read" (3 of 11) |
   | M4 § 4 | the backfill PATCH without its status condition | `backfill-chain-rpc`: "a cancel written between the read and the PATCH stays cancelled", "a row read already cancelled", the RB recovery test (3 of 47) |
   | C1m L-1 | `cancelled = Boolean(raw)` | `cancel-on-chain`: the 4 "not a boolean" tests (4 of 15) |
   | M5 L-2 | the alert whatever the move found | `failed-exec-after-move`: "another party cancels the row", "the database refuses the move" (2 of 4) |
7. **Verify**: section "Round 2 verify" below.

### Known (round 2)

- **L-3:** an answer to the conditioned move whose row count cannot be read leaves the row `executing` until the
  60-second stale unlock releases it (main unlocks at once). Unchanged, as the specification says.
- **Owner decision 4:** when the write that puts the receipt-unavailable mark on the row itself fails, AND the keeper
  restarts before its next cycle, nothing on the row identifies it, and the boot does not record its fill. This is P-1's
  family; it would need a new file or column, which this goal does not add.
- **P-1, P-2, P-3:** unchanged (round 1's "Known").

### Round 2 verify (evidence 7)

ONE `caffeinate -i scripts/agent-verify.sh --codeql --keeper`, on the last code commit **01888d3e** (base origin/main
91e9005b, fetched just before: it had not moved, so there was no merge).
- `node -v` **v22.23.5**, `/opt/homebrew/opt/node@22/bin` first on PATH.
- Started 19:03:38, when the load gate's second field was 3.31; ended 19:27:01, exit 0.
- The gate was `LC_ALL=C awk '$2+0 < 10'` on `sysctl -n vm.loadavg`. Its self-test: a first attempt put 15.66 and 9.5 in the
  third field (both said GO, because `{` is the first field). Redone with them in the second field: 15.66 → WAIT,
  9.5 → GO.
- Nothing else of mine ran beside it.

```
suite:       PASS 13814 tests passed, 0 failed, 659 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1382 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:3740-pass/0-fail/0-cancelled node22:3740-pass/0-fail/0-cancelled
RESULT: PASS
```

**Every run of round 2**, besides the verify (all on Node v22.23.5):
- Keeper suites, each in a `git archive` of the staged tree:
  - R2-1: runs A (does not count), B, C;
  - R2-2: runs 1, 2;
  - R2-3: runs 1, 2;
  - R2-4: run 1;
  - R2-5: runs 1, 2;
  - R2-2b: run 1.

  Each run's result is in its commit's section; the last run of each commit was green.
- The 200 new seeds: first on tree d83982ff (18:46, seed 394 found), then on the final tree 194940b0 (19:01, 0 violations).
- The mutants (19:01-19:02, 6 copies of 194940b0).
- The seed-394 probes on 8 trees (943e2bac, R2-1 to R2-5, d83982ff, then the fixed worktree).
- 943e2bac copies of the new test files, for the "fails on 943e2bac" counts.
- Single test files run in the worktree while writing. These are not evidence; each was followed by its commit's suite.

### NOT verified (round 2)

- **Telegram's real limits.** Its rate limits, how a group throttles a burst, and how a 30-line HTML message renders. Only
  the fake Telegram answered: 200, 429, 502, a network error or a hang, as each test chose.
- **A real reorg.** The fake chain's `dropCancel` drops a cancel's block; no real node's reorg was seen, nor a real node
  refusing a read at a block it pruned. The depths (12 / 60 / 480) come from the specification and
  `boot-reconcile.js`'s block times, not from measurements on the chains.
- **The production RLS policy against schema.sql.** Three requests are checked only against the fake database and
  schema.sql, which is not production:
  - the conditioned PATCH (`status=in.(active,executing)`, `return=representation`);
  - the boot's marked read (`last_infra_miss_reason` / `last_infra_miss_at` filters, `order`, `limit`);
  - the cancel settle read.

  Not checked: the service role's policy, those columns' presence in production, or the read's plan there.
- **PostgREST's real `Content-Range`.** The move's and the backfill's row counts are read from the fake database's header
  (`*/N`, `0-0/1`). A real PostgREST answer with `count=exact` was not seen.
- **Other runs.** Node 25 (the owner's) was not run. No production, Supabase, Telegram or RPC was called.
