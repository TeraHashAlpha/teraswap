# Feedback: fix/split-dca-leg-followups (goal 168: follow-ups of A122 and A122b on a Split DCA leg's send path)

Branch cut from origin/main `08c697db` (the merge of PR #773: `leg-chain-count.js` exists, precondition held) in its own
worktree `~/ts-worktrees/split-dca-leg-followups`. Specification: the goal text and `goals/168-details.md` (BINDING) of the
architect pack, with `audits/A122-leg-send-safety-round1-findings.md` and `audits/A122b-pr773-round2-summary.md`. Tables are
in `fix-split-dca-leg-followups.evidence.md` beside this file.
**Auditor required** (the keeper decides whether a leg is sent and how its fills are recorded): open the PR as Draft.

## Checklist
- [x] 1. Measure, change nothing: what public Base nodes print for a SwapFailed revert that wraps the router's text.
- [x] 2. R2-1: the shortfall rule answers null whenever the revert data's selector is SwapFailed.
- [x] 3. S-2: the search for a leg's missing fills ends with the database equal to the chain (window start; fills after a held one).
- [x] 4. A leg whose remainder was filled elsewhere is reconciled: the count is read for a picked leg even when canExecute says no.
- [x] 5. S-5: one alert per basket or order across a restart loop, only if a cooldown that survives a restart exists.
- [x] 6. R2-2 and docs (runbook § 11, SPEC-BASKET-DCA §4).
- [x] Tests failing on origin/main first, one mutant per change killed by a named test, the property (300+ seeds) and the
      differentials (300+ each, ordinary orders and baskets with no fault).
- [x] ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit (Node 22 first on PATH, load gate); result here; push.

## Further reads (beyond the goal's list)
- `contracts/order-engine/TeraSwapOrderExecutorV3.sol:505-575`: re-checked that the owner's balance (:513) and allowance (:515)
  are checked with the executor's own errors BEFORE `safeTransferFrom` and the router call (:570), and that SwapFailed wraps only
  the router call's failure (:571). R2-1's premise holds.
- `contracts/order-engine/executor/boot-reconcile.js:29-35` (the search's constants), `executor-cycle.fixture.mjs` (the fake
  chain's getLogs, receipts and blocks), `basket.fixture.mjs` `makeBasket` (a leg's interval and created_at).

## Commit 1: measurement (evidence §1)
Four public Base endpoints, two runs. For SwapFailed around `Error("ERC20: transfer amount exceeds balance")` and around the raw
UTF-8 bytes of that text, every node answered code 3, message `"execution reverted"`, data equal to the planted payload (computed),
to eth_call and to eth_estimateGas. **No node printed the router's words in its message** (16 of 16 answers in run 2). The positive
control (`Error(string)` alone) printed the text on all four (8 of 8); the negative control (`InsufficientBalance()`) printed none.
viem's own error from each node through origin/main's `unfundedCauseOf`: SwapFailed shapes `null`, `Error(string)` `"balance"`,
`InsufficientBalance()` `"balance"`. So R2-1 is not triggered on these nodes; anvil 1.5.1 (A122b) remains the only client known
to print the text, for the raw-UTF-8 shape. Commit 2 closes it whatever the node prints.

## Commit 2: R2-1 (f2937b9e)
- `leg-unfunded.js:37` `SWAP_FAILED = selectorOf("SwapFailed(bytes)")` (computed, length 10 checked in a test);
  `:62` revert data whose selector is SwapFailed answers null before the two selectors and before the text rule (`:67`).
- Tests (`basket-leg-unfunded.test.mjs`, describe `[168 R2-1]`): viem's own `ContractFunctionExecutionError` (fixture
  `NODE_ROUTER_TEXTS`: the three texts x Error(string) and raw UTF-8 inside SwapFailed, the node's message naming the text);
  the pure rule null with and without `swapReason`; six runs through the shipped keeper, each decided as on 8ebeac6e (failed
  at once, `insufficient_*`, no unfunded trail, no alert, every row equal). Positive controls in the same test: both
  selectors, the outer `Error(string)` text, and a bare message with no data still give the cause.
- Failing first (scratch tree of 08c697db with only the test and fixture files copied, `failfirst.sh`): 8 of 9 fail
  (the selector export, the pure rule `'balance' !== null`, the six keeper runs `'active' !== 'failed'`); the control passes.
- Mutants: I1 (the check removed) KILLED by `basket-leg-unfunded.test.mjs` (7 failing). H1 RETARGETED: with the guard first,
  S-1's fault (swapReason fed to the text rule) can only show with the guard removed too, so H1 now removes both: KILLED (11).
- Edge case: the loop's `swapReason` for a raw-UTF-8 inner revert is `raw bytes: 0x…`, not the text (revert-decode.js); the
  router's words reach the rule only through the node's message, which is exactly R2-1's path.
- Differential base: `fixtures/main-08c697db/` (08c697db's text of the four modules goal 168 changes, byte-equal, checked by
  `main-copy.test.mjs` `[168]`), `leg-followups-differential.test.mjs` (§3 of the evidence file).

## Commit 3: S-2, the search ends with the database equal to the chain
- Window: `leg-chain-count.js:104-123` (search start): the range starts at the block of the row's `tx_hash` (one receipt read
  per search start, `blockOf`, `executor.js:1508`), not at `dca_last_exec` (the time it was RECORDED: for a fill recorded from
  the chain, the time of the search that found it). No receipt: from before `created_at` (wider). No `tx_hash` with fills
  recorded: `dca_last_exec`, as before. Bounds kept: 10 000 blocks a call, 20 getLogs a cycle (asserted).
- Kept fills: `executor.js:1540` `recordFoundFills`: a held fill carries the fills found after it (`rest`); `reconcilePending`
  (`:1261`) records them, in order, right after it lands.
