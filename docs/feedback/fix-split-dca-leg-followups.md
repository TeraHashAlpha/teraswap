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
- [ ] Tests failing on origin/main first, one mutant per change killed by a named test, the property (300+ seeds) and the
      differentials (300+ each, ordinary orders and baskets with no fault).
- [ ] ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit (Node 22 first on PATH, load gate); result here; push.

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
