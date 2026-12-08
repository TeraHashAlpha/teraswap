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
