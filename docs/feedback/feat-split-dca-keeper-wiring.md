# Feedback: feat/split-dca-keeper-wiring (goal 158: Split DCA, the coordinator wired into the keeper)

Branch cut from origin/main `e3a45a74` in its own worktree. Specification: the goal text and
`goals/158-details.md` (BINDING, A to G) of the architect pack; SPEC-BASKET-DCA §4, §4a, §5, §6, §10, §11;
ADR-027; ADR-028. Tables are in `feat-split-dca-keeper-wiring.evidence.md` beside this file.

## Checklist
- [x] 1. The duty list (details A): evidence §1, written before any code.
- [x] 2. The database adapter and the missing-tables state (C). Evidence §2, commit 2.
- [x] 3. The basket step of the cycle: read, in flight, clock, time limits, prices, order of work (B.3 to B.8).
- [x] 4. Legs kept out of the scan and the pre-lock check (B.1, B.2).
- [x] 5. Capability, scan line, /health, alerts (D); the audit carry-over R2-1 to R2-4 (E).
- [x] 6. Tests and mutants (F); runbook section for the new line, fields, alerts and the deploy order.
- [x] Mutation tool; keeper suite by hand on Node 20 and 22; gitleaks on the branch; load-gate self-test.
- [x] ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit; result here; docs commit; push.

## Owner answers (asked once, 2026-12-08; they supersede the goal text)
1. `keeper_runtime_config.basket_capable` exists nowhere. Added to the unapplied migration
   `20261116120000_baskets_split_dca.sql` and its `schema.sql` copy, so the column exists exactly when the basket
   tables do. The keeper writes it only after both tables answered; the boot upsert of the cap is unchanged.
2. The stable leg's `bandAdd` (the feed's deviation threshold, SPEC §4a) has no config source. It goes in the
   keeper's own feed table (`price-sources.js` CHAINLINK_USD_FEED_BY_CHAIN): `deviationBps: 30` on Base USDT and
   DAI, pinned by a test to SPEC §4a. maxStaleness is read on-chain (`tokenUsdFeeds`). A stable with no
   `deviationBps` has no own-feed price: the quorum price with bandAdd 0 decides (the SPEC's else branch).
3. `orders.basket_id` is read only from rows the keeper already fetches with `select=*` (scan pages, path rows,
   the leg rows fetched by order hash). No orders request names it: the orders guard stays green and strict.
   The one orders column the guard cannot see is `basket_id`; a test pins that.
4. Leg hashes come from baskets with `status = active` OR `created_at` within the last 91 days (orders expire
   within 90): every basket whose legs can still be live. Only active baskets are decided. Still one read.

## Decisions and findings, as they came
- Commit 2. The repo's supabase-migration skill says a shipped migration is never edited. 20261116120000 has NOT
  shipped (production has no basket tables; the snapshots say so), and the owner chose editing it (answer 1): a
  deviation decided by the owner, recorded here. CHANGED EXPECTATION in `basket-coordinator.test.mjs` (the
  migration test, in CAPITALS there too): the existing tables now gain TWO nullable columns with no default
  (`orders.basket_id`, `keeper_runtime_config.basket_capable`), not one.
- Commit 2. The journal read counts its rows (`Prefer: count=exact`) and rejects when the rows read do not add up.
  A row stored after the count BEHIND the keyset cursor is not seen: the read is the journal as counted. Only the
  current tick is ever written, so that row is another keeper's current tick, and this keeper's insert of it meets
  the unique key and reads the stored row back (C.1). Both cases are tests (`basket-db.test.mjs`).
- Commit 2. Before the boot probe the tables' state is `off` (the cycle fixture never runs `main()`): no basket code
  and no line, so every existing cycle test and the differential see no new request. A row with `basket_id` is
  refused in every state but `present`.
- Commit 2. C.2: no Postgres client is installed and none may be added. `basket-doubles.pg.test.mjs` runs the
  database's half through `psql` when `BASKET_DOUBLES_DSN` is set (a DSN with no psql FAILS); here it is skipped:
  the database's half is NOT verified.
- Commit 3. Commit 3 alone is not deployable: legs still reach the ordinary scan until commit 4 keeps them out.
- Commit 3. B.6 read as "the keeper loop goes on": a DATABASE call that timed out or lost its connection stops the
  remaining decisions of the cycle (logged; they wait for the next cycle), so 100 baskets never cost 100 x 10 s. A
  price that times out is that basket's price_error and the loop over baskets goes on.
- Commit 3. A price's age is judged by the price module's own clock, exactly as the ordinary DCA path judges its
  quotes; decisions use the clamped basket clock (B.5). The basket step has its OWN cycle quote context, so the
  ordinary orders' context (its batches and their order) is untouched.
- Commit 3. Two wiring refusals, both fail closed: `no_v3_executor` (no V3 executor configured: the baskets are read
  so their legs stay out of the ordinary path, none is decided) and `leg_hash_mismatch` (a leg row whose stored
  order_hash is not the hash of its signed fields).
- Commit 3. Edge (not changed): the basket step runs after the cycle's "no active order" return. On a chain with
  no active order at all, a basket whose legs all finished keeps status `active` until a cycle with an active
  order runs. Nothing executes meanwhile; only the status lags.
- Commit 3. The redaction source guard (`redact.test.mjs`) caught a log line that passed an error through a helper
  inside the sink. The helper returns a kind, an HTTP status or a name only; the label is now built before the sink.
- Commit 4. The scan holds RECORDS, not rows (goal 150b R3.1), so a leg is told by a key built while the row is whole
  (`basketLeg` on the record: basket_id, whether its SIGNED order is V3 DCA, its computed hash). CHANGED EXPECTATION
  in `scan-memory.test.mjs` (CAPITALS there): a record has ONE MORE KEY, `basketLeg`, null for any row that can never
  be a leg. A first wiring that filtered rows by their order_data asked non-pick legs anyway; the probe caught it.
- Commit 4. CHANGED EXPECTATION in `execution-path-unchanged.test.mjs` (CAPITALS there): ONE MORE ADDED LINE, the B.2
  check before the lock; the loop is otherwise the frozen main copy.
- Commit 4. Leg by computed hash: only rows whose SIGNED order is V3 DCA are hashed (column `order_type` is not
  trusted), and only while the tables are there. Tables there and no basket read answered yet: every signed V3 DCA
  row is held out (never asked) until one answers; limit orders go on (test).
- Commit 4. The same signed order stored again (F.3): `orders.order_hash` uniqueness in production is not proven
  (the order-hash PR's feedback says "assumed"). The basket's legs are its own rows (basket_id = the basket): a copy
  with basket_id null is held out by its computed hash and never runs, and does not block the basket; a copy that
  claims the same basket makes four rows and the coordinator's exactly-three rule blocks it. Both are tests.
- Commit 4. A leg past its expiry stays in the scan's input so the scan marks it expired as any order (never asked).
- Commit 4. `basket-coordinator.test.mjs` guards that executor.js never names basket_id: still true (the leg logic is
  in basket-legs.js); a comment of mine was reworded, the guard is unchanged.
- Commit 5. D.1: basket_capable is published false when the tables are there but there is no V3 executor or the
  self-check fails, and not published at all when the tables are not there (the column is the same migration's). The
  self-check is a known answer (`SELF_CHECK_KNOWN_PICKS`) plus "the same tick twice is one row" and "no pick while in
  flight": a change to the coordinator or the selection module that changes the answer turns basket_capable off
  until the constant is reviewed. Mutant M26 (the boot publish ignoring the self-check) SURVIVES: no cycle test can
  make the shipped coordinator fail its own self-check without a test hook in production code; the self-check's
  refusals are unit tests (five broken coordinators).
- Commit 5. D.3 "blocked for 3 ticks in a row" counts basket TICKS (its timeline), not cycles; a tick it was not
  blocked in, or a tick nobody saw, starts the run again; one alert per run. "A leg executed with no stored pick":
  the journal is read before the leg rows (the coordinator needs leg rows no older than the journal), so a pick
  another process stored and filled in between would look missing; the basket's journal is read again and only a
  count still short alerts, once per leg and fill count. CHANGED EXPECTATION in `ops-alert-cooldown.test.mjs`
  (CAPITALS there): ONE MORE NEVER-SUPPRESSED KIND, `basket-leg-without-pick`.
- Commit 5. A new basket is announced once per process when none of its legs has executed (the DCA rule: a restart
  before the first fill announces it again); its legs never get the "New DCA position" alert.
- Commit 5. Defect in MY commit 3 code, found and fixed: the step computed every basket's timeline, and the timeline
  throws on a basket row that does not parse, so ONE such row stopped every basket of the cycle. Now only a basket
  with picks needs it. Failing first: the new test fails with the old line (mutant on `basket-wiring.js`).
- Commit 5. E: R2-2 is comment text in `basket-coordinator.js` (no rule touched); R2-3 corrected in the coordinator's
  evidence row 10; R2-4 the old signature is marked SUPERSEDED in place, not removed.
- Commit 6. DEFECT IN MY COMMIT 4, FOUND BY THE PROPERTY TEST (F.1) AND FIXED: with two keeper processes, one pick ran
  twice (seed 23). The path reads its rows once before its loop, so the check before the lock judged a row another
  process had run meanwhile. Fix: a pick records the `dca_executed` it was made on, and just before the lock a pick's
  row is read again (by id, active, this chain) and refused if that count moved, if it is no longer active, or if it
  cannot be read. Rows that are not picks are not read again. CHANGED EXPECTATION in `execution-path-unchanged.test.mjs`
  (CAPITALS there): THE ADDED LINE NOW AWAITS THE CHECK. `basket-legs.test.mjs`'s `pickOf` gains `done` (the shape of a
  pick, not an assertion).
- Commit 6. Pre-existing, not changed (`lockOrder` is byte-pinned; `docs/feedback/fix-keeper-order-scan-adr028.md:226`):
  a lock lost to another process is not detected when PostgREST answers `*/*`, so two processes can both SEND one pick;
  the V3 contract's `dcaInterval` refuses the second (2 refused sends in one seed, two processes; 0 with one process in
  every seed and sweep run). A reverted send of a leg may count an order miss under ADR-026. One keeper per chain is
  the deployment rule (`executor.js:46-60`); this matters only if two run.
- Commit 6. Picks share the 5 executions per cycle (`MAX_BATCH`) with ordinary orders, ordinary rows that were ready
  first go first: 100 baskets' 100 picks take at least 20 cycles (measured: 38 of them were still waiting at the end of
  tick 0). A pick not run in its tick is not replayed; the coordinator catches the leg up in the next tick (133 picks
  for 100 baskets). Whether picks should go before ordinary orders is a product question for the Architect.