- Found by the property (seed 171), fixed in the same commit: `executor.js:2297-2328` `legBootFill`. A leg left `executing`
  at a restart, more than one fill behind: the boot reconcile records the LATEST fill it finds since the lock as the executor's
  count, so the fills between were never recorded (the row then equals the chain). Such a leg now goes through the same search
  (from its last recorded fill's block). One fill behind, or the count unread: the plain boot reconcile, as before.
- Tests: `basket-leg-fill-search.test.mjs` (W, R, R2, B, bounds, no receipt; blocks follow the clock,
  `basket-leg-search.fixture.mjs`) and `basket-leg-fill-search.property.test.mjs` (300 seeds). All fail on 08c697db (evidence §2).
- Mutants I2-I6 KILLED (evidence §2).
- Bound stated: the database equals the chain within 20 cycles of the last fault (4 cycles a tick: the leg's next pick that the
  contract allows, up to 3 ticks away, plus the failed write's cycles); measured max 19.
- Edge case: the fake chain counted blocks one per transaction from 1000, so no existing test could see a range's start; the
  new fixture makes blocks follow the clock (2 s, Base).
- Concern (pre-existing, not changed): an ORDINARY DCA order left `executing` at a restart with more than one fill unrecorded
  would get the same gap from the boot reconcile; an ordinary order has one keeper and one transaction in flight, so it needs a
  second sender. Out of this goal's scope (ordinary orders unchanged).
- Process slip: one fixture edit (adding the property's `onCycle` hook) was made with a Bash `perl -pi` instead of Edit; its
  result was checked by grep and is part of this commit.

## Commit 4: a leg whose remainder was filled elsewhere is reconciled
- `executor.js:1375` `catchUpLegFills`: every leg picked this cycle that the scan did not find ready (and is active, not
  held, with no lost receipt to catch up) goes to `legPickCount` (`:1407-1445`): the executor's count is read once per pick
  (`basketId:tick:slot`) and row count, in each process; ahead, `recordChainAhead` (the same search as at the gate); equal or
  behind, nothing (the gate reads again before any send); a failed read is a read error, asked again next cycle, never on the
  ladder. The count-before-send rule (`legChainGate`) is untouched.
- Tests: `basket-leg-pick-count.test.mjs`: the whole remainder filled elsewhere is recorded at the leg's next pick, the leg
  `executed`; an unfunded leg picked for a whole tick costs ONE read (per pick and process); a failed read retried; the send
  and idle cycles of a funded leg unchanged. 3 of 4 fail on 08c697db (the fourth is the unchanged-cycle control).
- Property widened to 1 to n fills made elsewhere (the whole remainder included: 110 of 300 seeds): passes; fails on
  commit 3's tree (330 violations) and on 08c697db (442). Lag bound 20 kept, measured max 20.
- Mutants I7 (never read), I8 (read every cycle), I9 (read, not recorded) KILLED by `basket-leg-pick-count.test.mjs`.
- Requests before and after (evidence §3): no fault, 300 baskets: 27 440 RPC calls on each side, 1 325 dcaExecutions reads on
  each side (the gate's, one per send): the new read is asked by neither (a pick is sent the first time it is examined).
  An unfunded picked leg: 0 reads before, 1 per pick and process after (8 cycles of a tick: `[1,0,0,0,0,0,0,0]`).
  The whole remainder recorded: one cycle of 21 calls, of which 1 count read, 1 block number, 1 receipt and 1 range for the
  search, and a receipt, a one-block range and a count read per fill recorded.
- Edge case: a leg the chain counts BEHIND the database while not ready is not alerted here (the gate alerts it before any
  send); the read is silent when the counts agree.

## Commit 5: S-5, the leg alerts across a restart loop
- What exists: a cooldown that survives a restart, `rpc-auth.js:412-447` `createBootAlertGate` (the boot auth alert's: an
  owned state file under `~/.teraswap-keeper`, 0700 / 0600, never via a link; missing, corrupt or future means "send").
  Used as is: `executor.js:1493` `legAlertSentBefore(kind, id)`, one file per chain, kind and basket or order
  (`leg-alert-<chain>-<sha256 of chain:kind:id, 32 hex>.json`), asked once per alert and process, right after the
  in-process set says "first". Call sites: `basket-leg-unfunded` `:1529`, `basket-leg-chain-behind` and
  `basket-leg-fill-unrecorded` (the chain-ahead alert: no separate kind exists) `:1549`, `basket-leg-stopped` `:2286`.
- Decision: no expiry (`cooldownMs: Infinity`), not the boot alert's hour: the goal says one per basket or order across a
  restart loop, and the in-process sets are already once per process for the keeper's whole life (weeks). With an hour, a
  loop longer than an hour says it once an hour (mutant I11). The gate takes the keeper's own clock (`now: () => Date.now()`
  in executor.js), so a test's clock is the one it reads.
- Tests: `basket-leg-alert-restart.test.mjs`, 5 tests: a restart loop of 20 for each kind (one alert; 42, 21, 21, 21 on
  08c697db), and a mark that cannot be read means "send". All 5 fail on 08c697db.
- CHANGED EXPECTATION: `basket-stopped-leg.test.mjs:118-151`, A NEW PROCESS ON THE SAME MACHINE NO LONGER SAYS IT ONCE MORE
  (WAS 2 ALERTS AFTER THE RESTART, NOW 1); a positive control added (the mark removed: said again, with the legs it sees now).
  It fails on 08c697db.
- Mutants I10 (mark never consulted), I11 (an hour's expiry), I12 (one mark per kind, not per id), I13 (stopped left out)
  KILLED.
- Fixture: each test world has its own `$HOME` (`executor-cycle.fixture.mjs:788`, made at its first cycle, kept by a
  restart, removed at exit); the real `~/.teraswap-keeper` was checked absent after the whole keeper suite ran.
- Edge case: commit 5 changes `alert.js` (its comment on these four kinds only), so `fixtures/main-08c697db/alert.js.txt`
  holds 08c697db's text (`git show`, sha256 equal: `4cc74d59…de1de3`, 21 081 bytes); `main-copy.test.mjs` `[168]` caught it.
- Concern: the mark is written when the gate is asked, before the send (the boot gate's own order). A Telegram send that
  fails is lost on this machine for good, where before a restart would say it again. The send is best-effort in both
  versions.
- Concern: one small file per kind and basket or order, never pruned. To hear an alert again, the operator removes the
  `leg-alert-*` files (the name is a hash, so all of them). Two keepers of one chain on one machine share the marks, as
  they share the boot gate's file.

## Commit 6: R2-2 and docs
- R2-2 (A122b, runbook :626 and :688 of 08c697db). `docs/Runbooks/EXECUTOR-OPERATIONS.md:692`: the command is now
  `node contracts/order-engine/executor/list-missing-fills.mjs --from-ts <the order's created_at, in unix seconds>`. The
  script is in the keeper's directory, not `scripts/`, and its usage says `--from-ts <unix>`. Line `:626` is rewritten for
  commit 3: the fills before the held one are recorded, and the fills AFTER it are kept with it, not dropped.
- Commits 3-5 in § 11:
  - the search window starts at the block of the last recorded fill (`:625`);
  - the held fill and the K found after it (`:626`);
  - the picked-not-ready read, both lines (`:628`), the boot line (`:630`) and the "already sent" line;
  - the `chain_ahead` field;
  - the four leg alerts are now once per basket or order across restarts;
  - a new subsection "The leg alerts and restarts" (`:696`): the mark file, no expiry, how to hear the alerts again, and
    that a failed send is not retried by a later process.
- `docs/Prompts/SPEC-BASKET-DCA.md:103` (§4): a paragraph "The database ends equal to the chain (goal 168)", and the goal-167
  sentence says the chain-behind alert is once per order across restarts.
- Tests: `runbook-basket-section.test.mjs:138` `[168]` ties each new runbook line to executor.js's own text and the
  script's usage, and checks that the old wrong texts are gone. CHANGED EXPECTATION at `:129`: WAS "ONCE PER BASKET AND
  PROCESS, NEVER HELD BACK". With 08c697db's runbook and spec and this branch's keeper, exactly these two fail (20 pass).
- Mutants J1-J4 (the old wrong texts planted back into a scratch copy of the runbook) KILLED (evidence §2).
- Further read (noted per the goal): `docs/Prompts/SPEC-BASKET-DCA.md` §4, and `list-missing-fills.mjs`'s usage, read for
  R2-2.
- Test gap found by J4 (it survived): the `[168]` runbook check was lower case only. Fixed in a1c53f0e (the check ignores
  case), then J1-J4 4 of 4 killed at a1c53f0e.

## Evidence (goal 168, one screen; tables in `fix-split-dca-leg-followups.evidence.md`)
1. **Commit 1's node answers.** Four public Base endpoints (mainnet.base.org, base-rpc.publicnode.com, base.drpc.org,
   1rpc.io/base). For SwapFailed around the router's text, in both shapes, eth_call and eth_estimateGas: code 3,
   `execution reverted`, data equal to the planted payload. No node printed the text. The control (`Error(string)` alone)
   printed it on all four (§1).
2. **Per commit** (file:line at HEAD; failing first on 08c697db; mutants run on the committed tree a1c53f0e, §2):

| # | SHA | Change | file:line | Tests | Fails on 08c697db | Mutants KILLED |
|---|---|---|---|---|---|---|
| 1 | 62a10be7 | measurement | `measure-swapfailed-node.mjs` | none | none | none |
| 2 | f2937b9e | R2-1 | `leg-unfunded.js:37`, `:62` | `basket-leg-unfunded.test.mjs` `[168 R2-1]` | 8 of 9 (1 control) | I1, H1 (RETARGETED); G4, G9 still killed |
| 3 | 94fa48d0 | S-2 | `leg-chain-count.js:111`; `executor.js:1264`, `:1564`, `:1611`, `:2381`, `:2441` | `basket-leg-fill-search.test.mjs`, `.property.test.mjs` | 6 of 6; property 181 violations | I2-I6 |
| 4 | ea5fe3e1 | remainder filled elsewhere | `executor.js:1377`, `:1419` | `basket-leg-pick-count.test.mjs`, widened property | 3 of 4 (1 control); 442 violations | I7-I9 |
| 5 | 690b29fc | S-5 | `executor.js:1493`, `:1529`, `:1549`, `:2286` | `basket-leg-alert-restart.test.mjs`; `basket-stopped-leg.test.mjs` CHANGED | 5 of 5, and 1 | I10-I13 |
| 6 | c65fd55d, a1c53f0e | R2-2, docs | runbook `:625-632`, `:689-705`; spec `:103` | `runbook-basket-section.test.mjs` `[168]`; `:129` CHANGED | 2 of 22 with 08c697db's docs | J1-J4 |

   The keeper mutants: 16 of 16 killed at a1c53f0e (G4 G9 H1 I1-I13, 16.6 s). The docs mutants: 4 of 4 (scratch
   `git archive`).
3. **Property and differentials** (§3). The S-2 property, 300 seeds with 1 to n fills made elsewhere (the whole remainder
   in 110): 0 violations, lag max 20 (bound 20). On 08c697db it has 442 violations, on commit 3's tree 330. The
   differentials against 08c697db with no fault are identical:
   - ordinary orders, 320 with the basket tables absent and 320 with them present: RPC 3 212 = 3 212 and 3 208 = 3 208;
   - baskets, 300: RPC 27 440 = 27 440, `dcaExecutions` 1 325 = 1 325, database 33 814 = 33 814.

   Requests before and after:
   - an unfunded picked leg: 0 `dcaExecutions` before, 1 per pick and process after;
   - the send and idle cycles: unchanged;
   - S-5: no RPC, one owned-file read and write per alert and process.
4. **Verify.** Run 1, the only run, on a1c53f0e7349c28b9486969757535dc06cead562. `node -v` v22.23.5 (npm 10.9.9,
   `/opt/homebrew/opt/node@22/bin/node`). Load gate: self-test 15.66 WAIT and 9.5 GO; field 1.81 at launch.
   2026-12-12T20:22:25Z to 20:38:49Z, exit 0, **RESULT: PASS**:
   - suite 13 124 passed, 0 failed (628 files);
   - lint-delta errors +0, warnings +0;
   - tsc 0;
   - build ok;
   - v1-css PASS;
   - v1v2-parity 126/0;
   - rpc-budget 36/0;
   - CodeQL security-extended: head 4, base 4, 0 new (pack 2.5.0, CLI 2.27.5);
   - keeper Node 20 and Node 22: 3 329 pass, 0 fail each.

   Also by hand before the verify: the keeper suite on a1c53f0e, 3 331 tests, 3 329 pass, 0 fail, 2 skipped.
   SHAs: the last code commit a1c53f0e (verified); the FEEDBACK commit is the branch head, docs only
   (`git diff a1c53f0e..` touches only `docs/feedback/`).
   Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/split-dca-leg-followups
   **NOT verified:**
   - CI (not polled);
   - nodes other than the four measured: anvil's raw-UTF-8 path is covered by the fixture with viem's own error, not by
     running anvil;
   - the restart marks on the production keeper's `$HOME` (they follow the boot gate's owned-directory rules: they work
     where the boot gate works, otherwise the alert is sent);
   - Telegram delivery;
   - any chain but Base in the fixtures;
   - the ordinary DCA boot gap (pre-existing, out of scope, commit 3's concern).

---

# Round 2 (goal 168b, after audit A123: blocked 0C/1H)

Spec: `goals/168b-leg-followups-round2.txt` and `audits/A123-leg-followups-round1-findings.md` (S-1 to S-6) of the
architect pack. Branch at 8dc89e4e (b365caa8 plus the owner's merge of main 27a9f607, PR #774, no keeper code). Pulled
`--ff-only`; Node 22 first on PATH (`/opt/homebrew/opt/node@22/bin`, v22.23.5); `npm ci` at the root and in the executor
folder, both exit 0. One session: no other process in the worktree before starting (checked with `ps` and `lsof`).

## Checklist (round 2)
- [x] 1. S-1 (H): an unfinished or failed boot search goes on every cycle until it records every fill or gives up; bound
      stated; give up = one alert and the latest fill to the ordinary reconcile; the Auditor's four cases; property 300+.
- [x] 2. S-2: a leg alert's mark only after Telegram answered OK; retried by the same process at most once every 10 min;
      every failed send logs one line with kind and basket or order id; 429, 502, network error, unconfigured, restarts.
- [x] 3. S-3: the not-ready leg's search backs off on errors exactly as the boot search does.
- [x] 4. S-6: tests for the surviving mutants that have a realistic input.
- [x] 5. S-4, S-5: docs (recovery command from the executor folder with EXECUTOR_ENV_FILE; runbook :628, :630, SPEC §4 :103).
- [x] Differentials (300+ ordinary orders, 300+ baskets, no fault) identical to origin/main apart from round 1's read.
- [x] ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit; push; Round 2 evidence.

## Round 2 evidence (one screen)

`node -v` v22.23.5 (`/opt/homebrew/opt/node@22/bin` first on PATH). Base 8dc89e4e; failing-first trees: `git archive 8dc89e4e`.

| # | commit | finding | file:line (at 47b743bc) | tests | fails first | mutants killed |
|---|---|---|---|---|---|---|
| 1 | 3891a35c | S-1 H | executor.js:1690 (MAX_ERRORS 10), :1705 continueLegBootSearches, :1726 giveUpLegBootSearch, :2463 held, :3100 per cycle | basket-leg-boot-search 6 (cases 1-4, give-up, restart); property 300 seeds | 6/6 fail; property 432 violations | K1-K5 5/5 |
| 2 | 33e6daca | S-2 | alert.js:59 sendFailedLine, :72 sendTelegramAlert (true only on 2xx), :499 deliverOpsAlert; executor.js:1499-1548 (mark after OK, retry 10 min), :3090 | basket-leg-alert-telegram 9 (429, 502, network, unconfigured, each + restarts; retry 0/10/20 min); alert-send-failed 50 | 8 fail / 1 control; import fails | I10 I11 I13 RETARGETED, I12, K6-K11: 10/10 |
| 3 | 22faa108 | S-3 | executor.js:1384, :1427 (wait), :1615 (noted) | basket-leg-search-backoff 2: 7 asks in 120 cycles, gaps 30-960 s | 120/120 asks, both fail | K18-K20 3/3 |
| 4 | b405da0e | S-6 tests | executor.js:1425, :1514, digest; leg-chain-count.js:99, :144; leg-unfunded.js:62 | basket-leg-s6-mutants 7 (one per mutant + row-only control) | n/a (tests only) | K12-K17 6/6 |
| 5 | 47b743bc | S-4, S-5 docs | runbook § 11 :628, :630 (+ give-up row), :632, :692-693 (recovery), leg-alert marks; SPEC §4 :103 | runbook-basket-section `[168b]` (new); `[168]` S-4 assertion CHANGED | 2 of 23 with 8dc89e4e's docs | J5-J10 6/6 (scratch `git archive`) |

S-1 bound: no failed read, one step per 200 000 blocks of the window, plus one; at most 9 failed reads in a row between two that
answer (backoffMs sum 7 290 s); the 10th gives up (latest fill to the ordinary reconcile, one `basket-leg-fill-unrecorded`).
Property max 186 cycles of 60 s.

CHANGED EXPECTATIONS (CAPITALS in each test): execution-path-unchanged.test.mjs, SIX ADDED `id: dbOrder.id` LINES (ID_LINE), FOUR
REWRITTEN ONE-LINE ALERTS, handleExecutionFailure = MAIN'S PLUS TWO ID LINES (alert ids only; message and decisions
unchanged, differentials identical); runbook-basket-section.test.mjs: KINDS ALSO READ FROM sendLegAlert (list unchanged), AND
THE RECOVERY COMMAND (S-4). main-copy fixtures: event-watcher.js and monitor.js copies of 08c697db added (S-2 kind names).
Test slip (my own new tests, before commit): S-1 tests first asserted 1 send; sendsOf counts the fills elsewhere too, so 3.

Property (S-1, 300 seeds, outside fills, faults, API cancel, restarts): 0 violations; searched 200, gave up 57, weekly 123,
booted after the last tick 158, cancelled 83, restarted 52, faulty 225; head rows 775 >= main rows 514. On 8dc89e4e: 432.
Differentials vs origin/main 08c697db, no fault (keeper suite at 47b743bc, Node 22: 3407 tests, 3405 pass, 0 fail, 2 skipped):
ordinary 320 orders / 466 transactions / 1028 order writes, requests rpc 3208 = 3208, db 2248 = 2248, identical;
baskets 300 / 1325 fills / 300 completed, rpc 27440 = 27440, dcaExecutions 1325 = 1325, db 33814 = 33814, identical.

Concern (S-1): the boot search's state is in memory. A restart mid-search finds the row again only because it stays
`executing`; the owner's cancel API refuses an executing row (`.eq('status','active')`), so nothing else moves it.

Verify runs (`scripts/agent-verify.sh --codeql --keeper`, load gate awk `$2+0 < 10` self-tested: 15.66 WAIT, 9.5 START):
1. 47b743bc, load 2.17: lint-delta, tsc, build, v1-css, v1v2-parity, rpc-budget, codeql (new 0) PASS; keeper node20 3405/0
   PASS; RESULT FAIL, 2 reds, neither needs a code fix:
   - keeper node22: 5 timeouts (~517 s each) = macOS Maintenance Sleep 09:38:39 "516 secs" (`pmset -g log`) during that run;
     the same tests take 11-34 s in node20 and in my own node22 suite.
   - suite: scripts/token-catalog/auto-merge-eligibility.test.ts, one case at its 5 s timeout; scripts/ identical to main;
     alone 38/38 pass.
2. 47b743bc (owner's answer: one more run under `caffeinate -i`), load 1.50, `node -v` v22.23.5: suite 13145/0, lint-delta
   +0/+0, tsc 0, build ok, v1-css, v1v2-parity 126/0, rpc-budget 36/0, codeql new 0, keeper node20 3405/0 and node22 3405/0:
   RESULT PASS.
SHAs: last code commit 47b743bc; base origin/main 27a9f607.
Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/split-dca-leg-followups

---

# Round 3 (goal 168c, after re-check A123b: blocked 0C/2H)

Spec: `goals/168c-details.md` (BINDING) and `audits/A123b-pr775-round2-findings.md` of the architect pack. Branch at
bacd3dd7 (audited head; last code commit 47b743bc), `git pull --ff-only`: already up to date; origin/main 27a9f607, not
merged. Node 22 first on PATH (`/opt/homebrew/opt/node@22/bin`, v22.23.5); `npm ci` at the root and in the executor folder,
both exit 0. One session: `ps` and `lsof` on the worktree showed no other process before starting.

## Checklist (round 3)
- [x] 0. Before coding: every in-memory value of the two leg searches and of the leg alerts a restart would lose, each
      stored now or safe to lose and why (below).
- [x] 1. R2-1: a leg's row stays `executing` until every found fill is recorded; a held found fill is found again after a
      restart; never fewer fills than origin/main (H1, H5, H6, H8; property 340+ seeds per tree).
- [x] 2. R2-2: the give-up bound by the wall clock from a stored time (restarts every hour).
- [x] 3. R2-3: a leg alert whose send failed is pending on disk and sent at boot, then at most once every 10 minutes, the
      one-shot give-up alert included (429, 502, network, hang, unconfigured, 1 to 20 restarts: delivered once).
- [x] 4. R2-4: pending alerts never hold the cycle (a hang: at most one send timeout in total; before and after).
- [x] 5. R2-5 and docs: backfill reads RPC_URL from the env file and never defaults to Base; the runbook's recovery steps
      run as written against a local stub, with BACKFILL_APPLY=1 named; runbook :630, :693, SPEC §4 :103.
- [x] Each change: a test failing on bacd3dd7 first and a mutant killed by a named test; differentials (300+ ordinary
      orders, 300+ baskets, no fault) identical to origin/main apart from round 1's read.
- [x] ONE `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on the last code commit (Node 22 first, load gate); push.

## Further reads (beyond the goal's list)
- `contracts/order-engine/executor/reconcile.js` (the order patch's status: `active` for any fill below the total, so the
  FIRST found fill released the row: the root of R2-1) and `boot-reconcile.js` (its window: from the row's `updated_at`
  less 600 s, so a held fill older than the row's last patch is not in it).
- `executor.js` `patchFillRow` (part C, unchanged: status moves only from `active`/`executing`), `lockOrder`,
  `unlockStaleOrders`, the cycle's order (`executeCycle`: retry, boot reconcile, reconcile list, boot searches, unlock).
- `rpc-auth.js` `keeperStateDir`, `readOwnedState`, `writeOwnedState` (the marks' owned-file rules, reused).
- The Auditor's probes of A123b (another session's scratchpad, copied to mine, run read-only on scratch trees):
  `s1cases.mjs` (H1-H8, L1), `s1prop.mjs` + `propcmp.py` (the property), `s2probe.mjs` (parts B and C). On bacd3dd7 they
  reproduce: H1, H5, H6, H8 end `dca_executed=2` against main's 3; part B delivers 0 give-up alerts with 1 or 3 restarts.

## The in-memory list (before coding; executor.js lines at bacd3dd7)

Boot search (legBootFill :2520 → continueLegBootSearches :1705 → giveUpLegBootSearch :1726), the not-ready search
(legPickCount :1423, catchUpLegFills :1370, both through recordChainAhead :1613 with `backoff`), and the found fills they
record (recordFoundFills :1746, the reconcile list's held entry with `rest` :1764, reconcilePending :1245).

| # | value | lost at a restart | verdict |
|---|---|---|---|
| M1 | `legBootSearches` :1692 `{row, target, execAddress, chainCount, fill}`: which legs are searched | the search | NOT STORED on R2-1's path: its row is `executing` only until the FIRST found fill lands (reconcile.js writes `active`). Commit 1: the row stays `executing` until the last found fill is recorded, and every leg row left `executing` has its count read at boot (also when the boot reconcile's window holds no fill), so the next process rebuilds the entry from the row and the chain |
| M2 | the reconcile list's held found fill + `rest` :1764 | the held fill and the fills after it | NOT STORED (R2-1, A123b H1/H6/H8). Commit 1: the row stays `executing` while one is held (and a not-ready leg's row is locked before its found fills are recorded), so a restart's boot search finds them again from the row's last recorded fill |
| M3 | `legSearchErrors` :1673 `{errors, lastErrorAt}` | the give-up count and the back-off spacing | the give-up count: NOT STORED (R2-2: hourly restarts held a row 30 h). Commit 2: the start of the run of failed reads is a file in the keeper's state folder; the give-up is by the wall clock from it. The back-off spacing: safe to lose (a new process reads once at boot, then backs off again; it bounds RPC load, decides nothing) |
| M4 | `legFillSearch` (leg-chain-count.js :80) `{key, cursor, toBlock, logs}` | the search's progress | safe to lose: re-derived from the row (the range starts at the block of the row's last recorded fill); a restart re-reads the range; a search that keeps failing is bounded by M3's stored clock |
| M5 | `s.fill` of M1: the latest fill the boot reconcile found (the give-up records it) | it | safe to lose: the next boot reconcile finds it again; when its window holds none (commit 1's count read), the give-up records nothing, as origin/main records nothing for that released row |
| M6 | `bootLegRows` :2508 | the leg rows read `executing` | safe: read again at every boot |
| M7 | `legPickRead` :1413, `legCatchUpDone` :1311: "read once per pick / per lost receipt and process" | the read-done marks | safe to lose: a new process reads the count once more (one read per restart) |
| M8 | `legAlertRetry` :1500 `{kind, id, detail, lastTryMs}`: leg alerts not delivered | the alert itself | NOT STORED (R2-3: the one-shot give-up alert, lost for good after a restart). Commit 3: pending in the keeper's state folder, written before the first send, removed only once Telegram answered OK; sent at boot, then at most once every 10 minutes |
| M9 | `legChainAlerted` :1310, `legUnfundedAlerted` :1486: once per process | the "raised" marks | safe to lose: the mark (delivered) and the pending file (not delivered) on disk decide across restarts |
| M10 | `orderInfraMisses` :400 for a leg not sent (legNotSent) | the infra streak | safe: spacing only, the ADR-026 design (in memory on origin/main too); decides nothing on the ladder |

## Commit 1: R2-1, the row stays `executing` until every found fill is recorded

- reconcile.js:126 a found fill with more found fills after it (`hold`, set at executor.js:1823) is patched `executing`,
  the last one `active`/`executed` as before; reconcile.js:139-143 such a patch keeps the row's `updated_at` (its lock), so
  a restart's boot window (boot-reconcile.js, from `updated_at` less 600 s) starts where origin/main's does and still holds
  the latest found fill (seed 114 of the Auditor's property was below main without it).
- executor.js:1665 a not-ready leg (legPickCount :1450, the lost-receipt catch-up :1408) is locked (`lockOrder`, unchanged)
  before its found fills are recorded: its FIRST found fill held for a failed write left the row `active`, out of the boot
  reconcile's reach.
- executor.js:2687 + :2630 + :1752 a leg the boot reconcile releases (no fill in its window: a not-ready leg's found
  fills are older than its lock) has its count read before the stale-lock release: ahead, every missing fill is searched
  for from the row's last recorded fill (the boot search, held meanwhile); equal or behind, released as before. A give-up
  with no fill from the window (:1793) records nothing, as origin/main records nothing for a released row; its count
  never read (:1800): the line only, no alert.
- executor.js:2614 + :2682 a leg one fill behind at boot: the boot reconcile's fill goes to the plain reconcile WITH its
  own number (the count read at boot). Found by the [168 S-2] property (seed 211): with the row now `executing` at a
  restart, a fill made elsewhere before the held write landed numbered it as the later fill (#1 recorded as #2; #2 never).
- Tests: `basket-leg-held-fill-restart.test.mjs` (new, 8): H1, H1b (every leg search failing after the restart: the window
  still holds the third fill), H5, H6, H8 (the Auditor's), P (a not-ready pick's first found fill held, a restart, no pick
  in the rest of the tick), N (one behind at boot, its own number), C (control: released as before). On bacd3dd7 all 8 fail
  (H1/H5/H6/H8/P: the row `active` at the restart, the database ends at 2 with the probe; N: the fill recorded as #3; C:
  no count read). The Auditor's s1cases on this tree: H1-H8 and T1 end `dca_executed` = chain, rows 1..n in chain order.
- Mutants (adr028-mutants.mjs N1-N6), all killed by `basket-leg-held-fill-restart.test.mjs`: N1 hold ignored
  (reconcile.js), N2 hold never set, N3 no lock (P), N4 released legs never counted (P, C), N5 the one-behind number
  dropped (N), N6 a hold patch moves the lock (H1b).
- CHANGED EXPECTATIONS (named): `basket-leg-fill-search.test.mjs` W and "a row whose transaction has no receipt": THE
  BOOT RECONCILE'S OWN WINDOW IS NOW THE FIRST RANGE AFTER THE RESTART (the row is `executing` there), the leg's search the
  second; both assert range 0 does not reach the third fill (an added assertion) and range 1 as before.
  `basket-idle-path.test.mjs`: EACH LEG RELEASED AT BOOT HAS ITS COUNT READ ONCE (`dcaExecutions`, not a price): the price
  comparison excludes it, and two assertions are added (3 such reads; 0 in the control).
- The Auditor's property (s1prop.mjs + propcmp.py, seeds 1-340, against origin/main 08c697db): bacd3dd7 33 seeds with dca
  below main, 36 with a main row's fill missing; this commit 4 and 7. Every one left is a long hold (search failures 0.9:
  the leg held 150-500 cycles, the basket's ticks undecided meanwhile, other legs not sent) or a restart that swapped the
  boot search's fill: R2-2's bound and stored state (commit 2). Longest hold at this commit: 500 cycles (the run's end).

## Commit 2: R2-2, the give-up bound by the wall clock from a stored time

- The bound: **2 hours** from when the boot search BEGAN (executor.js:1709 `LEG_BOOT_SEARCH_GIVE_UP_MS`), checked every
  cycle whatever the back-off (:1831), the same in every process: the start is stored in the keeper's state folder,
  `leg-boot-searches-<chain>.json` (:1731, the marks' owned-file rules: `writeOwnedState` 0700/0600, never via a link),
  `{ lock, startedAt, fill }` per order. `lock` = the row's `updated_at` when the search began (a hold patch keeps it,
  commit 1), so an entry of another episode of the row is never used. The failure count no longer gives up.
- At that moment (giveUpLegBootSearch :1909): RECORDED the fill the FIRST boot reconcile found (`fill`, what origin/main
  records at that boot) under its own number (:1916), and, when a later boot found a newer one, that one after it (one
  reconcile entry, the first held, :1918); ALERTED one `basket-leg-fill-unrecorded` (unchanged text, "gave up (not finished
  2 hours after it began)"); RELEASED: the row leaves `executing` when the fill lands (nothing found: at this cycle's
  stale-lock release). A give-up that handed a fill over keeps the entry (:1913): a restart before the fill lands gives up
  again at once with the same fill (B5), not 2 more hours.
- The entry ends with the search: every fill recorded or the row released (forgotten); every fill found but one HELD for a
  failed write (:1853 `endLegBootSearchBound`): the bound ends (the reconcile list's, unbounded as on origin/main; B6), the
  first boot's fill stays (B7). The file is read and written each cycle the boot reconcile hands out rows (:2818,
  syncLegBootSearchStored :1759), keeping the entries of rows this boot found `executing` under the same lock (B8).
- The one-behind and the give-up numbers: a fill's own number is the count read when the boot reconcile found it
  (:2747); a fill made elsewhere later no longer renumbers it (B4).
- Tests: `basket-leg-boot-search-bound.test.mjs` (new, 9). B1 hourly restarts, every search failing: given up 2 h to
  2 h 5 min after the search began, ONE alert, rows [1, 3], released. B2 a fill elsewhere then a restart: [1, 3, 4]. B3 the
  file (lock, start, fill; another lock ignored; gone at the end). B3b an unparsable file: one line. B4 own number. B5
  given-up fill's write fails + restart. B6 held 3 h + restart: never given up. B7 held + fill elsewhere + restart +
  failing search: [1, 3, 4]. B8 another row released first, hourly restarts: the stored start kept. On bacd3dd7: 8 of 9
  fail (B6 passes there: it guards that the bound never cuts a held search, the killer of N13).
  The Auditor's L1 (restart every 60 min, 30 h): bacd3dd7 executing 1800 cycles (the run's end); this tree released at
  cycle 120, 29 restarts, 1 alert.
- Mutants N7-N15 (adr028-mutants.mjs), all killed by `basket-leg-boot-search-bound.test.mjs`: N7 no wall-clock give-up
  (B1 B2 B4 B5 B7 B8), N8 stored start unused (B1 B5 B8 B3), N9 first boot's fill dropped (B2 B7), N10 entry of any lock
  (B3), N11 give-up forgets before its fill lands (B1 B5), N12 give-up numbered by the count (B4), N13 held keeps its
  start (B6), N14 held drops its entry (B7), N15 a handout drops entries of rows not handed out yet (B8).
- CHANGED EXPECTATIONS (named): `basket-leg-boot-search.test.mjs` "GIVES UP 2 HOURS AFTER IT BEGAN" (was 10 failed reads
  in a row): 9 reads spaced by the back-off, given up at 7 200 s, the alert's why "not finished 2 hours after it began".
  `runbook-basket-section.test.mjs` [168b]: THE CONSTANT IS `LEG_BOOT_SEARCH_GIVE_UP_MS = 2 * 3_600_000` and
  `LEG_BOOT_SEARCH_MAX_ERRORS` is gone; the why list's first item is the wall-clock one (docs assertions: commit 5).
- The property, in the repo (R2-1 + R2-2): `basket-leg-restart.property.test.mjs` (seeds 1-170) +
  `basket-leg-restart-2.property.test.mjs` (171-340), draws and checks in `basket-leg-restart.property.fixture.mjs` (the
  Auditor's s1prop draws): 340 seeds, each on this tree AND origin/main 08c697db. **0 seeds below origin/main** (count, and
  every fill main recorded), **0 fills recorded twice** (tx and number), **other legs lose no fill** (chain and count),
  never `executing` at the end where main is not. This tree 1223 rows against main's 707; 281 seeds end database = chain
  (main 0). **Longest hold: 154 cycles** (seeds 12 and 296: 2 h bound + 30-cycle write outage of the given-up fill).
  On bacd3dd7: 47 + 29 violations (fails first). The drawn leg itself has one fewer fill on the chain than main in seed 5:
  the hold put its catch-up pick after a fill made elsewhere, which the count-before-send rule (unchanged) counts as that
  pick's fill; main sent first and left that fill unrecorded (chain 5, dca 4; this tree chain 4 = dca 4). 3 seeds more.
- Corrections to the in-memory list: M3 the stored value is the search's START (when it began), not the run of failed
  reads; M5 `s.fill` was NOT safe to lose: a later boot finds a newer fill and origin/main's (the first boot's) was lost
  (Auditor's seed 335, B2): now stored as the entry's `fill`.
- Full keeper suite on this tree: 3426 tests, 3424 pass, 0 fail, 2 skipped (env-gated, as before). Differentials: 320
  ordinary orders (tables absent and present) and 300 baskets with no fault identical to origin/main 08c697db.
- Residual: a leg held by its boot search delays its basket's tick decision by at most the 2 h bound (plus a held
  write); cadences are daily or longer (decision deadline T/2 >= 12 h), so a tick is missed only when the keeper boots
  within 2 h of an undecided tick's deadline and every search step fails for those 2 h.

## Commit 3: R2-3, a leg alert Telegram did not take is pending on disk

- executor.js:1506 `pending-leg-alerts-<chain>.json` in the keeper's state folder (`writeOwnedState`, 0600; not a
  `leg-alert-` mark), `{ kind, id, detail }` per alert. tryLegAlert :1577 writes the entry BEFORE the first send (W); on
  Telegram OK the mark is written, then the entry leaves the file. A failed send keeps it (memory and disk).
- A new process loads it at its first cycle (:3388, loadLegAlertPending :1529, each entry due at once :1547), so it is
  SENT AT BOOT, then by retryLegAlerts :1611 at most once every 10 minutes until Telegram answers OK; an entry whose mark
  is on disk (delivered, stopped before the entry left) is dropped unsent (M). The path's own raise of an alert already
  pending does not send it again (:1606: one try per process at its first cycle, G2). The one-shot give-up alert is one of
  them: nothing special-cased. An unreadable file: one line, nothing sent from it (X).
- Tests: `basket-leg-alert-pending.test.mjs` (new, 26): G 429 / 502 / network / hang / unconfigured x 1, 2, 5, 20
  restarts before Telegram recovers: the give-up's alert tried at each process's first cycle (one failed line each),
  delivered at the first cycle after the recovery, then never again across 3 more restarts (exactly once; the sends
  that reached Telegram counted); G hang in one process (each try aborted at 10 s, delivered by the 10-minute retry);
  G2 basket-leg-stopped raised by every process; S tried at 0, 10, 20 minutes; W on disk before the send; M; X.
  On bacd3dd7: 26 of 26 fail (G: nothing pending on disk after the give-up; the delivery never comes after a restart).
  The fake Telegram (executor-cycle.fixture.mjs:763) gained a `hang` mode (no answer until the keeper's abort) and passes
  the message text to `fault()`; its other answers are unchanged.
- The Auditor's part B (s2probe.mjs, the give-up's alert, Telegram failing from 10 min before it, R restarts, then OK):
  a1694115 (commit 2) delivered 0 with R = 1 or 3 in all five modes; this commit 1 in every mode and R (0, 1, 3).
- Mutants N16-N22 (adr028-mutants.mjs), all killed by `basket-leg-alert-pending.test.mjs`: N16 never written (25 tests),
  N17 never read at boot (G), N18 loaded but not due at boot (G), N19 delivered entry kept (G), N20 marked entry sent
  again (M), N21 the path's raise sends a pending one (G2), N22 written after the send (W).
- Full keeper suite: 3452 tests, 3450 pass, 0 fail, 2 skipped (env-gated).

## Commit 4: R2-4, pending leg alerts never hold the cycle

- executor.js:1615 retryLegAlerts collects the due pending alerts and sends them together (:1627 `Promise.allSettled`),
  each with alert.js's own 10 s limit: a Telegram that does not answer holds the cycle's start for ONE limit in total.
- Measured (fake-timer ms of the cycle, only the leg alerts hanging; basket-leg-alert-hang.test.mjs prints it):

  | pending leg alerts (P) | 99c2bea3 boot cycle | this commit boot cycle | this commit 10-minute retry |
  |---|---|---|---|
  | 1 | 10 000 | 10 000 | 10 000 |
  | 3 | 30 000 | 10 000 | 10 000 |
  | 10 | 100 300 | 10 300 | 10 000 |

  With every alert hanging, P = 10's boot cycle is 60 300 ms: the other 5 x 10 s are `new-split-dca-basket` sends (the
  basket's first-sight announcement, not a leg alert, sent inline later in the cycle as on origin/main): NOT CHANGED
  (outside this goal's leg alerts); stated here as the remaining hang cost.
- Test: `basket-leg-alert-hang.test.mjs` (new, 3): H+R P = 1, 3, 10: the boot cycle and the 10-minute retry each 10 s to
  11 s, every pending alert tried in both, exactly one cycle held per retry, then each delivered once. On bacd3dd7 all 3
  fail (P = 3: 30 000 ms, P = 10: 100 300 ms; P = 1: nothing pending on disk).
- Mutant N23 (sequential sends) killed by `basket-leg-alert-hang.test.mjs` (P = 3, P = 10).
- Full keeper suite: 3455 tests, 3453 pass, 0 fail, 2 skipped (env-gated).

## Commit 5: R2-5 and docs, the recovery steps run as written; backfill never defaults to Base

- backfill-execution.mjs:130-132 the RPC is `BACKFILL_RPC_URL || RPC_URL` (env.js loads the chain's env file that
  EXECUTOR_ENV_FILE names, as for list-missing-fills.mjs and the keeper); :147 neither: `FATAL: RPC_URL must be set ...
  -- there is no default RPC.`; :162 CHAIN_ID required (boot-config.js `parseChainIdEnv`, its own refusal); :189-194 the
  RPC's `eth_chainId` must equal CHAIN_ID before the receipt is read (`REFUSING: the RPC answers chain X, CHAIN_ID is Y`).
  Names and numbers only, never a URL. Base's public RPC is gone (`mainnet.base.org`: 0 in the file). Header usage: the
  env file, the dry run, `BACKFILL_APPLY=1`.
- Runbook § 11: :626 the row stays `executing` until the last found fill is recorded; :630 the bound, 2 hours by the
  wall clock from the stored start (`~/.teraswap-keeper/leg-boot-searches-<chain>.json`), and 4 new rows :631-:634 (the
  log lines of commits 1 and 2); :635 the give-up (`not finished 2 hours after it began`, what is recorded, when the row
  leaves `executing`); :697 the alert row (the missing ` | `; the dry run, then `BACKFILL_APPLY=1 ...` for each hash in
  the same order; both scripts read RPC_URL and CHAIN_ID from the env file and refuse without them); :711 pending alerts
  on disk (`pending-leg-alerts-<chain>.json`), sent at a new process's first cycle, then every 10 min, together (one 10 s
  limit); never remove that file to silence one. SPEC §4 :103: the held row, the wall-clock bound, the pending alerts.
- Tests:
  - `backfill-chain-rpc.test.mjs` (new, 7). C1: the env file's RPC_URL is asked (chain id first), a dry run, no outside
    host. C2: no RPC, refused, nothing asked. C3: no CHAIN_ID, refused, the RPC never asked. C4: the RPC answers 42161,
    CHAIN_ID 8453: refused after `eth_chainId` alone (positive control: CHAIN_ID 42161 passes). C5: BACKFILL_RPC_URL takes
    RPC_URL's place and is checked the same way. RB: the alert row's commands, parsed from § 11 and run AS WRITTEN from a
    copy of the repo's layout (`cd contracts/order-engine/executor`, list-missing-fills `--from-ts ... --out
    missing.json`, the dry run per listed hash, then `BACKFILL_APPLY=1`), against a local JSON-RPC stub (2 fills, 1
    recorded) and a PostgREST stub: the list gives the missing hash alone, the dry run writes nothing, the apply writes it
    once as #2 and patches `dca_executed` to 2. RB negative control: CHAIN_ID 42161 against the 8453 RPC: both scripts
    refuse, nothing written.
  - `no-external-fetch.fixture.mjs` (new, preloaded into every CLI run there): a fetch to any host but 127.0.0.1 fails
    and prints `no-external-fetch: refused <host>`.
  - `runbook-basket-section.test.mjs` `[168c]` (new): the docs above, each pinned to the code that does it (reconcile.js's
    hold, the bound constant, both state files, 10 log lines as executor.js writes them, every Alerts row has 3 cells,
    `BACKFILL_APPLY`, `Promise.allSettled`).
  - CHANGED EXPECTATIONS (CAPITALS in the file): `[168b]` THE BOUND TEXT (:630), THE FIRST GIVE-UP REASON (:635), SPEC'S
    BOUND: from 10 failed reads to 2 hours by the clock (commit 2's change, in the docs now); `[168]` THE SCRIPT'S USAGE
    NAMES THE CHAIN'S ENV FILE.
  - CHANGED INPUTS (assertions unchanged): exit-drained.test.mjs's backfill stub answers `eth_chainId` (0x2105) and its
    env names CHAIN_ID 8453; redact-a92-s1-cli.test.mjs's backfill cases answer `eth_chainId` (each fault then starts at
    the receipt, as before).
- Failing-first on bacd3dd7: backfill-chain-rpc 7 of 7 fail (C1-C4: `no-external-fetch: refused mainnet.base.org`; C5: the
  receipt read before any chain id; RB and its control: the alert row has 2 cells, the ` | ` missing); `[168c]` fails.
- Mutants (adr028-mutants.mjs), 4 of 4 killed: N24 (the old default RPC) by C1, C2, C4, RB (5 failing); N25 (no chain-id
  check) by C4, C5; N26 (CHAIN_ID defaults to 8453) by C3; N27 (RPC_URL wins over BACKFILL_RPC_URL) by C5. Docs mutants
  DM1-DM11, 11 of 11 killed in a scratch `git archive` tree with this tree laid over it: DM1-DM3 by RB (the ` | `
  dropped; the `BACKFILL_APPLY=1` step dropped; the backfill without its env file); DM4, DM5, DM10 by `[168b]`; DM6-DM9 and
  DM11 by `[168c]`.
- CLI tests (backfill-execution, exit-drained, redact-a92-s1-cli, redact-a93-r2-1-cli, redact-a93-r2-2-cli-url,
  runbook-basket-section): 134 of 134.
- Full keeper suite: 3499 tests, 3497 pass, 0 fail, 2 skipped (env-gated), 230 s, Node v22.23.5.
- Further reads: env.js, boot-config.js `parseChainIdEnv`, record-execution.js `recordExecutionRow` (the stub's writes),
  list-missing-fills.mjs `main`, the four CLI test files above.

## Verify run 1 (56d34756): red on CodeQL alone; the fix

- Run 1: `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on 56d34756, `node -v` v22.23.5, load 2.16 (gate
  `LC_ALL=C awk '$2+0 < 10'`: GO), 20:29-20:46 UTC. suite 13145/0, lint-delta +0/+0, tsc 0, build ok, v1-css ok,
  v1v2-parity 126/0, rpc-budget 36/0, keeper node20 3497/0 and node22 3497/0; codeql FAIL: head 7, base 4, 3 new, all
  from this round:
  1. `js/http-to-file-access` rpc-auth.js:400 (`writeOwnedState`): commit 3's pending file wrote `id` and `detail` as built
     from executor.js's Supabase fetch (:822, 3 flows, all through `saveLegAlertPending`). A real finding: the file held
     database text unchecked.
  2. `js/incomplete-url-substring-sanitization` runbook-basket-section.test.mjs:274: `!BACKFILL.includes("mainnet.base.org")`.
  3. `js/remote-property-injection` backfill-chain-rpc.test.mjs:96: the stub's `seen[seen.length] = call.method`.
- The fix (one commit):
  - executor.js:1516-1521 `storableText`: each character must be in ONE fixed alphabet, printable ASCII and "§" (what
    every leg alert text is made of: checked, every `sendLegAlert`/`legChainAlert` text and `runbook`); any other is
    stored as "?", cut at the loader's own bounds (id 200, detail 8000). :1529 `saveLegAlertPending` stores every
    entry through it; an id the filter would change is not stored (its mark's name is its hash: a changed id would never
    find it), with one line (:1536, once per process) and retried by that process only. The keeper's own texts are
    stored unchanged (S3). The cut is not reachable by a keeper-built text (the longest is under 600 characters): kept so
    a save never writes what the load refuses; no test plants it.
  - runbook-basket-section.test.mjs:279 the "no default RPC" assertion is now "no URL literal anywhere in the
    backfill" (`!/["'`]https?:\/\//`): it holds for any default RPC, Base's included (its own new assertion of this round,
    not on bacd3dd7). backfill-chain-rpc.test.mjs: `seen.push`, `writes.push` (no assertion changed).
  - Runbook § 11 :711: the file's alphabet and the new line; `[168c]` pins both to the code (2 rows added).
- Local CodeQL on the keeper folder (`gh codeql`, pack 2.5.0, `javascript-security-extended.qls`, as agent-verify runs
  it): the 56d34756 copy has exactly the 3 alerts above (positive control); this tree has 0.
- Tests: `basket-leg-alert-storable.test.mjs` (new, 3). S1: a pending file as an earlier process left it (A: a bell, a
  tab, a snowman, a division sign and "§"; C plain; D an id with a bell). The first cycle delivers C; its save writes A
  as `AAA bell ? tab ? snowman ? division ? section § 11 end` and leaves D out with one line. A restart, Telegram
  answering: A is delivered exactly once with that text; D, never on disk, is not. S2: D is retried in its own process
  and delivered once. S3 (control): ASCII and "§" are stored byte for byte. On 56d34756, S1 fails (the raw detail is on
  disk); S2 (a guard) and S3 (the control) pass.
- Mutants, 4 of 4 killed by `basket-leg-alert-storable.test.mjs`: N28 (detail unfiltered), N29 (a changed id stored), N30
  (the filter keeps every character), N31 (no "§": also S3).
- Targeted (storable, pending, hang, restart, telegram, backfill-chain-rpc, runbook): 113/113. Full keeper suite: 3502
  tests, 3500 pass, 0 fail, 2 skipped (env-gated), 230 s.

## Round 3 evidence (one screen)

`node -v` v22.23.5 (`/opt/homebrew/opt/node@22/bin` first on PATH). Audited head bacd3dd7 (failing-first trees: bacd3dd7
in a scratch copy); base origin/main 27a9f607, not merged. Every commit SSH-signed (`G`).

1. In-memory list (§ "The in-memory list", with commit 2's corrections to M3 and M5): NOT stored at bacd3dd7 and stored now:
   M1 + M2, the searched leg and its held found fills (the row stays `executing`, commit 1); M3, the search's start, and
   M5, the first boot's fill (`~/.teraswap-keeper/leg-boot-searches-<chain>.json`, commit 2); M8, the leg alerts not
   delivered (`pending-leg-alerts-<chain>.json`, commit 3). Safe to lose: M4, M6, M7 (re-derived from the row and the
   chain at boot), M9 (the marks and the pending file decide), M10 (spacing only, as on origin/main).
2. Per commit (lines at each commit; details in its section above):

   | # | commit | where | new tests | fail on bacd3dd7 | mutants |
   |---|---|---|---|---|---|
   | R2-1 | 0e580272 | reconcile.js:126, :139-143 (hold); executor.js lock before record, released legs counted, one-behind number | basket-leg-held-fill-restart (8: H1 H1b H5 H6 H8 P N C) | 8/8 | N1-N6 6/6 |
   | R2-2 | a1694115 | executor.js:1709 (2 h), :1731-:1805 (stored start + fill), :1831, :1909 | basket-leg-boot-search-bound (9, restarts every hour), restart property (340 seeds) | 8/9 (B6 a guard); property 47 + 29 violations | N7-N15 9/9 |
   | R2-3 | 99c2bea3 | executor.js:1506-:1547 (pending file), :1577, :1603, :3388 (boot) | basket-leg-alert-pending (26: 429, 502, network, hang, unconfigured x 1/2/5/20 restarts, ...) | 26/26 | N16-N22 7/7 |
   | R2-4 | ea64c461 | executor.js:1615, :1627 (`Promise.allSettled`) | basket-leg-alert-hang (3: P = 1, 3, 10) | 3/3 | N23 1/1 |
   | R2-5 | 56d34756 | backfill-execution.mjs:130-:194; runbook :626, :630-:635, :697, :711; SPEC §4 :103 | backfill-chain-rpc (7; RB runs § 11's commands as written), runbook `[168c]` | 7/7 + `[168c]` | N24-N27 4/4, DM1-DM11 11/11 |
   | verify fix | d52579c2 | executor.js:1516-:1544 (the pending file's alphabet); 2 test lines; runbook :711 | basket-leg-alert-storable (3: S1 S2 S3) | S1 on 56d34756, the code it fixes (S2 a guard, S3 the control) | N28-N31 4/4 |

   R2-2 bound: 2 hours by the wall clock from the stored start; then the first boot's fill is recorded under its own number
   (a newer one after it), the row leaves `executing` when the last lands, `basket-leg-fill-unrecorded` once (pending on
   disk until Telegram takes it). Hourly restarts for 30 h: bacd3dd7 held the row 1800 cycles; this tree released it at
   cycle 120 (2 h), 29 restarts, 1 alert. R2-4, the boot cycle with P pending and Telegram hanging: P = 10 100 300 ms
   before, 10 300 ms after (P = 3: 30 000 to 10 000).
3. At d52579c2, the full keeper suite (3502 tests, 0 fail, 2 skipped env-gated); the same numbers at 56d34756:
   - restart property, 340 seeds with outside fills, faults and restarts at random, against origin/main 08c697db: 0 seeds
     below main, 0 fills recorded twice, 0 fills lost on other legs; rows 1223 against 707; the database equals the chain in
     281 seeds (main 0); longest hold 154 cycles (seeds 12, 296). Seed 5: the drawn leg sends one fewer than main (the
     count-before-send rule, unchanged); its recorded fills are not fewer.
   - differentials, no fault: 320 ordinary orders identical (tables absent and present); 300 baskets identical (1325
     fills; RPC 27 440 = 27 440; DB 33 814 = 33 814); with errors (`[167 B]`) 480 orders identical.
4. Verify runs (`caffeinate -i scripts/agent-verify.sh --codeql --keeper`; load gate `LC_ALL=C awk '$2+0 < 10'`, self-tested:
   15.66 WAIT, 9.5 GO; logs `~/ts-worktrees/split-dca-leg-followups-r3.verify/` and `.verify2/`):
   1. 56d34756, load 2.16, `node -v` v22.23.5, 20:29-20:46 UTC: suite 13145/0, lint-delta +0/+0, tsc 0, build ok, v1-css
      ok, v1v2-parity 126/0, rpc-budget 36/0, keeper node20 3497/0 and node22 3497/0; codeql FAIL (head 7, base 4, 3 new:
      section "Verify run 1"). A red that needed a code fix: d52579c2, then one new run.
   2. d52579c2, load 2.04, `node -v` v22.23.5, 20:59-21:16 UTC: suite 13145/0, lint-delta +0/+0, tsc 0, build ok, v1-css
      ok, v1v2-parity 126/0, rpc-budget 36/0, codeql head 4 = base 4 (new 0; pack 2.5.0, CLI 2.27.5), keeper node20
      3500/0 and node22 3500/0: RESULT PASS.
SHAs: last code commit d52579c2; base origin/main 27a9f607.
Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/split-dca-leg-followups

# Round 4 (goal 168d, after re-check A123c: blocked 0C/1H)

Spec: `goals/168d-details.md` (BINDING) and `audits/A123c-pr775-round3-findings.md` of the architect pack. Branch at
f12409b8 (audited head; last code commit d52579c2), `git pull --ff-only`: already up to date; origin/main afc025c0 (base
27a9f607), not merged. Node 22 first on PATH (`/opt/homebrew/opt/node@22/bin`, v22.23.5); `npm ci` at the root and in the
executor folder, both exit 0. One session: `ps`/`lsof` on the worktree showed no other process, nothing unpushed, no file
changed in the hour before; the one busy peer session (ListAgents) was auditing goal 171 in its own worktrees.
The probes of this round are my own, written from the findings file; none was copied from another session's scratchpad.

## Checklist (round 4)
- [x] 0. Before coding: every place a leg's fill is numbered, compared or deduplicated, by transaction or by a count read
      at another moment (below).
- [x] 1. R3-1: a found fill numbered from the chain; the stored first fill kept whenever its transaction differs; the
      Auditor's scenario ends with A and B recorded under their own numbers; property 340+ seeds per tree with fills
      landing inside every read of the boot path: 0 below origin/main, 0 twice, every number = chain position.
- [x] 2. R3-3: state files written to a temporary file in the same folder and renamed over; a write interrupted at each
      step, a full disk: the reader never sees an empty or half file.
- [x] 3. R3-2: a leg alert whose send timed out is retried at 10, 20, 40 minutes, then hourly; 4xx and 429 keep 10
      minutes; the worst duplicates in a day stated.
- [x] 4. R3-5 (a give-up whose count was never read sends no alert), R3-4 (runbook :697), runbook :635, SPEC §4 :103.
- [x] Each change: a test failing on f12409b8 first and a mutant killed by a named test; differentials (300+ ordinary
      orders, 300+ baskets, no fault) identical to origin/main apart from the count reads of rounds 1 and 3.
- [x] ONE `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on the last code commit (Node 22 first, load gate); push.
      Run 1 (f75429e0) red on CodeQL only, a fix commit 3e5602ce, one new run: PASS (the table at the end).

## Where a leg's fill is numbered, compared or deduplicated (before coding; lines at f12409b8)

Numbered:
| # | where | how | verdict |
|---|---|---|---|
| N1 | executor.js:2841 legBootFill, one fill behind: `return chainCount`, used as the plain reconcile's `executionNumber` (:2909) | the executor's count read AFTER the boot window | a count read at another moment: TO FIX (a fill landing after the window renumbers the window's fill) |
| N2 | executor.js:2845 legBootFill, two or more behind: `fill.number = chainCount` | the count read after the window | a count read at another moment: TO FIX (R3-1) |
| N3 | executor.js:1833 `storedFillOf`, :1892 the stored entry's `fill.number` | N2's number, carried across restarts | a number read at another moment: TO FIX |
| N4 | executor.js:2014-2021 giveUpLegBootSearch: `s.fill.number`, `s.firstFill.number` | N2 / N3 | TO FIX (follows N2, N3) |
| N5 | leg-chain-count.js:71 missingFills: `rowCount + 1 + k` for the logs after the row's own transaction, sorted by (block, logIndex) :62-67 | the chain's order of the order's logs, anchored on the row's last recorded fill BY ITS TRANSACTION (:68) | by transaction: fine |
| N6 | reconcile.js:116-122 reconcileEntry: the entry's own number, else `count` read when the write lands | for a leg entry with no own number: the count at the write | a count read at another moment: TO FIX for the leg paths of this list (N1, and N1's failed-count branch: legBootFill `return false` :2837/:2840 hands the window's fill over with no number) |
| N7 | record-execution.js:142 + :85 the live path: `dca_executed + 1`; its held write (executor.js:1205) reconciled by N6's count | the pick's count, checked equal to the chain's just before the send (legChainGate :1341) | the count-before-send rule: NOT CHANGED (goal's Do NOT; outside the details' list); named for the Architect: a fill by a second executor between that read and our transaction's block would shift it |

Compared:
| # | where | how | verdict |
|---|---|---|---|
| C1 | executor.js:1884 `first.number > dca_executed`; :1886 `first.number < s.fill.number` | numbers from N2 / N3 | by a number read at another moment: TO FIX (R3-1: equal numbers drop the first boot's fill) |
| C2 | executor.js:1886 `first.txHash !== s.fill.txHash` | transaction | fine; it becomes the whole rule |
| C3 | leg-chain-count.js:68 the row's own transaction among the logs | transaction | fine |
| C4 | leg-chain-count.js:70 `after.length !== need`, need = chainCount − rowCount (count read at the gate, the pick or the boot) | a count read at another moment, as a completeness CHECK: a mismatch records nothing (`incomplete`), never a number | fine as a check (conservative); not changed (the gate's rule) |
| C5 | reconcile.js:121 `own > count` → waiting | the count at the write, as a check on an own number | fine (a check, never a number) |
| C6 | executor.js:2840-2841 legChainVerdict (search or plain reconcile) | the count read after the window | a DECISION, not a number: after the fix no number comes from it; kept |
| C7 | boot-reconcile.js:172 the window's latest fill | block number | chain position: fine |
| C8 | executor.js:1872, :1879 stored entry against the row by `lock` (updated_at) | the row's episode, not a fill | fine |

Deduplicated:
| # | where | how | verdict |
|---|---|---|---|
| D1 | record-execution.js:174-179 recordExecutionRow, `tx_hash=eq` before the POST ("duplicate") | transaction | fine |
| D2 | leg-chain-count.js:57-59 the search's logs | transaction | fine |
| D3 | reconcile.js:44-46 the reconcile list, keyed by order id (an add replaces) | order | fine by construction: an entry carrying several fills uses `rest`; the give-up adds only while its search is registered, which ends when its fills are handed over |
| D4 | reconcile.js:114 the logs at the receipt's block must hold this transaction | transaction | fine |

To fix in commit 1: N1, N2, N3, N4, N6 (the leg paths of the list), C1.

## Commit 1: R3-1, a leg's found fill numbered from the chain

**Source of the number:** the executor's count AT the fill's own block (`dcaExecutions(orderHash)` read at the receipt's
`blockNumber`), less this order's OrderExecuted logs later in that block (0 on V3: two fills of one order never share a
block, the interval check; the subtraction covers a node answering otherwise). The event carries no count, and a log
count from the order's start needs its creation block, which nothing stores, so neither is used.
**When the node cannot serve the state at that block:** the read throws and the entry is `unreadable`. The fill is held
(the order is not examined and not executed) and read again every cycle; `reconcile-pending` alerts at 20 cycles and
every 120 after (executor.js:1290-1306, unchanged). It is never numbered by guess (S1, S2, reconcile unit "the node
cannot serve"). **Operator requirement:** a pruned node serves state only for its last ~128 blocks (about 4 minutes on Base).
A leg fill the boot path finds older than that stays held until the keeper's RPC serves archive state. I did not measure the
production RPCs (no production).

What changed (file:line on this commit):
- boot-reconcile.js:182: the window's fill carries its block (and its log index).
- reconcile.js:118-188 reconcileEntry:
  - `numberAtBlock`: the number is the count at the block.
  - `counted`: a number the row already counts writes the execution row only and never patches the row back (G,
    landing after the row's own fill, never renumbers #1).
  - `recount`: the last fill a boot path records reads the latest count. When the chain is beyond the row after that
    fill, the row stays `executing` with its lock, and the result carries `chainAhead` and `row`.
- executor.js:
  - legBootFill :2956:
    - one fill behind: a plain entry with `numberAtBlock` and `recount` (:3041), no number;
    - two or more behind: the boot search, whose fill is stored by transaction, block and log index, with no number.
  - syncLegBootSearchStored :1923: keeps the stored first fill whenever its transaction differs, both in chain order
    (`chainBefore`).
  - giveUpLegBootSearch :2125: hands both over with `numberAtBlock` (:2140).
  - recordFoundFills :2169: `recount` on the last fill.
  - legRecount :2089: registers a recount search with a NEW 2-hour bound. A stored start is reused only from a recount
    entry with the same lock, so the given-up search's start is never reused (Q9).
  - continueLegBootSearches :2001: runs the recount through legFillsByCount :1743, which uses leg-chain-count.js
    createCountSearch :171. That search bisects the count at a block, then reads one block's log: no ranged read, 32
    reads a cycle. A search that finds no later fill releases the row. The identity check at :2029 stops the old
    search's clean-up from dropping a recount registered during it.
- Why a recount: a fill that lands inside any read of the boot path comes after the fill that path records. Without
  the recount the row went `active` with the chain beyond it. Nothing finds that fill if the leg is not picked again,
  or if the leg's ranged log reads are refused (R2, R3, R4, K1, K2, and seeds 170 and 226 of the property).

Tests:
- basket-leg-boot-fill-number.test.mjs (12):
  - R1, the Auditor's scenario through the shipped keeper: A and B recorded as #2 and #3, in chain order.
  - R1a, R1b: controls.
  - S1, S2: the node has no state at the block.
  - N1: the row's own fill is the window's latest.
  - R2: ranged reads refused.
  - K1: a fill inside the nonce read.
  - K2: a fill inside the at-block read.
  - R3: the give-up, then the recount.
  - R4: a fill during the search's reads.
  - R5: the row stays held while the recount's reads fail.
- basket-leg-count-search.test.mjs: C1-C7.
- reconcile.test.mjs `[168d R3-1]`: 10 tests.
- basket-leg-held-fill-restart.test.mjs: P2, which guards the retargeted N2.

CHANGED EXPECTATIONS (each marked in the file):
- boot-reconcile.test.mjs (3 fills): EACH FILL CARRIES ITS BLOCK (AND ITS LOG INDEX).
- basket-leg-boot-search-bound.test.mjs:
  - B2: THE LINE NAMES NO NUMBER.
  - B3: THE STORED FILL IS ITS TRANSACTION AND ITS PLACE ON THE CHAIN.
  - B4: THE FILL MADE ELSEWHERE AFTER THE BOOT'S FILL IS FOUND BY THE RECOUNT AND RECORDED AS #4, THE ROW COUNTS 4
    (f12409b8 released the row at 3 with the chain at 4). The given-up fill still keeps #3.
- runbook-basket-section.test.mjs: the give-up line and the first-fill line pins, with the runbook's § 11 rows updated to
  match.

Failing first on f12409b8: the tests and fixtures copied onto `git archive f12409b8` (~/ts-worktrees/r4-ff-f124),
Node 22.
- basket-leg-boot-fill-number: 9 of 12 fail.
  - R1 fails exactly as A123c says: rows `[[1, own], [3, B]]`, A dropped.
  - S1, S2, N1, R2, K2, R3, R4 and R5 fail too.
  - R1a, R1b and K1 pass: controls.
- reconcile `[168d R3-1]`: 8 of 10 fail. The 2 controls pass.
- count-search: fails at the import.
- boot-read property, seeds 1-170: 7 violations in 6 seeds, all below origin/main.
- P2 passes there: it guards round 3's `hold`.

Mutants (`node adr028-mutants.mjs …`, Node 22): 23 of 23 killed.
- Q1-Q16, round 4: 16/16, each killed by the named tests in its row.
- Retargeted because commit 1 changed their text: N2 (killed by P2; it survived the first run, so P2 was added), N5,
  N9, N12, K13.
- Already stale at f12409b8: I6, K5.
- K6 is retargeted in commit 3, which changes its text.

Property (basket-leg-boot-read{,-2}.property.test.mjs, written for this round from the findings file):
- Draws: round 3's restart property plus one fill per process inside the nth read of a drawn kind, for every kind of
  boot-path read (block number, window logs, search logs, one block's logs, nonce, count, count at a block, receipt).
- origin/main 08c697db's run (fixtures/main-08c697db) gets each fill inside its own first read of the same kind in that
  cycle when main makes that read, else right after the cycle: the same world, each tree reading at its own moments.
- seeds 1-170 / 171-340: 0 seeds below main in count or in any fill main recorded; 0 fills twice; every recorded number
  equals the fill's place on the chain (636 / 632 numbers checked).
- Rows 636 / 632 against main's 342 / 326. The database equals the chain in 135 / 142 seeds. 31 / 26 give-ups. Longest
  hold 197 / 154 cycles.
- Fills landing inside a read, by kind: window logs 13 / 9, search logs 15 / 11, block logs 8 / 9, count 9 / 9,
  receipt 9 / 11, block number 5 / 10, count at a block 1 / 1. The nonce kind is covered by K1.
- Round 3's restart property on this tree passes both halves (rows 614 / 611 against main's 360 / 347).

Differentials, no fault, against 08c697db: identical, including the count reads. With no fault no leg is left
`executing` at a boot, so the new reads never happen.
- 320 ordinary orders, with the tables absent and present.
- 300 baskets: 1325 fills; RPC 27 440 = 27 440; DB 33 814 = 33 814.
- `[167 B]` with errors: 480 orders.
- execution-path-differential: 7/7.

Full keeper suite on this commit's tree (Node 22): 3534 tests, 3532 pass, 0 fail, 2 skipped (env-gated). An earlier run, before B4's
changed expectation: 3520 tests, 1 fail (B4).

## Commit 2: R3-3, state files written to a temporary file and renamed over

rpc-auth.js writeOwnedState now writes the text to `<file>.tmp` in the same folder, then renames it over the state file.
The temporary file is created `O_EXCL|O_NOFOLLOW`, mode 0600, and flushed with fsync before the rename. Every keeper
state file goes through it: the pending leg alerts, the boot searches' entries, the leg alert marks and the boot auth
gate (executor.js writes no file otherwise).

- A74 S-12's checks are kept:
  - An existing state file that is a link, a hard link or another user's file is refused, and nothing is written.
  - The folder, the temporary file and the state file are checked again just before the rename. A swap is refused,
    and nothing is renamed.
- A crash's leftover at the temporary name is removed by the next write. A link there is removed itself, never
  followed. A directory there refuses the write.
- A failed write removes its own temporary file, checked by inode.
- The folder is flushed after the rename, best effort.
- origin/main's text: fixtures/main-08c697db/rpc-auth.js.txt, byte-equal at 08c697db and f12409b8.

Tests: rpc-auth-state-atomic.test.mjs, 11 tests. Each crash is a real one: a child process killed with SIGKILL at the
step, its `node:fs` calls observed through `syncBuiltinESMExports`.
- A1: a crash halfway through the write.
- A2: a crash at each step (opened, written, flushed, before the rename, after the rename): the old text whole, or the
  new one after the rename; the next process writes; no temporary file is left.
- A3: the steps in order, never a truncate.
- A4: a full disk (`ulimit -f 16`, EFBIG): the write fails, the old text is whole, no temporary file is left.
- A5: a reader in another process during 300 writes: 36 048 reads, 0 empty or half, and 16 refusals by A74's checks
  when a rename landed between the reader's open and its check.
- A6: what a crash leaves at the temporary name.
- A7: the folder swapped with the temporary file moved into it.
- rpc-auth-state-fd.test.mjs (A74 S-12, 21 tests) passes unchanged.

Failing first on f12409b8: all 11 fail (the same file copied onto the f12409b8 tree).
- A1: the state file is 48 010 characters after the crash (the old text is 64 020).
- A4: the file is cut to the 8 KB limit.
- A5: 160 bad reads out of 968.

Mutants Q17-Q22: 6/6 killed.
- Q17: the file written in place.
- Q18: no fsync before the rename.
- Q19: a leftover not removed.
- Q20: a failed write's temporary file left behind.
- Q21: the folder not checked again.
- Q22: the state file not checked again.

Full keeper suite on this commit's tree (Node 22): 3545 tests, 3543 pass, 0 fail, 2 skipped (env-gated). Commit 1 is 0bff8fb6.

## Commit 3: R3-2, a timed-out leg alert backs off

- alert.js: sendTelegramAlert's send now also says how it ended.
  - The outcomes (TELEGRAM_OUTCOMES): `delivered` (2xx), `timeout` (no answer in 10 s; the 10 s timer aborted the
    request), `rate-limited` (429), `refused` (another 4xx), `failed` (5xx, other answers, a failed request),
    `not-configured`.
  - sendTelegramAlert and deliverOpsAlert answer and log exactly as before; deliverOpsAlertOutcome is new.
- executor.js tryLegAlert / retryLegAlerts:
  - A timed-out try climbs the ladder: the next try 10, 20 and 40 minutes later, then hourly
    (LEG_ALERT_TIMEOUT_LADDER_MS, legAlertRetryDelayMs).
  - Any other failure (a 4xx, a 429, a 5xx, a failed request) keeps the 10-minute retry and ends the ladder.
- **Decision:** the ladder lives in the process and is not stored. A new process still sends a pending alert at its first
  cycle (round 3's R2-3) and starts the ladder again. That keeps R2-3 and R2-4 (`basket-leg-alert-pending`,
  `basket-leg-alert-hang`) unchanged, with no changed expectation, and an operator who restarts the keeper after fixing
  Telegram still gets the pending alerts at once.
- **Worst duplicates, for a Telegram that delivers every send but answers each one late:**
  - No restart: sends at minutes 0, 10, 30 and 70, then hourly. 26 sends in the first 24 hours (25 duplicates), 24 a day
    after (f12409b8: 7 in the first hour, 144 a day).
  - A keeper restarted every hour: 3 sends an hour, 72 a day (f12409b8: 6 an hour, 144 a day).
  - origin/main sends a leg alert once per raise in a process, with no retry.

Tests:
- basket-leg-alert-backoff.test.mjs (7, through the shipped keeper; `late` in the fixture means Telegram delivers but
  answers after the 10 s limit):
  - L1: 24 hours of late answers. The tries came at minutes 0 10 30 70 130 190 … 1450: 3 in the first hour, 26 in the
    first day.
  - L2: a 429, a 403 and a 502: the 10-minute retry for 2 hours.
  - L3: two timeouts, then a refusal: the ladder ends; a timeout starts it again.
  - L4: a restart in the ladder: sent at the first cycle, the ladder from its start; once delivered, never again.
  - L5: hourly restarts for 6 hours: 3 sends an hour.
- alert-send-outcome.test.mjs (13): each answer's outcome; sendTelegramAlert's and deliverOpsAlert's answers and lines
  unchanged; an abort that is not the time limit is `failed`.

Failing first on f12409b8:
- backoff: 4 of 7 fail.
  - L1: gap 2 is 10 minutes.
  - L3, L4: the ladder.
  - L5: 6 sends in each hour.
  - The three L2 cases are the controls, unchanged.
- alert-send-outcome: fails at the import.

Mutants: 9/9 killed.
- Q23-Q29, new:
  - Q23: no ladder.
  - Q24: a refusal climbs the ladder.
  - Q25: a refusal does not end it.
  - Q26: the ladder never reaches hourly.
  - Q27: the timeout not told apart.
  - Q28: every failure taken for a timeout.
  - Q29: a 429 counted as a refusal.
- Retargeted because this commit changed their text: K6, K7, K9 and N22 (4/4 killed).
- The tool's 229 mutants now all apply to the tree: 0 stale.

Differentials, no fault, against 08c697db: identical. leg-followups-differential 3/3, leg-send-ordinary-differential 4/4,
execution-path-differential 7/7. Ordinary alerts send and log as before.

Full keeper suite on this commit's tree (Node 22): 3565 tests, 3563 pass, 0 fail, 2 skipped (env-gated). Commit 2 is cfefcbf1.

## Commit 4: R3-5, R3-4 and the docs

- R3-5 (test only, no code change):
  - basket-leg-boot-search-bound.test.mjs G1: a leg left `executing` with no fill in its boot window, its count read
    refused for 2 hours. Given up, nothing recorded, released, and NO `basket-leg-fill-unrecorded` alert.
  - G2, the control: the count answering and every range refused gives ONE alert naming the counts.
  - The Auditor's P12 (`if (s.chainCount === null) return` removed) is planted here as Q30.
- R3-4: runbook :697 now names each script's own line from the repo root, where there is no env file:
  - `list-missing-fills.mjs` stops at `FATAL: RPC_URL must be set in the environment.`;
  - `backfill-execution.mjs` stops at `FATAL: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in the environment.`
  - backfill-chain-rpc.test.mjs RR runs both from the root of a copy of the repo (local stubs only) and finds each
    printed line quoted next to its own script.
- Runbook :635 says what commit 1 does:
  - each fill is numbered by the executor's count at its own block;
  - the node that cannot serve that state, and the archive RPC it then needs;
  - the alert only when the count was read.
- New § 11 rows for the recount's lines.
- Runbook :715 and SPEC §4 :103 describe:
  - the numbering (commit 1);
  - the timeout ladder (commit 3);
  - the state files renamed over (commit 2).
- runbook-basket-section.test.mjs `[168d]` pins each text, and the keeper code each one names.

Where in the files: runbook :635 (the give-up row), :636-:639 (the recount's rows), :701 (R3-4), :715 (the ladder); SPEC
§4 :103. Tests: bound G1, G2; backfill-chain-rpc RR; runbook `[168d]`.

Failing first on f12409b8 (the tests copied onto the f12409b8 tree):
- RR and `[168d]` fail.
- G1 and G2 pass there: they pin what the code already did. G1 fails on f12409b8 with the Auditor's P12 planted
  (`if (s.chainCount === null) return` removed), which is the test A123c found missing.

Mutants:
- Q30 (P12): killed by G1.
- Docs mutants DM12-DM19: 8 of 8 killed, in a scratch copy of this tree (`git archive` plus the changed files, its
  controls 25/25 and 44/44):
  - DM12 (R3-4 reverted) and DM13 (each script given the other's line): killed by RR;
  - DM14-DM19: killed by `[168d]`. Each removes or reverts one text: the numbering at :635, the recount row, the R3-5
    clause, the ladder at :715, SPEC's numbering, SPEC's ladder and state files.
- The tool's 230 code mutants all apply to the tree: 0 stale.

Full keeper suite on this commit's tree (Node 22): 3569 tests, 3567 pass, 0 fail, 2 skipped (env-gated). Commit 3 is 34feb767.

## Verify run 1 (f75429e0): CodeQL red, fixed in a new commit

Run 1 setup:
- Load field 2 was 2.16, Node v22.23.5.
- `caffeinate -i scripts/agent-verify.sh --codeql --keeper`.

Run 1 results:
- PASS: suite (13145), lint-delta (+0/+0), tsc, build, v1-css, v1v2-parity (126), rpc-budget (36), keeper
  (node20 3567/0, node22 3567/0).
- FAIL: codeql. security-extended gave head 6 and base 4, with 2 new by rule+file+message. Both came from commit 2:

| rule | where | cause | fix |
|---|---|---|---|
| `js/file-system-race` | rpc-auth.js:431 | an `lstatSync` of the temporary name, then `unlinkSync` | no check before the `O_EXCL` open: `unlinkSync` alone; its own error names a directory there (EISDIR on Linux, EPERM on macOS) |
| `js/shell-command-injection-from-environment` | rpc-auth-state-atomic.test.mjs:121 | A4's `sh -c` text carried node's path (`exec "$0" "$@"`) | the command is a constant; the limit, node's path and the child's code reach the shell as environment variables |

After the fix:
- The state tests (atomic plus fd) pass 32/32; A4 (full disk) and A6 (a directory refuses, by its message) are unchanged.
- Local `scripts/codeql-local.sh` on the fixed tree: FileSystemRace.ql 0 results, ShellCommandInjectionFromEnvironment.ql
  0 results (pack 2.5.0).
- Mutants: Q17-Q22 still 6 of 6 killed. New Q31 (the EISDIR/EPERM line dropped) is killed by A6. The tool has 231
  mutants, 0 stale.

## Round 4: evidence (one screen)

1. **Where fills are numbered or compared:** the tables above, written before coding (e90dc1cc).
   - Fixed in commit 1: N1-N4 and N6 (the leg paths) and C1.
   - Now every number of a boot-found leg fill is the executor's count at that fill's own block.
   - Every comparison and every dedup of fills is by transaction.
   - N7 (the live path's count-before-send) is unchanged, by the goal's Do NOT.
2. **Per commit** (file:line, tests, failing first, mutant: in each commit's section above):

   | # | commit | what | tests (new) | failing first on f12409b8 | mutants |
   |---|---|---|---|---|---|
   | 1 R3-1 | 0bff8fb6 | reconcile.js:118-188; executor.js:1743, :1923, :2001-:2029, :2089, :2125-:2140, :2169, :2956, :3041; leg-chain-count.js:158-:229; boot-reconcile.js:182 | fill-number 12, count-search 7, reconcile `[168d]` 10, P2 | 9/12, 8/10, import, property 7 violations | Q1-Q16 + 7 retargeted: 23/23 |
   | 2 R3-3 | cfefcbf1 | rpc-auth.js writeOwnedState | rpc-auth-state-atomic 11 | 11/11 | Q17-Q22: 6/6 |
   | 3 R3-2 | 34feb767 | alert.js telegramSend; executor.js LEG_ALERT_TIMEOUT_LADDER_MS, tryLegAlert | backoff 7, outcome 13 | 4/7 (the 3 controls pass), import | Q23-Q29 + K6 K7 K9 N22: 11/11 |
   | 4 R3-5 R3-4 docs | f75429e0 | runbook :635, :636-:639 (new rows), :701, :715; SPEC §4 :103 | bound G1 G2, backfill RR, runbook `[168d]` | RR, `[168d]` fail; G1 fails with P12 planted | Q30 1/1, DM12-DM19 8/8 |
   | fix (verify 1) | 3e5602ce | rpc-auth.js:425-433 (no lstat before the O_EXCL open); rpc-auth-state-atomic.test.mjs:121 (constant shell text) | A4, A6 unchanged | (a CodeQL red, not a goal item) | Q31 1/1; Q17-Q22 still 6/6 |

3. **Property and differentials:**
   - Boot-read property, 340 seeds:
     - 0 seeds below origin/main in count or in any fill main recorded;
     - 0 fills recorded twice;
     - every recorded number equals the fill's place on the chain (1268 checked);
     - rows 1268 against main's 668.
   - Round 3's restart property passes both halves.
   - Differentials, no fault, identical: 320 ordinary orders, 300 baskets, 480 orders with errors, execution path 7/7.
4. **Verify runs** (`caffeinate -i scripts/agent-verify.sh --codeql --keeper`; `node -v` v22.23.5, Node 22 first on PATH;
   gate `LC_ALL=C awk '$2+0 < 10'`, self-tested: 15.66 WAIT, 9.5 GO):

   | run | commit | load field 2 | result |
   |---|---|---|---|
   | 1 | f75429e0 | 2.16 | FAIL: codeql, 2 new (`js/file-system-race` rpc-auth.js:431; `js/shell-command-injection-from-environment` rpc-auth-state-atomic.test.mjs:121); everything else PASS (suite 13145, lint +0/+0, tsc, build, v1-css, parity 126, rpc-budget 36, keeper node20 3567/0, node22 3567/0) |
   | 2 | 3e5602ce | 1.39 | PASS: suite 13145/0, lint +0/+0, tsc, build, v1-css, parity 126, rpc-budget 36, codeql head 4 / base 4 / new 0 (pack 2.5.0, CLI 2.27.5), keeper node20 3567/0, node22 3567/0 |

   SHAs: audited f12409b8 (last code commit d52579c2); round 4's last code commit 3e5602ce (verified, run 2); this section's commit sits on it and changes only this file.
   Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/split-dca-leg-followups
5. **Probes:** written from the findings file in this session; no other session's probes were copied.

## Checklist (round 5, last: goal 168e, after A123d)
Spec: `goals/168e-details.md` (BINDING), `audits/A123d-pr775-round4-findings.md`. Owner decision 2026-12-16: fix R4-4 and the
red CI test, R4-5 and R4-6 ride along; R4-1, R4-2, R4-3 accepted in writing, not touched. Audited head dc887eba.
Second owner decision, the same day: the pruned-node property's seeds 170 and 226 accepted in writing (the block below).
- [x] 1. R4-4: a failed count read at the fill's block never leaves the head below origin/main (dcd59051); tests (a) (b) (c)
      through the shipped keeper on a node without past state; the round 4 property seeds with that node in a third of the
      draws: 2 seeds left, accepted by the owner and pinned exactly (53fbbbb9).
- [x] 2. CI: test A5 `spawn E2BIG` on Linux; no argument or environment value over 4096 bytes to a child; every keeper
      test's spawn searched (3d225c0d).
- [x] 3. R4-6 and R4-5: the give-up line and the "goes on next cycle" lines; runbook :635; two tests killing Q10, Q11, Q16
      (a82874ec).
- [x] 4. This section: evidence, and "Accepted by the owner, 2026-12-16".
- [x] ONE `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on the last code commit (Node 22 first, load gate): run 2
      PASS on 53fbbbb9 (run 1 stopped, below); then this commit and the push.

## Round 5 (last): evidence (one screen)
Commits (SSH-signed, on `fix/split-dca-leg-followups` after dc887eba): 1 `dcd59051` R4-4; 2 `3d225c0d` CI E2BIG;
3 `a82874ec` R4-6 + R4-5; `53fbbbb9` the two property seeds the owner accepted, pinned; 4 this FEEDBACK.
Line numbers are at a82874ec (53fbbbb9 changes test files only).

1. R4-4 (dcd59051, 53fbbbb9).
   - reconcile.js:149-171: the count at the fill's block failing (or not a whole number above 0), the count now decides:
     the row's own fill keeps its number; a give-up's fill takes `numberIfUnread` (:163, the count read at the boot that
     found it: origin/main's number); one beyond the row takes the count now; further, "moved" (:167), which
     executor.js:1270 hands to `legSearchFromReconcile` (:2187): a leg boot search in the logs.
   - executor.js:3102 and :2249: the boot's count is stored with the fill and is the give-up's `numberIfUnread`.
   - executor.js:1786 and :2072: legRecount's count search goes on in the logs after one refused read at a past block.
   - Tests through the shipped keeper, a stub node serving logs and present state, refusing state older than 128 blocks
     (basket-leg-search.fixture.mjs `prunedState`), basket-leg-pruned-node.test.mjs:
     - (a) :216 FAILED on dc887eba: rows [[1, 0x03bc52e3]], origin/main [[1, ...], [2, 0x6da4bd85]]; here #2 recorded,
       row released, the leg sent again at the same tick as origin/main.
     - (b) :235 FAILED on dc887eba: rows [[1, 0x03bc52e3]], origin/main also [3, 0x181d8e5b]; here #3, one alert.
     - (c) :276 archive node: passes on dc887eba and here, no read at a block refused, no count-now note.
     - (d) :251 and (e) :264 (the boot's count read failing once: the "moved" hand-off) FAILED on dc887eba, pass here.
   - CHANGED EXPECTATIONS (CAPITALS in each): reconcile.test.mjs:254; basket-leg-boot-fill-number.test.mjs S1, S2, R5;
     basket-leg-boot-search-bound.test.mjs B3 (the stored fill carries `count`); the property's accepted seeds and its
     CHANGED CONTROL (a quarter, not half, of the node's seeds had a read at a block refused: measured 25 of 71, 17 of 58;
     the guess was never reached before, the violations failed first).
   - Property, the round 4 seeds 1-340 with that node in a third of the draws (its own stream: 129 seeds), against
     origin/main 08c697db (basket-leg-pruned-node.property.test.mjs, -2):

     | tree | seeds below origin/main | seeds with any violation | violations |
     |---|---|---|---|
     | dc887eba | 29 | 32 | 130 |
     | dcd59051 and later | 2 (170, 226: accepted, below) | 2 | 6 (pinned exactly) |

     Fix attempts: 1 the count now (6 seeds), 2 the boot's count (4), 3 the recount in the logs (2: kept), 4 the row set
     to the count now at the give-up (seeds 88 and 226: it hid fills the logs then find; reverted). The goal's rule
     stopped further attempts; the owner accepted the 2 seeds in writing.
2. CI (3d225c0d). rpc-auth-state-atomic.test.mjs A5 gave its child the texts in an environment value: STATE_CASE
   350 248 bytes (Linux refuses one over 131 072: E2BIG), and the program as an `-e` argument of 1 762 bytes. Now files
   in the test's temporary folder; the child's environment is HOME and two short values; `childCall` (:50) asserts
   every argument and environment value is at most 4 096 bytes; A8 (:324) its negative control. Measured with a recorder
   on every keeper test that starts a child (15 files, 130 calls): after, this file's longest argument 85 bytes and
   environment value 117; across all, 947 and 583 (PATH). No other file needed the fix. Linux was NOT run here.
3. R4-6 and R4-5 (a82874ec). Texts: the give-up line (executor.js:2259), the two "goes on next cycle" lines (:1839 and
   legFillsByCount: "next try in N" from backoffMs, :1877; basket-leg-search-backoff.test.mjs pins each wait to the gap
   after it), runbook § 11 :625, :635 (archive state no longer required; what a node without it changes), :636, :637.
   Mutants, planted one at a time in the worktree, each killed by one test:

   | mutant | planted | killed by |
   |---|---|---|
   | Q10 | rpc-auth.js writeOwnedState: the temporary file's identity re-check by path removed | A9 rpc-auth-state-atomic.test.mjs:301 |
   | Q11 | the clean-up unlinks whatever is at the temporary name (not by inode) | A9 |
   | Q16a | storedFillOf drops a stored fill with no block (round 3's format) | R1c basket-leg-boot-fill-number.test.mjs:225 |
   | Q16b | chainBefore puts a fill with no place after the later boot's | R1c |

   Each survived the rest of those files (1 failing test each). My plantings, from the findings' one-line descriptions,
   not the Auditor's probes.
4. Verify runs (Node 22 first on PATH; load gate self-tested: 15.66 WAIT, 9.5 GO):

| run | code commit | `node -v` | load at start | result |
   |---|---|---|---|---|
   | 1 | a82874ecc44931b1ff4d1f7a517a74c2e870e945 | v22.23.5 | 6.49 | none: started 12:08:28Z, stopped by its own task ID when the owner accepted seeds 170 and 226 (the property files were about to change; it would have been red on them) |
   | 2 | 53fbbbb93a0f437f73c8a78447ae6c840887c3e2 | v22.23.5 | 3.69 | PASS, 12:18:31Z to 12:42:48Z: suite 13145 passed/0 failed (628 files); lint-delta errors +0, warnings +0; tsc 0; build ok; v1-css ok; v1v2-parity 126/0; rpc-budget 36/0; codeql head 4, base 4, new 0 (pack 2.5.0, CLI 2.27.5); keeper node20 3584/0, node22 3584/0 |

   Base: origin/main c0c0342830317f9c07c240e2a8eb65dc93e77faf (merge-base 27a9f607e93b9cdf5e8626077f105c49242eff88: main not
   merged into the branch, the goal allows new commits only). Run 2 is on the last code commit; this FEEDBACK commit
   changes only this file.

   NOT verified: Linux (the E2BIG fix is measured on macOS only); CI not polled.

Read outside the goal's list: a grep of the A123c findings file (R3-1 to R3-3 lines); retry-policy.js `backoffMs` and
`isInBackoffWindow` (to state N); rpc-auth.js `writeOwnedState` (to plant Q10 and Q11).

### Accepted by the owner, 2026-12-16
Not fixed, on the owner's written decision; reopen before a second executor is ever whitelisted on the V3 contract.
- R4-1 (H on the code; not realistic: needs a reorg between two reads), reconcile.js:133, leg-chain-count.js:211-226:
  "count and logs read by block number, not tied to the receipt's block hash. A recorded as #1 twice."
- R4-2 (H on the code; not realistic; needs a second executor), executor.js:2984-2987 with :1966-1980: "R3-1's loss
  through another path: one failed count read at a later boot sends the row to the plain reconcile with a newer fill;
  the stored first-boot fill is never recorded, no alert (seeds 9043, 9353)."
- R4-3 (L; needs a second executor): "a count-search step that advanced and then failed counts as an error; back-off
  reaches 30 min and the 2 h bound ends the search (seed 9177)."
- R4-4 property, seeds 170 and 226 (need a second whitelisted executor's fill, which the owner states has never existed
  on the V3 contract). The pruned-node property: 29 seeds below origin/main on dc887eba, 2 after (of 129). Both draw
  pSearchFail 0.9 (9 in 10 of the leg's ranged log reads refused) and a fill the second executor makes inside the boot
  path's log search; without past state no read the keeper makes finds that fill. Pinned exactly in
  basket-leg-restart.property.fixture.mjs `PRUNED_ACCEPTED_VIOLATIONS` (53fbbbb9): any other violation, or a change of
  these, fails.
  - Seed 170 (2 violations): origin/main numbered the boot's fill (#2) by a later count (3), so its count is 3; this
    tree records #2 under its place and its recount was still searching the logs when the run ended (count 2, the row
    `executing`).
  - Seed 226 (4 violations): origin/main recorded #2, released the row and sent the next fill itself (#3); this tree held
    the row for its search, the second executor made that fill meanwhile, and it was never found (count 2, not 3); two
    other legs each sent one fill fewer while the row was held.
(Line numbers of R4-1 to R4-3 are the Auditor's, at dc887eba.)
