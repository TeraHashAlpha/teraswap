# Feedback — fix/keeper-held-fills-and-followups (goal 187)

Keeper follow-ups of PR #796 (keeper respects a cancel; audits A127 and A127b). Specification:
`~/Desktop/teraswap-architect-pack/goals/187-details.md` (binding). Branch cut from origin/main 465e46c8. Model: Opus 5.5.
Commits are listed by their short SHA in the evidence below.

## Checklist

- [x] 1. Held fills are persisted in the keeper's own state folder and settled at boot (§1, P-1 and R2-3).
- [x] 2. The receipt-unavailable mark is cleared when its fill is recorded (§2, R2-1).
- [x] 3. The basket's own-feed read uses the ordinary path's `FUTURE_SKEW_SEC` (§3, P-3 and P-2).
- [x] 4. backfill-execution.mjs advances the count of a row that is no longer active, without touching its status (§4).
- [x] 5. Every keeper database request has a time limit (§5).
- [x] 6. Runbook words; property, differential, mutants; FEEDBACK (§6).
- [x] ONE `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on the last code commit (load gate self-tested first).
- [x] Push `fix/keeper-held-fills-and-followups`, report the compare link. No PR action: the owner opens it as a Draft (Auditor required).

## Setup

- `git fetch origin`: origin/main = 465e46c8. No worktree or branch named for this goal existed, locally or on the remote.
- Worktree `~/ts-worktrees/keeper-held-fills-and-followups`, branch `fix/keeper-held-fills-and-followups` from origin/main.
- `/opt/homebrew/opt/node@22/bin` first on PATH: node v22.23.5, npm 10.9.9. `npm ci` at the root and in
  `contracts/order-engine/executor`: exit 0 both.
- Goal text linted: `node scripts/goal-lint.mjs` → `OK 3713 bytes`, exit 0.

## Command guard refusals

- Before any work: a Bash command that began with `cd` into this project's Claude memory folder (to read the notes on goal 184
  and audit A127) was refused: `command-guard: refused — layer 0 raw-text scan (harness): "cd /users/tiagocruz/.claude"
  appears in the command text`. As the goal says, that step was stopped there: not retried, not reworded, not done with
  another tool. Those notes were not read. The goal's own reads (the architect pack's three files) were made with the Read
  tool; they are not the refused step.
- During commit 1: the Bash command that would have added §1's seed checks as committed tests was refused: `command-guard:
  refused — layer 0 raw-text scan (push): "push +" appears in the command text`. The command extended
  `cancel-respected.seeds.fixture.mjs` (`propertySeeds` counting the restarts that load holds, and an `r23Draw` for R2-3's
  shape) and wrote nine test files, `held-fills-p1-<6001…6601>.test.mjs` (P-1, 100 seeds each) and
  `held-fills-r23-<7001,7101>.test.mjs` (R2-3's shape). The hook refused it before it ran: `git status` afterwards showed
  none of it. As the goal says, that step stopped there: not retried, not reworded, not done with another tool. **Those nine
  files and those two fixture additions do not exist on this branch.** The numbers they would have asserted were measured by
  the same checks run from scratch probes outside the repo (evidence 1); the committed property (540 seeds) carries
  goal 187's tightened rule (no fill lost at all), and `held-fills-persisted.test.mjs` the P-1 and R2-3 cases one by one.
  The owner decides whether the seed files should be added.
- During commit 3 (§3's P-2 proof): the Bash command that would have written a scratch probe maker was refused with the
  same message (`layer 0 raw-text scan (push): "push +"`). The script was to live outside the repo and would have turned a
  scratch copy of `leg-followups-differential.test.mjs` into a run that counts differing seeds over any range instead of
  stopping at the first. That step stopped there, not retried or reworded. What §3's table can still show for
  `leg-followups-differential` comes from the test as it is, unmodified, under the stepping clock (evidence 3 says
  exactly what that measures and what it cannot: seeds 200-260 and a count of differing seeds past the first).

## Reads beyond the goal's list

The goal names its reads; these were made in addition, each for the reason given:

- `contracts/order-engine/executor/reconcile.js` (whole): the reconcile list and `reconcileEntry`, which settle a held fill
  and write the fill's patch (§1 and §2 change what goes on the list and what the patch carries).
- `contracts/order-engine/executor/retry-policy.js` (lines 60-100 and 436-450, with grep): the infra-miss columns and
  `resetRetryStateFields` (does a fill clear the mark? It does not: §2).
- `contracts/order-engine/executor/record-execution.js` (lines 150-165): how `next_best_out` is written (the hold file
  stores it as text).
- `scripts/goal-lint.mjs`: run, not read.
- `src/app/api/orders/order-read-columns.ts` (lines 10-40) and `src/lib/keeper-health-monitor.ts` (lines 228-290), with a
  grep of `src/` for the two infra-miss columns: what the site does with the mark (§2 asks it). Read only; `src/` untouched.
- `contracts/order-engine/executor/basket-leg-chain-count.test.mjs` (lines 240-290), `boot-reconcile-marked.test.mjs`
  (lines 1-200), `redact.test.mjs` (its failure text only): tests whose expectation §1 changes (named below).
- `contracts/order-engine/executor/basket-cycle.fixture.mjs`, `basket-leg-send.fixture.mjs` (`T`, `cycleAt`): how the
  basket differentials move the clock (§3).
- `scripts/orders/orders-columns.ts` (lines 230-300, and a grep): why verify run 1 failed (below, "Verify runs").

## Feedback — commit 1, §1: held fills persisted and settled at boot

What it does (`executor.js`, the block after `holdForReconcile`; `rpc-auth.js` `readOwnedState` takes an optional size limit):

- **The file.** `~/.teraswap-keeper/held-fills-<chain>.json`, one per chain, through `readOwnedState` / `writeOwnedState`
  (0700 folder, 0600 file, never via a link, a hard link or another owner's file; written to a temporary file and renamed).
  The name is fixed: no path comes from a row. It holds exactly the holds `holdForReconcile` puts on the reconcile list.
- **When it is written.** Inside `holdForReconcile`, synchronously: before the hold's line, before the failed path writes
  the receipt-unavailable mark (the write R2-3 loses), before any later cycle. A hold leaves the file when its entry leaves
  the reconcile list: recorded; reverted; the row gone; given up after `RECONCILE_MAX_CYCLES` (unchanged, with its alert; the
  order is released as before, so its hold cannot stay); handed to a leg's boot search (which records it from the logs and
  stores its own state, goal 168c); or when the boot reconcile's own path takes the order.
- **Fields of a hold** (nothing else): `orderId`, `chainId`, `txHash`, `orderNonce`, `atIso`, `kind` (`fill` or `receipt`),
  `execAddress`, `nextBestOut`, `nextBestSource`. No wallet, no signature, no secret (the first test checks the keys and that
  no signature or token is in the text). **`orderNonce` is the order's signed nonce** (`order_data.nonce`, the one the order
  hash commits to): the transaction's own nonce is chosen inside viem's `writeContract` and the keeper never knows it;
  reading it would be one more RPC call per send. `atIso` is the hold's own time, which the fill write records as
  `updated_at` and `dca_last_exec`, as the process that held it would have.
- **At boot.** A new process loads the file at its first cycle, after the pending alerts and before the boot reconcile, the
  reconcile, any unlock and any send. Each hold goes back on the reconcile list and is recorded through the existing fill
  write (`patchFillRow`: someone else's status kept), at most once. Nothing is sent or signed for it. While a boot lookup
  still looks at its row (the executing rows', or the marked rows'), a loaded hold waits. A fill that lookup finds is
  recorded by origin/main's path, whose entry takes the hold's place, and a fill recorded from the file is never handed to
  the lookup's path again (`settledFromFile`, one line). A stored hold of the same order but another transaction (only a
  second sender can make one) goes back on the list after the boot's entry and is settled in its turn.
- **Bound.** One hold per order (the list is keyed by order, and a held order is never sent again until it leaves), so at
  most one per live order of the chain: 2,400 at the creation ceilings (2,000 trusted + 400 untrusted), `HELD_FILLS_MAX`. A
  hold past it is not stored (one line; it lives in memory, as before). A file over 2 MiB is not read: the size is checked
  on the opened descriptor before any byte is read (2,400 holds take about 1.1 MB). At load, a hold older than 7 days is
  reported once (`held-fill-dropped`) and dropped.
- **A file it cannot use** (too large, not JSON, not a hold file, not the keeper's own: a link, another owner, a second
  name). One line, and one alert, `held-fills-unreadable`, through the durable path of the leg alerts (pending on disk,
  retried, a mark once Telegram answers OK; its id is the reason and the file's inode, size and time, so the same file is
  reported once). Nothing is loaded from it, the keeper starts, nothing is sent because of it. Entries that are not holds:
  not loaded, one line, one alert, the file rewritten without them. A file that is not the keeper's own is never written
  through (a hold then lives in memory, as before, with one line).

### Changed expectations (named in capitals in each file)

- `basket-leg-chain-count.test.mjs` A6: ONE count read at the restart's first cycle (was two: the catch-up's, then the
  reconcile's). The hold is recorded from the file before the catch-up, and the complete leg is not read again.
- `boot-reconcile-marked.test.mjs` "49 hours": the marked read's own bound is unchanged, and the test now proves it without
  the file. A new test beside it: WITH the file, the same fill is recorded (was: not recorded).
- `cancel-respected.property.test.mjs` and `cancel-respected.seeds.fixture.mjs` `propertySeeds`: NO FILL LOST AT ALL (was: none
  but a fill held for a cycle a restart took, P-1).
- `cancel-respected.property.fixture.mjs` `compareRuns`: a seed whose restart loads a hold. It is compared whole with the
  load's line taken off when the boot's own path took the fill as on main (`heldSame`). Otherwise it is compared up to that
  restart, from a snapshot the fixture takes at every restart (`heldCut`), and every fill the file held then must be
  recorded at the end (`heldRecorded`; `heldMainLost`: those main never records). The differential tests total them, and the
  340-seed one asserts `heldSame > 0` (a control). After such a restart the differential compares nothing; the property's
  checks still hold there.

### Edge case
- A `counted` reconcile (a leg's fill the row already counts) writes no patch. It cannot clear the mark either (§2).
- A hold given up after 20 cycles leaves the file with its list entry: that is not proof the transaction will not land
  (the alert says so, as before). Keeping it on disk while the order is released would hold a released order at the next
  boot.

### Runs (commit 1)
- Keeper suite on the work tree, Node 22.23.5, before the changes above were finished: 3757 tests, 6 failed. The failures
  were the source guard (my first log line printed `err.code`: now `errorName` only), the two changed expectations above
  (A6, 49 hours), and the three differentials (seeds 80, 378, 450: holds loaded at a restart, now counted).
- `held-fills-persisted.test.mjs`: 15 tests, 1 failed on its first run (my test read the restarted process's log as the
  whole machine's; fixed in the test), then 15/15.
- PR #796's property and differentials on this tree: 7/7 (numbers in evidence 5).
- Keeper suite on the commit 1 tree, Node 22.23.5: 3758 tests, 3756 pass, 0 fail, 2 skipped (as on main), 343 s.

### Concern
- The hold file is per machine. A keeper moved to another host loses the holds of the old one (the mark-based boot
  lookup, unchanged, still finds those with another party's status within 48 h).

## Feedback — commit 2, §2: the receipt-unavailable mark is cleared when its fill is recorded

**Choice: cleared in the same write.** `reconcile.js` adds `last_infra_miss_reason: null, last_infra_miss_at: null` to the
fill write when the row it has just read (the reconcile's own fresh read, no extra request) carries
`last_infra_miss_reason = receipt-unavailable`. The other option, comparing the boot's lookup against the hold's own time,
was not taken: it leaves the marks on the rows, and each one still takes a place in the boot read's limit of 100 for
48 hours. One write covers both recorders, the process that held the fill and the boot, because both record through
`reconcileEntry`. A mark of another kind (`rpc-transport`, `unfunded:*`) is not touched. On a database without the two
columns, `patchOrderRow` sends the patch without them, as it already does for the retry-state columns.

Tests, `receipt-mark-cleared.test.mjs` (7). In every world the keeper's clock moves 5 ms at each read (`Date.now()`,
`new Date()`), so time passes inside a cycle: the Auditor's gap. The shared fixture's clock is unchanged; the test
redefines `clock.now` on its own loaded executor.
- The fill write carries the clearing, and `dca_last_exec` is the hold's time. Control: the mark is later than the hold
  (the clock moved inside the cycle).
- R2-1: the fill is recorded by the same process, then someone else's status, then a restart an hour later. The row is
  not looked up again, `dca_last_exec` is not written again, and there is no "is recorded now". CONTROL: with the mark put
  back, as 465e46c8 leaves it, the restart does all three. That is R2-1 reproduced.
- The boot records it (the held-fills file moved aside, so only the marked read can find it). The boot's write clears the
  mark, and a second restart an hour later does not look the row up again.
- 100 Limit orders recorded after an unread receipt, plus one fill lost under someone else's status whose mark is the
  oldest. A new process finds the lost one. CONTROL: with the 100 marks put back, it is pushed out of the read.
- A mark of another kind is not cleared by a fill write.
- Planted fault (the clearing line removed, in a scratch copy): 4 of the 7 fail (the four above that are not controls).

**The differential now sees it (CHANGED EXPECTATIONS, in capitals in each file).** Main 20e1d1a5's frozen copy had no
`reconcile.js`, so main's keeper imported this tree's, and the differential compared §2 with itself. A probe measured
42 clearing writes in 31 of the 540 seeds, with the differential green and blind. `fixtures/main-20e1d1a5/reconcile.js.txt`
is now main's text, made by `git show 20e1d1a5:…` (sha256 9359e814…, the same at 465e46c8, 15,186 bytes). The closure is
unchanged: its two importers, `boot-reconcile.js` and `executor.js`, are already copied.
- `cancel-respected.property.fixture.mjs` `compareObservables`: the two null keys are taken off a fill write
  (`markClears`), only for an order this run marked earlier (asserted); the row's two columns are compared as main's
  (`rowsCleared`); main never clears a mark (asserted). Main 20e1d1a5 has no marked read, so nothing else follows from
  it there. The 340-seed differential asserts `markClears > 0` and `rowsCleared > 0` (a control).
- `status-kept.test.mjs` [184 C2] "during the receipt wait": THE MARK IS WRITTEN, THEN CLEARED BY THE FILL WRITE (was:
  still on the row at the end).
- `main-copy.test.mjs` [184]: A COPY OF A MODULE GOAL 187 CHANGES IS NOT THIS TREE'S TEXT EITHER (it was "equal unless
  marked [goal 184"). A new [187] test: every keeper module goal 187 changes that main's keeper imports has main's copy,
  except two, each argued by its own check. `rpc-auth.js`: main never passes `readOwnedState` a third argument (checked
  on main's copies). `basket-prices.js`, §3: both sides use this tree's copy on purpose (evidence 3).

### Site side (read only; `src/` untouched)
- No page reads the two columns: no `.tsx` under `src/` names them.
- `src/app/api/orders/order-read-columns.ts:15-17` returns them to the order reads (PR #791). Its comment, "No fill clears
  them: a reader must not take an old one as current", is now partly untrue: a recorded fill clears a
  `receipt-unavailable` mark (other reasons are still never cleared). The advice still holds. A one-line follow-up for the
  owner, outside this goal (`src/` is out of scope).
- `src/lib/keeper-health-monitor.ts:266-280` (`/api/monitor/keepers` `infraMissOrders24h`) counts LIVE orders
  (`active`/`executing`) with `last_infra_miss_at` in the last 24 h. A live DCA order whose lost receipt is later recorded
  now drops out of that count. The number the monitor shows can be lower than before, by the misses whose fill was found.
  Unfunded legs (`unfunded:*`) are not affected.

### Edge case
- A reconcile that ends `counted` (a leg's fill the row already counts) writes no patch and so does not clear the mark.
  The count that already took the fill wrote a later `dca_last_exec`, so the mark is not later than the last fill and
  the row is not looked up again. It does still hold a place in the 48 h read until it ages out. Not changed.

### Runs (commit 2)
- `receipt-mark-cleared.test.mjs`: first run 2/6, because my test worlds had no swap API (a DCA fill builds its route
  there; fixed in the test). Then 6/6, then 7/7 with the boot case.
- PR #796's differentials on the §2 tree with main's `reconcile.js` still unfrozen: 5/5, blind (above). Frozen, before the
  accounting: the 340-seed one failed at seed 9 (the fill write's two keys). With the accounting: property and
  differentials 7/7, `markClears` 22 + 6 + 10.
- `main-copy.test.mjs`: 4/4.
- Keeper suite on the §2 tree, Node 22.23.5: 3766 tests, 3761 pass, 3 fail, 2 skipped, 340 s. The 3 are
  `status-kept.test.mjs` [184 C2], "during the receipt wait", cancelled / expired / failed. Their point expected the mark
  still on the row after the reconcile recorded the fill: the behaviour §2 changes. CHANGED EXPECTATION, in capitals in
  the file: the mark is written during the attempt (checked in the request log), and at the end both columns are null.
  Then `status-kept.test.mjs` 44/44. The rest of the suite was green on the same tree. The final verify runs it whole.

## Feedback — commit 3, §3: the basket's own-feed read allows FUTURE_SKEW_SEC

`basket-prices.js` imports `FUTURE_SKEW_SEC` from `price-sources.js` (300 s, the constant `isFresh` uses: imported, not
copied). `readRoundPrice` takes a `futureSkewSec` (default 0), and `readOwnFeed` passes `FUTURE_SKEW_SEC`. A round up to
300 s ahead of the keeper's clock is now read; 301 s is still refused. A new test checks that the own feed takes
exactly the rounds the ordinary path's `isFresh` takes on the future side (0, 1, 299, 300, 301, 302 and 3,600 s ahead).

**The peg read is unchanged.** It shares `readRoundPrice`, and the file's header said the peg feed "gets the own feed's
round checks". The spec says "nothing else in the basket decision changes". Giving the peg read the skew too would price
a pegged leg (EURC) whose peg round is 1 to 300 s ahead, where it now gets no price for that tick: a different decision
change from the one the spec names. So the peg read still passes 0, and the header now says so. **For the owner:** if
the peg read should get the skew as well, that is one argument (`futureSkewSec: FUTURE_SKEW_SEC` in `readPegFeed`) and the
`basket-prices.test.mjs` line "from the future" (now commented "unchanged").

**Which decisions change, with numbers.** A stable leg whose own round is 1 to 300 s ahead of the keeper's clock is now
priced by its own feed, with bandAdd = its deviation threshold. Before, it fell to the quorum price with bandAdd 0.
Measured with the basket plans of `leg-followups-differential`'s basket half (round age 0, the market moving each tick),
each tree run alone, entirely from its own folder, the stable leg's every decision paired before (commit 2) and after
(commit 3):

| clock | seeds | stable-leg decisions | quorum → own feed | own → own | no price → priced | own → quorum | picks changed | legs bought before / after |
|---|---|---|---|---|---|---|---|---|
| real | 1-100 | 1,469 | 0 | 1,469 | 0 | 0 | 0 | 1,325 / 1,325 |
| real | 200-260 | 918 | 0 | 918 | 0 | 0 | 0 | 822 / 822 |
| real `Date.now()` steps 700 ms per read | 1-100 | 1,469 | 618 | 851 | 0 | 0 | 0 | 1,325 / 1,325 |
| same | 200-260 | 918 | 412 | 506 | 0 | 0 | 0 | 822 / 822 |

Every decision that changed was priced by the quorum before, so none was "no price" before. In these plans no pick
changed and the same legs were bought: the band test came out the same with bandAdd 0.003 as with 0. Not exhaustive: a
leg whose quorum and own prices sit on either side of the band edge would be picked differently. **A corner the spec's
sentence does not cover, stated with a test** (`basket-prices.test.mjs` "[187 §3] the stable, its own round ahead"): with
NO quorum (DefiLlama and CoinGecko absent or apart), a stable leg whose own round is 1 to 300 s ahead is now priced by its
own feed, where it had no price. That is what the own feed already did for a round of age 0: it never needed the quorum.
The round it reads is one the ordinary path's Chainlink source also accepts (the same feed, the table's, and the same
constant), but the quorum as a whole would not have priced that leg. No leg in the measured plans was in that corner (the
fake API always answers).

**P-2: the stepping-clock table.** A preload (`--import`, scratch, outside the repo) makes the real `Date.now()` step 700
ms per read. The keeper's own clock (`executor.js`'s FakeDate) is untouched, and the shared fixture's clock is not
changed. Only `executor.js` gets the fake clock; `basket-prices.js`'s `nowSec` and the fake feed's round stamp both read
the real `Date.now()`. That is P-2's root: main runs first, head second, and a second boundary falls between `nowSec()`
and the feed's stamp on one run and not the other. "Before" is commit 2, whose `basket-prices.js` is 465e46c8's.

| differential (head vs its main) | seeds | before | after |
|---|---|---|---|
| `leg-followups-differential` (unmodified, vs 08c697db), basket half | 1-100 | fails at seed 1: leg 2's source `chainlink-own-feed` (bandAdd 0.003) on head, `quorum` (bandAdd 0) on main, ticks -1 and 0 of baskets b, c, d | 0 differ: passes, 300 baskets, 1,325 fills, everything identical (ordinary half identical too) |
| same | 200-260 | not measured | not measured |
| cancel differential (`compareRuns` per seed, a scratch probe, vs 20e1d1a5) | 1-100 | 0 | 0 |
| same | 200-260 | 0 | 0 |

- `leg-followups-differential`, seeds past the first and 200-260: the probe that would count them was refused by the
  command guard (above). The unmodified test stops at its first differing seed and runs 1-100 only. Indirect evidence for
  200-260, not the asked measurement: in the after tree's own run under the same clock, none of the 918 stable-leg
  decisions of seeds 200-260 fell to the quorum (table above), and both sides of that differential use this tree's
  `basket-prices.js`.
- The cancel differential shows 0 before as well. Its fixture stamps every round 60 s old (`ROUND_AGE_SEC`, goal 184b's
  workaround for this very flake), and a 700 ms step would need about 86 reads between `nowSec()` and the stamp to beat
  it. The probe's runs do real work: 25 to 120 ms each, sends, fills and journal rows as under the real clock (checked on
  seeds 1-6 under both clocks).
- A first version of the decisions probe was wrong and is not used: `loadExecutor({ source })` resolves the executor's
  `./` imports from the fixture's own folder, so its "before" ran the after tree's `basket-prices.js` (0 changes under
  any clock). The table above comes from one process per tree, each from its own folder.

### Changed expectations
- `basket-prices.test.mjs` "accepted up to maxStaleness…": A ROUND UP TO FUTURE_SKEW_SEC AHEAD IS READ; 301 S IS REFUSED (was:
  one second ahead refused).
- `cancel-respected.property.fixture.mjs`: its comment on the 60 s round age now says the root is fixed. The age itself is
  unchanged.

### Runs (commit 3)
- basket tests (`basket-prices`, `basket-peg`, `basket-step`, `basket-cycle`, `basket-decision-age`, `main-copy`): 73/73.
- Keeper suite on the §3 tree, Node 22.23.5: 3768 tests, 3766 pass, 0 fail, 2 skipped, 340 s.
- The stepping-clock runs and the decision dumps above (scratch archives of commits 2 and 3, `git archive`).

## Feedback — commit 4, §4: backfill-execution.mjs and a row that is no longer active

For a row read `cancelled`, `expired` or `failed` (`STATUS_KEPT_ON_FILL`), the order patch (`computeOrderPatch`'s, which
never carries a status for such a row; `status` and `executed_at` are also taken off explicitly) is sent as
`PATCH orders?id=eq.<id>&status=eq.<the status read>&select=id`. One row changed: `status kept: <status> (the count is
written without the status, on the status read)`. None (the status changed since the read): the status is read again
and printed (`status kept: <now> (read again; …)`), and nothing else is written. A row read `active`/`executing` is
handled as in round 2. The dry run says, before anything is written, `(the row is <status>: the patch is written without
a status, only on a row still <status>)`. The runbook: § 11's `basket-leg-fill-unrecorded` row (the recovery commands) says
what the operator sees, and § 9's `reconcile-unresolved` row points to it.

Tests, `backfill-chain-rpc.test.mjs` "[187 §4]" (5, against the stub server, the CLI as the operator runs it):
cancelled / expired / failed, `dca_executed` 1 → 2 in a PATCH without status on `status=eq.<it>`, the status kept, both
lines printed, the execution row once. Read cancelled then made active before the PATCH: the row not written, `status kept:
active (read again; …)`. CONTROL: read active, as round 2. The stub parses `status=eq.` now; before, it read any condition
other than `in.(…)` as none and always hit.

### Changed expectation
- `backfill-chain-rpc.test.mjs` [184b §4]'s third case, "a row read already cancelled: nothing written to it", is MOVED to
  [187 §4] AND CHANGED: THE COUNT IS WRITTEN (1 → 2), WITHOUT A STATUS, ON `status=eq.cancelled`.

### Edge case
- `dca_last_exec` follows `computeOrderPatch`'s existing rule: written only when the row has none, for every status. A
  cancelled row with fills recorded keeps its older `dca_last_exec` after a backfilled later fill. The keeper's own fill
  write sets it to the fill's time. Not changed (the rule is round 1's, against regressing it on an out-of-order backfill).
- `executed` (a row the keeper completed) is not in the list: such a row is handled as before (no write, "status kept").

### Runs (commit 4)
- `backfill-chain-rpc.test.mjs` + `backfill-execution.test.mjs`: 65/65. Runbook tests (`runbook-basket-section`,
  `runbook-scan-section`, `runbook-rpc-inventory`, `basket-leg-alert-storable`, `basket-stopped-leg`, `redact`,
  `redact-s6-schemeless`): 100/100.
- Keeper suite on the §4 tree, Node 22.23.5: 3772 tests, 3770 pass, 0 fail, 2 skipped, 346 s.

## Feedback — commit 5, §5: every keeper database request has a time limit

`supabaseFetch` (executor.js) sends `signal: options.signal ?? AbortSignal.timeout(DB_REQUEST_TIMEOUT_MS)`, 15 s. A caller's
own signal is kept: the scan's page reads (10 s, `SCAN_READ_TIMEOUT_MS`), the freeze read, the basket adapter's calls (the
coordinator's `CALL_TIME_LIMITS_MS` through `basket-wiring.js:564-565`, 10 s; `publishBasketCapable` its own). Every other
request, every write and the reads made while a fill is recorded included, now has 15 s; before, none had a limit. A
request that runs out of it throws a `TimeoutError` (`outcomeUnknown(err)`: `TimeoutError` or `AbortError`).

Each status-moving caller already caught a thrown write. Where its log line said the write was NOT made ("NOT marked", "NOT
released"), a timed-out write now says "timed out, its outcome unknown … read again next cycle" instead: route_not_committed,
the expiry, unexecutable_token, the stale-lock release, and the leg search's lock (`was not locked …` → `its lock … timed
out, its outcome unknown`). Their other behaviour is unchanged: nothing is forgotten, and the next cycle reads the row as
the database holds it. A refused or failed (non-timeout) write keeps its old line.

Fake database: two new faults, `"timeout"` (the limit ran out before the write landed: nothing written) and
`"landed-timeout"` (written, then the limit ran out before the answer). Both throw the DOMException `AbortSignal.timeout`
gives, without waiting 15 s.

Tests, `db-write-timeout.test.mjs` (23). First: one cycle that locks, sends and records has no request without a limit;
`AbortSignal.timeout` is spied: the writes get 15 s, the scan's reads 10 s, nothing above 15 s. Then each status-moving
write, timed out before and after it lands (2 × 11):

| caller | what the test holds after it |
|---|---|
| `lockOrder` (the path) | nothing sent that cycle; later sent once, executed, one execution row, no miss counted |
| `patchFillRow` (the fill write, a DCA) | one execution row, `dca_executed` 1, never sent again, no miss counted |
| `updateOrderStatus` (the freeze's unlock) | nothing sent while frozen, no miss, not failed; sent once after |
| `moveOrderStatus` with the record (a mined revert's miss) | misses counted ≤ sends; the row active, not left executing |
| the on-chain cancel's move | cancelled, one alert, never sent |
| `unlockStaleOrders` | released, sent once, executed |
| `expireOverdueOrders` | expired, never sent |
| `failRouteNotCommitted` | failed / route_not_committed, never locked or sent |
| `failUnexecutable` | failed / unexecutable_token, never sent; the trusted row untouched |
| `lockOrder` (the leg search, chain ahead by 2) | nothing sent, both fills recorded once in chain order, the row active, the line says "outcome unknown" |
| `setBasketStatus` (every leg complete) | completed; written again only when it had not landed (1 PATCH after a landed one, 2 otherwise); no leg sent |

Every test of the eleven also asserts no line says a timed-out write was not made.

### Changed expectations (named in capitals in each test)
- `scan-visibility-cycle.test.mjs` "only the scan's reads carry the 10 s limit": IT ASSERTED THAT WRITES AND THE READS MADE
  WHILE A FILL IS RECORDED CARRY NO TIME LIMIT. NOW IT ASSERTS THAT THEY CARRY ONE.
- `execution-path-unchanged.test.mjs`: `supabaseFetch` WAS PINNED TO origin/main's TEXT BYTE FOR BYTE. NOW IT IS main's PLUS
  EXACTLY ONE LINE, THE DEFAULT SIGNAL: the test removes that line and compares the rest with main's, byte for byte, as the
  file already does for `patchOrderRow`. The suite run below found this pin (its only failure).

### Edge case
- `failUnexecutable` landed-then-timed-out: the row is failed in the database but `stats.failedUnexecutable` (the scan
  line's `failed_unexecutable=`) is not counted for it, because the keeper did not see the write land. It is a counter
  only: the row is never asked again (it is no longer active).
- Not changed: `backfill-execution.mjs` and `list-missing-fills.mjs` each have their own `supabaseFetch`, with no limit.
  They are operator scripts run by hand, outside the keeper process, and §5 names the keeper's `supabaseFetch`. A hang
  there happens in front of the operator, who can stop it. A limit there would make a write's outcome unknown for the
  operator to handle, and those scripts' messages do not yet say so. This is for the owner to decide.

### Test gap (closed)
- No test had made the leg search's lock (`executor.js` `legFillsFromChain`, `lock: true`) fail at all. Now 2.

### Runs (commit 5)
- `db-write-timeout.test.mjs`: 23/23 (its first two runs: 0/15 with `setTimeout` mocked, since the cycle waits on a real one;
  then 9/15. The 6 failures were the four "NOT marked / NOT released" lines a timed-out write printed (now "outcome
  unknown") and the test's own cancel setup (now the fixture's `cancelOnChain`)).
- Neighbouring files (`scan-visibility-cycle`, `own-refusals-cycle`, `scan-untrusted-cycle`, `restart-reconcile-cycle`,
  `basket-db`, `boot-reconcile-marked`, `basket-step-slow`): 129/129.
- Keeper suite on the §5 tree, Node 22.23.5: 3795 tests, 3792 pass, 1 fail, 2 skipped, 341 s. The failure was
  `execution-path-unchanged.test.mjs` "the functions the path calls are origin/main's, byte for byte" › `supabaseFetch`
  (the pin above). After its change, that file: 20/20. The rest of the suite is unchanged since that run.

## Feedback — commit 6, §6: runbook words

`docs/Runbooks/EXECUTOR-OPERATIONS.md` § 9:
- R2-2: the `order-cancelled-on-chain` row, after "a machine never sends two for one order", gets one sentence. A
  Telegram that delivers but answers late (no answer in 10 s) is taken for a send that hung, so it gets the alert again;
  § 11's caveat on the leg alerts' pending file holds for this alert too.
- The held-fills file (§ 1): a new **Held fills (goal 187)** bullet under "Stops, restarts and the order in flight" covers
  what is held, the file and its bounds, when a hold leaves it, the boot line, and that nothing is sent or signed for a
  hold. It also says never to remove or edit the file to silence an alert. Two alert rows were added, `held-fill-dropped`
  and `held-fills-unreadable` (what each means, what to run), and both kinds join the "never held back" list. Their texts
  already pointed at § 9.
- The mark (§ 2): the Boot bullet's marked-rows lookup says the fill's record clears the mark, so a recorded fill is not
  looked up again and does not count against the 100.

Test: `runbook-scan-section.test.mjs` "[187 §6]". The held-fill kinds are read from executor.js's constants and each must
have a row in § 9; § 9 must name the file; the cancel row must point at § 11's caveat, which must exist in § 11.

## Verify runs

- **Run 1**, on `0d03d70c` (§6), Node v22.23.5, load `{ 2.52 3.35 3.70 }` at 2026-12-18T22:41:24Z (gate self-tested first:
  15.66 → wait, 9.5 → start), nothing else of mine running: **FAIL (1 failed)**. `suite` FAIL, 13812 passed, 2 failed. Both
  failures were in `scripts/orders/production-columns.test.ts` ("every request on orders could be read from the code" and
  "[158b §6] that test reads the keeper folder only…"), each with `kept has no declaration at
  contracts/order-engine/executor/backfill-execution.mjs:343`. Every other check passed: lint-delta +0/+0, tsc, build,
  v1-css, v1v2-parity 126/126, rpc-budget 36/36, CodeQL new 0 (head 4, base 4), keeper on Node 20 and 22 3794/3794 each.
  **The cause was mine (§4):** the root check reads every request body sent to `orders` from the code, to hold it to
  production's columns, and it follows a spread but not a destructuring rest. §4's body was `const { status, executed_at,
  ...kept } = orderPatch`. I had run only the keeper's tests for §4, not this root vitest file.
- **Fix** (attempt 1, its own commit): `kept` is built as `{ ...orderPatch }`, and then `status` and `executed_at` are
  deleted. The request is the same. `production-columns.test.ts`: 25/25. `backfill-chain-rpc` + `backfill-execution`:
  65/65.
- **Run 2**, on `f8aac53c` (the fix, the last code commit), Node v22.23.5, load `{ 1.73 4.15 4.67 }` at 2026-12-18T23:05:26Z.
  Before it: the gate self-tested again (15.66 → wait, 9.5 → start); origin/main fetched again (465e46c8, nothing to merge);
  §4's planted fault on `f8aac53c` (the same 4 tests kill it); nothing else of mine running. Result: **PASS**.


## Evidence (goal 187: 1-7)

Commits (all SSH-signed, `G`): §1 `6b2cf3ac`, §2 `871b4590`, §3 `886a41be`, §4 `61b1c620`, §5 `600eb354`, §6 `0d03d70c`,
the §4 fix after verify run 1 `f8aac53c`, then this FEEDBACK commit. Base: origin/main 465e46c8 (fetched again before the verify: unchanged, nothing to merge).

**1. §1.** The file is `~/.teraswap-keeper/held-fills-<chain>.json` (0700 folder, 0600 file, never through a link). Each hold
holds `orderId`, `chainId`, `txHash`, `orderNonce` (the order's signed nonce), `atIso`, `kind`, `execAddress`, `nextBestOut`
and `nextBestSource`, and nothing else. The bound is one hold per order, at most 2,400 (`HELD_FILLS_MAX`, the creation
ceilings 2,000 + 400). A file over 2 MiB is not read. A hold older than 7 days is dropped, with alert `held-fill-dropped`.
Counts of fills lost (scratch probes; the committed seed tests were refused by the command guard, see "Command guard
refusals"):

| check | 465e46c8 (before) | this tree (after) | main 20e1d1a5 |
|---|---|---|---|
| P-1, seeds 6001-6400 | 8 fills lost | 0 | 9 |
| P-1, seeds 6001-6700 (300 new) | 16 | 0 | 18 |
| R2-3's shape (the mark's write fails, 20% database faults), seeds 7001-7200 | 76 fills in 58 of 200 seeds | 0 of 200 | 65 fills in 55 seeds |

In the committed tests, `held-fills-persisted.test.mjs` (15) covers P-1 and R2-3 case by case, with controls, and the
property's rule on 540 seeds is now "no fill lost at all".

**2. §2.** `receipt-mark-cleared.test.mjs` (7). The keeper's clock moves 5 ms at every read, so time passes inside a cycle:
the mark is later than the hold. The fill write clears the mark in the same request, so the next restart, an hour later,
does not look the row up, does not write `dca_last_exec` again, and logs no "is recorded now". CONTROL: with the marks put
back, R2-1 is reproduced. 100 cleared rows leave the boot read's limit free for the lost one.

**3. §3.** The decisions that change: a stable leg's own round 1-300 s ahead now prices it by its own feed (bandAdd its
threshold) instead of the quorum (bandAdd 0). Under a clock stepping 700 ms per read: 618 of 1,469 decisions (seeds 1-100)
and 412 of 918 (200-260) went quorum → own feed. Under the real clock: 0. In both, 0 went from no price to priced or own →
quorum, 0 picks changed, and the same legs were bought. Stepping clock, P-2: `leg-followups-differential` 1-100 failed at
seed 1 before and passes after (0 differ). Seeds 200-260 of it and a count past its first differing seed: not measured (the
probe was refused). Cancel differential: 0 → 0 on both ranges (its 60 s round age masks the flake). The tables are in §3
above.

**4. §4-§6.** §4: a row read cancelled, expired or failed gets `dca_executed` 1 → 2 in a PATCH without `status`, on
`status=eq.<it>`, with "status kept: <status>" printed; a status changed since the read is not written. §5: every database
request now has a limit (15 s, or the caller's own), and each of the 11 status-moving writes timed out before and after it
lands ends where the order belongs (23 tests). §6: runbook § 9 has the held-fills bullet, both alert rows, the cleared
mark, and R2-2's sentence pointing to § 11's caveat (a late Telegram gets the alert again).

**5. Property and differential of PR #796** (on `0d03d70c`, 10/10, 48 s):
- Property, 340 seeds: this tree 0 statuses overwritten, 0 sends after a cancel (row / chain / basket), 0 fills lost, 0 rows
  left executing, 0 chain cancels open (`chainCancelNeverAsked` 5, as on main). Main
  20e1d1a5: 70 overwritten, 87 / 0 / 2 sends after a cancel, 6 fills lost, 38 chain cancels open.
- Property, seeds 341-440 and 441-540: this tree 0 violations on each; main 21 + 22 overwritten, 1 fill lost.
- Differential, 340 + 100 + 100 seeds: identical to main except the counted differences. Held: `heldSame` 6 + 1 + 0,
  `heldCut` 6 + 1 + 4, `heldRecorded` 6 + 1 + 4 (`heldMainLost` 5 + 1 + 2). Mark clears: `markClears` = `rowsCleared` =
  22 + 6 + 10.
- `leg-followups-differential`: the ordinary half (320 orders, tables absent and present) and the basket half (300 baskets,
  1,325 fills) are identical to 08c697db.

**6. One planted fault per section, each killed** (`git archive` copies of `0d03d70c` in the scratchpad, one at a time):

| fault | killed by |
|---|---|
| §1 a hold not written to the file | `held-fills-persisted`: 5 claims (on disk at once; recorded by the next process; status kept; never twice; a hold beside a link). Its 2 CONTROLs also fail, in their setup (the file they move aside does not exist), not in their claim: 7 in all |
| §2 the clearing line removed | `receipt-mark-cleared`: the 4 that are not controls |
| §3 the own feed back to 0 s of skew | `basket-prices`: 3 (the 300/301 s bounds, the `isFresh` match, the stable ahead) |
| §4 the `&status=eq.` condition dropped | `backfill-chain-rpc` [187 §4]: 4 (cancelled, expired, failed; read cancelled then made active); planted again on `f8aac53c`: the same 4 |
| §5 no default limit | `db-write-timeout` (no request without a limit) and `scan-visibility-cycle` (writes limited) |
| §5 a timeout read as "not written" | `db-write-timeout`: 10 (the stale-lock release, expiry, route, unexecutable and leg-lock cases) |
| §6 the late-Telegram sentence removed / the `held-fills-unreadable` row unnamed | `runbook-scan-section` [187 §6], each |

**7. Verify.**
Run 1 on `0d03d70c` was red on one check, caused by my §4 code; the fix is in its own commit (above, "Verify runs").
Run 2 on `f8aac53c`, `node -v` = v22.23.5, `caffeinate -i scripts/agent-verify.sh --codeql --keeper`:

```
=== EVIDENCE ===
branch: fix/keeper-held-fills-and-followups @ f8aac53c (base origin/main @ 465e46c8)
suite:       PASS 13814 tests passed, 0 failed, 659 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1382 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:3794-pass/0-fail/0-cancelled node22:3794-pass/0-fail/0-cancelled
diff --stat origin/main...HEAD: 25 files changed, 2165 insertions(+), 53 deletions(-)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-held-fills-and-followups
RESULT: PASS
=== END EVIDENCE ===
```

Compare link: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-held-fills-and-followups. No PR action
was taken: the owner opens it as a Draft (Auditor required).

### NOT verified
- Whether Arbitrum One nodes answer a read 480 blocks back (the cancel read's depth): no RPC was called.
- P-1 and R2-3 as committed seed tests: the command guard refused the command that wrote them. The counts above come from
  scratch probes (`propertySeeds`, P-1 6001-6700 and R2-3's shape 7001-7200, run by hand).
- `leg-followups-differential` under the stepping clock on seeds 200-260, and how many seeds differ past the first: the
  probe was refused.
- Whether a real PostgREST write that times out at 15 s has landed. The fake database models both cases ("timeout",
  "landed-timeout"); production was not called. Whether any ordinary write takes longer than 15 s in production: not
  measured.
- The held-fills file across a real pm2 restart on the keeper's host (`pm2` is owner-only): only the fixture's restart.
- `backfill-execution.mjs` §4 against a real database: only the stub server.
- The site: `src/app/api/orders/order-read-columns.ts:15-17`'s comment ("No fill clears them") is now partly untrue, and
  `/api/monitor/keepers` `infraMissOrders24h` can read lower (§2 above). `src/` is out of scope and not changed.

## Round 1b — CI `full-suite` timeout in `production-columns.test.ts` (test only)

- [x] Measure first (branch and origin/main). [x] Collect the keeper folder once at file level. [x] ONE verify, push.

**Cause, partly confirmed.** The time in `:178` and `:184` is each test's own `collectOrdersColumns(KEEPER_SOURCES)`. **The
branch did not measurably slow it here:** main is within a few percent (table below), although the keeper folder grew from
1,028,970 to 1,054,738 bytes. Parsing is about 33 ms of the ~430 ms call; the rest is the collector's walk, the same on
main, so no STOP and the collector is untouched. My reading, not measured: the CI runner passes 5 s because of its own
speed and the parallel suite, and main had the same exposure.

**Change** (`76ee0e91`): `KEEPER_COLLECTED` beside `ALL_SITES`; `:178` and `:184` use it. No assertion changed, no timeout
added or raised. No command-guard refusal.

**Reads beyond the list:** the `run-goal` skill text; a grep of `executor.js`'s `orders?` requests, to plant the control
fault. That fault (`basket_id=is.null` in one query) was planted only in my own detached worktree used to measure
main, checked out at `76ee0e91`, then reverted and the worktree removed: nothing under `contracts/` changed on this branch.

**1. Durations, five runs each** (Node v22.23.5; the file alone, `--reporter=verbose` added to print each test):

| | `:178` ms | `:184` ms | vitest `import` s (file level) | total s |
|---|---|---|---|---|
| before, branch `529c7d05` | 982 971 989 1008 979 | 975 961 982 996 975 | 5.09-5.23 | 7.21-7.42 |
| before, main `465e46c8` | 967 976 957 964 963 | 969 959 941 957 966 | 5.16-5.22 | 7.25-7.42 |
| after, `76ee0e91` | 0 0 0 0 0 | 0 0 0 0 0 | 6.15-6.26 | 6.32-6.42 |

Scratch script, collector called directly, five processes per tree (load about 15, left from the runs above):
`SOURCES` 2,086-2,222 ms branch, 2,136-2,279 main; `KEEPER_SOURCES` first call 424-455 ms branch, 422-432 main.
Control run with the planted fault: `:178` fails, the other 24 pass.

**2. `git diff --stat 529c7d05 HEAD`:** `scripts/orders/production-columns.test.ts` (+6 −3) and this file. Nothing else.

**3. Verify**, the only run: `caffeinate -i scripts/agent-verify.sh --codeql` on `76ee0e91`, base origin/main `465e46c8`,
`node -v` v22.23.5, started 2026-12-19T15:42:42Z at load 8.67 (gate tested first: 15.66 wait, 9.5 start). **PASS:** suite
13814/0 (659 files), lint-delta +0/+0, tsc 0, build, v1-css, v1v2-parity 126/126, rpc-budget 36/36, CodeQL new 0; keeper
skipped (not requested, no keeper file changed).

**NOT verified:** the time on the CI runner, where the file-level collection now also carries the keeper call.
