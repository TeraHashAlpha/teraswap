# Evidence: feat/split-dca-keeper-wiring (goal 158)

Tables for `feat-split-dca-keeper-wiring.md`. Paths without a folder are in `contracts/order-engine/executor/`.
SPEC = `docs/Prompts/SPEC-BASKET-DCA.md`; COORD = `basket-coordinator.js` at origin/main `e3a45a74`;
FB = `docs/feedback/feat-split-dca-coordinator.md`; EV = its evidence file; DET = `goals/158-details.md`.

## §1 The duty list (details A), written before any code

Every duty the SPEC, the coordinator's header, deps and `CALL_TIME_LIMITS_MS`, and the coordinator's feedback
put on the wiring. "Where" names the planned place; the final file:line is filled in §2 once the code exists.

| # | Duty | Source | Where (planned) | Test (planned) |
|---|---|---|---|---|
| 1 | Decide each (basket, tick) once; the decision is stored before anything is sent; slot 2 executes the stored decision | SPEC:68, :80; COORD:20-21 | coordinator (unchanged); `basket-db.js` insertTick returns the row as stored; the gate executes only stored picks | property "decided at most once"; adapter unique read-back |
| 2 | A missed tick is not replayed | SPEC:69, :82, :119 | coordinator (unchanged); the wiring never hands it a past clock | fork "missed tick"; property (keeper down) |
| 3 | No decision for tick t + 1 while tick t has a transaction in flight | SPEC:70, :86 | `basket-wiring.js` in-flight list: `executing`, held for reconcile (cycle and boot), this cycle's path | property "no decision while a leg is in flight"; mutant in-flight empty |
| 4 | State from journal rows, done from order rows; prices stored as doubles, never rounded | SPEC:71, :79, :87 | `basket-db.js` hands rows over as read, writes the coordinator's row as given | adapter body test; C.2 doubles test (DSN, NOT verified) |
| 5 | The selection module's per-leg output journaled as returned | SPEC:72, :87 | coordinator (unchanged); adapter sends the row unchanged | adapter body test |
| 6 | Stable leg: price and bandAdd as a pair (own feed within maxStaleness + the feed's deviation threshold, else quorum + 0) | SPEC:73, :103; COORD:33, :691-697 | `basket-prices.js` (owner answer 2) | `basket-prices.test.mjs` |
| 7 | Decision price = the ADR-024 quorum; no price, the leg skips the tick; no new source | SPEC:103; DET B.7; FB:368-372 | `basket-prices.js` on `createCycleQuoteContext` + `resolveFloorPrice` | `basket-prices.test.mjs` |
| 8 | The last blocked reason per basket kept where the closing report can read it | SPEC:83; DET D.2 | `basket-wiring.js` stats, `/health` `stats.baskets.lastBlocked` (memory) | `basket-cycle.test.mjs` |
| 9 | The journal check sits BEFORE the lock | SPEC:85, :117; FB:286-291; DET B.2 | one line before `lockOrder` in the loop of `executor.js` | `basket-cycle.test.mjs`; mutant pre-lock removed |
| 10 | A leg never runs on the ordinary path; every failure fails closed for the basket | SPEC:88, :117, :157; COORD:34-37 | `basket-wiring.js` (scan exclusion, gate) | property; mutant pre-ask filter removed |
| 11 | A leg is recognised from its signed order (hash of the signed fields), not only `basket_id` | SPEC:97; EV R2.3 row 13; DET B.1 | `basket-wiring.js` leg index, `hashStruct` as `orderTargetOf` | duplicate-order test (F.3) |
| 12 | The clock handed to the coordinator never steps back (S-7) | SPEC:96; COORD:54-55, :675-679; FB:439-440; EV row 5; DET B.5 | `basket-wiring.js` monotonic clock, per process | unit test; mutant clamp removed |
| 13 | Every injected call under CALL_TIME_LIMITS_MS; a timeout rejects | SPEC:95; COORD:51-52, :134-151, :681-683; EV row 6; DET B.6 | `basket-wiring.js` time-limit wrapper (rejects, aborts the fetch) | unit test: a call that never answers rejects at its limit |
| 14 | The coordinator is told its chain; prices carry it | SPEC:94; COORD:50 | `deps.chainId = CHAIN_ID`; `basket-prices.js` refuses another chain | unit tests |
| 15 | `basket_capable` published at boot (V3, both tables read, self-check) | SPEC:118, :157; ADR-027 §5; FB:279-280; DET D.1 | migration column (owner answer 1); `basket-db.js` publish; boot in `executor.js` main | boot tests |
| 16 | One Telegram alert per new basket, not three | SPEC:121; DET D.3 | `basket-wiring.js` + `alert.js`; leg ids marked seen | `basket-cycle.test.mjs` |
| 17 | Leg orders keep every gate (router, deviation, floor, freeze, ladder, redaction) | SPEC:120 | the path after the gate is untouched | `execution-path-unchanged.test.mjs`, differential |
| 18 | The contract's dcaInterval refusal is "not yet": no miss, no retry count | FB:281-285 | the path's existing canExecute refusal (unchanged) | property (contract model) |
| 19 | The three leg rows read whatever their status, by order hash, never by basket_id alone | FB:313-314, :349-351 | `basket-db.js` `order_hash=in.(…)`; rows kept only with that basket_id and a matching computed hash | adapter + wiring tests |
| 20 | Alert on a leg executed outside the journal (never suppressed) | FB:310-312; EV row 7; DET D.3 | `basket-wiring.js` (done > journal picks); `alert.js` never-suppressed list | `basket-cycle.test.mjs` |
| 21 | insertTick: plain INSERT, `return=representation`, any non-2xx rejects; a unique violation reads the stored row back | FB:361-364; EV row 9; DET C.1 | `basket-db.js` | adapter tests; mutant read-back removed |
| 22 | readTicks never returns a truncated journal | FB:363, :379-381; EV row 10 | `basket-db.js` keyset pages, `count=exact`, a short read rejects | adapter tests |
| 23 | setBasketStatus only where `status = 'active'`, true only if one row changed | FB:364; EV row 11 | `basket-db.js` | adapter tests |
| 24 | The float8 round trip, measured against a real database | FB:365-367; DET C.2 | `basket-doubles.pg.test.mjs` (DSN) | NOT verified here (no Postgres) |
| 25 | A row locked after a restart is reconciled; every sent pick with no outcome is in flight; never trust `executing` alone | FB:375-378; EV row 8 | boot reconcile + reconcile list feed the in-flight list | property (restart) |
| 26 | One journal query per cycle for all baskets | FB:379-381; DET B.3 | `basket-db.js` one paged read | 100-basket request count |
| 27 | R2-1: a pick on a complete leg never asked or executed | DET E | `basket-wiring.js` before the ask and at the gate | unit + cycle tests |
| 28 | Tables missing: one line at boot and hourly, no capability, no basket code, no alert; a `basket_id` row never executes | DET C.3 | `basket-db.js` probe; `basket-wiring.js` mode | PGRST205 test (F.4); mutant |
| 29 | Every column read or written named where the schema guard reads it; two snapshots marked not in production | DET C.4 | `scripts/orders/orders-columns.ts`, `production-columns.test.ts`, `supabase/production-columns/` | `production-columns.test.ts` |
| 30 | `scan` line `baskets= decided= picks= blocked=`; `/health` `stats.baskets` | DET D.2 | `scan-housekeeping.js`, `executor.js` | `basket-cycle.test.mjs` |
| 31 | Alert when a basket is blocked 3 ticks in a row | DET D.3 | `basket-wiring.js` streak per basket | `basket-cycle.test.mjs` |
| 32 | Order of work: reconcile, baskets, scan, execution | DET B.8 | `executor.js` executeCycle | `basket-cycle.test.mjs` |
| 33 | Basket reads in pages of 500 under a time limit; a failed page ends the basket work and counts in read_errors | DET B.3 | `basket-db.js`, `basket-wiring.js` | `basket-cycle.test.mjs` |
| 34 | Status `completed` / `expired` | SPEC:90 | coordinator (unchanged); adapter setBasketStatus | adapter tests |
| 35 | R2-2 to R2-4 comment and text fixes | DET E | COORD:140-142; EV R2.3 row 10; FB §3 line 118 | text |
| 36 | Every basket decision and pick goes through the coordinator only (no wiring rule of its own) | COORD:5-9, :62-63 | `basket-wiring.js` calls `coordinateBasket`; nothing else picks | property |

Not on the wiring: the API's checks (SPEC:84, :89, :125; EV R2.3 rows 11 and 13, API half; SPEC:74-75), the UI, the
migration's application, `cancelled` from the chain (DET G).


## §2 Per commit: file:line, tests, failing-first or mutant proof

Paths are under `contracts/order-engine/executor/` unless named. Mutants: one replacement, the named tests run,
the file restored from the index (`git checkout --`); every one below was KILLED unless the row says otherwise.

### Commit 2 (`5946eec5`): the database adapter and the missing-tables state (C)

| Item | file:line | Tests | Proof |
|---|---|---|---|
| Boot probe, one row of each table; PGRST205 / 42P01 = missing | `basket-db.js:119` | `basket-db.test.mjs`, `basket-tables-missing.test.mjs` | M4 missing treated as an error: KILLED |
| Journal insert; 23505 = read the stored row back (exactly one); 23503 and other 409 = failure | `basket-db.js:301` | `basket-db.test.mjs` | M1 read-back removed, M2 FK read back as stored: KILLED |
| Journal read counted (`count=exact`), partial = error | `basket-db.js:223` | `basket-db.test.mjs` | M3 count check removed: KILLED |
| Missing: one line at boot, then hourly; a basket_id row is never executed | `basket-wiring.js:28`; `executor.js:2309`, `:3589` | `basket-tables-missing.test.mjs` | M5 hourly line, M6 basket rows allowed when missing: KILLED |
| `basket_capable` column (owner answer 1) | migration 20261116120000, `supabase/schema.sql` | `scripts/orders/production-columns.test.ts` (71 vitest) | CHANGED EXPECTATION in `basket-coordinator.test.mjs` |
| C.2 the database's half (real Postgres) | `basket-doubles.pg.test.mjs` | skipped with no `BASKET_DOUBLES_DSN` | NOT verified |

### Commit 3 (`b4e91f6c`): the basket step (B.3 to B.8), R2-1

| Item | file:line | Tests | Proof |
|---|---|---|---|
| B.5 clock: monotonic, never back | `basket-wiring.js:102` | `basket-step.test.mjs` | M7 clamp removed: KILLED |
| B.4 in flight: executing + reconcile + boot-held; boot unknown = null (no decision) | `basket-wiring.js:216` | `basket-step.test.mjs` | M8 in-flight list defaulting to empty: KILLED |
| E R2-1 a pick on a complete leg is not offered | `basket-wiring.js:282` | `basket-step.test.mjs` (forged row) | M9: KILLED |
| B.6 time limits; a DB transport/timeout stops the remaining decisions | `basket-wiring.js:228-231` | `basket-step.test.mjs` (mock.timers on the real limits) | M10: KILLED |
| B.7 prices: quorum; stable leg own feed (deviationBps) else quorum, band 0 | `basket-prices.js:39`, `:76`; `price-sources.js:91`, `:95` | `basket-prices.test.mjs`, `basket-cycle.test.mjs` | M11 single source, M12 staleness: KILLED |
| leg_hash_mismatch | `basket-wiring.js:111` | `basket-step.test.mjs` | M13: KILLED |
| B.8 order of work: basket step before the scan | `executor.js:2394` | `basket-cycle.test.mjs` | M14 step removed: KILLED |

### Commit 4 (`fa27f61a`): legs kept out of the scan, the check before the lock (B.1, B.2)

| Item | file:line | Tests | Proof |
|---|---|---|---|
| Leg = basket_id set OR computed hash of a SIGNED V3 DCA order in the leg hashes; key carried on the scan record | `basket-legs.js:39`; `executor.js:867` | `basket-legs.test.mjs` | M19 basket_id only: KILLED |
| B.1 the scan's input: picks of this cycle + overdue legs; non-pick legs leave the ready list | `basket-legs.js:107`; `executor.js:1692`, `:2397` | `basket-legs-cycle.test.mjs` | M15 filter removed, M18 ready list kept, M25 overdue legs out: KILLED. Failing first: the first wiring asked 2 non-pick legs (probe) |
| No basket read answered yet: V3 DCA rows held | `basket-legs.js` isLeg | `basket-legs-cycle.test.mjs` | M20: KILLED |
| B.2 check before the lock, clock read again: tick, slot, cycle, basket, R2-1, tables | `basket-legs.js:122`, `:133`; `executor.js:1707`, `:2473` | `basket-legs.test.mjs`, `basket-legs-cycle.test.mjs` | M16 check removed, M17 no tick re-check, M21 missing allowed, M22 any cycle: KILLED |
| F.3 the same signed order stored twice | `basket-wiring.js:246` | `basket-legs-cycle.test.mjs` (3 shapes + same-basket copy) | M24 basket filter removed: KILLED (after F.3 asserted the leg ran; it passed vacuously first) |
| Answer of this cycle only | `executor.js:2394` (set every cycle; `runBasketStep` never throws) | | M23 a reset before the step: EQUIVALENT (unreachable), the reset was removed |

### Commit 5 (`bd073543`): capability, scan line, /health, alerts (D); the audit carry-over (E)

| Item | file:line | Tests | Proof |
|---|---|---|---|
| D.1 self-check: known answer, one row per tick, no pick in flight | `basket-selfcheck.js:65`, `:75` | `basket-visibility.test.mjs` (3 chains; 5 broken coordinators) | refusals are tests; M26 (boot ignores the self-check): SURVIVED, see FEEDBACK |
| D.1 publish: true only with V3 + both tables + self-check; false otherwise; absent with tables not there | `executor.js:1755` | `basket-visibility.test.mjs` | M27 V3 not required, M28 published with tables missing: KILLED |
| D.2 the line's tail `baskets= decided= picks= blocked=` only with tables there | `scan-housekeeping.js:91`; `executor.js:1089` | `basket-visibility.test.mjs`, `runbook-scan-section.test.mjs` | M29: KILLED |
| D.2 /health `stats.baskets`, last blocked reason per basket (≤ 50) | `executor.js:3420`; `basket-wiring.js:423` | `basket-visibility.test.mjs` | M31 unblocked stays listed: KILLED |
| D.3 blocked 3 ticks in a row: one alert per run | `basket-wiring.js:335`; `executor.js:1778` | `basket-visibility.test.mjs` (run, broken run) | M30 run never grows, M37 repeated: KILLED |
| D.3 leg executed with no stored pick: journal read again, once per fill count, never suppressed | `basket-wiring.js:382`; `alert.js:390` | `basket-visibility.test.mjs` | M32 no re-read, M33 every cycle, M35 cooldown: KILLED |
| D.3 one alert per new basket; legs never announced as DCA | `basket-wiring.js:370`; `executor.js:1716`, `:1794`; `alert.js:177` | `basket-visibility.test.mjs` | M34 legs announced, M36 running basket announced: KILLED |
| Defect fix (my commit 3): one unparseable basket stopped every basket | `basket-wiring.js:307` | `basket-step.test.mjs` | failing first: the test fails with the old line |
| E R2-2, R2-3, R2-4 | `basket-coordinator.js:140-144` (comment); coordinator evidence row 10; coordinator feedback §3 | text | `basket-coordinator.test.mjs` 482 pass |

### Commit 6: tests and mutants (F); runbook § 11; the B.2 defect the property test found

| Item | file:line | Tests | Proof |
|---|---|---|---|
| B.2 defect found by F.1: two processes ran one pick twice (the path's rows are read before the loop, so the check saw a row another process had just run). A pick records the leg's `dca_executed` it was made on | `basket-wiring.js:318` | `basket-property.test.mjs` (seeds with two processes) | B24 pick recorded at 0: KILLED (by the control seeds) |
| ... and the check before the lock refuses a row whose count moved | `basket-legs.js:138` | `basket-legs.test.mjs` (new case) | B22: KILLED; failing first: seed 23 ran a pick twice before the fix |
| ... and reads a pick's row again, by id, active, just before the lock (a row that is not a pick is not read again) | `executor.js:1728`, `:1748`, `:2595` | `basket-legs-cycle.test.mjs` (3 new: run by another process, held by another, re-read fails) | B21 no re-read, B23 a failed re-read lets the pick through: KILLED |
| F.1 property test, 2 control + 12 fault seeds, plus the restart sweep (death at every outbound call of a deciding cycle, landed and not) | `basket-property.fixture.mjs`; `basket-property-control.test.mjs` (2 control seeds, 20 s); `basket-property.test.mjs` (12 fault seeds + the mix, about 2 min); `basket-restart-sweep-{1,2,3}.test.mjs` | 2 + 13 + 3 pass (Node 22) | §3 below; B24 (control seeds) |
| F.2 0 baskets: request-for-request equal to origin/main's executor.js (`fixtures/executor.main-e3a45a74.js.txt`), tables present and missing; 100 baskets: every bound | `basket-scale.test.mjs` | 4 pass | §4 below (no mutant of the tool runs this file: its proof is its own comparison and bounds) |
| D.1 the boot publishes false when the self-check fails (a copy of executor.js with a double of its one self-check import: no hook in shipped code) | `basket-visibility.test.mjs` | 17 pass | M26 (SURVIVED at commit 5): now KILLED; B16 |
| F.6 the six named faults as mutants of the tool, plus one or more per commit | `adr028-mutants.mjs` B1 to B24 | the tool | B1 to B24: 24 of 24 KILLED (control 106 pass) |
| Runbook § 11: lines, `stats.baskets`, alerts, deploy order; a guard test like § 9's | `docs/Runbooks/EXECUTOR-OPERATIONS.md` § 11 | `runbook-basket-section.test.mjs` (6 pass) | the guard reads the code's constants and texts |

The four commit 6 mutants were first run by hand (scratch `mutate.sh`, restored from the index), then in the tool as B21 to B24.

## §3 The property test (F.1): invariants per seed and the fault mix

Invariants, checked as each run goes: (a) no leg transaction without a stored pick of the current tick, and fills per
(basket, tick, leg) never more than that tick's picks; (b) one stored journal row and one successful insert per
(basket, tick); (c) at the end, the chain's count equals `dca_executed` for every leg, and in the control seeds every
stored pick executed; (d) at every insert that stored a row, no leg of that basket executing and the chain's count
equal to the row's; plus the fake chain's own ADR-028 check for the ordinary rows (an untrusted row never asked inside
a batch nor alone at another gas limit). The mix: a soft basket (stable leg USDT) and a rigid one (stable leg DAI), the
stables in or out of their band tick by tick, beside a trusted Limit, a trusted DCA and an untrusted Limit order.

| Seed | Plan (two processes from tick / cancel / expire) | Cycles | Decisions | Picks executed / stored | Down ticks | Deaths / landed | Journal | Price | RPC | Out of band | Concurrent rounds | 409 inserts | Refused sends | Violations |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 7 (control) | - | 43 | 13 | 12/12 | 0 | 0/0 | 0 | 0 | 0 | 5 | 0 | 0 | 0 | 0 |
| 13 (control) | - | 43 | 12 | 12/12 | 0 | 0/0 | 0 | 0 | 0 | 4 | 0 | 0 | 0 | 0 |
| 11 | - | 39 | 12 | 12/12 | 1 | 1/1 | 2 | 3 | 5 | 1 | 0 | 0 | 0 | 0 |
| 23 | two=1 | 74 | 12 | 12/12 | 1 | 2/0 | 2 | 3 | 4 | 3 | 26 | 4 | 2 | 0 |
| 37 | expire leg 2 | 39 | 7 | 8/8 | 1 | 0/0 | 0 | 2 | 4 | 1 | 0 | 0 | 0 | 0 |
| 41 | - | 43 | 14 | 12/12 | 0 | 2/0 | 2 | 6 | 3 | 7 | 0 | 0 | 0 | 0 |
| 59 | two=2, cancel tick 1 leg 0 | 70 | 9 | 7/7 | 1 | 0/0 | 2 | 7 | 8 | 5 | 21 | 4 | 0 | 0 |
| 61 | - | 43 | 12 | 12/12 | 0 | 1/1 | 4 | 3 | 6 | 5 | 0 | 0 | 0 | 0 |
| 73 | - | 43 | 12 | 12/12 | 0 | 1/1 | 0 | 6 | 2 | 2 | 0 | 0 | 0 | 0 |
| 89 | cancel tick 3 leg 2, expire leg 0 | 39 | 9 | 9/9 | 1 | 4/3 | 0 | 2 | 4 | 6 | 0 | 0 | 0 | 0 |
| 97 | cancel tick 3 leg 1 | 43 | 9 | 9/9 | 0 | 1/0 | 1 | 5 | 3 | 5 | 0 | 0 | 0 | 0 |
| 101 | two=3 | 66 | 12 | 12/14 | 1 | 0/0 | 2 | 8 | 6 | 4 | 21 | 6 | 0 | 0 |
| 131 | two=3, cancel tick 1 leg 0 | 54 | 4 | 6/7 | 3 | 3/1 | 1 | 6 | 2 | 4 | 17 | 2 | 0 | 0 |
| 149 | - | 43 | 12 | 12/12 | 0 | 0/0 | 2 | 3 | 6 | 5 | 0 | 0 | 0 | 0 |

Fault mix over the 12 fault seeds (the aggregate test asserts each kind happened): down 9, price 54, journal 18,
restart 15 (7 after the call landed), rpc 53, cancelled 4, expired 2, two processes 4 (85 concurrent rounds, 16 inserts
that met the unique key), the stables out of band in 48 ticks of the fault seeds (9 of the control seeds). Restart sweep: the deciding cycle of one
basket makes 64 outbound calls; a process dies at each (landed and not): 128 runs in three shards (44 / 42 / 42), 0
violations, exactly one death each, 0 refused sends.

"Refused sends" = a send the contract model refuses (the V3 contract's `dcaInterval`): 2, in seed 23 only, with two
processes. Pre-existing (`docs/feedback/fix-keeper-order-scan-adr028.md:226`): `lockOrder` cannot tell a lost race from a
win when PostgREST answers `*/*`, so two processes can both send one pick; the contract refuses the second. With one
process: 0 in every seed and every sweep run. Not modelled: a race inside one HTTP request (the two processes interleave
at awaits in one Node process); a death during a price API read or a Telegram send (the same as a death at the next call).

## §4 Ordinary orders (F.2)

0 baskets, seeds 1 to 3, 30 ordinary rows (20% DCA, 20% untrusted Limit, the rest Limit), 8 cycles each: origin/main's
executor.js, this branch with the tables present and no basket, and this branch with the tables missing make the SAME
requests to `orders` and every other table (method, path, query, body), the same eth_calls and sends, the same fills,
API requests and Telegram messages, and the same ADR-028 `scan` line. Tables present adds exactly one limited GET of
`baskets` per cycle and the tail ` baskets=0 decided=0 picks=0 blocked=0`; tables missing adds nothing.

| Seed | Fills (all three) | RPC per cycle, eth_call / send (all three) |
|---|---|---|
| 1 | 36 | 13/5, 11/5, 8/5, 7/5, 6/5, 6/5, 4/3, 4/3 |
| 2 | 35 | 13/5, 11/5, 11/5, 8/5, 8/5, 8/5, 5/2, 6/3 |
| 3 | 33 | 10/4, 10/5, 10/5, 7/5, 7/5, 7/5, 4/2, 4/2 |

The ADR-028 property test (`scan-property.test.mjs`, 500 cycles x 3 seeds, page faults, restarts): its printed numbers
(PROPERTY x 3, L3-PAGES, L3-RESTARTS) are byte-identical on origin/main `e3a45a74` and on this branch (`diff` empty).

100 baskets (300 legs) beside 30 ordinary rows (7 untrusted), 24 cycles (12 in tick 0 slot 1, 6 at its slot 2, 6 in
tick 1). Every cycle: one `baskets` GET, two `basket_ticks` GETs, five leg GETs by hash (chunks of 50 ids and 60 hashes),
all under a time limit; at most 100 inserts, one per (basket, tick); pages of 500, Multicall3 chunks of 100, untrusted
asks at most 25 and each alone at 300,000 gas; at most 15 rows read for the path, 5 executions. A leg that sent held a
pick of the current tick with fewer fills in that tick than picks; every other leg cost 0 RPC calls.

| Cycles | eth_call | sends (legs) | scan line (ADR-028 head: trusted / ready / executed) | tail |
|---|---|---|---|---|
| 1 (tick 0 decided) | 15 | 5 (0) | 123 / 125 / 5 | baskets=100 decided=100 picks=100 blocked=0 |
| 2 to 4 | 7 | 5 (0) | 120 to 110 / 120 to 110 / 5 | decided=0 picks=100 |
| 5 to 18 | 6 to 7 | 5 (2 at cycle 5, then 5) | 105 to 41 / 105 to 40 / 5 | picks 100 down to 38 |
| 19 (tick 1 decided) | 8 | 5 (5) | 136 / 135 / 5 | decided=100 picks=133 |
| 20 to 24 | 7 | 5 (5) | 131 to 111 / 130 to 110 / 5 | picks 128 down to 108 |

Picks share the 5 executions per cycle with ordinary orders (`MAX_BATCH`): the ordinary rows ready first go first (the
ready list is in order), so 300 picks need at least 60 cycles. Picks not run by the end of their tick are not replayed;
the coordinator's next decision catches the leg up (tick 1: 133 picks for 100 baskets).

## §5 The fork test (F.5), commit 7

`basket-fork.test.mjs`, run with `BASE_FORK_RPC_URL=https://mainnet.base.org` (public), anvil 1.5.1 from
`~/.foundry/bin`, Node 22: 1 pass, 24.6 s. Fork block 67,853,673 (latest on 2026-12-08). The fork as found (read in
the test): chain 8453; `whitelistedExecutors(0x71f5…A2E5)` true (the Base keeper, DEPLOYMENTS.md); `whitelistedRouters`
(Velora `0x6A00…1068`) true. One basket (WETH 3 parts, cbBTC 2, USDT 1; 3,000 USDC; cadence 1 day, slots at 0 and 12 h),
legs signed by a throwaway key for the real executor's EIP-712 domain, `minAmountOut` derived from the fork's own
Chainlink answers less 3%. Each slot: three shipped cycles 30 s apart, keeper clock = chain clock.

| Tick | Journal row | Picks (legs) | Fills on the chain (leg: amountIn USDC raw, amountOut raw) |
|---|---|---|---|
| 0 | stored | 0 | 0: 400000000, 278303133240906529 WETH |
| 1 | stored | 1 | 1: 600000000, 1257157 cbBTC |
| 2 | none (keeper stopped; never written later) | - | none |
| 3 | stored | 2, 0 | 2: 600000000, 600846670 USDT; 0: 400000000, 278303133240906529 WETH |

| Leg | executor `dcaExecutions` | row `dca_executed` | picks in the journal |
|---|---|---|---|
| 0 (WETH) | 2 | 2 | 2 |
| 1 (cbBTC) | 1 | 1 | 1 |
| 2 (USDT) | 1 | 1 | 1 |

The owner paid 2,000 USDC and holds 0.556606266481813058 WETH, 0.01257157 cbBTC and 600.846670 USDT. Every fill lies
in a tick whose stored row picked that leg, never more than its picks there. Before the fixture fix (FEEDBACK, commit 7)
the WETH and cbBTC legs reverted `InvalidMinOutput` (`0x4cfebf6c`, replayed at the block before each send).

---

# Round 2 (goal 158b, after audit A118: blocked 0C/2H)

Last code commit `d2b90430`. The file:line anchors below are at `810881a7` and unchanged by the three commits after it
(`203014bf`, details §6: `scripts/orders/production-columns.test.ts` only; `8bb6d409`: a comment in `basket.fixture.mjs`;
`d2b90430`: two checks of `basket-read-failing.fixture.mjs` compared as text, after verify run 1's CodeQL alerts). Round 1 base for every failing-first proof: `e3b7a76b`. The rig takes the
base's shipped code (`git archive` of `contracts/order-engine`, `supabase/migrations`, `docs/Runbooks`, `docs/Prompts`)
and only the named test and fixture files from the branch; the fixtures the tests load are unchanged since `e3b7a76b`.
Node 22.23.5 for every run here.

## R2 §1 Per finding: file:line, tests, failing first

| Finding | Fix (file:line at `810881a7`) | Tests | Failing first |
|---|---|---|---|
| S-1 (H) ordinary V3 DCA held until a basket read answers | `basket-legs.js:79` isLeg: no good read yet = the empty set, only a row with `basket_id` is a leg; `:129-134` the gate's no-answer case the same (commit 1, `95514b4a`) | `basket-read-failing-{503,timeout,42703}.test.mjs` (fills equal main's in every cycle), `basket-legs-cycle.test.mjs`, `basket-legs.test.mjs` | on `e3b7a76b` 9 of 9 fail at cycle 0: `the fills differ from origin/main's (DCA: 0 here, 2 on main)`; mutant C1 |
| S-1 / S-3 (H) a failed basket read is invisible | `basket-wiring.js:149` `BASKET_READ_FAILING_CYCLES = 10`, `:192-201` the run of failed cycles and the one alert event, `:227` the failure line (kind and HTTP status only), `:242` the probe asked each cycle while `unknown` or `drift`; `basket-db.js:41-51` one column list for the probe and the cycle read, `:113` / `:125` failureOf / failureText, `:166` the probe; `executor.js:1102-1108` the line's tail and /health, `:1832` the alert (commit 2, `50c09e71`) | the same three files (the line, /health, one failure line, the alert once, every other Telegram message equal to main's), `basket-step`, `basket-db`, `basket-visibility`, `basket-scale`, `basket-tables-missing` | on `95514b4a` (commit 1: fills already equal) 9 of 9 fail at cycle 0 on `the scan line`; mutants C5a, C5b, C5c |
| S-2 (M) `basket_capable` is a boot mark | `basket-capability.js:70` the one writer, `:136` boot, `:155` update (refresh at most once per 60 s, change at once, a failed write retried after 60 s), `:173` stop (false, 2 s limit, after a write in flight); `shutdown.js:23` / `:31` the hook starts at the first signal, exit waits at most 2 s; `executor.js:478`, `:486`, update at `:2460`, `:2514`, `:2559`, `:3813`; migration `:18`, `:197-`; `schema.sql:457-475` (commit 3, `0245e7ce`) | `basket-capability-keeper.test.mjs` (every row of details §3, shutdown through the exported handler), `basket-capability.test.mjs`, `shutdown.test.mjs`, `scripts/orders/production-columns.test.ts` (21 pass) | on `e3b7a76b` 14 of 16 fail; the 2 that pass pin what round 1 did right (nothing with the tables missing; the boot upsert's four columns); mutants C2, C3a, C3b |
| S-2 (M) rules for a stop or a rollback; phase-1 chains only | runbook § 11 `EXECUTOR-OPERATIONS.md:535` (rules 1-3, the read-only count), `:565` the chain list; `basket-capability.js:50` readBasketChains; `executor.js:476`, `:1713` `chainListed`; `basket-wiring.js` reason `chain_not_listed` (commit 4, `f88c0239`) | `runbook-basket-section.test.mjs` "[158b §4]" (4), `basket-capability-keeper.test.mjs` "158b §4" (3) | the 4 runbook pins fail on `f88c0239`'s code with `0245e7ce`'s runbook (the other 7 pass); the 3 keeper tests fail on `e3b7a76b` (in the 14 above); mutants C4a, C4b |
| S-4 (L) no basket step on a chain with no active order | `executor.js:2505-2514` the `No active orders` path runs the step, its alerts and the capability update; `:1703` `pricing`, `:1727` refuseBasketPrice (no price, no decision, no RPC) (commit 5, `810881a7`) | `basket-idle-path.test.mjs` (5), `runbook-basket-section.test.mjs` "[158b §5]" | on `e3b7a76b` 5 of 5 fail (no status write; no `BLOCKED price_error` line; `cycle 0: one basket read 0 !== 1` with every other request equal to main's; no `basket_read_errors=1`); the same 5 on `f88c0239`; the runbook pins fail on `f88c0239`; mutants C6a, C6b |
| Details §6: the red `CI / full-suite` test `production-columns.test.ts:150` (timed out at 5000 ms on `e3b7a76b`) | `scripts/orders/production-columns.test.ts` (commit `203014bf`): `SOURCES` read once at module level and shared, `ALL_SITES` once, the `:150` test parses `KEEPER_SOURCES` only | the `:150` test; new "[158b §6] that test reads the keeper folder only and loses nothing by it" (keeper-only sites EQUAL the full collection's keeper sites, nothing unreadable, one `repoSources(` call) | on the efficiency cores only (`taskpolicy -c background`), `e3b7a76b`'s file fails `Error: Test timed out in 5000ms.` (6843 ms; 7726 ms in a second run), as CI did; the new file passes (1743 ms) |
| S-5 (L) two boot lines with the tables missing | `basket-capability.js:139` no line for missing or off (commit 5) | `basket-idle-path.test.mjs` "S-5", `basket-visibility.test.mjs` "tables missing" | fails on `e3b7a76b` and on `f88c0239` (two `baskets:` lines); mutant C6c |

### Details §6 measured (Node 22.23.5, the file alone, `CI=true npx vitest run`, JSON reporter durations)

| | files the `:150` test parses | `:150` test, 3 runs | load (1 min) |
|---|---|---|---|
| before (`e3b7a76b`'s file) | 576 (527 `src` + 49 keeper), 4,957,021 characters, read for the 4th time in the file | 1556, 1641, 1518 ms | 18-19 (Spotlight indexing) |
| after (`203014bf`) | 49 (the keeper folder), 815,169 characters, read once with the rest | 337, 355, 388 ms | 16-18 |
| before, efficiency cores only | the same 576 | 6843 ms FAIL `Test timed out in 5000ms.` (7726 ms in a second run) | 15-16 |
| after, efficiency cores only | the same 49 | 1743 ms, pass | 15-16 |

## R2 §2 The differential against origin/main under failed basket reads

`basket-read-failing-{503,timeout,42703}.test.mjs`: a restarted keeper, every basket read failing, 40 cycles, the same 30
seeded ordinary rows (12 V3 DCA) as origin/main's `executor.js` (`fixtures/executor.main-e3a45a74.js.txt`); three worlds per
kind (0 baskets failing from the boot probe, 100 failing from the boot probe, 100 failing from the first cycle after a good
boot). Each test asserts per cycle that the fills, the eth_calls and the orders requests are origin/main's and that no
leg is asked or sent; 9 of 9 pass at `810881a7`. Fills per cycle, the same in
all nine worlds and on main:

| cycles 0-39 | fills per cycle |
|---|---|
| ordinary DCA | 2 3 2 4 2 4 1 3 1 3 1 2 5 0 0 1 3 2 1 1 3 0 0 0 1 0 1 0 0 1 0 0 0 1 0 0 0 0 1 0 |
| every ordinary order | 3 5 5 5 4 5 2 3 2 4 1 2 5 0 1 1 3 2 1 2 5 0 0 0 1 0 1 0 0 1 0 0 0 1 0 0 0 0 1 0 |
| legs | 0 in every cycle, every world |

| Kind | The alert `basket-read-failing` | /health and the line |
|---|---|---|
| 503 | once, in cycle 9 (the 10th failed cycle) | every cycle: main's line plus ` baskets=0? decided=0 picks=0 blocked=0 held=3N basket_read_errors=1` (N = 0 or 100; `0?`: no read has answered in this process); /health `baskets` 0, `fresh` false, `held` 3N, `basketReadErrors` 1, `failingCycles` = cycle + 1 |
| timeout (each request ended by the keeper's 10 s limit) | once, in cycle 9 | the same |
| 400 / 42703 (`baskets.stable_leg` gone) | once, in cycle 0 (column drift alerts at once) | the same, /health `tables` `drift` |

On the no-active-orders path (`basket-idle-path.test.mjs`, 0 baskets, 6 idle cycles): every request of origin/main in
every cycle plus ONE `GET baskets?...` and the capability's refresh (one PATCH a minute, cycles 2 and 4); the same RPC, lines
(up to the scan line's basket tail) and alerts. Tables missing: every request, RPC, line and alert equal to main's.

## R2 §3 The capability table (details §3), measured through the shipped keeper

`basket-capability-keeper.test.mjs`, 16 pass at `810881a7`; each write is the body `{ basket_capable, basket_capable_at }`
of `PATCH keeper_runtime_config?chain_id=eq.8453`.

| Moment (details §3) | Measured |
|---|---|
| Boot, tables present, V3, self-check passed, chain listed | one PATCH `true` with the boot's clock; the line `basket_capable=true on chain 8453 (...)` |
| Boot, any of those false | one PATCH `false` (no V3 executor; chain not in `BASKET_CHAINS`); never refreshed in the cycles after |
| Boot, tables missing | no write at boot, in 10 cycles or at shutdown; ONE boot line (S-5) |
| Boot `unknown`, a later read answers | nothing at boot; one write in the cycle whose read answers |
| Every cycle while capable, at most once per 60 s | 20 cycles 30 s apart = 10 PATCHes (the boot's and one per 60 s), the only `keeper_runtime_config` requests; the stamp before every cycle at most 60 s old |
| Drift, or 10 failed cycles in a row | `false` in the cycle that found the drift / in the 10th failed cycle; nothing while it lasts; `true` after the next good read |
| Shutdown (SIGTERM, SIGINT) | `false` then `Shut down cleanly` then exit 0; with a cycle running, `false` is written while it runs and the exit still waits for it; a write that never answers: exit at the 2 s limit, `NOT stored (timeout, HTTP -)`; nothing writes `true` after it |
| The write fails | the line names the kind and HTTP status only; the keeper goes on; the next try 60 s later |
| The boot upsert of `no_price_fill_cap_usd` | its body is exactly its four columns (never the two above) |

## R2 §4 Changed expectations and mutants

Changed expectations (CAPITALS in each test, listed with the reason in FEEDBACK): commit 1 `basket-legs-cycle.test.mjs`,
`basket-legs.test.mjs`; commit 2 `basket-db.test.mjs`, `basket-tables-missing.test.mjs`, `basket-step.test.mjs`,
`basket-visibility.test.mjs`, `basket-scale.test.mjs`, `runbook-basket-section.test.mjs`; commit 3 `basket-scale.test.mjs`
F.2; commit 4 `basket-visibility.test.mjs`, `basket-capability-keeper.test.mjs`; commit 5 `basket-visibility.test.mjs`,
`runbook-basket-section.test.mjs`.

Mutants: `node contracts/order-engine/executor/adr028-mutants.mjs` with every split-DCA id (round 1's B1-B24, round 2's
C1-C6c), at `810881a7`, Node v22.23.5: **36 of 36 killed**, control 152 pass, 0 fail. The three commits after it plant
nowhere a mutant plants; the one that changes a keeper test (`d2b90430`, the 40-cycle fixture) was followed by C1, C5a, C5b
and C5c again: 4 of 4 KILLED, the same counts.

| id | fault planted | file | tests run | result |
|---|---|---|---|---|
| control | none | - | 13 keeper test file(s) | 152 pass, 0 fail |
| B1 | 158 F.6 pre-ask filter removed: the scan gets every row, legs that are not picks included | executor.js | basket-legs.test.mjs, basket-legs-cycle.test.mjs | KILLED (9 failing) |
| B2 | 158 F.6 pre-lock check removed | executor.js | basket-legs.test.mjs, basket-legs-cycle.test.mjs | KILLED (4 failing) |
| B3 | 158 F.6 unique-violation read-back removed: a second process's insert of a decided tick is a failure | basket-db.js | basket-db.test.mjs | KILLED (2 failing) |
| B4 | 158 F.6 clock clamp removed: the basket clock may step back | basket-wiring.js | basket-step.test.mjs | KILLED (2 failing) |
| B5 | 158 F.6 in-flight list defaulting to empty before the boot reconcile has read its rows | basket-wiring.js | basket-step.test.mjs | KILLED (1 failing) |
| B6 | 158 F.6 a missing table treated as an error (not 'missing': the keeper reads and probes for nothing, the line never comes) | basket-db.js | basket-db.test.mjs, basket-tables-missing.test.mjs | KILLED (5 failing) |
| B7 | 158 commit 2 the journal's counted read not checked (a short read taken as the whole journal) | basket-db.js | basket-db.test.mjs | KILLED (1 failing) |
| B8 | 158 commit 2 tables missing: a row with basket_id allowed at the gate | basket-legs.js | basket-legs.test.mjs, basket-legs-cycle.test.mjs, basket-tables-missing.test.mjs | KILLED (1 failing) |
| B9 | 158 commit 3 R2-1 a pick on a complete leg is offered | basket-wiring.js | basket-step.test.mjs | KILLED (1 failing) |
| B10 | 158 commit 3 a database transport error does not stop the cycle's remaining decisions | basket-wiring.js | basket-step.test.mjs | KILLED (1 failing) |
| B11 | 158 commit 3 a leg whose stored order_hash is not the hash of its signed fields is decided | basket-wiring.js | basket-step.test.mjs | KILLED (1 failing) |
| B12 | 158 commit 4 the pre-lock check without the clock read again (an ended tick's pick runs) | basket-legs.js | basket-legs.test.mjs, basket-legs-cycle.test.mjs | KILLED (2 failing) |
| B13 | 158 commit 4 a leg known by basket_id only (a copy of a signed leg runs on the ordinary path) | basket-legs.js | basket-legs.test.mjs, basket-legs-cycle.test.mjs | KILLED (8 failing) |
| B14 | 158 commit 4 legs that are not picks stay on the ready list | executor.js | basket-legs.test.mjs, basket-legs-cycle.test.mjs | KILLED (1 failing) |
| B15 | 158 commit 4 another basket's row taken as this basket's leg | basket-wiring.js | basket-legs.test.mjs, basket-legs-cycle.test.mjs, basket-step.test.mjs, basket-cycle.test.mjs | KILLED (2 failing) |
| B16 | 158 commit 5 basket_capable published true when the self-check failed | executor.js | basket-visibility.test.mjs | KILLED (1 failing) |
| B17 | 158 commit 5 basket numbers on the scan line with the tables missing | executor.js | basket-visibility.test.mjs | KILLED (1 failing) |
| B18 | 158 commit 5 no journal read again before the no-pick alert (a pick stored and filled by another process alerts) | basket-wiring.js | basket-visibility.test.mjs | KILLED (1 failing) |
| B19 | 158 commit 5 basket-leg-without-pick held back by the ops-alert cooldown | alert.js | basket-visibility.test.mjs | KILLED (1 failing) |
| B20 | 158 commit 5 the legs of a new basket announced as DCA positions (three alerts, not one) | executor.js | basket-visibility.test.mjs | KILLED (1 failing) |
| B21 | 158 commit 6 a pick's row is not read again before the lock (another process ran the pick) | executor.js | basket-legs-cycle.test.mjs | KILLED (3 failing) |
| B22 | 158 commit 6 the executed count is not compared with the pick's | basket-legs.js | basket-legs.test.mjs, basket-legs-cycle.test.mjs | KILLED (2 failing) |
| B23 | 158 commit 6 a pick's row that cannot be read again lets the pick through | executor.js | basket-legs-cycle.test.mjs | KILLED (2 failing) |
| B24 | 158 commit 6 the pick records a wrong executed count (every pick of a later tick refused) | basket-wiring.js | basket-property-control.test.mjs | KILLED (2 failing) |
| C1 | 158b S-1 the hold on v3Dca restored: before the first good read every signed V3 DCA row is held | basket-legs.js | basket-read-failing-503.test.mjs, basket-legs.test.mjs, basket-legs-cycle.test.mjs | KILLED (5 failing) |
| C2 | 158b S-2 the refresh removed: while capable the stamp is never written again (it expires on a live keeper) | basket-capability.js | basket-capability-keeper.test.mjs, basket-capability.test.mjs | KILLED (3 failing) |
| C3a | 158b S-2 shutdown not publishing false: the shutdown is not given the capability's stop() | executor.js | basket-capability-keeper.test.mjs, shutdown.test.mjs | KILLED (5 failing) |
| C3b | 158b S-2 shutdown not publishing false: stop() writes nothing | basket-capability.js | basket-capability-keeper.test.mjs, basket-capability.test.mjs | KILLED (5 failing) |
| C4a | 158b S-2 the chain list ignored: the keeper is capable on any chain | executor.js | basket-capability-keeper.test.mjs | KILLED (1 failing) |
| C4b | 158b S-2 the chain list ignored by the step: an unlisted chain decides baskets while it says false | executor.js | basket-capability-keeper.test.mjs | KILLED (1 failing) |
| C5a | 158b S-3 a failed read not counted: the run of failed cycles never grows (no alert, /health 0) | basket-wiring.js | basket-read-failing-503.test.mjs, basket-step.test.mjs | KILLED (7 failing) |
| C5b | 158b S-3 a failed read not counted: basket_read_errors stays 0 on the line | basket-wiring.js | basket-read-failing-503.test.mjs, basket-step.test.mjs | KILLED (3 failing) |
| C5c | 158b S-3 a failed read not counted: a failed probe (tables unknown or drift) is not on the line | basket-wiring.js | basket-read-failing-503.test.mjs, basket-step.test.mjs | KILLED (4 failing) |
| C6a | 158b S-4 the basket step not run on the no-active-orders path (a finished basket stays active) | executor.js | basket-idle-path.test.mjs | KILLED (5 failing) |
| C6b | 158b S-4 prices asked on the no-active-orders path | executor.js | basket-idle-path.test.mjs | KILLED (1 failing) |
| C6c | 158b S-5 tables missing at boot: the capability's second line restored | basket-capability.js | basket-idle-path.test.mjs, basket-visibility.test.mjs | KILLED (2 failing) |

The failing tests by name (a scratch run of the same faults and test files, outside the repo; the counts equal the
tool's):

| Mutant | The goal's name | Killed by (every failing test, by name) |
|---|---|---|
| C1 | the hold on v3Dca restored | 5: "an ordinary V3 DCA row is asked and executed; the legs (basket_id set) are held, never asked"; "tables there, no good read yet (null): ONLY a row with basket_id is a leg; a signed V3 DCA row without one is ordinary"; "0 baskets, failing from the boot probe: ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once"; "100 baskets, failing from the boot probe: ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once"; "100 baskets, failing from the first cycle (the boot probe answered): ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once" |
| C2 | the refresh removed | 3: "every cycle while capable, at most once per 60 s: true, now; the stamp is never 5 minutes old (measured: one PATCH a minute)"; "10 cycles in a row with a failed basket read: false, now, in the 10th; true again after the next good read"; "the refresh: the same true no sooner than 60 s after the last try; a change at once" |
| C3a | shutdown not publishing false | 5: "no cycle running: false, now, then `Shut down cleanly`, then exit 0"; "a cycle running: the false is written while it runs (not after it), the exit waits for the cycle as before"; "a write that does not answer: the exit comes at its limit (2 s), the line says NOT stored (timeout)"; "after the shutdown's false, nothing writes true again (a cycle that still runs refreshes nothing)"; "executor.js gives the shutdown the capability's stop() as its hook" |
| C3b | shutdown not publishing false | 5: "no cycle running: false, now, then `Shut down cleanly`, then exit 0"; "a cycle running: the false is written while it runs (not after it), the exit waits for the cycle as before"; "a write that does not answer: the exit comes at its limit (2 s), the line says NOT stored (timeout)"; "after the shutdown's false, nothing writes true again (a cycle that still runs refreshes nothing)"; "a write in flight at the signal lands first; the false is sent after it, with the 2 s limit; nothing after stop()" |
| C4a | the chain list ignored | 1: "this chain not in the list: false at boot with the reason; the basket is read and blocked chain_not_listed, nothing decided, no leg runs; the ordinary order runs; false is not refreshed" |
| C4b | the chain list ignored | 1: "this chain not in the list: false at boot with the reason; the basket is read and blocked chain_not_listed, nothing decided, no leg runs; the ordinary order runs; false is not refreshed" |
| C5a | a failed read not counted | 7: "0 baskets, failing from the boot probe: ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once"; "100 baskets, failing from the boot probe: ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once"; "100 baskets, failing from the first cycle (the boot probe answered): ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once"; "10 cycles in a row with a failed read: ONE event, at the 10th; none after in the same run"; "a good read ends the run (a log line, no event); the next run of 10 is one event again"; "a cycle's read answering 42703: the tables are `drift` at once, ONE event at once; the probe is asked until it answers"; "unknown at boot: the probe is asked each cycle; a 503 counts as a failed read and the run alerts at 10" |
| C5b | a failed read not counted | 3: "100 baskets, failing from the first cycle (the boot probe answered): ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once"; "a failed basket page: nothing decided, basket_read_errors 1, the last good leg hashes stay; never read: null"; "a failed journal or leg read: nothing decided, basket_read_errors 1, the fresh leg hashes kept" |
| C5c | a failed read not counted | 4: "0 baskets, failing from the boot probe: ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once"; "100 baskets, failing from the boot probe: ordinary fills equal origin/main's in every cycle, no leg runs, the line and /health show it, the alert fires once"; "a cycle's read answering 42703: the tables are `drift` at once, ONE event at once; the probe is asked until it answers"; "unknown at boot: the probe is asked each cycle; a 503 counts as a failed read and the run alerts at 10" |
| C6a | (commit 5) S-4 | 5: "every leg finished, no active order on the chain: the basket is completed in that cycle; no price, no decision, no RPC of its own"; "past its end with legs that did not finish (expired rows): the basket is expired in that cycle"; "no price is ever asked on this path: three legs locked before t0 (the coordinator would ask) are refused, nothing written, no RPC of the basket's"; "0 baskets, against origin/main: the same requests plus the one basket read (and the capability's refresh once a minute), the same RPC, lines and alerts"; "a failed basket read on this path is counted and alerted as on the full path" |
| C6b | (commit 5) S-4 | 1: "no price is ever asked on this path: three legs locked before t0 (the coordinator would ask) are refused, nothing written, no RPC of the basket's" |
| C6c | (commit 5) S-5 | 2: "one basket line at boot, nothing else of the basket code; the hourly line is one line too"; "tables missing: nothing is published (the column is the same migration's); the boot says ONE basket line" |

## R2 §5 The verify run

`scripts/agent-verify.sh --codeql --keeper`, `PATH=/opt/homebrew/opt/node@22/bin:$PATH`, `node -v` = v22.23.5. Each run
started only after `LC_ALL=C sysctl -n vm.loadavg | LC_ALL=C awk '$2+0 < 10'` (self-test: `{ 15.66 1.00 3.00 }` WAIT,
`{ 9.5 1.00 3.00 }` GO, `{ 10.00 1.00 3.00 }` WAIT; my first self-test put the value in field 3 and proved nothing, FEEDBACK).

| Run | Commit | Started (load) | Ended | Result |
|---|---|---|---|---|
| 0 | `810881a7` | 10:47:12Z | stopped by me | NOT COUNTED: details §6 was still undone (not the last code commit), and a second session's measuring overlapped its start (load 28, then 44). It had printed nothing |
| 1 | `8bb6d409` | 10:57:56Z `{ 4.66 12.34 10.85 }` | 11:13:01Z | FAIL (1 failed): codeql `head 13, base 11, new 2`, both `js/incomplete-sanitization` in round 2's `basket-read-failing.fixture.mjs` (:277, :282); every other step PASS. Fixed in `d2b90430` (fix attempt 1) |
| 2 | `d2b90430` (the last code commit) | 11:17:14Z `{ 1.73 3.10 5.91 }` | 11:31:51Z | **PASS** |

Run 2, verbatim:

```
branch: feat/split-dca-keeper-wiring @ d2b90430 (base origin/main @ f146e639)
suite:       PASS 12654 tests passed, 0 failed, 603 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1291 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 11, base 11, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:3120-pass/0-fail/0-cancelled node22:3120-pass/0-fail/0-cancelled
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-keeper-wiring
RESULT: PASS
```

NOT verified:
- CI on GitHub (not polled; the owner reads it), including `CI / full-suite` on the runner itself: its slowness was stood in
  for by the efficiency cores (`taskpolicy -c background`).
- The migration's new column `basket_capable_at` on any database (never applied, by rule); only `schema.sql`, the
  migration text and the column snapshot test.
- The readers' rule (true AND under 5 minutes old) in any reader: the API goal applies it.
- Shutdown under a real process manager's signal: tested through the exported handler with `process.exit` replaced (the
  process manager is owner-terminal only).
- The idle path through the real 30 s probe and 300 s backoff timers: the tests call the cycle directly.
- The app and ADR-028 mutants (ids A and M): not rerun this round; the 36 split-DCA ones were.
- Two keeper processes at once (A118: not reproducible with real timers); production never called.

# Round 3 (goal 158c, after re-check A118b: blocked 0C/1H)

Last code commit `e8eaa9e1`; every file:line below is at it. Round 2 base for every failing-first proof: `40326008`. The
rig (a detached worktree of the base, `~/ts-worktrees/r3-ff-40326008`) keeps the base's shipped code and copies in only
the named test and fixture files from the branch. Node 22.23.5 for every run here (`PATH=/opt/homebrew/opt/node@22/bin:$PATH`).

## R3 §1 Per finding: file:line, tests, failing first

| Finding | Fix (file:line at `e8eaa9e1`) | Tests | Failing first |
|---|---|---|---|
| R2-1 (H) `basket_capable` refreshed on an idle chain while its basket reads fail; false only after 10 full cycles (49 minutes measured) | `basket-capability.js:55` `CAPABLE_EVIDENCE_MS` 120 s, `:108-116` wanted(): false once the run of failed reads is `BASKET_READ_FAILING_MS` old, `:119-122` evidence(), `:194` no `true` (first or refresh) without it; `basket-wiring.js:158` `BASKET_READ_FAILING_MS` 5 min, `:160` `BASKET_READ_EVERY_MS` 60 s, `:251` noteRead (the last read, the run's start), `:268` alertIfDue (10 cycles or 5 minutes, once per run), `:566` read() (the idle tick's read: one GET, nothing decided); `executor.js:481` the evidence wired in, `:1751-1752` the idle probe tick reads when due (commit 2, `017683bd`; its catch `:1757-1759` made the source guard red, fixed in `e8eaa9e1`) | `basket-capability-clock.test.mjs` (3, the shipped main() tick under the shipped cycle loop: idle, busy, an idle hour), `basket-capability-keeper.test.mjs`, `basket-capability.test.mjs` "[158c §1]", `basket-read-failing-{503,timeout,42703}.test.mjs`, `runbook-basket-section.test.mjs` "[158c §1]" (3) | on `40326008` 3 of 3 fail: idle still readable as capable at minute 12 (refreshed every minute to the end of the run), busy writes `true` four times after its reads began to fail; mutants M1, M1b, M2 |
| R2-3 (L; H if seconds count) the capability write awaited in the cycle; no overall limit on the basket step (scan at 16.1 s) | `basket-capability.js:190-209` update() sends and returns a boolean, `:192` never two writes out (a due one skipped), `:210` settled(); `executor.js:1761`, `:2504`, `:2558`, `:2603` not awaited; `basket-wiring.js:167` `BASKET_STEP_DEADLINE_MS` 15 s, `:177` startDeadline (one timer per step), `:304` run, `:327` atDeadline (stored decisions stand, the rest wait, `basket_step_deadline`), `:449` no new call past it; `scan-housekeeping.js:102` ` basket_deadline=1`; `executor.js:1113` /health `basketDeadline` (commit 3 `de683645`, its last test `47533fe3`) | `basket-deadline-keeper.test.mjs` (2, the shipped cycle), `basket-step.test.mjs` "[158c §2, A118b R2-3]" (6), `basket-capability.test.mjs` "[158c §2]" (2), `basket-property-deadline-{1,2}.test.mjs` (6 seeds, 2 totals), `basket-visibility.test.mjs`, `runbook-basket-section.test.mjs` "[158c §2]" (2) | on `40326008`: the deadline keeper 2 of 2 fail (scan at 16.6, 16.0 and 26.0 s; 42.6 s with 2 s inserts); the deadline seeds 8 of 8 fail, 23 picks used on a row stored after the deadline (seeds 211-239: 7, 6, 4, 2, 2, 2); mutants M3, M4, M6-M9 |
| §3 (A118b, not verified by the Auditor) an error out of the basket step counted in `basket_read_errors` only | `basket-wiring.js:697-702` thrown(): counted as a failed read (the run, its start, the alert when due); `executor.js:1724-1731` the catch returns it, its line keeps to the kind (the error's name) (commit 4, `71300dd2`) | `basket-step-throw.test.mjs` (the shipped cycle, a double of `basket-wiring.js` whose step throws a TypeError holding a keyed URL from cycle 2 to 15), `runbook-basket-section.test.mjs` "[158c §3]" | on `40326008` 1 of 1 fails: `true` refreshed every minute while the step throws, never `false`, no alert; mutant M5 |

Changed expectations (CAPITALS in each file, reasons in FEEDBACK): commit 2 `basket-capability.test.mjs`,
`basket-capability-keeper.test.mjs`, `basket-read-failing.fixture.mjs` (S-2's assertion only); commit 3
`basket-capability.test.mjs` (the rig waits for the write), `basket-step.test.mjs` (round 1's price-limit test gets a 60 s
step deadline), `basket-visibility.test.mjs` and `runbook-basket-section.test.mjs` (`basketDeadline` in /health).

## R3 §2 The capability timeline, minute by minute (measured, `basket-capability-clock.test.mjs` at `47533fe3`; `e8eaa9e1` changes one log line of a catch no test world reaches)

The shipped main() tick (runTick and the idle cadence, cut from `executor.js`) under the shipped `createCycleLoop`, its
timers on the fake clock; basket reads (`GET baskets`) answering 503 from minute 6:00 to 19:59, every order read and the
capability write working. "Readable": `basket_capable` true AND `basket_capable_at` under 5 minutes old (the readers'
rule), sampled at the end of each minute. Idle: no active order (probe ticks every 30 s, a full cycle every 300 s). Busy:
one active order that never becomes executable (a full cycle every 30 s).

| Minute | Idle: reads | Idle: writes | Idle: stamp age, readable | Busy: reads | Busy: writes | Busy: stamp age, readable |
|---|---|---|---|---|---|---|
| 0-5 | one a minute, answered | `true` every minute | 0 s, yes | two a minute, answered | `true` every minute | 0 s, yes |
| 6 | 6:00 FAILED | - | 60 s, yes | 6:00, 6:30 FAILED | 6:00 `true` (on 5:30's good read, before 6:00's read) | 0 s, yes |
| 7 | 7:00 FAILED | - | 120 s, yes | FAILED x2 | - | 60 s, yes |
| 8 | 8:00 FAILED | - | 180 s, yes | FAILED x2 | - | 120 s, yes |
| 9 | 9:00 FAILED | - | 240 s, yes | FAILED x2 | - | 180 s, yes |
| 10 | 10:00 FAILED | - | 300 s, **no** | FAILED x2 | - | 240 s, yes |
| 11 | 11:00 FAILED | 11:00 `false` | 0 s, no | FAILED x2 | 11:00 `false` | 0 s, no |
| 12-19 | FAILED | - | no | FAILED | - | no |
| 20 | 20:00 answered | 20:00 `true` | 0 s, yes | 20:00, 20:30 answered | 20:00 `true` | 0 s, yes |
| 21-23 | answered | `true` every minute | yes | answered | `true` every minute | yes |

| | Idle | Busy | Details §1 bound |
|---|---|---|---|
| First failed read | 6:00 | 6:00 | |
| Last second readable as capable | 9:59 (4 min after it) | 10:59 (5 min after it) | 7 min idle, 6 min busy |
| `false` written | 11:00 (the run 5 minutes old) | 11:00 | at once at 5 minutes |
| The alert `basket-read-failing` | once, by the clock: "no basket read has answered for 5 minute(s)" | once, at the 10th failed cycle ("has failed in 10 cycle(s) in a row (last: http, HTTP 503)") | 10 cycles or 5 minutes, once per run |
| `true` again | 20:00, the first good read | 20:00 | within 60 s |
| `40326008`, same world | readable to the end of the run; refreshed every minute; `false` only after 10 full cycles (A118b: 55:00) | `true` written four times after the first failed read | |

With the step throwing instead of the reads failing (`basket-step-throw.test.mjs`, busy, cycles 2-15): the same shape,
`false` at the 5th minute (cycle 12), the alert once in cycle 11 (10 failed cycles), `true` at the first good read (cycle 16).

## R3 §3 Requests per hour on an idle chain, before and after

Same fixture on both trees (`basket-tick.fixture.mjs`: the shipped tick and loop), 0 baskets, no active order, nothing
failing; the hour from minute 5 to 65; requests to the database by method and table, and eth_calls.

| Requests in the hour | `40326008` (before) | `47533fe3` (after; `e8eaa9e1` sends the same) |
|---|---|---|
| GET baskets | 12 | 60 (one a minute: the idle tick's read, details §1) |
| PATCH keeper_runtime_config (basket_capable) | 60 | 60 |
| GET orders | 120 | 120 |
| PATCH orders | 120 | 120 |
| GET circuit_breaker | 12 | 12 |
| **all** | **324** | **372** (+48) |
| eth_call (66 minutes from the boot) | 0 | 0 |
| ticks (full cycles) | 120 (12) | 120 (12) |

## R3 §4 The deadline, measured (`basket-deadline-keeper.test.mjs` at `47533fe3`)

| World | `40326008` | `47533fe3` and `e8eaa9e1` |
|---|---|---|
| Hung capability write (600 s), basket reads after 8 s, 20 baskets, 12 cycles | scan at 16.6 s, then 16.0 / 26.0 s alternating | scan at 15.0 s in all 12 cycles; ordinary fills per cycle equal origin/main's in every cycle |
| Reads after 1 s, each journal insert after 2 s, 20 baskets | cycle 0 scan at 42.6 s (20 inserts, one after another) | cycle 0 scan at 15.0 s with ` basket_deadline=1`; every leg run on a row stored before its cycle's deadline; at most 5 executions a cycle |

Property test, deadline seeds (`basket-property-deadline-{1,2}.test.mjs`, the step with a 2 s deadline, seeds 211-239):
336 step runs, 41 deadline hits, 11 with picks used, 100 picks checked, 0 violations of (e) (40326008: 23); the round-1
seeds (12 fault seeds, 2 control) pass unchanged.

## R3 §5 Mutants

Run by `mutants-r3.py` on a detached worktree (each mutant: its edit, its named test files, the tree reset), at `47533fe3`
and again at `e8eaa9e1` (the last code commit): 10 of 10 KILLED both times, the same counts; M1-M5 are the goal's five.

| Id | Mutant | Killed by (failed / run) |
|---|---|---|
| M1 | the refresh without a good read restored (`evidence()` check removed, `basket-capability.js:194`) | 4/17: "idle chain: reads failing from minute 6 to 20 ...", "busy chain: reads failing from minute 6 to 20 ...", "[158c §1] true only on the evidence ...", "[158c §1] false by the clock ..." |
| M1b | the idle tick's basket read removed (`executor.js:1751`) | 2/3: "idle chain, nothing failing, one hour: a basket read every minute ...", "idle chain: reads failing from minute 6 to 20 ..." |
| M2 | the clock rule replaced by the count of 10 (`executor.js:481`) | 4/20: "idle chain ...", "busy chain ...", "basket reads failing in every cycle: no refresh from the first failure; false, now, when the run is 5 minutes old ...", "throwing from cycle 2 to 15 ..." |
| M3 | the write awaited again (the four call sites) | 2/2: "a hung capability write and basket reads answering after 8 s, 20 baskets: the scan starts no later than 15 s ...", "the deadline in the middle of the decisions ..." |
| M4 | the overall deadline removed (its timer never set) | 11/36: both deadline-keeper tests, 5 of "[158c §2, A118b R2-3] the basket step's ONE deadline", the deadline seeds 1 of 2 |
| M5 | the throw not counted (round 2's catch restored) | 1/1: "throwing from cycle 2 to 15 (busy chain): no refresh after the first throw; false when the run is 5 minutes old; the alert once ..." |
| M6 | two capability writes in flight (the skip removed) | 2/14: "[158c §2] update() sends the write and returns at once ...", "[158c §2] a write that never answers holds nothing ..." |
| M7 | a decision that answers after the deadline used (no race around the coordinator) | 6/34: 3 of "the basket step's ONE deadline", seeds 211, 223, 227 |
| M8 | new calls after the deadline (the refusal removed) | 1/30: "a price that answers after the deadline (16 s): ... it stores no journal row" |
| M9 | a deadline hit counted as a failed read | 2/30: "basket reads answering after 8 s each: ... a good read", "no basket read answered before the deadline: not a failed read ..." |

## R3 §6 The verify run

`scripts/agent-verify.sh --codeql --keeper`, `PATH=/opt/homebrew/opt/node@22/bin:$PATH`, `node -v` = v22.23.5. Started
only after the load gate: the second field of `LC_ALL=C sysctl -n vm.loadavg` under 10 as a number (`LC_ALL=C awk`,
`$2+0 < 10`), self-tested first on fixed lines: `{ 15.66 1.00 3.00 }` WAIT, `{ 9.5 1.00 3.00 }` GO, `{ 10.00 1.00 3.00 }`
WAIT, `{ 9.99 20.00 30.00 }` GO.

| Run | Commit | Started (load) | Ended | Result |
|---|---|---|---|---|
| 1 | `e8eaa9e1` (the last code commit) | 15:18:40Z `{ 2.46 3.33 4.50 }` | 15:34:03Z | **PASS** |

One run, no red, nothing rerun. Not verify runs, before it: the whole keeper suite on `47533fe3` (3153 tests, 1 failed:
the source guard, fixed in `e8eaa9e1`, FEEDBACK) and on `e8eaa9e1` (3151 pass, 0 fail, 2 skipped).

Run 1, verbatim:

```
branch: feat/split-dca-keeper-wiring @ e8eaa9e1 (base origin/main @ 6b48d036)
suite:       PASS 12836 tests passed, 0 failed, 612 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1302 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      PASS node20:3151-pass/0-fail/0-cancelled node22:3151-pass/0-fail/0-cancelled
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-keeper-wiring
RESULT: PASS
```

CodeQL head 4, base 4 (origin/main with PR #764), none new. The four, quoted and not fixed: each is in a file this branch
does not touch (`git diff origin/main...HEAD` is empty for all four) and each is on the base too.

| Rule | Where | Message |
|---|---|---|
| `js/insufficient-password-hash` | `src/lib/api-auth.ts:94` | Password from [a call to get](1) is hashed insecurely. |
| `js/disabling-certificate-validation` | `scripts/capture-endpoint-baseline.ts:54` | Disabling certificate validation is strongly discouraged. |
| `js/disabling-certificate-validation` | `src/lib/fingerprint-validator.ts:319` | Disabling certificate validation is strongly discouraged. |
| `js/file-access-to-http` | `src/app/api/telegram/webhook/route.ts:163` | Outbound network request depends on [file data](1). |

NOT verified:
- CI on GitHub (not polled; the owner reads it).
- The readers' rule (`basket_capable` true AND its stamp under 5 minutes old) in any reader: the API goal applies it.
- A real database: the PATCH, the stamp and the 15 s deadline against real Supabase latencies; every world here is the
  fixtures' fake database.
- Real timers over real minutes: the fake clock drives the shipped tick, loop and step deadline (the deadline seeds use
  real timers, with a 2 s deadline, not 15 s).
- Two keeper processes at once with real timers (A118: not reproducible).
- R2-2 (the stamp from the keeper's clock), database time-outs on the ordinary path, the runbook's 90-day sentence: not
  this round (details).
- Round 2's 36 mutants and the app and ADR-028 mutants: not rerun this round (the 10 of round 3 were, twice); the tests
  that killed them pass in the keeper suite above.
- Production: never called.

