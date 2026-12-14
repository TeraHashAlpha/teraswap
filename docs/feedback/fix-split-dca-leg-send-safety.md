# Feedback: fix/split-dca-leg-send-safety (goal 167: a Split DCA leg's send path)

Branch cut from origin/main `8ebeac6e` (PR #771, `basket-scheduler.js` accepts a per-leg `stopped`: precondition held) in its own
worktree. Specification: the goal text, `goals/167-details.md` and `goals/164-details.md` (BINDING) of the architect pack, and
`audits/A121-pr771-round1-findings.md`. Tables are in `fix-split-dca-leg-send-safety.evidence.md` beside this file.
**Auditor required** (the keeper decides whether a transaction is sent and how a fill moves a row): open the PR as Draft.

## Owner decision (2026-12-12, asked once after commit 1's measurements; it supersedes the goal text where they differ)
Commit 1 found two premises false (evidence §1): (1) a shortfall CAN reach an on-chain revert, but only through the race
between the send's own gas estimate and the block; (2) on main a V3 leg's shortfall at the gas estimate is NOT "failed at
once". It is counted 1 of 8 on the ladder, because the executor's error carries only its selector and the permanent rule
reads text. Answer: **"A, C, B by selector"**. Build A and C as written. B applies to a leg's pre-send miss recognised by the
executor's two error selectors (`InsufficientBalance()` 0xf4d678b8, `InsufficientAllowance()` 0x13be252b) or by the text
rules. A mined revert stays on the 8-miss ladder as today (that is its bound). Ordinary orders are unchanged.

## Owner decision 2 (2026-12-12, asked after B stopped on 164 rule 5: no field fits; it supersedes rule 5's "stop and report")
Answer, verbatim: **"Infra-miss trail (Recommended)"**. The option as asked: "Keeper-only, no src/, no migration: write
last_infra_miss_reason = 'unfunded:balance' or 'unfunded:allowance' (with _at), as an ADR-026 miss. It is current while _at is
later than the leg's last fill, so no reset write is needed. The API cannot read it until a later goal adds it to the
allow-list." B is built that way (commit 5, 7bc1241c).

## Checklist
- [x] 1. Measure, change nothing: the double send as a failing test; the balance and allowance checks before a send and the
      race after them; every writer of `orders.status`.
- [x] 2. A: the contract's count is read before a leg's send (equal: send; higher: no send, missing fill recorded once through
      the reconcile path; lower or failed read: no send this cycle, nothing on the ladder).
- [x] 3. B: 164's rule for the race (by selector, owner decision 1): order stays active, not counted, chunk stays due,
      reason stored (owner decision 2: the infra-miss trail), one alert per basket. Built AFTER C and the docs (7bc1241c, then
      its SPEC text 4fd7b4f2): the order of commits differs from the goal's (new commits only, no rebase).
- [x] 4. C: recording a fill never moves a row out of cancelled, expired or failed; the fill is still recorded.
- [x] 5. Docs: SPEC §4 and §6, the runbook's basket section (A, C, and B's rows with its code), the ADR-028 note (in this file: the ADR is not in the repo).
- [x] Tests: A1-A5, the property run, B T1-T7, C1-C3, the differential for ordinary orders, the RPC budget, every mutant of the
      two details files, through the shipped keeper with timers faked. (B's: T1-T7, the 164 property, the differential with
      errors, G1-G9; built with B.)
- [x] Keeper suite by hand; ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit; result here; push.
      (Run 1 on b6bd79e3 before B; run 2 on 4fd7b4f2, after B: both listed below.)

