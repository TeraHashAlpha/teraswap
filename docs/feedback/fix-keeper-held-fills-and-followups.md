# Feedback — fix/keeper-held-fills-and-followups (goal 187)

Keeper follow-ups of PR #796 (keeper respects a cancel; audits A127 and A127b). Specification:
`~/Desktop/teraswap-architect-pack/goals/187-details.md` (binding). Branch cut from origin/main 465e46c8. Model: Opus 5.5.
Commits are listed by their short SHA in the evidence below.

## Checklist

- [ ] 1. Held fills are persisted in the keeper's own state folder and settled at boot (§1, P-1 and R2-3).
- [ ] 2. The receipt-unavailable mark is cleared when its fill is recorded (§2, R2-1).
- [ ] 3. The basket's own-feed read uses the ordinary path's `FUTURE_SKEW_SEC` (§3, P-3 and P-2).
- [ ] 4. backfill-execution.mjs advances the count of a row that is no longer active, without touching its status (§4).
- [ ] 5. Every keeper database request has a time limit (§5).
- [ ] 6. Runbook words; property, differential, mutants; FEEDBACK (§6).
- [ ] ONE `caffeinate -i scripts/agent-verify.sh --codeql --keeper` on the last code commit (load gate self-tested first).
- [ ] Push `fix/keeper-held-fills-and-followups`, report the compare link. No PR action: the owner opens it as a Draft (Auditor required).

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