- Commit 6. M26 (commit 5, SURVIVED) is now KILLED: a test loads a copy of executor.js whose one import of the
  self-check names a double that refuses (no hook in shipped code).
- Commit 6. The property test and the restart sweep pay CoinGecko's 250 ms pacing in real time (7 min in one file); they
  are a fixture plus four test files that node --test runs side by side (about 2.5 min). No case, seed or call was cut.
- Commit 6. The spec puts Arbitrum out of phase 1 (SPEC §1, line 29): the runbook's deploy order says Base only.
- Commit 7 (F.5, a commit of its own after commit 6). `basket-fork.test.mjs`: the shipped cycle against the REAL V3
  executor on a local anvil fork of Base (public RPC reads only), one basket, ticks 0, 1 and 3, tick 2 missed. Real:
  executor, signature, whitelist, fee, DCA interval, tokens, feeds, Multicall3, the chain's clock. Not real: Supabase,
  the swap API, the off-chain prices (the fixture's), the whitelisted Velora router's code (replaced on the fork by a
  623-byte router that pays the quote, source in the test), the keeper's address impersonated (no key). CI skips it (no
  `BASE_FORK_RPC_URL`).
- Commit 7. FIXTURE DEFECT FOUND BY THE FORK TEST AND FIXED: my basket fixture signed every leg with `minAmountOut: "1"`
  and `maxSlippageBps: 50`, not production's shape. On the real executor every leg with `dcaTotal > 1` reverts
  `InvalidMinOutput` (`TeraSwapOrderExecutorV3.sol:530`, the scaled minimum rounds to 0). A leg is now signed as
  SPEC §2 item 6 says: as a single-token DCA order (`v3-min-derivation.ts` via `use-dca-form.ts:366`), fair value of the
  leg's total less `maxSlippageBps`, at the production default 300 (`types.ts:63`). Every keeper test re-run: 0 fail.
- Commit 7. The property test's DAI out-of-band price moved from 1.03 to 0.97 (below its band, as USDT). A stable 3%
  dearer than the price its leg was signed at is under that leg's own signed minimum after the fee: unfillable, as any
  DCA order (ADR-013). Not a basket rule; for the Architect: a basket keeps picking such a leg, and what the keeper's
  floor and miss ladder then do to the basket is NOT tested here.
- Commit 7. anvil answers `eth_gasPrice` as base fee + 1 gwei (a fixed tip; `--gas-price` does not change it, measured),
  which the keeper's Base gas tier rightly SKIPs. The fork test's transport answers base fee + 0.001 gwei, as Base does.
- Commit 8. The mutation tool's control run FAILED on unmutated code at 900f2ba5: it runs each named test file under a
  120 s limit, and `basket-property.test.mjs` had grown past it with commit 6's mix (about 2 min 20 s; CI and the verify
  set no per-file limit). The two control seeds moved to `basket-property-control.test.mjs` (20 s), which mutant B24 now
  runs (KILLED, 2 failing); the twelve fault seeds and the mix over all of them stay in `basket-property.test.mjs`. No
  seed, case or assertion was cut; the tool's limit is unchanged.
- Commit 8. CORRECTION of my commit 6 evidence row for F.2: it credited mutants B1, B2, B14 and B17 to
  `basket-scale.test.mjs`, but no mutant of the tool runs that file (they are killed by the files they name). Row fixed.
- Merge. origin/main moved to f146e639 (14 commits, the Sentry package removal; no file of this branch): merged with a
  signed `--no-ff` commit, `npm ci` again at the root and in the keeper folder; the mutation tool, the hand checks and
  the verify ran on that merge commit, 146842eb.

## Evidence (filled at the end; at most 25 lines, tables in the evidence file)
1. Duty table: evidence §1 (36 duties, source and place each); where each landed and its test: §2.
2. Per commit: evidence §2 (2 to 6), §5 (7), FEEDBACK (8): file:line, tests, mutant or failing-first proof. Defects found and fixed,
   failing first: the B.2 stale pick (my commit 4, found by F.1, seed 23), one unparseable basket stopping all (my
   commit 3), legs signed with minAmountOut 1 (my fixture, found by the fork test: InvalidMinOutput on the real V3).