## Further reads (beyond the goal's list)
`reconcile.js` (the reconcile list's own patch), `revert-decode.js` (which errors it decodes), `scan-housekeeping.js` (the scan
line), `basket-coordinator.js:655` (`executablePicks`), `basket-wiring.js:609` (a pick's `done`), `TeraSwapOrderExecutorV3.sol`
(:289-290, :387, :400-409, :482-515), `src/app/api/orders/[id]/route.ts:169-175` (the cancel), `backfill-execution.mjs:88`,
`src/app/api/orders/order-read-columns.ts` (what the API returns), viem's `writeContract` with a local account.

## Feedback — commit 1 (measure, change nothing)

### Edge case
- **The double send reproduces on main through the shipped keeper** (`basket-leg-chain-count.test.mjs` A1, committed as a
  `todo`: it fails on main with `2 !== 1`). The pick is sent at +100 s, the receipt read fails, the row is left `active`
  (ADR-026 infra miss), the process restarts. The hold for reconcile lived in memory, the boot reconcile reads only `executing`
  rows, and `legRefusal` (`basket-legs.js:145`) compares the pick with the DATABASE's count. Half a tick later the contract's
  interval has passed and the same pick is sent again: chain 2, database 1.
- **The same trigger on an ORDINARY DCA order (A.7, report only):** main sends the next chunk at the order's next interval, as
  the contract allows. Nothing is sent twice in one interval, but the database stays one fill behind the chain for the rest of
  the order (4 of 4 on the chain, `dca_executed` 3, status `expired` after expiry, never `executed`). The missing fill is never
  recorded (evidence §1.3).

### Concern
- **A shortfall can reach an on-chain revert, only through a race.** Before a send, balance and allowance are checked three
  times: the scan's `canExecute` multicall, the path's own `canExecute` (`executor.js:2818`), and the send's `eth_estimateGas`
  (viem's `writeContract` with a local account estimates before it signs; the contract reverts at `:511-515`). A wallet that
  stays short is never sent (measured: 0 transactions). A shortfall that appears between `:2818` and the estimate throws before
  any broadcast. Only one that appears between the estimate and the block (about one Base block, 2 s) is mined and reverts.
  Gas is spent once, the receipt carries no reason, and main counts it 1 of 8 on the ladder (bound: 8 per order). Evidence §1.1.
- **164's premise is false for a V3 leg.** The estimate's error carries only the executor's selector (viem: "reverted with the
  following signature: 0xf4d678b8"), no text. `classifyFailure` reads text (`retry-policy.js:584`), so main counts it
  `order:revert`, 1 of 8, and leaves the row active. Only a text naming the shortfall ("exceeds balance") marks the order
  failed at once, and the V3 executor never produces one. Evidence §1.1.
- `canExecute` checks `amountIn / dcaTotal` (`:400-409`); `executeOrder` checks the cumulative `executeAmount` (`:486-495`). The
  last chunk can be up to `dcaTotal - 1` wei larger than the check. Report only (the contract is out of scope).
- **Writers of `orders.status`** (evidence §1.4): six write by id alone, with no status condition. Of those, C changes the three
  that record a fill; the unlock and failure writes take a row the keeper itself locked (`executing`), and are reported only.

## Feedback — commit 2 (A: the executor's count before a leg's send)

### Edge case
- **The rule as written leaves a leg's LAST chunk unrecorded.** A pick sent, its receipt lost, a restart: rule A's read happens
  only before a send, and the contract refuses the last chunk's next send (`canExecute` false: the order is complete), so the
  gate never runs for it. The property run found it (P3). Added `catchUpLegFills` (`executor.js:1360`, called at `:2858`): a leg
  picked this cycle, not ready, `active`, whose `last_infra_miss_reason` is `receipt-unavailable` and later than its last fill,
  has its count read ONCE per miss and process; ahead, the missing fills are recorded as at the gate. The scan's lean records
  lack those columns, so it reads the basket step's own whole-row leg read (`legRowsNow`, `:466`). Test A6.
- **A leg's execution row that fails to write, then a restart, lost the row for good.** The order patch (count +1, `active`)
  came before the row; a restart then had nothing `executing` to reconcile. For a LEG only, the row is now written first and the
  patch only once it landed (`legRowFirst`, `:1421`, called at `:3510`; `:3539` takes its result): a failed write leaves the row
  `executing`, which the boot reconcile reads. Test A7. Ordinary orders write as before (differential).
- **`reconcile.js` numbered every fill with the chain's CURRENT count** (`:119-122`): two missing fills would both be numbered 2.
  A fill found by the log search carries its own number (`executionNumber`); a number above the chain's count waits. Mutant E6.
- The gate is two lines in the order loop (`execution-path-unchanged.test.mjs` lists them, CHANGED EXPECTATION).

### Concern
- **Log-search depth (A.3):** from the order's last recorded fill (`dca_last_exec`, else `created_at`) less 600 s, to the latest
  block; blocks estimated with `MIN_BLOCK_TIME_S` (Base 2 s), 10 000 blocks a call, at most 20 calls a cycle, continued next
  cycle (`leg-chain-count.js:73`). Bounded by the order's life (a leg lives at most (N+3)T + 1 h). A fill older than the last
  recorded one is not looked for (it is recorded). If the logs hold a different number than missing: nothing recorded, the leg
  not sent, alert `basket-leg-fill-unrecorded` once per order and process (operator: `list-missing-fills.mjs`).
- **CORRECTED in Round 2 (A122 S-2; the bullet above is kept as written, and its "from the order's last recorded fill" and
  "a fill older than the last recorded one is not looked for" are wrong):** the window starts at the TIME the order's last fill
  was RECORDED, less 600 s, not at that fill. `dca_last_exec` is the keeper's time for the fill's record: the loop's patch after
  the receipt, or, for a fill the reconcile records, the time stamped on its held entry, when the keeper held it after a lost
  receipt or when its search found it (`reconcile.js:138`, `executor.js:1202`, `:1519`); never the block's time, and it can be
  long after the fill was mined. And `recordChainAhead` records the fills it found one by one: when a write does not land it
  holds THAT fill for the reconcile and drops the others found with it (`executor.js:1533-1537`). The held fill is recorded the
  next cycle with the time of the search that found it as `dca_last_exec`; the next search starts there less 600 s, so a dropped
  fill mined more than 600 s before that search is not found: `incomplete`. (Wording corrected after a2973a6c, which said the
  held fill gets the next cycle's time.)
  Reachable only with the chain two or more fills ahead (fills made outside this keeper: the gate keeps it at most one ahead).
  **What the operator sees:** `... -- fill #N is not recorded yet (<outcome>): the order is held and the next cycle records it`,
  then `Reconciled order ...: the chain's fill #N is recorded`, then at the leg's next attempt `the chain's logs since its last
  recorded fill hold F fill(s), the database misses M -- nothing recorded` with the alert `basket-leg-fill-unrecorded` (once
  per order and process); the leg is not sent while so (`chain_ahead=1` each attempt). **What the operator does:**
  `list-missing-fills.mjs --from-ts <the order's created_at>` (never from its `dca_last_exec`: the keeper's own search started
  there), then `backfill-execution.mjs` with its output; the leg goes on by itself once the counts agree. The search's code is
  unchanged (a later goal: keep the found fills, or start at the last recorded fill's block). Runbook § 11 says the same.
- **A.7 on an ordinary order: unchanged** (Do NOT). Main records the last fills of an ordinary DCA order the same way it loses
  them (evidence §1.3); the catch-up and the write order apply to legs only.
- **Requests per send:** a leg's send cycle 20 calls on main, 21 here (one `dcaExecutions`, just before `writeContract`); idle 3,
  unchanged; after a lost receipt, one more read in one cycle (and the reconcile's own). Ordinary orders: identical calls
  (differential, 320 orders).
- A read error at the gate counts in the scan's `read_errors` (as the scan's own failed reads do), not in `basket_read_errors`.

## Feedback — B NOT BUILT: 164-details rule 5 has no field to store the reason in (stop and report)
**SUPERSEDED 2026-12-12 by owner decision 2 (above): B is built on the infra-miss trail, commit 5. Kept as written.**
164 rule 5: "the reason is stored where the API and the closing report can read it (the field an ADR-024 skipped cycle
already uses, if one fits; no migration; if nothing fits, stop and report)". Nothing fits (evidence §3):
- an ADR-024 skipped cycle stores nothing: it is counted in memory (`recordQuorumSkip`) and the row is left untouched;
- `orders.error`: the API returns it, but v1 and v2 show any non-null `error` in red as the order's failure, on every status
  (`src/ui/v2/orders/OrdersTab.tsx:159`, `src/components/OrderDashboard.tsx:401`, `LimitOrderPanel.tsx:1038`,
  `ConditionalOrderPanel.tsx:911`); `insufficient_balance` there reads "top up and create a new order to continue";
- `orders.last_infra_miss_reason` (ADR-026's standing, which rule 2 names): the API withholds it
  (`src/app/api/orders/order-read-columns.ts:12`, owner decision S-13) and the schema documents it as never reset
  (`schema.sql:89-92`), against "cleared by the leg's next fill";
- `basket_ticks.idle_reason`: a CHECK list without such a value (a migration), and rule 3 forbids writing the journal;
- `baskets`: no reason column. The closing report itself does not exist yet (SPEC §9; no basket API under `src/app/api`).
Each way out needs `src/` or a migration (both Do NOT). **Owner decision needed** (see the report). Until then a leg's race
behaves as on main: the selector miss counts 1 of 8 on the ladder, a text naming the shortfall fails the order at once.

## Feedback — commit 3 (C: a fill never moves a row out of cancelled, expired or failed)

### Edge case
- The three writers that record a fill now go through `patchFillRow` (`executor.js:1838`): the order loop's DCA patch
  (`:3539`, through `legRowFirst` for a leg), its Limit / Stop-Loss patch (`:3542`) and the reconcile's (`:1231`, which the
  boot reconcile also uses). One request as before when the row is `active` or `executing` (`&status=in.(active,executing)
  &select=id`, `:1826`); when it matched no row, a second request writes the same patch without `status` and `executed_at`
  on a row in any other status (`:1827`): the count, the transaction, the times, the retry reset.
- `patchOrderRow` gained two optional arguments (`:1753`), defaults = main's request; only `patchFillRow` passes them
  (`execution-path-unchanged.test.mjs` pins it, CHANGED EXPECTATION). Four differentials against main keepers take the fill
  condition off and count it (`fill-condition.fixture.mjs`, CHANGED EXPECTATION): every fill patch has it, nothing else differs.
- An `executed` row that receives a later fill (not possible by the contract) keeps `executed` too (it is not active).

### Concern
- **Round 2 (A122 S-3):** the list below had 12 writers; B (commit 5) added a 13th, `legUnfundedMiss` (`executor.js:1451`, id
  only, `active` with the `unfunded:*` trail), after it was written: evidence §4.2 row 13.
- Writers of `orders.status`, what each does now (evidence §4.2). Only the three fill writers changed. `updateOrderStatus` and
  `handleExecutionFailure`'s patch still write by id alone; they run only on a row this keeper locked, and the cancel takes only
  `active` rows. A row the stale unlock returned to `active` and the user then cancelled could still be moved by them if its
  path were still running: reported, not changed (Do NOT: any other failure cause).

## Feedback — commit 4 (docs)

### Edge case
- **ADR-028 is not in this repo** (`docs/ADR` ends at ADR-027; the file is `adr/ADR-028-keeper-order-scan.md` of the architect
  pack, which the Code Agent does not edit). Its request numbers change, so the dated note is here for the Architect to add:
  > **2026-12-12 (goal 167 A, C).** "The execution path" in the RPC bound grows by one read per Split DCA leg send
  > (`dcaExecutions`, just before the transaction): a leg's send cycle is 21 calls where it was 20; ordinary orders and the idle
  > cycle are unchanged. Counted apart, like the reconcile reads: for a leg whose executor counts more fills than the database,
  > one `getBlockNumber` and at most 20 `getLogs` of 10 000 blocks per cycle until its missing fills are found; after a lost
  > receipt on a leg's last chunk, one count read per lost receipt and process. A fill's order patch carries a status condition
  > and, only when the order left `active` / `executing`, a second request (goal 167 C).
- `contracts/order-engine/CLAUDE.md` said the loop differs from main "for 7 added lines"; it was already 9 before this branch
  and is 10 now. The sentence now points at the test's list instead of a count.
- B's docs (SPEC "unfunded", runbook `unfunded=`, `basket-leg-unfunded`) are not written: B is not built. **SUPERSEDED: written
  with B (runbook rows in 7bc1241c, SPEC in 4fd7b4f2).**

## Feedback — commit 5 (B, 7bc1241c: a leg short of balance or allowance at its send)

### Edge case
- **Where the miss is found (164 rule 4, measured):** before any transaction. A wallet short when the keeper looks fails the
  scan's and the path's `canExecute`: nothing is attempted (main and here alike). One that turns short after the path's check
  is found at the send's own gas estimate (viem's `writeContract` with a local account estimates before signing): the
  executor's `InsufficientBalance()` / `InsufficientAllowance()`, selector only, no broadcast (`simulationRevert` asserts it;
  T1-T4 send 0 transactions while short). Only the estimate-to-block window (about one Base block) can mine a revert, and
  that stays on the ladder (owner decision 1; T6's router revert, the unit test's `txSent`).
