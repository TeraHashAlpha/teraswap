# Tables for `fix/keeper-order-scan-adr028` (goal 150, ADR-028)

Beside `fix-keeper-order-scan-adr028.md`. Line numbers are at the last code commit, `ca487c91`. Keeper paths are under
`contracts/order-engine/executor/` unless they start with `src/` or `docs/`.

## 1. Per commit

| # | Commit | Code (file:line) | Tests | Failing-first on origin/main, or mutants (table 6) |
|---|---|---|---|---|
| 1 | `bdc5ba04` trust class (A) | `trust-class.js:51` `classifyOrder`, `:72` `createFeedRegistry`; `feed-registry-reader.js:20`; `src/lib/order-engine/trust-class.ts:60` `classifyOrderTrust`, `:199` `readTrustRegistry`; `fixtures/trust-class.fixture.json` (30 orders, read by both suites) | `trust-class.test.mjs`, `src/lib/order-engine/trust-class.test.ts` | New modules: both test files fail to load on origin/main. M6, M7, A1 killed. |
| 2 | `f5d257a9` one cycle at a time, watchdog (B.1) | `cycle-loop.js:36` `createCycleLoop`; `executor.js:3275` (the only scheduler of the cycle) | `cycle-loop.test.mjs`, `idle-backoff.test.mjs` (changed, table 7) | origin/main's `main()` holds `setInterval(`: the wiring test requires none. M8, M9 killed. |
| 3 | `acbe2ffe` full read, trusted batch (B.2, B.3) | `order-scan.js:112` `readActiveRows`, `:156` `selectTrusted`, `:175` `askTrusted`, `:261` `classifyAskError`; `multicall3.js:49`; `executor.js:763` `readActiveOrders`, `:1111` `scanOrders` | `order-scan.test.mjs`, `scan-trusted-cycle.test.mjs` | Table 1a below (SEC-4: origin/main never executes the ready order). M10, M11, M12, M3d killed. |
| 4 | `2e83d1dd` untrusted alone, strikes (B.4), and `66aa5661` the line | `untrusted-scan.js:61` `askUntrusted`, `:87` `createUntrustedRotation`, `:168` (strike only when the RPC is healthy); `executor.js:1069` `failUnexecutable`; `retry-policy.js:42`; `src/lib/order-engine/failed-reason.ts:38` | `untrusted-scan.test.mjs`, `scan-untrusted-cycle.test.mjs`, `retry-policy.test.mjs`, `src/lib/order-engine/failed-reason.test.ts` | Table 1a. The two flood tests fail on `2e83d1dd` (an honest row asked once in 200 cycles) and pass from `66aa5661`. M1a, M1b, M2a, M2b, M3a, M3b, M13, M14, M15 killed. |
| 5 | `1f150cd2` ready list, path unchanged, reconcile (B.5, B.6) | `ready-queue.js:16`; `executor.js:1228` (list update), `:2053` (the path's loop, origin/main's text), `:921` `fillWrites`, `:956` `holdForReconcile`, `:983` `reconcilePending`; `reconcile.js:86` `reconcileEntry`; `fixtures/executor.main-03308a89.js.txt` | `ready-queue.test.mjs`, `ready-queue-cycle.test.mjs`, `reconcile.test.mjs`, `reconcile-cycle.test.mjs`, `execution-path-unchanged.test.mjs` | M3c, M3e, M4a, M4b, M4c, M16, M17, M18, M19 killed. |
| 6 | `482670e9` freeze, read limits, pruning, line, /health, alerts (B.7 to B.9) | `freeze-read.js:25`; `executor.js:1491` `readFreezeFlag`, `:857` `expireOverdueOrders`, `:886` `scanAlert`, `:894` `reportScan`, `:2931` (/health); `scan-housekeeping.js:11` `createAbsenceTracker`, `:48` `createAlertGate`, `:78` `formatScanLine`; `docs/Runbooks/DCA-FREEZE.md:62` | `freeze-read.test.mjs`, `scan-housekeeping.test.mjs`, `scan-visibility-cycle.test.mjs`, `infra-miss-prune.test.mjs` (changed, table 7) | M5a, M5b, M20, M21, M22, M23, M24 killed. |
| 7 | `6859619e` API ceilings (C) | `src/lib/order-engine/order-ceilings.ts:76` `countWalletLiveOrders`, `:137` `countUntrustedLiveOrders`; `src/app/api/orders/route.ts:933` (503), `:941` (409 wallet), `:951` (409 pool) | `src/app/api/orders/orders-ceilings.test.ts`, `src/lib/order-engine/order-ceilings.test.ts` | New module: both files fail to load on origin/main. A2 to A7 killed. |
| 8 | `ca487c91` tests, mutation proof, runbook (D) | `docs/Runbooks/EXECUTOR-OPERATIONS.md:302` (section 9); `adr028-mutants.mjs`; `contracts/order-engine/test/KeeperScanFork.t.sol`; `contracts/order-engine/CLAUDE.md` (the scan's four rules, moved references); `CLAUDE.md:194` and the `AGENTS.md` pin | `scan-property.test.mjs`, `execution-path-differential.test.mjs`, `runbook-scan-section.test.mjs`, two tests in `ready-queue-cycle.test.mjs` | Tables 2, 3, 4, 6. |

`5189a4dc` is the merge of origin/main `6f463dcb` (PR #742: docs and tests, no file in common with this branch).

### 1a. Failing-first on origin/main (SEC-4)

origin/main's `executor.js` (`03308a89`, the frozen copy) and this branch's, same fake database and chain: N old orders that are not
executable, one newer order that is. 40 cycles each.

```
origin/main 03308a89    15 stuck rows + 1 ready newer row: NEVER executed in 40 cycles
origin/main 03308a89   300 stuck rows + 1 ready newer row: NEVER executed in 40 cycles
branch                  15 stuck rows + 1 ready newer row: executed in cycle 1
branch                 300 stuck rows + 1 ready newer row: executed in cycle 1
```

## 2. Property test (`scan-property.test.mjs`): bounds per seed

500 cycles per seed. Pool held at 400 untrusted rows by an attacker (well-behaved, reverting, gas-burning, slow tokens; each row the
keeper fails is replaced), 100 honest untrusted orders inside it, 250 to 400 honest trusted orders. Faults in cycles 0-99, 200-299,
400-499: each RPC call fails with probability 1/30, each database write is refused with 2% or slowed with 4%, each page read refused
with 2%.

Asserted always: no honest order failed, struck or left with an error; no untrusted order shares an `eth_call`; each untrusted call
carries gas 300,000; every honest order executable at least 60 cycles before the end was executed. Asserted in fault-free windows and
cycles only (owner answer 2): the bounds of ADR-028 section 5. Delays are in cycles (30 s each).

| | Bound (ADR-028 section 5) | seed 0x150a | seed 0x150b | seed 0x150c |
|---|---|---|---|---|
| Orders: honest / hostile created | | 609 / 780 | 607 / 774 | 600 / 744 |
| RPC calls / failed (rate) | 2% asked | 19,450 / 430 (2.21%) | 19,713 / 419 (2.13%) | 19,483 / 410 (2.10%) |
| Database requests refused / writes slowed | | 49 / 41 | 44 / 63 | 43 / 63 |
| Cycles with at least one fault | | 232 | 234 | 227 |
| Trusted, worst delay, fault-free window (orders asserted) | floor(queue / 5) | 0 (215) | 1 (205) | 0 (207) |
| Trusted, worst delay, any window: MEASURED, NOT ASSERTED | | 10 | 5 | 3 |
| Untrusted, worst delay, fault-free window (orders asserted) | 15 + floor(queue / 5) | 15 (36) | 15 (28) | 15 (21) |
| Untrusted, worst delay, any window: MEASURED, NOT ASSERTED | | 21 | 18 | 16 |
| Scan calls in a fault-free cycle, worst (cycles over the bound) | ceil(trusted / 100) + 25 | 28 (0) | 28 (0) | 28 (0) |
| Other RPC calls in a fault-free cycle, worst | 3 + 6 per row the path took | 27 | 33 | 33 |
| RPC calls in any cycle, worst: MEASURED, NOT ASSERTED | | 184 | 148 | 173 |
| Hostile orders failed `unexecutable_token` | | 405 | 395 | 365 |
| Honest orders executed (trusted / untrusted) | | 390 / 75 | 383 / 79 | 368 / 79 |
| Honest orders failed or struck | 0 | 0 | 0 | 0 |
| Fills recorded by the reconcile step | | 22 | 18 | 21 |
| Longest ready list | | 9 | 9 | 8 |

The worst case in a cycle with faults (184 calls) is a failed batch asked again as up to 100 single calls (details B.3), plus reconcile
reads. The file runs in 18 to 34 s on the owner's Mac, depending on what else is running.

## 3. Fork test (`contracts/order-engine/test/KeeperScanFork.t.sol`)

Base through the public RPC `https://mainnet.base.org`, latest block at the time of the run (2026-11-30), the real OrderExecutorV3
`0x686b4f812291F4De238E59ED00BA6dD6129e60a0` and the real Multicall3 `0xcA11bde05977b3631167028862bE2a173976CA11`. Run in a scratch
worktree with the pinned OpenZeppelin and forge-std submodules.

```
Ran 3 tests for test/KeeperScanFork.t.sol:KeeperScanForkTest
[PASS] test_fork_gasBurnerAskedAlone_failsAlone_trustedChunkAnswersBesideIt() (gas: 34244328)
Logs:
  gas the burner cost, asked alone under the 300,000 limit: 296750
  gas an honest USDC order costs, asked alone: 20738
  gas the burner costs with a 30,000,000 limit: 29532584

[PASS] test_fork_gasBurnerInsideABatch_costsTheTrustedRowsTheirAnswers() (gas: 51716336)
Logs:
  batch with one burner at 50M gas: the call returned (1) or failed (0): 0
  trusted rows that still got an answer, of 100: 0

[PASS] test_fork_trustedChunkOf100_everyRowAnswers() (gas: 4143450)
Logs:
  gas used by one batch of 100 trusted canExecute calls: 2537575

Suite result: ok. 3 passed; 0 failed; 0 skipped; finished in 88.36s (232.72s CPU time)
```

Without `BASE_FORK_RPC_URL` (CI): `Suite result: ok. 0 passed; 0 failed; 3 skipped`. The whole order-engine Foundry suite in the same
worktree: `Ran 6 test suites: 132 tests passed, 0 failed, 3 skipped (135 total tests)`.

As a real `eth_call` (intrinsic gas and cold access included), read-only, on two public Base nodes, a throwaway key signing an honest
USDC DCA order for the real executor: `eth_estimateGas=58564`; the call answers with gas 60,000, 80,000, 100,000, 150,000 and 300,000.
The 300,000 limit is about five times what an honest order needs.

## 4. Execution-path differential (`execution-path-differential.test.mjs`)

origin/main's `executor.js` (frozen copy, sha256 `6b3efe53...0ae4`) and this tree's, one cycle each over the same seeded table, 48
tables. Compared per ready order: the writes to its row (in order, body for body), the path's own `canExecute` asks, the transaction
sent (executor, struct, signature, calldata), its `order_executions` rows, the row afterwards, the log lines and the alerts naming it.
With all-trusted tables also the sequence of fills.

| Tables | What | Ready orders compared |
|---|---|---|
| 12 | all-trusted Limit tables, 6 to 12 orders | every case below |
| 3 | 13 ready orders (MAX_BATCH): both execute the same 5 | |
| 16 | trusted and untrusted mixed, 3 to 5 orders | |
| 8 | with DCA orders | |
| 3 | DCA frozen | |
| 6 | gas in the ELEVATED band (3) and above the ceiling (3) | |
| **48** | | **288 ready orders, 141 transactions, 0 differences** |

| Case (ready orders) | Trusted | Untrusted |
|---|---|---|
| Limit: fills | 143 | 8 |
| Limit: stored route does not hash to the signed hash | 27 | 4 |
| Limit: transaction reverts on-chain (retry ladder) | 30 | 4 |
| Limit: receipt unreadable (ADR-026 infra miss) | 16 | 2 |
| Limit: inside a retry backoff | 25 | 2 |
| DCA: fills (quorum, floor, deviation pass) | 7 | |
| DCA: built output breaks the oracle floor | 4 | |
| DCA: no price quorum (ADR-024) | 3 | |
| DCA: swap API 503 (infra, not counted) | 6 | |
| DCA: swap API NO_ROUTE (the order's, counted) | 3 | |
| DCA: route drifted from the best quote (deviation guard) | 4 | |

Not compared, because it is this change: the scan's own calls; the `First order:` debug line of origin/main's 15-row read; the one log
line this tree adds when a sent transaction's outcome could not be read; and, in mixed tables, the sequence in which the two keepers
take ready rows (origin/main: `created_at`; here: the ready list). Rows that are not ready end identical on both; origin/main locks,
asks and unlocks them, this tree does not write to them.

The text half (`execution-path-unchanged.test.mjs`): the loop body equals origin/main's after dropping the 7 lines marked `[ADR-028`
and undoing 4 rewrites; 14 helper functions and the ABIs are byte-identical.

## 5. Verify runs

One run of `scripts/agent-verify.sh --codeql --keeper`, on the last code commit. No check was rerun.

| Run | Commit | When (2026-11-30, WET) | 1-minute load, start / end | Other verify or CodeQL running | Result |
|---|---|---|---|---|---|
| 1 (the only one) | `ca487c91` | 20:33:06 to 20:42:35 | 1.88 / 6.01 | none | PASS |

```
=== EVIDENCE ===
branch: fix/keeper-order-scan-adr028 @ ca487c91 (base origin/main @ 6f463dcb)
suite:       PASS 12500 tests passed, 0 failed, 590 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1266 files; head 0 err/89 warn, base 0 err/89 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/09gqdjehq3bi9.css (65960 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 123 tests passed, 0 failed, 11 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 11, base 11, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:2843-pass/0-fail/0-cancelled node22:2843-pass/0-fail/0-cancelled
 58 files changed, 12089 insertions(+), 104 deletions(-)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-order-scan-adr028
RESULT: PASS
=== END EVIDENCE ===
```

SHAs: code `ca487c91` (commit 8, the commit the verify ran on); docs: the commit that adds this file and the feedback file (it also
makes one sentence of `contracts/order-engine/CLAUDE.md` exact; no code).

Runs made by hand BEFORE the verify (not verify runs; listed so that every run is on the page):

| What | On | Result |
|---|---|---|
| Keeper suite, Node 26.13.1 | commit 8 before it was committed | 2,843 / 0 failed |
| Keeper suite, Node 20.20.2 and 22.23.5 | the same tree | **2 FAILED of 2,843 on each** (`freeze-read.test.mjs`: the fake request held nothing, the runner ended with the promise pending). Fixed in the test (table 7), then 2,843 / 0 failed on both |
| vitest (whole suite), `tsc --noEmit`, `npm run lint` | the first form of commit 8 | 12,500 / 0 failed; 0 errors; 0 errors, 89 warnings |
| Mutation proof | commit 8 before it was committed | 37 of 39 killed, 2 SURVIVED (table 6); it stood 10 minutes on M8 |
| Keeper suite on Node 20, 22, 26 | after the fixture's temp-file change, and again after the doc-reference change | 2,843 / 0 failed, each time, each version |
| `vitest run scripts` (the tests that read `CLAUDE.md` and `AGENTS.md`) | after the doc-reference change | 2,939 / 0 failed, 50 files |
| Mutation proof | `ca487c91` | 40 of 40 killed (table 6) |
| gitleaks over the branch's commits | `ca487c91` and the docs commit | no leaks |
| Foundry, order-engine (`forge test`) | a scratch worktree with the submodules, the fork test as committed | 132 passed, 3 skipped (no RPC); with `BASE_FORK_RPC_URL`: the 3 fork tests pass (table 3) |

Commit 8 was amended four times before the verify and before any push (the branch had no remote yet): the mutation tool's per-test
time limit; the fixture's temp files (a fixed file name in the shared temp directory, a pattern CodeQL reports, and one copy of the
keeper left behind per load); the message; the doc references. The verify ran once, on the last form.

## 6. Mutation proof (`node contracts/order-engine/executor/adr028-mutants.mjs`)

ADR-028 mutation proof at ca487c91, Node v26.13.1: 40 mutant(s)

| id | fault planted | file | tests run | result |
|---|---|---|---|---|
| control | none | - | 17 keeper test file(s) | 313 pass, 0 fail |
| M1a | D.5 batch an untrusted row: every row is classed trusted | executor.js | scan-untrusted-cycle.test.mjs, scan-trusted-cycle.test.mjs | KILLED (18 failing) |
| M1b | D.5 batch an untrusted row: ONE untrusted row is put in the trusted batch | executor.js | scan-untrusted-cycle.test.mjs, scan-property.test.mjs | KILLED (7 failing) |
| M2a | D.5 strike on an unhealthy RPC: a failed call always counts | untrusted-scan.js | untrusted-scan.test.mjs, scan-untrusted-cycle.test.mjs | KILLED (4 failing) |
| M2b | D.5 strike on an unhealthy RPC: a read error is read as the contract failing | order-scan.js | order-scan.test.mjs, scan-untrusted-cycle.test.mjs, scan-property.test.mjs | KILLED (2 failing) |
| M3a | D.5 reset the rotation on a read error: the row loses its place | untrusted-scan.js | untrusted-scan.test.mjs | KILLED (3 failing) |
| M3b | D.5 reset the rotation on a read error: an outage moves the line | untrusted-scan.js | untrusted-scan.test.mjs, scan-untrusted-cycle.test.mjs | KILLED (2 failing) |
| M3c | D.5 a read error clears the ready list: an incomplete read removes absent rows | executor.js | ready-queue-cycle.test.mjs | KILLED (1 failing) |
| M3d | D.5 a scan call with no answer is read as `not executable` (drops the row from the ready list) | executor.js | ready-queue-cycle.test.mjs, scan-trusted-cycle.test.mjs | KILLED (2 failing) |
| M3e | D.5 an untrusted row's read error is read as `not executable` (drops the row from the ready list) | executor.js | ready-queue-cycle.test.mjs | KILLED (1 failing) |
| M4a | D.5 drop the reconcile step | executor.js | reconcile-cycle.test.mjs | KILLED (10 failing) |
| M4b | D.5 a failed write after a fill is not handed to reconcile | executor.js | reconcile-cycle.test.mjs | KILLED (6 failing) |
| M4c | a sent transaction with an unread receipt is not held (owner answer 4a) | executor.js | reconcile-cycle.test.mjs | KILLED (5 failing) |
| M5a | D.5 freeze error read as not frozen (the read) | freeze-read.js | freeze-read.test.mjs, scan-visibility-cycle.test.mjs | KILLED (22 failing) |
| M5b | D.5 freeze error read as not frozen (the cycle) | executor.js | scan-visibility-cycle.test.mjs, freeze-read.test.mjs | KILLED (6 failing) |
| M6 | c1 the priceFeed is not part of the class | trust-class.js | trust-class.test.mjs | KILLED (7 failing) |
| M7 | c1 a failed registry read drops the last good answer | trust-class.js | trust-class.test.mjs | KILLED (2 failing) |
| M8 | c2 a tick starts while another runs | cycle-loop.js | cycle-loop.test.mjs | KILLED (8 failing; a test hangs and was ended by the 120 s limit) |
| M9 | c2 the watchdog is never armed | cycle-loop.js | cycle-loop.test.mjs | KILLED (3 failing) |
| M10 | c3 a page error drops the rows already read | order-scan.js | order-scan.test.mjs, scan-trusted-cycle.test.mjs | KILLED (2 failing) |
| M11 | c3 a failed batch is not asked again as single calls | order-scan.js | order-scan.test.mjs, scan-trusted-cycle.test.mjs | KILLED (5 failing) |
| M12 | c3 only the first page is read | order-scan.js | order-scan.test.mjs, scan-trusted-cycle.test.mjs | KILLED (9 failing) |
| M13 | c4 an untrusted row is asked with no gas limit | untrusted-scan.js | untrusted-scan.test.mjs, scan-untrusted-cycle.test.mjs | KILLED (5 failing) |
| M14 | c4b a new row joins the FRONT of the line | untrusted-scan.js | untrusted-scan.test.mjs, scan-untrusted-cycle.test.mjs | KILLED (15 failing) |
| M15 | c4 strikes need not be consecutive (an answer does not reset them) | untrusted-scan.js | untrusted-scan.test.mjs, scan-untrusted-cycle.test.mjs | KILLED (2 failing) |
| M16 | c5 a row the path tried and did not execute keeps the front of the list | ready-queue.js | ready-queue.test.mjs, ready-queue-cycle.test.mjs | KILLED (4 failing) |
| M17 | c5 reconcile records without the chain's events for that order hash | reconcile.js | reconcile.test.mjs | KILLED (1 failing) |
| M18 | c5 a write limit on EVERY Supabase request (also after a transaction was sent) | executor.js | scan-visibility-cycle.test.mjs, execution-path-unchanged.test.mjs | KILLED (2 failing) |
| M19 | c5 the path's loop is changed (one gate removed: the floor breach no longer stops a fill) | executor.js | execution-path-unchanged.test.mjs, execution-path-differential.test.mjs | KILLED (3 failing) |
| M20 | c6 state is dropped after ONE read without the order | scan-housekeeping.js | scan-housekeeping.test.mjs, scan-visibility-cycle.test.mjs | KILLED (7 failing) |
| M21 | c6 an incomplete read prunes the ADR-026 streaks | executor.js | scan-visibility-cycle.test.mjs, infra-miss-prune.test.mjs | KILLED (2 failing) |
| M22 | c6 an ops alert goes out every cycle | scan-housekeeping.js | scan-housekeeping.test.mjs, scan-visibility-cycle.test.mjs | KILLED (5 failing) |
| M23 | c6 a failed read logs the provider's body | executor.js | scan-trusted-cycle.test.mjs, scan-visibility-cycle.test.mjs | KILLED (2 failing) |
| M24 | c6 the scan reads have no time limit | executor.js | scan-visibility-cycle.test.mjs | KILLED (2 failing) |
| A1 | c1 app: the priceFeed is not part of the class | src/lib/order-engine/trust-class.ts | src/lib/order-engine/trust-class.test.ts, src/lib/order-engine/order-ceilings.test.ts | KILLED (9 failing) |
| A2 | c7 the ceilings count `active` only | src/lib/order-engine/order-ceilings.ts | src/app/api/orders/orders-ceilings.test.ts, src/lib/order-engine/order-ceilings.test.ts | KILLED (24 failing) |
| A3 | c7 a count that cannot be read is 0 (fail open) | src/lib/order-engine/order-ceilings.ts | src/app/api/orders/orders-ceilings.test.ts, src/lib/order-engine/order-ceilings.test.ts | KILLED (5 failing) |
| A4 | c7 a trusted order is refused by the untrusted ceiling | src/app/api/orders/route.ts | src/app/api/orders/orders-ceilings.test.ts | KILLED (2 failing) |
| A5 | c7 the wallet ceiling is 37 | src/lib/order-engine/order-ceilings.ts | src/app/api/orders/orders-ceilings.test.ts, src/lib/order-engine/order-ceilings.test.ts | KILLED (7 failing) |
| A6 | c7 the untrusted ceiling is 401 | src/lib/order-engine/order-ceilings.ts | src/app/api/orders/orders-ceilings.test.ts, src/lib/order-engine/order-ceilings.test.ts | KILLED (14 failing) |
| A7 | c7 the wallet ceiling is never enforced | src/app/api/orders/route.ts | src/app/api/orders/orders-ceilings.test.ts | KILLED (3 failing) |

40 of 40 killed

First run (on `66aa5661` plus the then uncommitted commit 8, before the two new ready-list tests): 37 of 39 killed. M3c and M3d SURVIVED:
the tests that existed passed with the fault planted, because a healthy scan in the following cycle put the dropped rows back. Two
tests were added (`ready-queue-cycle.test.mjs`: a page error followed by a scan with no answers; trusted rows whose scan calls all
fail) and M3e was added for the untrusted side.

## 7. Changed expectations (existing tests)

| Commit | Test | CHANGE |
|---|---|---|
| `f5d257a9` | `idle-backoff.test.mjs` | THE TICK IS RUN BY `createCycleLoop({ runTick, intervalMs: POLL_INTERVAL_MS })` AND `cycleLoop.runFirst()`, NO LONGER BY `setInterval(..., POLL_INTERVAL_MS)` AND A BARE `await runTick()`; THE TEST NOW ALSO REQUIRES THAT `main()` HOLDS NO `setInterval(` CALL. |
| `acbe2ffe` | `infra-miss-ladder.test.mjs`, `infra-miss-prune.test.mjs` | ANCHORS `const orders = scanRead.rows` AND `for (const dbOrder of readyBatch)`, NO LONGER `const orders = await fetchActiveOrders()` AND `for (const dbOrder of orders)`. ADDED: THE SCAN IS CALLED ONLY AFTER THE PAUSED GATE RETURNED. |
| `acbe2ffe` | `price-quorum-wiring.test.mjs` | `quoteCtx.registerTokens` GETS THE DCA TOKENS OF `readyBatch` (THE ROWS THE PATH GETS, 15 AT MOST), NO LONGER OF `orders` (NOW EVERY ACTIVE ROW; ANYONE CAN CREATE A DCA ROW NAMING ANY TOKEN). |
| `482670e9` | `infra-miss-prune.test.mjs` | `executor.js` NO LONGER IMPORTS `pruneInfraMisses`; THE TEST REQUIRES `createAbsenceTracker` AND NO `pruneInfraMisses(` CALL. A STREAK IS DROPPED AFTER TWO COMPLETE READS WITHOUT ITS ORDER (BEFORE: AFTER THE ONE READ JUST MADE), AND ONLY INSIDE `if (scanRead.complete)`. |
| `6859619e` | `orders-signature-lookup-deadline.test.ts` | THE ROUTE SENDS THREE READS BEFORE THE INSERT, NOT ONE; THE FIRST IS THE SIGNATURE LOOKUP, UNCHANGED; THE SECOND AND THIRD ARE THE TWO CEILING READS, NOW ASSERTED. |
| `ca487c91` | `freeze-read.test.mjs` (this branch's own test) | NO ASSERTION CHANGED. THE FAKE REQUEST OF THE TIME-LIMIT CASE NOW HOLDS THE EVENT LOOP AS A SOCKET DOES: ON NODE 20 AND 22 `AbortSignal.timeout`'S TIMER IS UNREF'D AND THE RUNNER ENDED WITH THE PROMISE PENDING (2 FAILED OF 2,843); NODE 26 KEEPS IT ALIVE. |

No assertion was loosened, no test skipped or rerun, no wait added. M8 makes one test of `cycle-loop.test.mjs` wait forever
(the first run stood 10 minutes on it); the tool now gives every test 120 s, and reports the hang as such. The fake order tables (`orders-memory-db.ts`,
`orders-server-order-hash.test.ts`) now answer the two ceiling reads by evaluating their filters; they still refuse any other query.

## 8. Measurements behind the classification of a failed call

Public RPCs, read-only, state override, 2026-11-30 (`order-scan.js:261` `classifyAskError`):

| Node | Out of gas under the 300,000 limit | Revert | Read error (not a strike) |
|---|---|---|---|
| Base, Ethereum (reth) | code -32003, `out of gas: gas required exceeds: 300000` | code 3, `execution reverted` | HTTP status, timeout, transport names |
| Arbitrum (nitro) | code -32000, `out of gas` | code 3, `execution reverted` | the same |

An INVALID opcode at the top level reads as a read error on these nodes: no strike, the row keeps its turn (3 cycles at most) and is
asked again. Any shape the keeper does not recognise is a read error: the safe side, it can delay a strike and never causes one.
