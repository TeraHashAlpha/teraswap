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

### Commit 5: capability, scan line, /health, alerts (D); the audit carry-over (E)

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