- **One loop line** (`executor.js:3718`, in the catch, before `handleExecutionFailure`): `legUnfundedMiss` (`:1445`) returns
  null for a row that is not a leg and for any other miss, so everything else reaches the handler exactly as before
  (differential with errors, G1/G1b). It decides through `leg-unfunded.js:40`: a sent transaction, an expired order (expiry
  first, as the handler) and a miss already ours (ADR-026 `infra`) are left alone; then the executor's two selectors
  (computed from their signatures), then the ladder's own text rules for the two causes.
- **Not counted, how (164 rule 2):** it IS an ADR-026 infrastructure miss: `buildInfraMissPatch` (status `active`, the trail)
  and `recordInfraMiss` (the in-memory streak that spaces the next attempt, 30 s doubling to 30 min); `consecutive_failures`
  is never written. What else shares that path, and the two places that now read an unfunded leg as ours: evidence §5.7.
- **The stored reason (rule 5, owner decision 2):** `last_infra_miss_reason` = `unfunded:balance` / `unfunded:allowance`;
  `unfundedReasonOf` (`leg-unfunded.js:68`) reads it as current while `last_infra_miss_at` is later than `dca_last_exec`, so
  the next fill ends it with no write (T7, after a restart too). The trail itself is never reset (ADR-026).
