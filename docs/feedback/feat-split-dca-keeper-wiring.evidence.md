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