3. Property test (F.1): evidence §3. Invariants (a) to (d) plus the fake chain's ADR-028 check: 0 violations in 2 control
   and 12 fault seeds. Mix: down 9, price 54, journal 18, restart 15 (7 landed), rpc 53, stable out of band 48, cancelled
   4, expired 2, two processes 4 (85 concurrent rounds, 16 duplicate inserts). Restart sweep: 64 calls x landed/not =
   128 runs, 0 violations. Refused sends 2 (two processes only: the pre-existing lockOrder race, FEEDBACK commit 6).
4. Ordinary orders (F.2): evidence §4. 0 baskets: request for request equal to origin/main's executor.js (seeds 1-3; 36,
   35, 33 fills), tables present or missing; ADR-028 property numbers byte-identical to origin/main. 100 baskets: every
   basket and ADR-028 bound in each of 24 cycles; 6 to 15 eth_call and 5 sends per cycle; non-pick legs 0 RPC calls.
5. Fork test (F.5): evidence §5. Real V3 on a Base fork (block 67,853,673): ticks 0, 1, 3 stored, tick 2 never; 4 fills,
   each on a pick of its tick; per leg dcaExecutions = dca_executed = picks: 2, 1, 1.
6. CHANGED EXPECTATIONS (CAPITALS in each test): scan-memory (record key `basketLeg`); execution-path-unchanged x2 (one
   added line; it awaits); ops-alert-cooldown (never-suppressed `basket-leg-without-pick`); basket-coordinator migration
   test (two new columns). Mutation tool at 146842eb, Node v22.23.5: 74 of 79 KILLED, 0 survived, 5 NOT RUN (A7, A8, A9,
   A13, A15: no ORDERS_SQL_TEST_DSN); B1 to B24 all KILLED. Keeper suite by hand: 3058 tests, 0 fail, 2 skipped, Node
   22.23.5 and 20.20.2. Verify: PASS at 146842eb (`node -v` v22.23.5; load `{ 1.92 5.01 4.98 }`, gate GO, self-test 15.66 WAIT / 9.5 GO): suite 12653 pass 0 fail, lint-delta +0/+0, tsc 0, build ok, v1-css, v1v2-parity 126, rpc-budget 36, codeql new 0 (head 11 = base 11), keeper node20 and node22 3056 pass 0 fail; 14 min 24 s. SHAs: last code commit 146842eb, docs commit in the report. Compare:
   https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-keeper-wiring
   NOT verified: C.2 database half (no Postgres); SQL mutants A7, A8, A9, A13, A15 (no DSN); the fork test in CI (no RPC: skipped);
   two keeper processes racing inside one request; what the floor and miss ladder do to a basket whose leg falls under
   its own signed minimum; anything in production (no basket tables there).

---

# Round 2 (goal 158b, after audit A118: blocked 0C/2H)

Specification: `goals/158b-details.md` (BINDING, sections 1 to 5) and the A118 findings S-1 to S-5. Round 1 base for
every failing-first proof: `e3b7a76b`. origin/main `f146e639`, unchanged since round 1 (no merge needed at the start).
Tables in the evidence file under "Round 2".

## Checklist
- [x] Commit 1. S-1: a row with `basket_id` null is held only when its computed hash is in the LAST GOOD read's leg
      hashes (empty before the first good read). CHANGED EXPECTATION in `basket-legs-cycle.test.mjs`.
- [x] Commit 2. S-1, S-3: one column list for the probe and the cycle read; state `drift`; the line's tail
      `baskets=N decided=N picks=N blocked=N held=N basket_read_errors=N` (`baskets=N?` after a failed read); /health;
      alert `basket-read-failing` after 10 cycles in a row; the log names the failure's kind and HTTP status; runbook.
- [x] Commit 3. S-2: `basket_capable_at` (migration + schema.sql + snapshot test); ONE writer; every row of details §3.
- [x] Commit 4. S-2: runbook rules (stop, roll back, stale stamp); `BASKET_CHAINS` (default 8453).
- [x] Commit 5. S-4: the basket step on the no-active-order path; S-5: one boot line with the tables missing.
- [x] Details §6 (MISSED at first, added): the red `CI / full-suite` test `production-columns.test.ts:150`; the cause
      measured; the sources read once per file run; that test given the keeper folder only. Its own commit.
- [x] The auditor's failure paths through the shipped cycle (503, time-out, 400/42703; 40 cycles; 0 and 100 baskets)
      against origin/main; the capability table measured; the five named mutants.
- [x] ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit (Node 22, load gate); result; docs commit; push.
      Run 2 on `d2b90430`, PASS; run 0 (stopped, not counted) and run 1 (FAIL codeql, fixed) in the evidence file R2 §5.