- **One alert per basket and process** (`basket-leg-unfunded`, `:1460`): `Split DCA basket <id>: leg <i> short of <cause>`,
  nothing else (T4 checks no order id and no wallet); never held back by the ops cooldown (`alert.js:394`), like the other
  once-per-process basket alerts. A restart says it once more.
- T5 first expected `consecutive_failures` 0 on an ordinary order's text failure; main writes 1 with the failure. The value
  is main's, measured on the scratch main tree (the test is new: nothing loosened).

### Concern
- **The daily keeper report now counts an unfunded leg as an order held up by our infrastructure**
  (`src/lib/keeper-health-monitor.ts:249`, live orders with `last_infra_miss_at` in 24 h). `src/` is Do NOT: report only.
- The column comment and the migration header list the trail's labels (`20261104120000_orders_infra_miss.sql:17-20`, `:58-59`);
  `unfunded:*` is not there (a migration: Do NOT). The API does not return the trail yet (owner decision 2 says so).
- `catchUpLegFills` reads the label `receipt-unavailable`; an unfunded miss overwrites it. By A's rule an unfunded miss can
  only follow an "equal" count read, so nothing is lost; no property run draws both faults at once (NOT tested together).
- **Mutant table correction:** commit 2's E1-E10 table ran on the tree before the gate moved into `legSendRefusal` /
  `legRowFirst`; at b85b6c75 E1, E8 and E10 no longer matched. Retargeted (21c21973), with B19 (goal 158's text, stale since
  A's alert kinds), and rerun: 25/25 of goal 167 killed, B19 killed (evidence §2.4 correction, §5.6).

## Evidence (one screen; tables in `fix-split-dca-leg-send-safety.evidence.md`)
1. **Commit 1 (333e6d87), main measured:** the double send reproduces (A1: chain 2, database 1); a standing shortfall is never
   sent; only a shortfall between the send's own gas estimate and the block is mined and reverts; on a V3 leg the estimate's
   miss is counted 1 of 8 (selector, no text); 12 writers of `orders.status` (§1).
2. **Per commit:** A b85b6c75 (§2.1, §2.2: 9 tests pass here, all 9 fail on main); C 1042475c (§4.1: 10 pass here, all 10 fail
   on main; §4.2 the writers); docs b6bd79e3; **B 7bc1241c** (§5.1 file:line; §5.2: 13 tests, the 8 of B pass here and fail
   on main, the 5 "as before" pass on both); mutant harness 21c21973; B's SPEC 4fd7b4f2.
3. **A.3 log search:** from the last recorded fill (else creation) less 600 s to the latest block, ≤20 calls of 10 000 blocks a
   cycle, continued next cycle; found ≠ missing: nothing recorded, leg not sent, alert. (**Round 2, A122 S-2:** from the TIME
   the last fill was recorded, not the fill; a held write drops the other fills found with it: commit 2's corrected concern.) **A.7 ordinary order:** main loses the
   fill (4 on chain, 3 in the database, `expired`), unchanged here. **Requests per leg send:** 20 on main, 21 here; idle 3 = 3.
   **B, never funded (T3):** 7 then 2 send attempts an hour; 550 / 499 RPC requests an hour, 134 / 124 naming a leg, 120 of
   those the scan's multicall (§5.3). The miss is found by the send's gas estimate, before any transaction (Feedback commit 5).
4. **Properties:** A 300 seeds, 0 violations here, 73 in 41 seeds on main; B 300 seeds (21 600 cycles, 18 320 short
   leg-cycles), 0 here, 20 099 in 213 seeds on main (all Q4: failed or counted). **Differentials:** 8 × 40 ordinary orders
   without faults, and 12 × 40 with errors at the send (tables absent / present: 435 / 427 errors, 145 / 149 failed, 165 / 161 counted): identical to
   main's own modules. **Mutants:** goal 167's 25 (E1-E10, F1-F5, G1-G9, G1b) killed on 7bc1241c, each by named tests (§5.6);
   E1, E8, E10 and B19 retargeted (their old text was stale, §2.4 correction). Pace of the other legs (report only): §5.4.
5. **Verify**, two runs, `scripts/agent-verify.sh --codeql --keeper`, base origin/main 8ebeac6e (fetched before each: unchanged),
   gate self-tested before each (15.66 waits, 9.5 goes), `node -v` v22.23.5:
   - run 1 on b6bd79e3 (before B), load `{ 1.53 1.82 1.89 }`: PASS: suite 13124/0 (628 files), lint-delta +0/+0, tsc 0,
     build ok, v1-css ok, v1v2-parity 126/0, rpc-budget 36/0, CodeQL new 0 (head 4, base 4; pack 2.5.0, CLI 2.27.5), keeper
     Node 20 3271/0 and Node 22 3271/0.
   - run 2 on 4fd7b4f2 (last code commit 21c21973, then B's SPEC), load `{ 1.10 1.78 1.89 }`: PASS: suite 13124/0 (628 files),
     lint-delta +0/+0 (head 0/87, base 0/87), tsc 0, build ok, v1-css ok, v1v2-parity 126/0, rpc-budget 36/0, CodeQL new 0
     (head 4, base 4; pack 2.5.0, CLI 2.27.5), keeper Node 20 3287/0 and Node 22 3287/0.
   Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/split-dca-leg-send-safety

**NOT verified:** a real PostgREST's answer to `PATCH ... &select=id` with `Prefer: return=representation` (the fake's only);
a real Base node and the V3 executor, so viem's error for `InsufficientBalance()` comes from a modelled node, not a fork (the
fork test needs `BASE_FORK_RPC_URL`, unset); `BASKET_DOUBLES_DSN` (unset); Telegram; GitHub's own CodeQL; production. Lost
receipts and shortfalls in one property run. The mutants of other goals (only their texts were checked, and B19 run). ADR-028's
and ADR-026's notes are not in the ADRs (ADR-028 is in the architect pack; ADR-026 is the Architect's: its label list now has
`unfunded:balance` / `unfunded:allowance`, see the concerns of commit 5).

