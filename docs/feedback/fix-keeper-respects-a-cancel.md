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
- [ ] 3. A cancel made on the chain becomes a cancelled row
- [ ] 4. A pick is not sent when its basket was cancelled after the decision
- [ ] 5. Tests, the property and the differential
- [ ] Verify: `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on the last code commit (load gate first)
- [ ] Evidence 1-5 below, push, compare link, STOP (no PR action: the owner opens it as DRAFT, Auditor required)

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
