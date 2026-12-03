# fix/keeper-order-scan-adr028 (goal 150, ADR-028)

## Round 3 (goal 150c, audit A114b 0C/1H at `898b7e40`)
Spec: `goals/150c-details.md` (binding: four items, nothing else), `audits/A114b-pr746-round2-findings.md`. `git merge origin/main`:
"Already up to date" (origin/main `a0baa487`, PR #748, was merged in round 2 as `451b2101`); `npm ci` at the root and in the keeper folder.

### Checklist (round 3)
- [x] 1. R2-2 (the High): a cycle test for `executor.js:1356` (ready rows never among the rotation's picks), its mutant in the tool: `03754d2a`
- [x] 2. R2-1: (a) creation refuses any non-DCA order without a usable stored route: `d775c58d`; (b) the keeper fails such a row at
  first contact: `9ceb5f50`; (c) the DCA freeze gets its own alert kind (never suppressed), `failed-exec` follows the cooldown:
  `4139b7d9`; the differential's heading (R5.1): `9ceb5f50`
- [x] 3. R2-3: `dca-deviation` never suppressed: `cda5ae36`
- [x] 4. R2-4: a 2 s lock_timeout and an elapsed check inside the SQL function (owner answer 1); the Postgres cases (NOT run): `ff63efeb`
- [x] Mutation tool run (`39b2e1b5`, mutants in that commit), origin/main merged (`296a05d4`), then ONE
  `scripts/agent-verify.sh --codeql --keeper` on `296a05d4` (load 7.54): PASS; result here, push

### Owner answers (asked once, 2026-12-03; they supersede the goal text)
1. **R2-4, statement_timeout.** Premise false: PostgreSQL arms the statement_timeout timer when a top-level statement starts
   (postgres.c `enable_statement_timeout`); a `SET LOCAL` inside the function does not re-arm it, so it would bound nothing in
   this call. Owner: `lock_timeout = 2 s` ONLY (the statement_timeout line dropped, a comment says why), PLUS an elapsed check
   before the insert: more than 2 s since the call started raises `query_canceled` (57014), which the route maps to 503.
2. **R2-1(b), the path's own "pinned route unusable" branch** (one alert per row, the ladder): unreachable once the scan fails
   such a row at first contact. Owner: leave it as audited (the text half unchanged; the differential differs under R5.1 only).

### Evidence (round 3)
1. **R2-2** `ready-queue-cycle.test.mjs:214`: untrusted pool of 400 (10 rows ready but held by a 30-min backoff, the honest order last): in no cycle is a row of the ready list among `rotation.select`'s picks; the honest order asked and executed in cycle 16 (bound ceil(399/25) = 16). Mutant **M3f** (`executor.js:1356` reverted): `AssertionError: cycle 2: rows waiting on the ready list were among the rotation's picks` (ids ...0001 to ...000a); with that assertion lifted, first asked in cycle 26 (bound 16).
2. **R2-1** (a) `route.ts:595-614`: presence, then hash, for every non-DCA order (v3's 400 sentences), router check v3-only; tests `orders-create.validation.test.ts:557`. (b) `pinned-route.js:51` `isRouteNotCommitted` = the path's own `resolvePinnedRouterData` answer, used at `executor.js:841`, failed by `executor.js:852`; tests `pinned-route.test.mjs` (14 cases, each checked against the path's call too), `own-refusals-cycle.test.mjs:111`: 1,080 rows (no stored route / a route not signed / v3 without its route) + 3 honest: honest executed in cycles 1, 1, 1; all 1,080 failed in cycle 1 (11 writes, 11 log lines), never asked or locked; alerts per 10-min window 0, 0. (c) `executor.js:2087` kind `dca-frozen`, `alert.js:366`; tests `ops-alert-cooldown.test.mjs:56`, `own-refusals-cycle.test.mjs:193`. **Differential**: 48 tables, 288 ready orders, 141 fills; heading **R5.1** (`r51`): `limit:bad-route` 27 + `(untrusted)` 4; every other case identical to main (limit fills 143, tx-reverts 30, in-backoff 25, receipt-unreadable 16, untrusted 8/4/2/2; dca fills 7, api-503 6, floor-breach 4, drifted 4, no-quorum 3, api-no-route 3); no other heading (`r52` gone).
3. **R2-3** `alert.js:366`, `ops-alert-cooldown.test.mjs:71` (5 in 2 min, all sent). **R2-4** (owner answer 1) migration `:80` `SET LOCAL lock_timeout = '2s'` first, no statement_timeout, `:135` the elapsed check (57014 before the insert); `order-ceilings.test.ts` pins the text and adds 55P03 to the fail-closed list (503); Postgres cases `create-order-within-ceilings.pg.test.ts:228` (chain lock held 3 s: 55P03 after ~2 s, nothing inserted) and `:242` (waits of ~1.2 + 1.4 s: 57014, nothing inserted): **NOT run**.
4. **Mutation tool** at `39b2e1b5` (Node 26.13.1): control 376 pass; **50 of 55 killed, 0 survived, 5 NOT RUN** (A7, A8, A9, A13, A15: ORDERS_SQL_TEST_DSN unset); round 3's M3f, M25 to M30, A10 to A12, A14 killed. Keeper suite 2,926 / 0 failed on Node 20.20.2, 22.23.5, 26.13.1.
5. **CHANGED EXPECTATIONS** (capitals in each file): 2(a) the default v2 Limit of `orders-create.validation`, `orders-freeze`, `route.test` stores the route it signs; `orders-server-builds-order-data` bad copy 201 -> 400; order_data differential `absent` v2 non-DCA 201 -> 400 (old branch `expect.unreachable`). 2(b) own-refusals R5.2 row -> a DCA with a non-zero hash (cause `router-data-mismatch`), R5.3 -> no alert, no path ask; `ready-queue-cycle` stuck rows -> path-read failures (assertions unchanged); differential `bad-route` R5.2 -> R5.1. 2(c) never-suppressed list: `failed-exec` out, `dca-frozen` in; `scan-visibility-cycle` reads `dca-frozen`. R2-3: `dca-deviation` in.
   **Verify** on `296a05d4` (base origin/main `0f75b9c5`): **PASS**: suite 12582 / 0 failed (594 files), lint-delta +0/+0, tsc 0, build, v1-css, v1v2-parity 123, rpc-budget 36, codeql head 11 / base 11 / new 0 (pack 2.5.0, CLI 2.27.5), keeper node20 2926 / node22 2926, 0 failed. origin/main had moved (PRs #738, #747, #750; no file in common): merged in `296a05d4`, `npm ci` at the root and in the keeper folder; the mutation tool ran at `39b2e1b5`, before that merge. **Last code commit `296a05d4`**, docs commit: this one. `git diff --stat 451b2101..39b2e1b5`: 23 files, +967 / -126 (20 outside docs/: +621 / -108); `451b2101..296a05d4` with main's merge: 84 files, +2566 / -494. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-order-scan-adr028
   **NOT verified:** the R2-4 SQL on Postgres (its 2 cases; mutants A13, A15, and A7 to A9), PostgREST's error codes as the route receives them, CI, production (the migration is applied nowhere yet), a live keeper.

### Feedback (round 3)
- **Concern:** `failed-exec` at the ladder's cap now follows the cooldown for every cause, a DCA order failed after mined reverts included: one per 10 minutes, the next counts those held back. As the spec asks; the Architect may want that cause kept loud.
- **Edge case:** a non-DCA row whose routerDataHash is text but not a bytes32 is now failed at first contact as `route_not_committed`; creation has validated the hash's format since before ADR-028, so none should exist.
- **Edge case:** the path's own `pinned route unusable` branch (an alert per row, the ladder) is unreachable for any row the scan has seen (owner: kept as audited); R5.2's ladder is now walked only by `router-data-mismatch` (a DCA that signed a non-zero hash).

## Round 2 (goal 150b, audit A114 0C/4H at `91ff35cb`)
Spec: `goals/150b-details.md` (binding, R1 to R6), `audits/A114-pr746-round1-findings.md`. origin/main `6160a38b` (PR #745) merged
first (`e37f8fb2`, ordinary merge, no file in common); `npm ci` at the root and in the keeper folder.

### Checklist (round 2)
- [x] 1. Trusted ceiling and pool alerts (R1): `21bd8c69`
- [x] 2. Atomic ceilings: migration, route, parallel-POST test, runbook (R2): `0b803c63`
- [x] 3. Memory bounds, memory test and alert (R3.1 to R3.3): `0d302234`
- [x] 4. Shutdown, boot reconcile, guarded unlock (R3.4 to R3.6): `4701246d`
- [x] 5. Ready list two-read rule, kept turn, the sequence test, re-measured property test (R4): `c53e854f`
- [x] 6. Own-reason refusals, creation refusal, alert cooldown (R5): `c2028250`
- [x] 7. Lows (R6); runbook lines for every new alert: `795f7dee` (the alert rows went in with commits 1, 3, 4 and 6)
- [x] One `scripts/agent-verify.sh --codeql --keeper` run on the last code commit, result here, push: run 1 on `795f7dee` PASS;
  the mutation tool, run after it, found two defects, fixed in `c68ab8ca` and `1d26f871` (tests and the tool only); origin/main
  `a0baa487` (PR #748, no file in common) merged in `451b2101`; run 2 on `451b2101` PASS (table R2-8)

### Owner answers (asked once, 2026-12-01, before any code of this round; they supersede the goal text)
1. **R1.3, the trusted-pool 409.** The existing pool-full sentence is false for a trusted order. Text:
   `This network has too many open orders right now. Try again later.` (code `trusted_pool_full`).
2. **R5.1, the reason of an existing v2 non-DCA row with a zero routerDataHash.** A new code `route_not_committed`, with the UI sentence:
   `This order was created without the swap route it must use, so it could never execute. It was stopped. No funds moved.`
   Creation refuses such an order with the route's existing 400 sentence (its parenthesis names v3's revert; v2 reverts `RouterDataMismatch`).
3. **R3.4, `kill_timeout`: 200 s** (200000 ms): viem's receipt wait gives up after 180 s, plus 20 s for the two writes.
4. **R2.3, Postgres.** None on this Mac (libpq has no server, no PGlite, Docker daemon off). Owner: start Docker Desktop, never pull;
   if a postgres image is already there, use it. `postgres:15` was already cached (Supabase runs 15): the cases run on it.

### Evidence, round 2 (25 lines; tables R2-1 to R2-9 in `fix-keeper-order-scan-adr028.tables.md`)
1. **Per finding** (R2-1, file:line and tests). Failing-first at `91ff35cb`, this round's tests in a scratch worktree: S-1 a keeper
   killed between send and record, restarted: 0 execution rows, row `active` (here: recorded once, `executed`); signals exit at
   once; 257 / 273 MB. S-2: 4 of 5 trusted-ceiling tests fail. S-3: 100 / 20 / 50 accepted. S-4: executed 18 cycles after the
   miss, off the ready list. S-5: 5 of 6 fail. L-2: the line quotes the page. L-1: right already; mutant B9 fails 3 of 6 new tests.
   Mutation tool at `1d26f871` (R2-9): 39 of 42 killed, 0 survived, 3 NOT RUN (A7 to A9: the function's SQL, no Postgres).
2. **Parallel creations** (R2-2): exactly 1 accepted of 100 / 20 / 50, on the route (function modelled) AND on the function's SQL
   in Postgres 15.19 (throwaway Docker container, `postgres:15` already on this Mac, never pulled, stopped after; the repo has no
   Postgres or PostgREST for tests). The old count-then-insert shape on that Postgres: 33 / 7 / 12.
3. **Memory** (R2-3): 121.7 to 129.5 MB at 2,400 rows (target 160: met on attempt 2, heap flags in `node_args`, `max_memory_restart`
   unchanged), 144.0 to 167.1 MB at 5,000. Kill and restart (`restart-reconcile-cycle.test.mjs`, 11): Limit and DCA recorded once
   over three processes; never sent: released, executed; pending: held, then recorded; chain unreadable: held.
4. **Property test vs 9.2** (R2-4): above it 0 of 75, 0 of 79, 1 of 79 (A114: 3 of 233). The one: 20 cycles vs 17, refused orders
   reads in 2 cycles of its window (no term in 9.2); none above without a refused read (now asserted). L-3, measured only: 10%
   refused page reads: untrusted worst 20, trusted 4; a restart every 10 cycles: 51 and 0. Sequence (R4.3): control +1, refused +3.
5. **Differential** (R2-5): 48 tables, 288 ready orders, 141 transactions. Under its own heading **R5.2, the order's own refusal
   walks the retry ladder**: 31 rows (`limit:bad-route` 27, untrusted 4): lock, then the ladder's patch and line where main put the
   row straight back. Every other row identical in every part. Text: 8 added, 6 rewritten lines, all listed.
6. **CHANGED EXPECTATIONS**: R2-7, in CAPITALS. Verify (R2-8): run 1 `795f7dee` PASS; the mutation tool then found two defects
   (fixed: `c68ab8ca`, `1d26f871`); run 2 on the merge of origin/main (PR #748) `451b2101`: **PASS**. SHAs: code `451b2101`, docs:
   the commit adding this. Since `ca487c91`: 73 files, +5421 / -2228 (two merges, 6 files; this round 66, +3439 / -601). Compare:
   https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-order-scan-adr028 Migration (never applied; BEFORE the merge):
   `supabase/migrations/20261201180000_add_create_order_within_ceilings.sql`. NOT verified: the function through a real PostgREST
   and on Supabase; mutants A7 to A9; the process manager and memory on the host; our providers' `getLogs` limits; fork test; CI;
   the cooldown suffix as Telegram shows it; v1 and v2 showing the `route_not_committed` sentence (only its map entry is tested).

### Feedback (round 2)
- **Test gap (fixed, commit 9).** R4.1's two-read rule made the incomplete-read tests too weak: mutant M3c (an incomplete read
  counted as complete) survived, because ONE incomplete read can no longer drop a row. New test: two in a row.
- **Edge case (fixed, commits 8, 9).** Round 1's mutation tool stopped at M3c: six mutants named text round 2 replaced. Retargeted;
  the tool now checks every mutant applies before it runs; its counts read TAP (`# pass`), they read 0 before. M3e's single
  edit became equivalent with R4.2 (ready rows are never among the untrusted picks); it now plants both faults.
- **Concern.** The alert cooldown lives in memory: a restart sends the next alert of a kind at once (at most one per restart).
- **Concern.** Boot reconcile reads `getLogs` in 10,000-block chunks; a provider with a lower range cap answers an error, so those
  rows stay held (fail closed) for up to 20 cycles and then raise `boot-reconcile-unresolved`. Not measured against our providers.
- **Test gap.** `own-refusals-cycle.test.mjs:109`: the title says "before (the frozen main copy's behaviour ...): every cycle the
  order is tried, it never fails", but the test asserts the NEW behaviour (attempts spaced by the backoff, misses counted). It
  fails on `91ff35cb` as it should; only the title is wrong. Left as is: renaming it means another verify run.
- **Edge case.** Commit 6's message leaves out one changed expectation (`scan-memory.test.mjs`: the scan record gains
  `routeNotCommitted`); commit 3's says 140 to 156 MB at 5,000 rows, a later Node 22 run measured 167.1 (under the 256 MB the test
  asserts). Both corrected in R2-7 and R2-3; no commit rewritten.