## Round 2 (audit A122, blocked 0C/1H): S-1 fixed, S-6 pinned, S-2 and S-3 documented

`audits/A122-leg-send-safety-round1-findings.md` S-1 to S-7 read. `git pull --ff-only` first: up to date at d9650bb5; no other
session in this worktree; origin/main 8ebeac6e (fetched, unchanged, NOT merged). Node 22 first on PATH, `npm ci` at the root and
in the executor (exit 0 both). Commits: S-1 **9c8e9c24**; S-6 **13d8b12a** (tests only: the LAST CODE COMMIT); S-2/S-3 a2973a6c
(docs); its S-2 wording corrected in f16a12f8 (docs: a2973a6c's message and text said a held fill gets the next cycle's time; it
gets the time of the search that found it); this section (docs). S-4, S-5, S-7, the count read, part C, the coordinator, the
selection module and the capability rules are untouched.

### Checklist
- [x] 1. S-1: the shortfall rule reads the executor's own error only (its two selectors, the text rules on the outer error),
      never `swapReason`; tests through the shipped keeper with viem's own errors, failing on d9650bb5 first; mutant H1.
- [x] 2. S-6: one test per surviving mutant with a realistic input (MA1, MA5, MC2); MA2, MA3, MB3 have none (evidence 2).
- [x] 3. S-2, S-3: the feedback's and runbook § 11's sentences on where the log search starts and what a held fill drops (what
      the operator sees and does); the 13th status writer in evidence §4.2. The search's code is unchanged.
