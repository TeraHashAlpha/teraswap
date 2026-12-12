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

## Checklist
- [x] 1. Measure, change nothing: the double send as a failing test; the balance and allowance checks before a send and the
      race after them; every writer of `orders.status`.
- [x] 2. A: the contract's count is read before a leg's send (equal: send; higher: no send, missing fill recorded once through
      the reconcile path; lower or failed read: no send this cycle, nothing on the ladder).
- [ ] 3. **NOT BUILT, blocked by 164 rule 5 (no field fits; owner decision needed, see below).** B: 164's rule for the race (by selector, owner decision above): order stays active, not counted, chunk stays due,
      reason stored, one alert per basket.
- [x] 4. C: recording a fill never moves a row out of cancelled, expired or failed; the fill is still recorded.
- [x] 5. Docs: SPEC §4 and §6, the runbook's basket section (A and C; B not built), the ADR-028 note (in this file: the ADR is not in the repo).
- [x] Tests: A1-A5, the property run, B T1-T7, C1-C3, the differential for ordinary orders, the RPC budget, every mutant of the
      two details files, through the shipped keeper with timers faked. (A and C ones; B's T1-T7, 164 property and six mutants NOT built with B)
- [x] Keeper suite by hand; ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit; result here; push.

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
- **A.7 on an ordinary order: unchanged** (Do NOT). Main records the last fills of an ordinary DCA order the same way it loses
  them (evidence §1.3); the catch-up and the write order apply to legs only.
- **Requests per send:** a leg's send cycle 20 calls on main, 21 here (one `dcaExecutions`, just before `writeContract`); idle 3,
  unchanged; after a lost receipt, one more read in one cycle (and the reconcile's own). Ordinary orders: identical calls
  (differential, 320 orders).
- A read error at the gate counts in the scan's `read_errors` (as the scan's own failed reads do), not in `basket_read_errors`.

## Feedback — B NOT BUILT: 164-details rule 5 has no field to store the reason in (stop and report)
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
- B's docs (SPEC "unfunded", runbook `unfunded=`, `basket-leg-unfunded`) are not written: B is not built.

## Evidence (one screen; tables in `fix-split-dca-leg-send-safety.evidence.md`)
1. **Commit 1 (333e6d87), main measured:** the double send reproduces (A1: chain 2, database 1); a standing shortfall is never
   sent; only a shortfall between the send's own gas estimate and the block is mined and reverts; on a V3 leg the estimate's
   miss is counted 1 of 8 (selector, no text); 12 writers of `orders.status` (§1).
2. **Per commit:** A b85b6c75 (§2.1 file:line, §2.2: 9 tests pass here, all 9 fail on main); C 1042475c (§4.1: 10 tests pass
   here, all 10 fail on main; §4.2 the writers); docs b6bd79e3. B not built (§3, owner decision needed).
3. **A.3 log search:** from the last recorded fill (else creation) less 600 s to the latest block, ≤20 calls of 10 000 blocks a
   cycle, continued next cycle; found ≠ missing: nothing recorded, leg not sent, alert. **A.7 ordinary order:** main loses the
   fill (4 on chain, 3 in the database, `expired`), unchanged here. **Requests per leg send:** 20 on main, 21 here; idle 3 = 3.
4. **Property** 300 seeds: 0 violations here, 73 in 41 seeds on main. **Differential** 8 × 40 ordinary orders, 12 cycles,
   tables absent and present: identical to main's own modules (fill condition counted). **Mutants:** E1-E10 10/10, F1-F5 5/5.
5. **Verify** (one run): `scripts/agent-verify.sh --codeql --keeper` on b6bd79e3, base origin/main 8ebeac6e (fetched just
   before: unchanged), `node -v` v22.23.5, load `{ 1.53 1.82 1.89 }` (gate self-tested: 15.66 waits, 9.5 goes). RESULT: PASS:
   suite 13124/0 (628 files), lint-delta +0/+0, tsc 0, build ok, v1-css ok, v1v2-parity 126/0, rpc-budget 36/0, CodeQL
   security-extended new 0 (head 4, base 4; pack 2.5.0, CLI 2.27.5), keeper Node 20 3271/0 and Node 22 3271/0.
   Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/split-dca-leg-send-safety

**NOT verified:** a real PostgREST's answer to `PATCH ... &select=id` with `Prefer: return=representation` (the fake's only);
a real Base node and the V3 executor (the fork test needs `BASE_FORK_RPC_URL`, unset); `BASKET_DOUBLES_DSN` (unset);
Telegram; GitHub's own CodeQL; production. B entirely, and its report-only pace of the other legs. ADR-028's note is not in
the ADR (architect pack).