## Decisions and findings, as they came
- Commit 1 (S-1). `basket-legs.js` isLeg: the line `if (legHashes === null) return key.v3Dca === true` is gone; null (no good
  read yet) is the empty set, so only a row with `basket_id` is held. The gate's no-answer case reads null the same way.
  ACCEPTED by the Architect, not a gap (158b §1): between a restart and the first good basket read, a copy of a leg stored
  with `basket_id` null runs on the ordinary path (production's UNIQUE(order_hash) `unique_order_hash`, read by the owner
  2026-11-18; the server computes the hash; only the owner's own wallet can store such a row; the contract bounds it by
  the order's own signed terms; the first good read ends it). Pinned by `basket-legs.test.mjs` as accepted.
- Commit 1. CHANGED EXPECTATIONS (CAPITALS in each test): `basket-legs-cycle.test.mjs` "tables there, no basket read
  answered yet" now asserts that an ordinary V3 DCA row IS ASKED AND EXECUTED while the read fails and that the legs are
  held (round 1 asserted the hold); `basket-legs.test.mjs` "no good read yet (null)" now asserts that a signed V3 DCA row
  without `basket_id` IS NOT A LEG.
- Commit 1. The auditor's failure paths as tests through the shipped cycle: `basket-read-failing-{503,timeout,42703}.test.mjs`
  (suite in `basket-read-failing.fixture.mjs`): a restarted keeper whose every basket read fails from its boot on, 40
  cycles, 0 and 100 baskets, against origin/main's executor.js on the same 30 seeded ordinary rows (12 of them V3 DCA).
  Failing first on e3b7a76b: 6 of 6 fail at cycle 0 ("DCA: 0 here, 2 on main"). The `timeout` worlds load a copy of
  executor.js whose one basket-db.js import names a double with a 100 ms limit (the shipped 10 s x 40 cycles would be
  400 s per world); the fake holds each request open until the keeper's own AbortSignal ends it.
- Commit 2 (S-1, S-3). One column list per table: `basket-db.js` BASKET_COLUMNS and JOURNAL_COLUMNS, used by the boot probe,
  the cycle's reads, the journal read-back and the insert's answer. The schema guard reads the constants (21 vitest pass).
- Commit 2. State `drift` (42703 or PGRST204 on either table, at boot or from a cycle's read): no basket decided, a row with
  `basket_id` never runs, one alert, ordinary orders go on. While the state is `unknown` or `drift`, each cycle asks the
  probe first (both tables, the cycle's own column lists); only its `present` lets the cycle read. Why: a good `baskets`
  read alone cannot see a drift on `basket_ticks` while no basket is active, and would end `drift` too early. Cost: 1 or 2
  limited GETs per cycle while `unknown` or `drift`; in `present` nothing changes (the 0-basket differential still has
  exactly one GET of `baskets` per cycle).
- Commit 2. ONE alert kind, `basket-read-failing`, for both triggers the details name: 10 cycles in a row with a failed
  read, and `drift` (at once). Once per run of failures (a good read ends the run with a log line, no alert); the ops
  cooldown (10 min per kind) applies on top. So with 42703 from boot there is exactly one alert in 40 cycles (cycle 0), and
  with 503 or a time-out exactly one (cycle 9).
- Commit 2. The six-number tail is on the line while the tables are `present`, `unknown` or `drift` (round 1: `present`
  only), so a failure in `unknown` or `drift` shows. `baskets=N?` whenever the cycle has no good read of its own: its read
  failed, or the basket step did not run (the early returns: an order read that failed with no row, a reconcile pending,
  the RPC-auth pause). The journal read again before the no-pick alert counts in `basket_read_errors` when it fails, but
  is not a failed cycle (the cycle's read answered).
- Commit 2. The log names a failure by kind and HTTP status only (`basket-db.js` failureOf): `missing-table`,
  `column-drift`, `http`, `bad-answer`, `timeout`, `transport`, `error`; e.g. `basket read FAILED (http, HTTP 503) -- no
  basket decision this cycle; ordinary orders go on` (true again since commit 1).
- Commit 2. CHANGED EXPECTATIONS (CAPITALS in each test): `basket-db.test.mjs` (the probe's answer has `kind` and `status`;
  it reads the cycle's column lists, not `select=id`); `basket-tables-missing.test.mjs` (the probe's request text);
  `basket-step.test.mjs` (the count is named `basketReadErrors`; the log says `(http, HTTP 500)`; a failed read carries the
  last good count); `basket-visibility.test.mjs` and `basket-scale.test.mjs` (SIX FIELDS IN THE TAIL, `held` and
  `basket_read_errors` added; /health `readErrors` IS NOW `basketReadErrors`, `fresh`, `held`, `failingCycles` added);
  `runbook-basket-section.test.mjs` (six fields, the failed-read example line, ONE MORE ALERT KIND, the /health fields).
- Commit 2. The 40-cycle suite gained a third world per kind: 100 baskets with the failure starting right after a good boot
  (the probe answered; the cycle's own read fails), and per cycle: the line equals origin/main's line plus
  ` baskets=0? decided=0 picks=0 blocked=0 held=H basket_read_errors=1`, /health says the same, one failure line naming
  kind and status, the alert in exactly one cycle, every other Telegram message equal to main's. 9 of 9 pass (40 s).
- Commit 2. Mutation tool: B6 and B17 RETARGETED (their text changed: the probe's helper, `active()`); C1 (the hold on v3Dca
  restored), C5a, C5b, C5c (a failed read not counted: the run, the read's count, the probe's count) added. 6 of 6 KILLED.
- Commit 3 (S-2). `keeper_runtime_config.basket_capable_at TIMESTAMPTZ` (nullable, no default) in the unapplied migration
  and its schema.sql copy, with the readers' rule in both columns' comments and in the rollback list. CHANGED
  EXPECTATION: THREE NULLABLE COLUMNS ON EXISTING TABLES (`basket-coordinator.test.mjs`). No database was touched.
- Commit 3. ONE writer: `basket-db.js` publishBasketCapable writes `basket_capable` and `basket_capable_at` and nothing
  else. Round 1 also wrote `updated_at`; now the boot's `no_price_fill_cap_usd` upsert alone owns `updated_at` (no web
  reader selects it: `src/` reads `paused, paused_since` and `no_price_fill_cap_usd` only). The upsert's body is pinned
  to its four columns (`basket-capability-keeper.test.mjs`).
- Commit 3. WHEN, in `basket-capability.js` (pure; the writer, the tables, the failed-cycle count, the log and the
  keeper's clock injected): every row of details §3. `update()` runs on every tick: at the cycle's start (so the RPC-auth
  pause, a pending reconcile and a failed order read still refresh: the keeper is alive), right after the basket step
  (so drift, the 10th failed cycle, a good read again and unknown -> present are written at once), and on the idle probe
  tick. Why the probe tick: with no active order a full cycle runs only every 300 s (`IDLE_POLL_INTERVAL_MS`), so a
  refresh on full cycles alone would let the stamp of an idle chain pass 5 minutes, and an idle chain is exactly where
  the first basket is created. A change is written at once; the same `true` again at most once per 60 s; `false` is not
  refreshed; a failed write is tried again no sooner than 60 s after it (logged each time, kind and HTTP status only).
- Commit 3. Shutdown: `shutdown.js` takes an optional `beforeExit` (the keeper gives it `basketCapability.stop()`). It
  starts at the first signal right after the flag is set, beside the loop's stop and the running cycle's end, which are
  unchanged; the exit (0) waits for it at most 2 s from the signal (`BEFORE_EXIT_LIMIT_MS`; the write itself has the same
  2 s limit). So the order in flight is never delayed; with no cycle running the exit can come up to 2 s later than
  before (pm2 gives 200 s). A second signal exits 1 at once, as before. A capability write already in flight at the
  signal is awaited first, so the `false` is the write that lands last. After `stop()` nothing writes.
- Commit 3. /health `stats.baskets.capable` is what this process last STORED and `capableAt` its stamp (CHANGED
  EXPECTATION in `basket-visibility.test.mjs` and `runbook-basket-section.test.mjs`: `capableAt` added). The boot lines
  moved to `basket-capability.js` (the runbook test reads that file too); `unknown` at boot now says `-- it is written
  when a basket read answers`.
- Commit 3. CHANGED EXPECTATION in `basket-scale.test.mjs` F.2 (0 baskets against origin/main): WITH THE TABLES PRESENT
  THE OTHER REQUESTS ARE origin/main's PLUS ONE REFRESH PATCH A MINUTE (every second cycle from cycle 2, with that cycle's
  stamp); everything else still equal. The three worlds now have the chain's `keeper_runtime_config` row, as production's
  boot upsert leaves it (without it every refresh logs `NOT stored`).
- Commit 3. Measured (`basket-capability-keeper.test.mjs`): 20 cycles 30 s apart (10 minutes) = 10 PATCHes (the boot's and
  one refresh every 60 s), and they are the only `keeper_runtime_config` requests; before every cycle the stamp is at most
  60 s old. On the 40-cycle failure paths: `unknown` from boot writes nothing; otherwise exactly one `false`, in the
  alert's cycle (cycle 9 for 503 and time-out after a good boot, cycle 0 for 42703), nothing `true` after it.
- Commit 3. Failing first on e3b7a76b (`failfirst.sh`: e3b7a76b's shipped code, this branch's test and fixtures): the
  keeper file imports nothing new (the details' numbers as literals; the module's constants pinned to them in
  `basket-capability.test.mjs`). 11 of 13 fail: boot true (the body is `basket_capable, updated_at`), boot false (no
  stamp), unknown then present (nothing written when the read answers), the refresh (1 write in 20 cycles, not 10),
  drift (no false), 10 failed cycles (no false), a failed write (no kind), and all four shutdown tests (no false). The 2
  that pass pin what round 1 already did right: nothing with the tables missing, the upsert's columns.
- Commit 3. Mutants C2 (the refresh removed), C3a (the shutdown not given `stop()`), C3b (`stop()` writes nothing): 3 of 3
  KILLED.
- Commit 4 (S-2). Runbook § 11 "Stopping or rolling back a keeper while baskets are alive": three rules. (1) The API's
  flag `BASKET_DCA_ENABLED` (SPEC §6's name) off first, before a stop over 5 minutes or a rollback, when the API ships.
  (2) NEVER a keeper built before PR #766 on a chain with an `active` basket or a leg whose signed expiry is in the
  future, with the read-only count written out (one SELECT: `active_baskets`, `legs_not_expired`; both must be 0). The
  count is literal to the rule: a leg counts by its signed `expiry` whatever its row status, so after a completed basket
  the count stays above 0 until the legs expire (at most 90 days); that is the rule as written, the conservative side.
  (3) A stamp 5 minutes old or more: what it means, what to look at, never set by hand. Each pinned by
  `runbook-basket-section.test.mjs` to the spec's text, the migration's and schema.sql's columns (and that `expiry` is
  unix seconds), the 90 days of `basket-db.js`, and the keeper's own log lines.
- Commit 4. `BASKET_CHAINS` (keeper env, comma-separated chain ids, default `8453`): `basket-capability.js`
  readBasketChains. Unset: the default, silently. Set to anything that is not such a list (empty, a word, 0, a
  negative, an empty item, more than 10 digits): the default, and one boot line `baskets: WARNING BASKET_CHAINS is not
  a comma-separated list of chain ids: the default (8453) applies`; the value itself is never logged. Only said when
  the basket code runs (tables not missing), so S-5's one line stays one.
- Commit 4. Off the list with the tables present: `basket_capable=false (chain N is not in BASKET_CHAINS (...))`, and the
  step reads the baskets (their legs stay held) but decides none: each is blocked with the new wiring reason
  `chain_not_listed` (`basket-wiring.js` WIRING_REASONS; the step's `chainListed`, default true, so every other caller
  is unchanged), exactly as `no_v3_executor` is handled: no per-basket line, /health `lastBlocked`, the `basket-blocked`
  alert after 3 ticks. The coordinator, the selection module and the execution path are untouched.
- Commit 4. CHANGED EXPECTATION (`basket-visibility.test.mjs`, `basket-capability-keeper.test.mjs`): THE `true` LINE ALSO
  SAYS `the chain is in BASKET_CHAINS` (now one of the conditions).
- Commit 4. Tests: the keeper on Base with `BASKET_CHAINS=1, 42161` (false at boot with the reason; the basket read and
  blocked `chain_not_listed`; nothing decided; no leg fill while every leg is ready on the chain; the ordinary order
  fills; false not refreshed); unset, `8453`, ` 42161 , 8453 ` (true); seven unparseable values (true by the default,
  one warning, the value not echoed); the parser's own table. Mutants C4a (the list ignored: capable everywhere) and C4b
  (the step not told: an unlisted chain decides while it says false): 2 of 2 KILLED.
- Commit 5 (S-4). `executor.js` executeCycle, the `No active orders` path: the basket step runs (its read, the journal and
  leg reads, the coordinator's status work), then `basketStatsNow`, `basketAlerts` and `basketCapability.update()`, as on
  the full path, before `reportScan(0)`. It is given `pricing: false`: the price resolver of that path refuses without a
  call (`refuseBasketPrice`), so nothing is decided there and the step makes no RPC call. The coordinator's rules are
  untouched: status comes first in it (completed, then expired past the end), before any price, so a finished basket is
  closed in that cycle on an idle chain. The one case where the coordinator asks a price with no active leg (first_buy
  `reference`, before t0 + T / 2, all three legs `executing`) is refused `price_error`, fail closed, tick null: it never
  counts to the `basket-blocked` alert (that streak counts ticks); the reference waits for a cycle with an active order.
- Commit 5. Cadence: an idle chain runs a full cycle every 300 s (`IDLE_POLL_INTERVAL_MS`, `idle-backoff.js`), so a
  finished basket on an idle chain is closed within 5 minutes of the cycle that sees its last leg done; the 30 s idle
  probe reads orders only (no basket read on the probe; the capability's refresh is on it, as since commit 3). Said in
  the runbook (§ 11, before the scan line's six numbers).
- Commit 5. Differential with 0 baskets, 6 idle cycles, against origin/main's executor.js (`basket-idle-path.test.mjs`):
  every request of main in every cycle, plus ONE `GET baskets?...` per cycle and the capability's refresh (one PATCH of
  `keeper_runtime_config` per 60 s, cycles 2 and 4); the same RPC (method and kind, in order), the same lines up to the
  scan line's basket tail, the same alerts. With the tables missing: every request, RPC, line and alert as main.
- Commit 5 (S-5). `basket-capability.js` boot(): with the tables missing (or off) it returns without a line; the tables'
  own line (`baskets: tables missing on chain N (...) -- Split DCA is off: ...`) is the boot's ONE basket line. The
  `NOT published` line stays for `unknown` only. CHANGED EXPECTATIONS: `basket-visibility.test.mjs` "tables missing"
  NOW ASSERTS EXACTLY ONE `baskets:` LINE AT BOOT (it asserted the second line); `runbook-basket-section.test.mjs` THE
  `NOT published` ROW IS THE `unknown` STATE'S ONLY.
- Commit 5. Failing first: `basket-idle-path.test.mjs` on e3b7a76b, 6 of 6 fail on behaviour (no status write; no
  `BLOCKED price_error` line; `cycle 0: one basket read 0 !== 1` with every other request equal to main; no
  `basket_read_errors=1`; two boot lines); on f88c0239 the same 6 fail. The two new runbook pins fail on f88c0239, the
  other 11 pass. (The rig now archives `docs/Prompts` too: rule 1 of commit 4 reads `SPEC-BASKET-DCA.md`; without it the
  test failed on ENOENT, a rig gap, not a result.)
- Commit 5. Mutants C6a (the step not run on the idle path), C6b (prices asked there), C6c (the second boot line back):
  3 of 3 KILLED. Keeper suite on Node 22.23.5: 3122 tests, 0 fail, 2 skipped.
- Before the verify. Failing first recorded (rig `failfirst.sh`, labels in the evidence file): the 40-cycle suite fails 9
  of 9 on `e3b7a76b` at cycle 0 on the fills and 9 of 9 on `95514b4a` at cycle 0 on the scan line; the final
  `basket-capability-keeper.test.mjs` fails 14 of 16 on `e3b7a76b`; commit 4's 4 runbook pins fail on `f88c0239`'s code
  with `0245e7ce`'s runbook (the test imports `readBasketChains`, so it cannot load on an older base).
- Before the verify. origin/main still `f146e639`: no merge. `git worktree list` 2678 bytes (< 16 KB). No
  `e2e/category-chips/.harness`.
- Load gate self-test. My first inputs were WRONG: `{ 1 15.66 3 }` puts 15.66 in field 3 (field 1 is `{`), and the gate
  said GO on it. Retested with the value in field 2, as `sysctl -n vm.loadavg` prints it (`{ 2.88 1.94 2.30 }`):
  `{ 15.66 1.00 3.00 }` WAIT, `{ 9.5 1.00 3.00 }` GO, `{ 10.00 1.00 3.00 }` WAIT. The gate is
  `LC_ALL=C sysctl -n vm.loadavg | LC_ALL=C awk '$2+0 < 10'`.
- MISSED, then done: details §6 (the red `CI / full-suite` on `e3b7a76b`) was not on my round-2 checklist. A second
  session the owner had given the same goal by mistake (it stood down, touching nothing) pointed it out after I had
  started the verify on `810881a7`. I stopped that verify (started 10:47:12Z; it had printed nothing, no worktree or
  process left): it was not on the last code commit, and the other session's measuring had overlapped its start
  (load 28, then 44). It is not counted; the ONE verify is the one below.
- §6 cause, measured here (Node 22.23.5): `scripts/orders/production-columns.test.ts` read the sources 4 times
  (allSites, `describe.each` twice, and inside the `:150` test body), and the `:150` test ("the keeper never names
  orders.basket_id") parsed all of them again in its own body: 576 files (527 under `src`, 49 keeper), 4,957,021
  characters; the TypeScript parse is the cost. `:150` before: 1518, 1641, 1556 ms (3 runs, load 18-19, Spotlight
  indexing). On the efficiency cores only (`taskpolicy -c background`, a stand-in for the slower CI runner),
  `e3b7a76b`'s file fails exactly as CI did: `Error: Test timed out in 5000ms.` (6843 ms; a second run 7726 ms).
- §6 fix (test file only; no timeout change, retry or skip): the sources are read ONCE per file run (`SOURCES`, module
  level) and shared by every test; the full collection is computed once (`ALL_SITES`); the `:150` test parses only the
  keeper folder (`KEEPER_SOURCES`, 49 files, 815,169 characters). After: 337, 355, 388 ms (3 runs, load 16-18); on the
  efficiency cores 1743 ms, pass. New test in the same file, "[158b §6] that test reads the keeper folder only and
  loses nothing by it": the keeper-only collection has no unreadable request and its sites EQUAL the full collection's
  keeper sites (so the narrower input checks the same requests), and the file calls `repoSources(` once. 22 of 22 pass.
- Details "Not in this round": `basket.fixture.mjs:170`'s constant signature is left as it is, with a comment that no
  production row could hold it (the API stores an order only when its signature recovers to the row's wallet,
  `src/app/api/orders/route.ts:453`; the fork test signs each leg itself, `basket-fork.test.mjs:168`). Its own commit.
- Verify run 1, on `8bb6d409` (the last code commit then), `scripts/agent-verify.sh --codeql --keeper`, Node v22.23.5
  first on PATH, started 10:57:56Z at `{ 4.66 12.34 10.85 }` (field 2 = 4.66 < 10), ended 11:13:01Z. RESULT: FAIL (1
  failed). suite PASS 12654 tests, 0 failed, 603 files; lint-delta PASS errors +0, warnings +0; tsc PASS 0 errors; build
  PASS; v1-css PASS; v1v2-parity PASS 126; rpc-budget PASS 36; keeper PASS node20 3120/0/0, node22 3120/0/0; codeql FAIL
  `security-extended: head 13, base 11, new by rule+file+message 2 (pack 2.5.0, CLI 2.27.5)`. The two new alerts (read
  from that run's SARIFs): `js/incomplete-sanitization` at `contracts/order-engine/executor/basket-read-failing.fixture.mjs:277`
  and `:282`, "This does not escape backslash characters in the input." Both are mine (round 2's fixture): it built a
  RegExp from the failure text, escaping only `(` and `)`.
- Fix attempt 1 for `codeql` (rule: three at most): the two checks compare text, with no pattern built from it. The
  failure line: `endsWith` one of the two full line ends (`baskets: basket read FAILED (<why>) -- ...` or `baskets: the
  tables' probe FAILED (<why>) -- ...`); the alert: `includes` its sentence. Not a loosening: the match was unanchored at
  the start and anchored at the end (`$`), the alert's unanchored, so `endsWith` and `includes` accept exactly the same
  strings. The 40-cycle suite 9 of 9 pass; mutants C1, C5a, C5b, C5c still KILLED with the same counts. The other
  `new RegExp` uses in the branch take fixed column or table names, with no escaping step, and CodeQL flagged none.
  The verify is run again, once, on this commit (the last code commit).

## Evidence (round 2; tables in the evidence file under "Round 2")
1. Per finding (R2 §1): S-1 `basket-legs.js:79`, `:129-134`; S-1/S-3 `basket-wiring.js:149`, `:192-201`, `:227`, `:242`,
   `basket-db.js:41-51`, `executor.js:1102-1108`, `:1832`; S-2 `basket-capability.js:70`, `:136`, `:155`, `:173`,
   `shutdown.js:23`, `:31`, migration and `schema.sql:457-475`, runbook § 11 `:535`, `:565`, `basket-capability.js:50`;
   S-4 `executor.js:2505-2514`, `:1703`, `:1727`; S-5 `basket-capability.js:139`. Failing first: the 40-cycle suite 9/9 on
   `e3b7a76b` (fills, cycle 0) and 9/9 on `95514b4a` (the line, cycle 0); capability 14/16 on `e3b7a76b`; runbook rules 4/11
   with the old runbook; the idle path 6/6 on `e3b7a76b` and on `f88c0239`. Details §6 (`203014bf`): the `:150` test
   parses 49 files, not 576; 337-388 ms, was 1518-1641 ms; on the efficiency cores `e3b7a76b`'s file times out at
   5000 ms as CI did, the new one passes (1743 ms).
2. Differential under failed reads (R2 §2): 503, timeout, 400/42703; 40 cycles; 0 and 100 baskets: ordinary fills per cycle
   equal origin/main's in every cycle of all nine worlds (DCA `2 3 2 4 2 4 1 3 1 3 ...`, 49 in 40 cycles; 66 fills of every kind), 0 legs, the
   alert once (cycle 9; cycle 0 for 42703). Idle chain, 0 baskets: main's requests plus one basket read (and the refresh).
3. Capability table (R2 §3): every row of details §3 measured through the shipped keeper; refresh 10 PATCHes in 10 minutes,
   the stamp at most 60 s old before a cycle; shutdown false within 2 s, never delaying the exit beyond it.
4. Changed expectations in CAPITALS (R2 §4 lists the files, the reasons are above). Mutants: 36 of 36 split-DCA mutants KILLED at `810881a7` (B1-B24, C1-C6c; control 152 pass), each round-2 one by the tests
   named in R2 §4: C1 (the hold on v3Dca restored) by the 40-cycle suite and `basket-legs*`; C2 (the refresh removed) by
   "every cycle while capable, at most once per 60 s"; C3a/C3b (shutdown not publishing false) by the four shutdown
   tests and one more each (5 each); C4a/C4b (the chain list ignored) by "this chain not in the list"; C5a-C5c (a failed read not counted) by the
   40-cycle suite and `basket-step`; C6a-C6c by `basket-idle-path`. C1 and C5a-C5c again after `d2b90430`: killed.
5. Verify: run 2 on `d2b90430` (the last code commit) **PASS**: suite 12654/0, lint-delta +0/+0, tsc 0, build, v1-css,
   v1v2-parity 126, rpc-budget 36, codeql head 11 / base 11 / 0 new, keeper node20 3120/0 and node22 3120/0; `node -v`
   v22.23.5; started at load field 2 = 1.73. Run 1 on `8bb6d409` FAILED on codeql (2 alerts in my fixture, fixed in
   `d2b90430`); run 0 on `810881a7` stopped, not counted (R2 §5). Code SHA `d2b90430`; docs SHA: the commit that adds
   this line (given in the report). Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-keeper-wiring.
   NOT verified: CI on GitHub; the new column on any database; the readers' rule; shutdown under a real process
   manager's signal; the real idle timers; the A and M mutants; two processes at once (list in R2 §5).

# Round 3 (goal 158c, after re-check A118b: blocked 0C/1H)

Specification: `goals/158c-details.md` (BINDING, §1 to §3) and the A118b findings R2-1 and R2-3. Round 2 base for every
failing-first proof: `40326008`. origin/main moved (PR #764): merged first, as its own signed commit `a250b6b5`.
Not in this round, nothing changed: R2-2 (the stamp from the keeper's clock), database time-outs thrown out of the
ordinary path, the runbook's 90-day sentence. Tables in the evidence file under "Round 3".

## Checklist
- [x] Commit 1. The ordinary signed merge of origin/main (PR #764), `a250b6b5`.
- [x] Commit 2 (`017683bd`). R2-1: `true` only on a basket read that answered and is at most 120 s old; a basket read at least once a
      minute (the idle probe tick makes it when the last one is older than that); `false` at once after 5 minutes of
      failed reads by the clock; the alert `basket-read-failing` at 10 cycles or 5 minutes, whichever first; runbook.
- [x] Commit 3 (`de683645`). R2-3: the capability write not awaited in the cycle (tracked, never two in flight, its own 10 s limit,
      logged when it settles; shutdown unchanged); ONE 15 s deadline for the basket step; `basket_deadline=1`; /health.
- [x] Commit 4 (`71300dd2`). A throw out of the basket step counts as a failed read (the clock rule and the alert); the log line keeps
      to the kind.
- [x] The tests of the goal through the shipped keeper (idle and busy timelines; the hung write with 8 s reads and 20
      baskets); the five named mutants; requests per hour on an idle chain before and after.
- [x] ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit (Node 22, load gate); result; docs commit; push.

## Decisions and findings, as they came
- Commit 2 (R2-1). The evidence is the most recent basket read of this process (`basket-wiring.js` `noteRead`: the cycle's
  read and the idle tick's read both record it); `basket-capability.js` refuses a `true` (first or refresh) unless that read
  answered and is at most `CAPABLE_EVIDENCE_MS` = 120 s old; nothing is written then, the stamp ages out by itself.
- The clock: `failingSince` is the time of the first failed read of the run (a cycle's or the idle tick's), cleared by the
  first good one. `wanted()` is false once it is 5 minutes old, so the next update writes `false` at once (the idle probe
  tick runs `update()` every 30 s, the busy cycle every cycle). The 10 cycles stay for the alert only; the alert also fires
  at the 5 minutes (once per run): on an idle chain the clock comes first, its full cycles being 300 s apart.
- The idle probe tick's read (`executor.js` `basketProbeTick`): only while the probe found no active order and the tables
  are active; due when the last read is at least `BASKET_READ_EVERY_MS - POLL_INTERVAL_MS / 2` = 45 s old, so on the 30 s
  ticks it reads every second tick (60 s apart, measured) and a late tick cannot stretch the gap to 90 s. It is
  `basketStep.read()`: GET `baskets` (or the probe in `unknown`/`drift`), no journal, no leg row, no price, no decision;
  never throws. A failed idle read extends the clock run but is not a cycle (`failingCycles` and `basket_read_errors`
  unchanged), so the alert's 10 still counts cycles. S-4 unchanged: the probe block still makes no RPC call and no
  executeCycle (idle-backoff.test.mjs anchors pass).
- Edge case: a busy chain's cycle refreshes on the previous cycle's read before it reads itself (update at the cycle's
  start). At minute 6:00 it wrote `true` on 5:30's good read, then read and failed; no `true` after that read. The
  timeline test orders by the database's request order, not the fake instant, for that reason.
- CHANGED EXPECTATIONS (capitals in the files): `basket-capability.test.mjs` (the refresh test drives the change by the
  clock), `basket-capability-keeper.test.mjs` (false at the 5th minute, cycle 10, not the 10th failed cycle; no refresh
  after the first failed read), `basket-read-failing.fixture.mjs` (S-2's assertion only: the false at bootAt + 300 s;
  S-1 and S-3 unchanged). Runbook § 11: the two rows, the stale-stamp paragraph, two log lines, the alert row.
- Measured through the shipped loop (`basket-tick.fixture.mjs`: main()'s own runTick and cadence cut from executor.js,
  run by the shipped `createCycleLoop` on the fake clock): reads failing from minute 6, last readable as capable 9:59
  (idle) and 10:59 (busy), false written at 11:00 on both, true again at 20:00 (the first good read). On `40326008` the
  same test fails 3/3: idle readable to the end of the run (refresh every minute, 12 reads an hour), busy true written
  four times while the reads failed.
- Requests per hour, idle chain, 0 baskets, nothing failing (minute 5 to 65, same fixture on both trees): `40326008`
  324 (GET baskets 12, PATCH basket_capable 60, GET orders 120, PATCH orders 120, GET circuit_breaker 12); this round
  372 (GET baskets 60, the rest the same). No eth_call on either.
- Commit 3 (R2-3), the write. `basket-capability.js` `update()` is no longer async: it sends `write()` and returns a
  boolean; `pending` (the write and its line) is what `settled()` returns, for tests. `inflight !== null` skips a write
  that falls due (never two out). Its limit is the adapter's default (`publishBasketCapable`, `BASKET_READ_TIMEOUT_MS`,
  10 s). `stored` and the line follow the answer. The four call sites in `executor.js` drop their `await`. Boot and
  `stop()` unchanged (awaited; stop() still waits for the write in flight, bounded by shutdown.js's 2 s).
- Commit 3, the deadline. `basket-wiring.js` `BASKET_STEP_DEADLINE_MS` = 15 000, one real timer per `run()`
  (`startDeadline`): every await of the step races it (probe, basket read, journal and leg reads, each coordinator call,
  the leg check), and past it `limited` refuses any new call, so a decision still out ends at its next call and stores
  nothing new. At the deadline (`atDeadline`): the picks already in `out` stand (set only after the coordinator answered,
  which it does with picks only for a stored row); the baskets without an outcome get `basket_step_deadline` (fail closed,
  `blocked`, the `lastBlocked` list and its alert after 3 ticks as any blocked basket); `stats.deadline` = 1. Not a failed
  read: a basket read that answered before it is a good read (`settle` with readOk); none answered, nothing is recorded
  (the run of failed reads neither grows nor ends). A deadline during the leg check keeps that basket's picks (its
  decision is stored) and then ends the step.
- Edge case (measured, (b) holds): an insert still out at the deadline can land after it; if the next cycle starts before
  it lands, that cycle decides the same tick again and one insert meets the unique key (the journal's read-back settles
  it: one stored row, one successful insert). The deadline seeds count these (`duplicateInserts`, single-process seeds
  included). In production the window is small: the insert's own limit is 10 s and a busy chain's next cycle starts 30 s
  after the previous start.
- The line: ` basket_deadline=1` after `basket_read_errors` only when the deadline hit (`formatScanLine`); /health
  `stats.baskets.basketDeadline` 1 or 0. Runbook § 11: the write paragraph, two log lines, the third example line, the
  field row, the /health field, `basket_step_deadline` in the wiring codes.
- CHANGED EXPECTATIONS (capitals in the files): `basket-capability.test.mjs` (the rig's `up()`: update() and then
  settled(); every expectation unchanged), `basket-step.test.mjs` (round 1's price-limit test gives the step a 60 s
  deadline, the shipped 15 s on the same hanging price is a new test), `basket-visibility.test.mjs` (/health has
  `basketDeadline`), `runbook-basket-section.test.mjs` (the /health field list).
- Not as first written: in `basket-deadline-keeper.test.mjs` world 2 (decisions cut by the deadline) I first also compared
  ordinary fills with origin/main's. That cannot hold where legs run: a leg takes one of the cycle's `MAX_BATCH` (5)
  executions (`executor.js:366`, round 1 design). The comparison stays in world 1 (no leg runs), as the goal asks; world 2
  checks at most 5 executions a cycle instead.
- The deadline seeds (`basket-property-deadline-{1,2}.test.mjs`, seeds 211-239): a copy of executor.js whose one
  `basket-wiring.js` import names a double (the step with `deadlineMs` 2000; each run recorded; a twin timer started right
  after the step's own marks when the deadline fired). Journal stores, deadlines and run ends share one sequence, so (e)
  reads an order of events, not a wall clock. 2 s because a deciding step there stores its rows about 1 s in (the price
  sources' real pacing: measured 1012 and 1017 ms). The `slow` fault has its own random stream (the round-1 seeds draw
  exactly as before). Measured: 41 deadline hits in 336 step runs, 11 with picks used, 100 picks checked, 0 violations;
  the round-1 suite (12 fault seeds, 2 control) passes unchanged.
- Commit 4 (§3). `basket-wiring.js` `thrown({ nowMs, why })`: an empty answer counted exactly as a failed read
  (`settle` with readOk false: the run of failed cycles, its start for the clock rule, the alert when due);
  `basket_read_errors` 1; nothing counted with the tables not active. `executor.js` runBasketStep's catch returns it and
  logs `the basket step failed (<kind>) -- nothing picked this cycle; counted as a failed basket read`.
- Decision: the kind is the error's name (`errorName`, the idle tick's line uses it too), not `failureOf`'s kind:
  failureOf calls any TypeError `transport` (a fetch's network error), and an error that reaches this catch is not a
  database call's (each has its own path inside the step), so `transport` would point the operator at the network for a
  bug. The alert's `last:` is `the basket step threw <kind>` (no HTTP status: there is none). No message, ever.
- No fixture row reaches that catch (the adapter answers a malformed row as a failed read, `basket-db.js:225`), so the
  test (`basket-step-throw.test.mjs`) makes the throw with a double of `basket-wiring.js` (its step's run() throws a
  TypeError whose message holds a keyed URL), the pattern of round 2's short-limit double. On `40326008` it fails:
  `true` refreshed every minute while the step throws, never `false`, no alert.
- A test after commit 4 (`47533fe3`, test only): "a price that answers after the deadline (16 s): the decision still out makes
  no call after it, so it stores no journal row". Without it no test failed when the refusal past the deadline (`limited`)
  was removed: the hanging-price test's decision never answers, so it never reaches a later call. With it, mutant M8 dies.
- Do NOT list, read against the diff: `basket-coordinator.js`, `shutdown.js`, `supabase/`, `docs/ADR/` and the app (`src/`)
  are unchanged from `40326008`; the order execution path in `executor.js` is untouched (the changes there: the evidence
  wiring, the idle tick's read, the four `update()` calls, /health, the step's catch). One S-3 test had to change:
  `basket-visibility.test.mjs`'s /health `deepEqual` gains `basketDeadline: 0`, because details §2 puts the deadline in
  /health; every other expectation of that test is as round 2 left it.
- Mutants (`mutants-r3.py`, a detached worktree of `47533fe3`, each mutant's edit, its named test files, the tree reset):
  10 of 10 KILLED. The goal's five: M1 the refresh without a good read (the `evidence()` check removed), M2 the clock rule
  replaced by the count of 10, M3 the write awaited again, M4 the overall deadline removed, M5 the throw not counted. Mine:
  M1b the idle tick's read removed, M6 two writes in flight, M7 a decision answering after the deadline used, M8 new
  calls after the deadline, M9 a deadline hit counted as a failed read. Killers per mutant: evidence file R3 §5.
- Found before the verify, by the whole keeper suite run on `47533fe3` (3153 tests, 1 failed): commit 2's idle-read catch
  logged `${errorName(err)}`, and the keeper's source guard (`redact.test.mjs` "every executor *.js is clean", which
  accepts only `redactError`/`redactUrl` around a caught error in a sink) was red. The name only ever reached the log
  (`errorName` returns a checked identifier or `Error`), but the guard is right to refuse the shape; I did not widen it.
  Fixed in `e8eaa9e1` (fix attempt 1) the way commit 4's catch already did it: the kind named first, then logged. My
  targeted runs before commit 2 did not include `redact.test.mjs`; the whole suite did.

## Evidence (round 3; tables in the evidence file under "Round 3")
1. Per finding (R3 §1, file:line at `e8eaa9e1`): R2-1 `basket-capability.js:55`, `:108-116`, `:119-122`, `:194`;
   `basket-wiring.js:158`, `:160`, `:251`, `:268`, `:566`; `executor.js:481`, `:1751-1752`. R2-3 `basket-capability.js:190-210`;
   `executor.js:1761`, `:2504`, `:2558`, `:2603` (not awaited), `:1113` (/health); `basket-wiring.js:167`, `:177`, `:304`,
   `:327`, `:449`; `scan-housekeeping.js:102`. §3 `basket-wiring.js:697-702`, `executor.js:1724-1731`. Failing first on
   `40326008`: the clock test 3/3 (idle readable at minute 12, busy `true` four times after its reads failed); the deadline
   keeper 2/2 (scan at 16.0-26.0 s; 42.6 s); the deadline seeds 8/8 (23 picks on a row stored after the deadline); the
   thrown step 1/1 (`true` every minute while it throws, never `false`, no alert).
2. Capability timeline (R3 §2), reads failing from 6:00 to 19:59, the shipped tick and loop: idle last readable 9:59
   (4 min; bound 7), busy 10:59 (5 min; bound 6); `false` written at 11:00 on both; the alert once (idle by the clock,
   busy at the 10th cycle); `true` again at 20:00, the first good read. `40326008`: idle readable to the end of the run.
3. Requests per hour, idle chain, nothing failing (R3 §3): 324 before (`40326008`), 372 after (+48: GET baskets 12 -> 60,
   one a minute); PATCH basket_capable 60 both; 0 eth_call both.
4. Mutants (R3 §5): 10/10 KILLED at `47533fe3` and at `e8eaa9e1`, the goal's five M1-M5 among them, each by the tests named
   there. Changed expectations in CAPITALS (R3 §1 lists the files). Verify (R3 §6): ONE run, on `e8eaa9e1` (the last code commit), started 15:18:40Z at load field 2 = 2.46: **PASS**; suite 12836/0, lint-delta +0/+0, tsc 0, build, v1-css, v1v2-parity 126, rpc-budget 36, codeql head 4 / base 4 / 0 new (the four quoted in R3 §6, all in files this branch does not touch), keeper node20 3151/0 and node22 3151/0. `node -v` v22.23.5.
   Code SHA `e8eaa9e1`; docs SHA: the commit that adds this line (given in the report). Compare:
   https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-keeper-wiring.
   NOT verified: CI on GitHub (not polled); the readers' rule in any reader (the API goal); a real database (the stamp,
   the column); real timers over a real hour (the fake clock drives the shipped loop); two keeper processes at once with
   real timers; R2-2 (the stamp from the keeper's clock: not this round); production never called.