- [x] Targeted tests, then ONE `scripts/agent-verify.sh --codeql --keeper`; this section; push.

### Further reads (beyond the goal's list)
The Auditor's own mutant script (`a122-mutants.mjs`, left in the A122 session's scratchpad: the exact texts of MA1 to MC3, used
for H2 to H4); `executor-cycle.fixture.mjs`, `basket-cycle.fixture.mjs`, `basket.fixture.mjs:164` (a leg is signed with
`dcaInterval` = cadence / 2), `main-copy.fixture.mjs`; `revert-decode.js` (`decodeSwapFailed`); `boot-reconcile.js:29-35` (the
600 s margin, block times); `reconcile.js:128-142` and `executor.js:1202`, `:1519` (the time a held fill is recorded with);
`list-missing-fills.mjs` (its `--from-ts`); `executor.js` beyond the call (`legChainGate`, `catchUpLegFills`, `recordChainAhead`,
`legChainAlert`, `patchFillRow`); `fill-keeps-closed-status.test.mjs`; the evidence file; a grep of `supabase/` and `src/` for
`dca_executed` / `dcaInterval` (nothing concluded from it).

## Feedback — Round 2, S-1 (9c8e9c24)

### Edge case
- `classifyMissCause` still receives `swapReason` (`leg-unfunded.js:44`, unchanged): it decides "ours or the order's" as the
  failure handler does on main, so a SwapFailed miss stays the order's, reaches the text rules, and they now skip the router text.