- **Further reads** (outside the goal's list): the 14 route tests in `src/app/api/orders/`; `src/test-utils/orders-memory-db.ts`,
  `order-ceiling-reads.ts`; `src/lib/kv-rate-limiter.ts`, `src/lib/kv.ts` (checkRateLimitWithin); `src/app/api/CLAUDE.md`;
  `contracts/order-engine/schema.sql` (the Postgres test applies it); `contracts/order-engine/test/` (the order-hash vectors);
  `scripts/orders/order-data-vectors.ts`; `scripts/agent-verify.sh`, `check-agents-parity.mjs`, `gen-claude-state.mjs`;
  `CLAUDE.md`, `contracts/order-engine/CLAUDE.md`, `AGENTS.md`; the auditor's A114 probes (session scratchpad); PR #748's diff
  (before the second merge); the memory note on main moving before a verify.

## Round 1 (goal 150)
Spec: `adr/ADR-028-keeper-order-scan.md` (Accepted 2026-11-30) and `goals/150-details.md` (binding, A to E) in the architect pack.
Base: origin/main `03308a89` (PR #737) when the branch was cut; origin/main `6f463dcb` (PR #742) merged in. Tables: `fix-keeper-order-scan-adr028.tables.md`.

## Checklist
- [x] 1. Trust class, keeper and app, shared fixture (A): `bdc5ba04`
- [x] 2. Cycle loop and watchdog (B.1): `f5d257a9`
- [x] 3. Trusted scan (B.2, B.3): `acbe2ffe`
- [x] 4. Untrusted scan, strikes, `unexecutable_token` (B.4): `2e83d1dd`, and `66aa5661` (the rotation is a line)
- [x] 5. Ready list, unchanged execution path, writes and reconcile (B.5, B.6): `1f150cd2`
- [x] 6. Freeze read, read limits, streak pruning, cycle line, /health, alerts (B.7 to B.9): `482670e9`
- [x] 7. API ceilings (C): `6859619e`
- [x] 8. Tests and mutation proof (D); runbook section: `ca487c91`
- [x] One `scripts/agent-verify.sh --codeql --keeper` run on the last code commit, result here, push

## Owner answers (asked once, 2026-11-30, before any code; they supersede the goal text)
1. **The registry cannot be listed.** `tokenUsdFeeds` is a mapping (`TeraSwapOrderExecutorV3.sol:229`); the chain answers only for a
   token you name. Answer: ask per token. Keeper: `tokenUsdFeeds(token)` for every distinct tokenIn of the active rows it read (through
   Multicall3, target only our executor), again every hour, once for a token not seen before; no answer yet = UNTRUSTED. API: asks the
   chain for the new order's own tokenIn; for the pool count it nominates the tokens of `src/config/dca-feed-registrations.json` and
   confirms each on-chain (1 h cache). The file never makes a token trusted; a token registered on-chain but missing from the file is
   counted as untrusted.
2. **Bounds under RPC errors.** D.1's "within 16 cycles" and "ceil(trusted/100) + 25 + execution" cannot hold with 2% failed calls
   (400 rows at 25 per cycle is exactly 16 cycles; B.3's retry of a failed chunk is up to 100 single calls). Answer: assert the literal
   numbers, but only over windows and cycles in which no RPC call failed; cycles with an error are measured and reported, not asserted.
3. **Visible text.** Adding `unexecutable_token` forces a sentence in `failed-reason.ts` (two tests require the UI map and the keeper
   list to have the same keys). Answer: all three texts as proposed.
   - 409 wallet: `This wallet already has 36 active orders on this network. Cancel one, or wait for one to finish, then try again.`
   - 409 pool: `Orders for tokens without a registered price feed are full on this network right now. Try later or pick a listed token.`
   - Failed reason: `The token or price feed of this order failed our on-chain check three times in a row, so the order was stopped. No funds moved.`
4. **Three additions, all accepted.** (a) Reconcile also covers a sent transaction whose receipt could not be read: the row is held and
   its receipt and events are checked first each cycle for up to 20 cycles, then an ops alert. (b) Rows whose expiry has passed are
   marked `expired` by one bulk write per cycle. (c) The 36 and 400 ceilings count rows in status `active` or `executing`.

## Evidence (25 lines; the tables file has the detail)
1. **Per commit** (file:line, tests, failing-first or mutants: tables 1, 6, 7). Eight commits, one merge of origin/main (`5189a4dc`)
   and one fix the property test found (`66aa5661`: a cursor rotation could be starved by cancel-and-create; now a line).
   Failing-first on origin/main: a ready order behind 15 or 300 non-executable older rows is NEVER executed in 40 cycles there,
   in cycle 1 here (table 1a). Mutation proof: 40 planted faults, the five the details name first, 40 killed; the first run
   left 2 alive (a read error dropping rows from the ready list), which two new tests now pin.
2. **Property test**, 3 seeds x 500 cycles, 2.1 to 2.2% of RPC calls failed (table 2). Fault-free windows, ASSERTED: trusted worst
   delay 0 / 1 / 0 cycles (bound floor(queue/5)); untrusted 15 / 15 / 15 (bound 15 + floor(queue/5)); scan calls in a cycle
   28 / 28 / 28 at most (bound ceil(trusted/100) + 25), 0 cycles over. Windows with a fault, MEASURED ONLY: trusted 10 / 5 / 3,
   untrusted 21 / 18 / 16 cycles, 184 / 148 / 173 RPC calls in the worst cycle. No honest order failed or struck; 405 / 395 / 365
   hostile orders failed `unexecutable_token`; 22 / 18 / 21 fills recorded by reconcile after a failed write.
3. **Fork test**, Base, the real V3 executor and Multicall3 (table 3): 3 passed. The gas burner asked alone under 300,000 fails
   alone (296,750 gas); an honest order costs 20,738 (58,564 as a real `eth_call`); 100 trusted calls in one batch all answer
   (2.54M gas); the same burner INSIDE a batch at 50M gas leaves 0 of 100 answers. Skipped without `BASE_FORK_RPC_URL`.
4. **Execution-path differential** (table 4): origin/main's `executor.js` and this one over 48 seeded tables, 288 ready orders,
   141 transactions: 0 differences in writes, path asks, transaction, execution rows, final row, log lines and alerts; the same
   fills in the same order where the table is all-trusted (MAX_BATCH and gas tiers included). Text half: the loop is
   origin/main's but for 7 marked lines.
5. **Verify** (table 5): ONE run, on the last code commit, 2026-11-30 20:33 to 20:42 WET, 1-minute load 1.88 at the start: RESULT PASS.
   suite 12,500 / 0 failed; lint-delta +0 / +0; tsc 0; build; v1-css; v1v2-parity 123; rpc-budget 36; codeql new 0 (head 11, base 11);
   keeper on Node 20 and 22: 2,843 / 0 failed each. No check was rerun.
   Code `ca487c91`, docs: this commit. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-order-scan-adr028
   By hand, same tree: keeper on Node 26.13.1, 2,843 / 0 failed; gitleaks, no leaks; Foundry order-engine 132 passed, 3 skipped.
   **NOT verified:** nothing ran against production, a production database or a real keeper process; a real PostgREST (keyset
   filter, bulk `expired` write: fake only); the fork test in CI (no RPC there; block not pinned); the paid RPC provider's error
   shapes (table 8); Telegram delivery; `circuit_breaker` id='dca' existing in production (deploy precondition); CI. Auditor required.

## Feedback — P150 (`ca487c91`)

### Edge case
- **A new untrusted order joins the back of the line** (`66aa5661`). The details say the position moves past every row asked, stays put
  on read errors and is random after a restart; where a NEW row goes was not said. A cursor over `created_at` puts it ahead of the
  cursor, and cancel-and-create then starves a waiting order (measured on `2e83d1dd`: asked once in 200 cycles).
- **A row whose call had a read error keeps its place for 3 cycles at most**, then goes to the back, so a row that only ever errors
  cannot hold the head of the line. This sat in the option the owner did not pick in answer 2; kept because without it one bad row
  blocks 1 of the 25 turns forever.
- **Most Limit orders are UNTRUSTED by the rule.** Trusted needs `priceFeed` to be zero or tokenIn's own registered feed. A Limit order
  that sells USDC when ETH/USD crosses names the ETH feed, which is not USDC's. DCA (priceFeed zero) is trusted. With Limit shown as
  "Soon" this costs nothing today; when Limit ships, the 400 pool and the 25-per-cycle turn apply to it. A wider rule (priceFeed is a
  feed the registry holds for ANY token) would need a decision: the registry cannot be listed.
- **Ethereum Mainnet has no V3 executor, so no registry**: every Mainnet order is untrusted and the 400 ceiling counts all of them.
- **The API asks an order's class only once the chain holds 400 live orders.** Below that no on-chain read is added to order creation.
  A legacy row with an empty `price_feed` counts as untrusted.
- **The two ceilings are counts, not locks.** Concurrent requests can pass 36 or 400 by as many as arrive together (the route's rate
  limit bounds it). An unknown count answers 503 with the existing sentence and code `order_limits_unavailable` (no new visible text).
- **One strike corner.** A strike needs proof the RPC was healthy in the same cycle (a trusted answer, or an answer for another token).
  A chain whose only active orders are untrusted rows of ONE burner token is never struck: at most 25 calls of 300,000 gas per cycle.
- **Cadence.** 30 s start to start; after a cycle that overran, the next starts 1 s later. The watchdog (5 min) only alerts.
- **Choices the details left open:** the freeze read's limit is 10 s; reconcile holds an order 20 cycles for a missing receipt,
  with no limit while a write keeps failing (alert at 20, then every 120 cycles).
- **ADR-028 is not in the repo.** `docs/ADR/` ends at ADR-027; the code cites ADR-028 sections. Adding it is the Architect's file
  (and `gen-claude-state.mjs` then needs a regenerated block).
- origin/main moved once during the goal (PR #742: docs and tests); merged, no file in common.
- origin/main moved again AFTER the verify and before the first push (PR #745: the scheduled token catalog refresh, two generated
  JSON files). No file in common and `git merge-tree` reports a clean merge. It is NOT merged into this branch and the verify
  did not see it. The push printed GitHub's notice of 5 Dependabot alerts on the default branch (1 critical, 1 high, 2 moderate,
  1 low): they are main's, this branch adds no dependency and changes no lockfile.
- **File:line references in the agent docs.** This branch moves code that `CLAUDE.md` and `contracts/order-engine/CLAUDE.md` cite.
  The header diagram of `executor.js` keeps its 14 lines so `executor.js:40-44`, `:46-60`, `:40-62` stay true; the others are updated
  (`retry-policy.js:45-62`; `executor.js:307, 512, 520, 536`). Changing one line of `CLAUDE.md` moved the `AGENTS.md` pin
  (`check-agents-parity.mjs --write`; no rule changed, `AGENTS.md`'s text is untouched). Pre-existing and left alone: the runbook's
  section 1 table cites `executor.js:101` and `:107` for gas tiers that now live in `gas-tier.js`.

### Assumption that turned out wrong
- **"The keeper suite passes" on Node 26 did not mean CI's Node 20 and 22.** `AbortSignal.timeout`'s timer is unref'd there: one test
  of this branch (a fake request with nothing holding the event loop) ended the runner, 2 failed of 2,843. Found before the verify by
  running the suite on all three; fixed in the test (table 7). The shipped code is not affected: a real request holds a socket.
- **A healthy next cycle hid two faults.** The first tests for "a read error never clears the ready list" passed with the fault
  planted, because the next scan put the rows back. The mutation proof showed it; the new tests take the scan away.
- **The fake chain's transaction hash depended on how many transactions came before**, so two keepers taking the same orders in a
  different sequence differed in a field that is not a decision. Now it depends on the order alone.

### Concern
- **Ready-list dilution.** An attacker with real balance and allowance can hold rows that answer "executable" and never execute (an
  unusable stored route). They are tried, go to the back, and 15 rows are tried per cycle, so an honest ready order waits
  ceil(such rows / 15) cycles at most; the wallet ceiling (36) bounds one wallet. Not a regression: origin/main tried 15 rows in all.
- **The reconcile list is in memory.** A restart between a sent transaction and its record loses the hold; the order is then seen
  `executing`, unlocked after 60 s and asked again (the contract's nonce and DCA interval stop a second fill). The record of the
  first fill is then missing until `list-missing-fills.mjs` / `backfill-execution.mjs` is run, as on origin/main.
- **`lockOrder`** cannot tell a lost race from a win if PostgREST answers without the row (pre-existing, not verified here).
- **Deploy precondition.** The freeze read now fails closed: without a readable `circuit_breaker` row id='dca' every DCA order is
  delayed. Runbook section 9 and `DCA-FREEZE.md` say how to check before deploying.
- The mutation tool edits `src/` files in place for its 7 app mutants and restores them; after an interrupted run check `git status`.

### Test gap
- No test talks to a real PostgREST: the keyset filter (`or=(created_at.gt."ts",and(created_at.eq."ts",id.gt.id))`), the bulk
  `expired` write and the ceiling reads are checked against a filter evaluator written for these tests.
- The fork test needs an RPC, so CI skips it; it reads the latest block, so a change to the executor's registry would change it.
- Few untrusted orders had a fault-free window in the property test (36 / 28 / 21 asserted per seed); the rotation's own bound is
  also covered directly by `untrusted-scan.test.mjs` and the two flood tests.
- The mutation proof ran on Node 26 only.

### Performance concern
- The keeper now reads EVERY active order each cycle: ceil(rows / 500) Supabase requests of whole rows, where it read 15 rows.
  At 10,000 active orders that is 20 requests per 30 s per chain. A narrower `select` would cut the bytes; not done (the path needs
  the row as origin/main read it).
- Trusted scan: ceil(trusted / 100) `eth_call`s of about 2.5M gas each per cycle; a failed batch is asked again as up to 100 single
  calls (184 calls in the worst cycle of the property test).
- Order creation makes two more reads (36 ids, 400 ids; 3 s limit each), three and an on-chain read once the chain holds 400.
- `scan-property.test.mjs` is the keeper suite's longest file (18 to 34 s alone); the suite, files in parallel, takes 26 s on Node 26.
- The cycle fixture left one copy of `executor.js` in the temp directory per load (2,675 directories, about 470 MB, after this
  goal's runs). Fixed in commit 8: mkdtemp directories removed when the test process ends; the leftovers were removed.

## Further reads (beyond the goal's list)
- Architect pack: `audits/A88-pr714-findings.md`, `audits/A91-pr714-round2-findings.md`, `goals/150-keeper-order-scan-adr028.txt` (linted OK, 3865 bytes).
- Agent memory notes on PR #714's three rounds, on the quiet-machine verify and on asking once.
- PR #714's branch (`fix/keeper-active-orders-window`, read only for ideas): the commit list, the diff stat and the head of
  `executor-cycle.fixture.mjs` (the idea of loading the shipped `executor.js` from a temp copy).
- Repo: `contracts/order-engine/CLAUDE.md`, `schema.sql` (orders table, rate-limit function), `retry-policy.js`, `record-execution.js`,
  `backfill-execution.mjs` (head), `price-sources.js` (registry ABI), `alert.js` (`alertOps`), `idle-backoff.js`, `redact.test.mjs`
  (source guard), `viem-wrapped-errors.fixture.mjs`, `executor-paused-cycle.test.mjs`, `src/lib/order-engine/executor-feed-registry.ts`,
  `dca-floor-tier.ts`, `failed-reason.ts` and its test, `config.ts` (V3 chain list), `src/lib/chains/clients.ts` and `chainlink-feeds.ts`,
  `src/config/dca-feed-registrations.json`, `scripts/agent-verify.sh` (header and keeper check), `ci.yml` (keeper and Foundry jobs),
  `keeper-tests.yml`, `docs/DEPLOYMENTS.md` (V3 rows).
- A read-only sub-agent mapped how v1 and v2 show order errors and failed reasons (`supabase.ts:139-141`, `useOrderEngine.ts:1071-1083`,
  `dca-model.ts:215-231`, the callers of `failedOrderReason`).
- For commit 8: `swap-route.js` (`computeNetChunkAmount`), the deviation and floor constants of `executor.js`, `gas-tier.js`,
  `test/TeraSwapOrderExecutorV3.t.sol` (head), `TeraSwapOrderExecutorV3.sol:79-108` and `:1149-1174` (order struct, hash, domain),
  `EXECUTOR-OPERATIONS.md` sections 1, 4, 8, `runbook-rpc-inventory.test.mjs`, forge-std `Vm.sol` (`skip`, `envOr`).
- Read-only calls on Base through public RPCs: `whitelistedRouters`, `tokenUsdFeeds`, `paused` on the V3 executor, Multicall3's code,
  and `canExecute` for an order signed with a throwaway key (table 3).