- The differential with main leaves out two stamps no keeper writes: a journal row's `created_at` (the fake database's default,
  the real wall clock, `executor-cycle.fixture.mjs:449`) and alert.js's `Time:` line (as `leg-send-ordinary-differential` does).

### Concern
- On a V3 leg a text rule on the outer error matches only an executor revert that carries `Error(string)` outside SwapFailed
  (e.g. a token's own text); the contract checks the owner with its custom errors first (`:511-515`), so in practice the selectors
  decide. Kept, as the goal says ("a text rule on the outer error still recognised").

## Evidence, Round 2
1. **S-1:** `leg-unfunded.js:61` `classifyFailure({ err, swapReason: null })` (why: `:58-60`, header `:10-11`). Tests
   `basket-leg-unfunded.test.mjs:288-374`, viem's own errors from a node's code-3 answer (`nodeRevert` in the fixture). On
   d9650bb5's `leg-unfunded.js` 4 of 22 fail: `S1 router-exceeds-balance`, `S1 router-exceeds-allowance`,
   `S1 router-insufficient-allowance` (there `active` + `unfunded:*`, expected `failed` + `insufficient_balance` /
   `insufficient_allowance`) and the pure `unfundedCauseOf with what the order loop passes`. Fixed: 22/22. Each S1 router test
   runs this tree and origin/main's own keeper (8ebeac6e) on one basket: order rows, basket, journal, execution rows, every
   database write, every alert and the transactions equal. Still a shortfall: both selectors, `Error(string)` on the outer error
   (4 tests). **Mutant H1** (`swapReason` passed to the rule again): KILLED by those 4.
2. **S-6** (`adr028-mutants.mjs` H2-H4 = the Auditor's texts; H1-H4 run at 13d8b12a: 4/4 killed, control 44 pass; all 136 mutant
   texts found once each): MA1 → H2 KILLED by `A3c` (`basket-leg-chain-count.test.mjs:95`, logs answered newest first); MA5 → H3
   KILLED by `A5b` (`:196`, one leg: fill-unrecorded, then chain-behind); MC2 → H4 KILLED by `C1b`
   (`fill-keeps-closed-status.test.mjs:98`, the first PATCH answered 200, body cut short). **No realistic input:**
   - MA2, the 600 s margin (`leg-chain-count.js:101`): it adds only fills mined in the 600 s before the window's start. Alone,
     this keeper sends a leg's next fill only after its last one is recorded, so a missing fill is mined after that start. Two
     missing at once (S-2's path) needs fills made elsewhere, and their search runs only once `canExecute` passes, a leg's
     interval (cadence / 2) after the chain's last fill: the held fill's time is that far after the dropped one. Not under 600 s.
   - MA3, `Number()` of any count answer (`leg-chain-count.js:35`): the executor passes a safe integer or null (`executor.js:1327`,
     `:1383`). viem decodes the uint256 as a bigint; an answer that is not one throws first (`unread`); null comes only from a
     bigint above 2^53, which a count bounded by `dcaTotal` never is. `pickCount` is a pick's count or the row's integer column.
   - MB3, `>=` to `>` (`leg-unfunded.js:81`): a fill's time equal to the unfunded miss's to the millisecond. The miss is stamped
     when a send was refused (nothing sent); a fill's time comes from a later send, hold or search, in another cycle (the back-off
     spaces attempts at least 30 s). Equal only on a frozen test clock.
3. **`git diff --stat d9650bb5 HEAD -- contracts/order-engine/executor`**: 6 files, 262 insertions, 6 deletions. Product:
   `leg-unfunded.js` +6 −1. Tests: `basket-leg-unfunded.test.mjs` +122 −1, `basket-leg-chain-count.test.mjs` +51,
   `fill-keeps-closed-status.test.mjs` +24, fixture `basket-leg-send.fixture.mjs` +41 −4, mutation tool `adr028-mutants.mjs` +18.
4. **Verify**, one run, `scripts/agent-verify.sh --codeql --keeper` on a2973a6c (last code commit 13d8b12a; a2973a6c is docs),
   `node -v` v22.23.5, base origin/main 8ebeac6e (fetched before: unchanged), gate self-tested (15.66 waits, 9.5 goes), load
   `{ 1.52 5.36 5.16 }`, 17:06-17:22Z: **PASS**: suite 13124/0 (628 files), lint-delta +0/+0 (head 0/87, base 0/87), tsc 0, build
   ok, v1-css ok, v1v2-parity 126/0, rpc-budget 36/0, CodeQL new 0 (head 4, base 4; pack 2.5.0, CLI 2.27.5), keeper Node 20 3299/0
   and Node 22 3299/0 (round 1: 3287; +12 = the new tests). f16a12f8 then changed only the runbook and this file: the three
   runbook tests rerun on it, 21/0, 6/0, 3/0 (no test reads this file).
   Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/split-dca-leg-send-safety

**NOT verified (Round 2):** a real node's answer for SwapFailed and Error(string) (`nodeRevert` models code 3 with the data);
a real PostgREST answer cut mid-body; a provider answering eth_getLogs out of order; the real `dcaInterval` the API signs a leg
with (the fixture's cadence / 2 is assumed in MA2's reason); GitHub's own CodeQL; production.
