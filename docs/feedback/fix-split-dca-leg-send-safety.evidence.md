# Evidence: fix/split-dca-leg-send-safety (goal 167)

Tables behind `fix-split-dca-leg-send-safety.md`. Line numbers are origin/main `8ebeac6e` unless a section says otherwise.
Node `v22.23.5` (`/opt/homebrew/opt/node@22/bin` first on PATH) for every run here.

## §1 Commit 1: measurements on main (nothing changed)

### §1.1 A shortfall at each check, through the shipped keeper (one cycle, timers faked)
Probe: one basket of `legWorld` plus one ordinary DCA row (`dcaTotal` 4), each case on a fresh world, a cycle at tick 0 + 100 s.
"viem selector" is the error viem's real `writeContract` throws with the keeper's own `ORDER_EXECUTOR_V3_ABI` when
`eth_estimateGas` answers a revert with the executor's custom error (JSON-RPC code 3, the 4-byte selector as data; fixture
`simulationRevert`, nothing broadcast, asserted). "text" is an error whose message names the shortfall.

| Order | Shortfall | Sent | Status | Ladder | `error` | Log |
|---|---|---|---|---|---|---|
| leg | standing (scan and path `canExecute` false) | 0 | active | 0 | null | none for the order |
| leg | race before the estimate, viem selector `InsufficientBalance()` | 0 | active | 1 | null | `transient miss 1/8 cause=order:revert` |
| leg | race before the estimate, text "exceeds balance" | 0 | **failed** | 1 | `insufficient_balance` | `FAILED — reason=insufficient_balance` |
| leg | race after the estimate (mined revert) | 1 | active | 1 | null | `transient miss 1/8 cause=order:reverted` |
| ordinary | standing | 0 | active | 0 | null | none |
| ordinary | viem selector | 0 | active | 1 | null | `transient miss 1/8 cause=order:revert` |
| ordinary | text | 0 | **failed** | 1 | `insufficient_balance` | `FAILED — reason=insufficient_balance` |
| ordinary | mined revert | 1 | active | 1 | null | `transient miss 1/8 cause=order:reverted` |

viem alone (same transport): `InsufficientBalance()` → `ContractFunctionExecutionError`, text "The contract function
"executeOrder" reverted with the following signature: 0xf4d678b8", 0 `eth_sendRawTransaction`; `InsufficientAllowance()` the
same with 0x13be252b. Neither text contains "insufficient", so `PERMANENT_SIGNATURES` (`retry-policy.js:584`) never match it.

Where the checks are: scan `canExecute` multicall (`executor.js` scan), path `canExecute` `executor.js:2818`, the contract's
`canExecute` `TeraSwapOrderExecutorV3.sol:400-409`; the send `executor.js:3217` (`writeContract`: estimate, sign, broadcast),
the contract's own check `:511-515` (`InsufficientBalance()` / `InsufficientAllowance()`, declared `:289-290`).
The window left after the last check: from the end of `eth_estimateGas` to the transaction's inclusion (Base: one block, 2 s).

### §1.2 The double send (A1, `basket-leg-chain-count.test.mjs`, a `todo` on main)
Leg 0's tick-0 pick sent at +100 s with the receipt unreadable, the process restarted, cycles at +130, +160, T/2+100,
T/2+130, T−100 (T = 1 day): `not ok … # TODO`, `2 !== 1`. At T/2+100 (the contract's interval passed): transactions 2,
chain count 2, `dca_executed` 1, `Recorded execution #1` logged for the SECOND fill. Fails on main 1 of 1 run (deterministic:
`Math.random` pinned, timers faked).

### §1.3 A.7: the same trigger on an ORDINARY DCA order (report only, nothing changed)
Ordinary DCA row, `dcaTotal` 4, `dcaInterval` 3 600 s: sent at +100 s with the receipt unreadable, restart, then two cycles
an hour (+30 s, +1 h).

| After | Sent | Chain | `dca_executed` | Status | Execution rows |
|---|---|---|---|---|---|
| hour 1 | 2 | 2 | 1 | active | 1 |
| hour 2 | 3 | 3 | 2 | active | 1, 2 |
| hour 3 | 4 | 4 | 3 | active | 1, 2, 3 |
| hours 4-7 | 4 | 4 | 3 | active | 1, 2, 3 |
| past expiry | 4 | 4 | 3 | expired | 1, 2, 3 |

Nothing is sent twice in one interval (the contract's interval gate holds), but the first fill is never recorded: the row is
one behind the chain to the end, the 4th chunk's fill is recorded as #3, and the order ends `expired`, never `executed`.

### §1.4 Every writer of `orders.status` (main)

| # | Where | Condition in the request | Sets | When |
|---|---|---|---|---|
| 1 | `executor.js:1062-1065` scan | `status=eq.active`, `expiry=lt.now`, not held | expired | every scan |
| 2 | `executor.js:1288-1293` `failUnexecutable` | `status=eq.active` | failed | 3 strikes, unexecutable token |
| 3 | `executor.js:1474-1484` `lockOrder` | `status=eq.active` | executing | before the path |
| 4 | `executor.js:1494` `updateOrderStatus` | **id only** | expired `:2669`; active (unlock) `:2707`, `:2721`, `:2750`, `:2766`, `:2828`, `:3006`, `:3040`, `:3072`, `:3130`, `:3176`, `:3205`, `:3406` | after the keeper's own lock |
| 5 | `executor.js:1523` `patchOrderRow` via `handleExecutionFailure` `:1653` | **id only** | failed / active / expired (plan) | after a miss, row locked |
| 6 | `executor.js:3263-3275` DCA fill | **id only** | active or executed (`nextOrderStatus`) | after a mined fill |
| 7 | `executor.js:3278-3284` limit fill | **id only** | executed | after a mined fill |
| 8 | `reconcile.js:136` via `executor.js:1228` | **id only** | active or executed (chain count) | a held order's fill found |
| 9 | `executor.js:1928-1943` `unlockStaleOrders` | `status=eq.executing`, stale | active | every cycle |
| 10 | `src/app/api/orders/[id]/route.ts:169-175` cancel | `status=eq.active` | cancelled | the user |
| 11 | `src/app/api/orders/route.ts` create | insert | active | the user |
| 12 | `backfill-execution.mjs:88` (operator script) | sets status only from active / executing / null | executed or active | by hand |

The three id-only writers that record a fill (6, 7, 8) are the ones that can take a row out of cancelled, expired or failed
(the row went there while the transaction was in flight, or while the order was held for reconcile). C changes them.
4 and 5 write after the keeper's own lock (`executing`), and nothing else moves a locked row (the cancel takes only `active`);
they are reported, not changed (Do NOT: any other failure cause).

## §2 Commit 2 (A): line numbers at commit 2

### §2.1 Where
| Rule | file:line |
|---|---|
| 1 the read, 5 s limit | `executor.js:1312` `legChainGate` (`withTimeLimit(LEG_CHAIN_READ_TIMEOUT_MS)`), called through `legSendRefusal` `:1404` from the order loop `:3451`, the line before `writeContract` |
| 2-4 the verdict | `leg-chain-count.js:34` `legChainVerdict` (`>` ahead, `<` behind, equal send, anything else unread) |
| 3 missing fills found, recorded once each | `leg-chain-count.js:47` `missingFills`, `:73` `createFillSearch`; `executor.js:1456` `recordChainAhead` → `reconcile.js:119-122` (the fill's own number) |
| 3 a lost receipt on a leg's last chunk | `executor.js:1360` `catchUpLegFills`, `:2858` |
| 3 a leg's execution row before its patch | `executor.js:1421` `legRowFirst`, `:3510`, `:3539` |
| 4 one alert per order and process | `executor.js:1438` `legChainAlert`; `alert.js:393` never held back |
| 5 not on the ladder | `executor.js:1432` `legNotSent` (unlock + in-memory infra streak, as an ADR-026 infra miss) |
| 6 `chain_ahead=N` | `scan-housekeeping.js:98-104`; `/health` `stats.baskets.chainAhead` `executor.js:1126` |

### §2.2 Tests (`basket-leg-chain-count.test.mjs` unless named), on this commit and on origin/main 8ebeac6e
| Test | Here | main |
|---|---|---|
| A1 receipt lost, restart before the next cycle | pass | FAIL `2 !== 1` (the pick sent twice) |
| A2 restart inside the half tick; two restarts | pass | FAIL `2 !== 1` |
| A3 chain ahead by 2 | pass | FAIL `3 !== 2` (sent anyway) |
| A3b one recorded, one more elsewhere | pass | FAIL (fill #2 never recorded) |
| A4 read fails 3 cycles ("error", "no answer") | pass | FAIL `1 !== 0` (sent on no read) |
| A5 chain behind | pass | FAIL `2 !== 1` |
| A6 last chunk, receipt lost, restart | pass | FAIL `0 !== 2` (never read, never recorded) |
| A7 execution row fails, restart | pass | FAIL (patched `active` before the row) |
| RPC budget | pass | FAIL (no read before the send) |
| Property `basket-leg-send.property.test.mjs`, 300 seeds | 0 violations | 73 violations in 41 seeds: P1 14, P2 0, P3 59 |
| Differential `leg-send-ordinary-differential.test.mjs` (8 seeds × 40 ordinary orders, 12 cycles, tables absent and present) | identical | (the reference) |

Property faults over the 300 seeds (this commit): 13 500 cycles, 1 556 lost receipts, 457 failed miss writes, 1 057 failed fill
patches, 1 032 failed execution rows, 1 238 restarts, 1 800 sends. Differential: every database request, RPC call, transaction,
row, execution row, alert (wall-clock stamp aside) and log line equal; with the tables present the scan line differs only by
` chain_ahead=0`. Main's keeper there is `fixtures/main-8ebeac6e/*.js.txt` (main's text of every module this branch changes;
`main-copy.test.mjs` checks the list).

### §2.3 RPC per cycle (fake chain, the keeper's own calls)
| Cycle | main | here |
|---|---|---|
| a leg's send | 20 | 21 (`readContract:dcaExecutions` before `writeContract:send`) |
| idle (no active order) | 3 | 3 |
| first cycle after a lost receipt on a leg's last chunk | 0 reads of the count | 2 (the catch-up's, the reconcile's), none after |
| ordinary orders, 8 seeds × 40 | n | identical, call for call |

### §2.4 Mutants (`adr028-mutants.mjs E1..E10`)
| id | fault planted | file | tests run | result |
|---|---|---|---|---|
| E1 | 167 A the chain count read removed (a leg is sent on the database's count) | executor.js | basket-leg-chain-count.test.mjs | KILLED (5 failing) |
| E2 | 167 A `>=` for `>` in rule 3 (an equal count read as the chain ahead) | leg-chain-count.js | basket-leg-chain-count.test.mjs | KILLED (8 failing) |
| E3 | 167 A sent on a failed read | executor.js | basket-leg-chain-count.test.mjs | KILLED (1 failing) |
| E4 | 167 A a missing fill recorded twice (the fills already recorded counted among the missing) | leg-chain-count.js | basket-leg-chain-count.test.mjs | KILLED (1 failing) |
| E5 | 167 A the failed read counted on the 8-miss ladder | executor.js | basket-leg-chain-count.test.mjs | KILLED (1 failing) |
| E6 | 167 A the missing fills numbered with the chain's count | reconcile.js | basket-leg-chain-count.test.mjs | KILLED (1 failing) |
| E7 | 167 A the lost-receipt catch-up removed | executor.js | basket-leg-chain-count, basket-leg-send.property | KILLED (2 failing) |
| E8 | 167 A a leg's fill: the order patch before the execution row | executor.js | basket-leg-chain-count, basket-leg-send.property | KILLED (2 failing) |
| E9 | 167 A the chain behind alerted at every attempt | executor.js | basket-leg-chain-count.test.mjs | KILLED (1 failing) |
| E10 | 167 A the gate applied to ordinary orders too | executor.js | leg-send-ordinary-differential.test.mjs | KILLED (2 failing) |

Control: the 3 test files pass on the unmutated copy (12 pass). Keeper suite at this commit by hand: 3263 tests, 3261 pass, 0
fail, 2 skipped (`BASKET_DOUBLES_DSN`, `BASE_FORK_RPC_URL` unset).

**CORRECTION (2026-12-12, found while running B's mutants):** this table ran at 09:13 on the UNCOMMITTED tree, before the
gate's lines moved into `legSendRefusal` and `legRowFirst` (which the loop-text test required). At commit b85b6c75 itself
E1, E8 and E10 no longer matched their text: the harness stops on such a mutant before any test, so the table above was not
reproducible at that commit. Retargeted in 21c21973 (same faults, where the code is) and rerun on 7bc1241c: all killed (§5.6).

## §3 B: where a leg's "unfunded" reason could be stored (164 rule 5), measured at 8ebeac6e
| Candidate | API returns it | Closing report | Clearable by a fill | Blocker |
|---|---|---|---|---|
| ADR-024 skipped cycle's field | — | — | — | none exists: `recordQuorumSkip` is in memory, the row is untouched (`executor.js` quorum skip, "Order untouched") |
| `orders.error` | yes (`order-read-columns.ts:27`) | yes | yes (a write) | v1/v2 render any non-null `error` in red as the failure on every status (`OrdersTab.tsx:159`, `OrderDashboard.tsx:401`, `LimitOrderPanel.tsx:1038`, `ConditionalOrderPanel.tsx:911`); changing that is `src/` |
| `orders.last_infra_miss_reason` / `_at` | no: withheld (`order-read-columns.ts:12`, S-13) | no | only by reading `_at` against `dca_last_exec` (the column is "never reset", `schema.sql:89-92`) | the API allow-list is `src/` |
| `basket_ticks.idle_reason` | n/a (no basket API) | yes (the journal feeds it) | no | CHECK list (`20261116120000_baskets_split_dca.sql:273-274`) = migration; rule 3: nothing journaled |
| `baskets` | n/a | yes | — | no reason column = migration |

## §4 Commit 3 (C)

### §4.1 Tests (`fill-keeps-closed-status.test.mjs`), here and on origin/main 8ebeac6e
| Test | Writer | Here | main |
|---|---|---|---|
| C1 basket cancelled, leg's receipt lost, reconcile records | reconcile | pass | FAIL "the fill did not undo the cancel" (row `active`) |
| C2a ordinary DCA, cancelled after a lost receipt | reconcile | pass | FAIL (row `active`) |
| C2b ordinary DCA, LAST chunk in flight, cancelled | loop DCA | pass | FAIL (row `executed`) |
| C2c ordinary DCA, middle chunk in flight, cancelled | loop DCA | pass | FAIL (row `active`) |
| C2d ordinary Limit in flight, cancelled | loop Limit | pass | FAIL (row `executed`) |
| C3 expired / failed, by the reconcile | reconcile | pass ×2 | FAIL ×2 |
| C3 expired / failed, by the loop (DCA, Limit) | loop | pass ×2 | FAIL ×2 |
| an active order moves as before, one request with the condition | all | pass | FAIL (no condition) |

C1 also: after the cancel no leg of the basket is sent through ticks 1-5; the basket stays `cancelled`.

### §4.2 Every writer of `orders.status` (line numbers at commit 3)
| # | Where | Condition | Sets | Now |
|---|---|---|---|---|
| 1 | `executor.js:1074` scan expiry | `status=eq.active`, `expiry=lt.now`, not held | expired | unchanged |
| 2 | `executor.js:1518` `failUnexecutable` | `status=eq.active` | failed | unchanged |
| 3 | `executor.js:1704` `lockOrder` | `status=eq.active` | executing | unchanged |
| 4 | `executor.js:1724` `updateOrderStatus` | id only | expired (`:2932`), active (unlocks; A's `legNotSent`, `legSendRefusal`) | unchanged; runs after the keeper's own lock |
| 5 | `executor.js:1912` `handleExecutionFailure` → `patchOrderRow` | id only | failed / active / expired | unchanged; after the keeper's own lock |
| 6 | `executor.js:3539` DCA fill → `patchFillRow` | `status=in.(active,executing)`, else not in | active / executed, else none | **C**: never out of cancelled / expired / failed |
| 7 | `executor.js:3542` Limit fill → `patchFillRow` | same | executed, else none | **C** |
| 8 | `reconcile.js` patch via `executor.js:1231` → `patchFillRow` (reconcile list and boot reconcile) | same | active / executed, else none | **C** |
| 9 | `executor.js:2187` `unlockStaleOrders` | `status=eq.executing`, stale, not held | active | unchanged |
| 10 | `src/app/api/orders/[id]/route.ts:174` cancel | `status=eq.active` | cancelled | unchanged (`src/`) |
| 11 | `src/app/api/orders/route.ts` create | insert | active | unchanged (`src/`) |
| 12 | `backfill-execution.mjs:88` (operator) | from active / executing / null only | executed / active | unchanged (already kept closed rows) |
| 13 | `executor.js:1451` `legUnfundedMiss` → `patchOrderRow` (`buildInfraMissPatch`) | id only | active, with `last_infra_miss_at` / `_reason` `unfunded:balance` or `unfunded:allowance` | **B** (commit 5, added in Round 2 by A122 S-3: this table was written before B): a leg's miss at its send's estimate, after the keeper's own lock (as 4 and 5) |

### §4.3 Mutants (`adr028-mutants.mjs F1..F5`)
| id | fault planted | file | tests run | result |
|---|---|---|---|---|
| F1 | 167 C a fill moving a cancelled row to active (a fill that is not the last lands with its status) | executor.js | fill-keeps-closed-status.test.mjs | KILLED (8 failing) |
| F2 | 167 C a fill moving a cancelled row to executed (the last fill lands with its status) | executor.js | fill-keeps-closed-status.test.mjs | KILLED (5 failing) |
| F3 | 167 C the reconcile's fill patch unconditioned (as on main) | executor.js | fill-keeps-closed-status.test.mjs | KILLED (4 failing) |
| F4 | 167 C the order loop's Limit fill patch unconditioned (as on main) | executor.js | fill-keeps-closed-status.test.mjs | KILLED (4 failing) |
| F5 | 167 C a row that left active or executing: its fill not recorded at all (the second request removed) | executor.js | fill-keeps-closed-status.test.mjs | KILLED (9 failing) |

Control: the test file passes on the unmutated copy (10 pass). Keeper suite at this commit by hand: 3273 tests, 3271 pass,
0 fail, 2 skipped (`BASKET_DOUBLES_DSN`, `BASE_FORK_RPC_URL` unset).

## §5 Commit 5 (B, 7bc1241c): a leg short of balance or allowance at its send (owner decisions 2026-12-12)

### §5.1 Where (line numbers at 7bc1241c)
| what | file:line |
|---|---|
| the decision, pure: the executor's two selectors computed from their signatures (`0xf4d678b8`, `0x13be252b`, length 10 each, printed by the run), the text rules, and what stays as before (sent, expired, a miss already ours, any other cause) | `leg-unfunded.js:23-30` (selectors), `:40` `unfundedCauseOf` |
| the stored reason's reader: current while `last_infra_miss_at` is later than `dca_last_exec` | `leg-unfunded.js:68` `unfundedReasonOf` |
| apply it, for a leg only: ADR-026 patch, in-memory infra streak (back-off), `unfunded` count, log line, one alert per basket and process | `executor.js:1433` (the alerted set), `:1445` `legUnfundedMiss`, `:1460` the alert |
| the one loop line, in the catch, right before the failure handler | `executor.js:3718` (`execution-path-unchanged.test.mjs` ADDED_LINES) |
| imports | `executor.js:210` (`buildInfraMissPatch`), `:254` |
| scan line `unfunded=N`, /health `unfunded` | `scan-housekeeping.js:106`; `executor.js:1121`, `:1128` |
| never held back by the ops cooldown | `alert.js:394` |
| the race in tests: canExecute passes, the estimate reverts (viem's own error, no broadcast) or a node's text | `basket-leg-send.fixture.mjs:170` `RACE_TEXTS`, `:184` `raceShort` |

### §5.2 Tests (`basket-leg-unfunded.test.mjs`), on 7bc1241c and on origin/main 8ebeac6e
| test | here | main | main's failure |
|---|---|---|---|
| the selectors are viem's own (positive) and nothing else is (negative: another executor error, router, nonce, sent, expired, paused, provider page) | pass | FAIL | `leg-unfunded.js` does not exist |
| the stored reason is current only until the leg's next fill | pass | FAIL | `leg-unfunded.js` does not exist |
| T1 short one tick, funded before the next: active, bought next tick (≤ 2), basket `completed`, every leg at n | pass | FAIL | ladder `[1, 0, 0]` after the first short cycle |
| T2 short 3 ticks then funded: same end, never failed, ladder 0 throughout | pass | FAIL | ladder `[1, 0, 0]` |
| T3 never funded: never failed, basket `expired` after its last grace tick, attempts within the back-off | pass | FAIL | a leg `failed` |
| T4 allowance revoked, all three legs short in one cycle: `unfunded=3`, ONE alert (basket, leg, cause; no order id, no wallet) | pass | FAIL | no `unfunded=3` |
| T6 short one tick, router revert the next: the second counts 1 on the ladder | pass | FAIL | the short tick counted 7 |
| T7 reason stored, readable after a restart, cleared by the fill; a TEXT shortfall does not fail a leg | pass | FAIL | the leg `failed` |
| a leg's other causes as today (nonce text: `failed`, `nonce_invalid`; no alert) | pass | pass | (unchanged) |
| T5 ordinary order, `text-balance`: `failed`, `insufficient_balance`, count 1 | pass | pass | (unchanged) |
| T5 ordinary order, `text-allowance`: `failed`, `insufficient_allowance`, count 1 | pass | pass | (unchanged) |
| T5 ordinary order, executor's `InsufficientBalance()`: `active`, 1 of 8 | pass | pass | (unchanged) |
| T5 ordinary order, executor's `InsufficientAllowance()`: `active`, 1 of 8 | pass | pass | (unchanged) |

T5's count of 1 on a text failure is main's measured value (the failure patch writes the count with the status), not a guess:
the first draft said 0 and failed on both trees.

### §5.3 T3: requests for a basket never funded (first two hours of a tick, a cycle every 30 s, 120 cycles an hour)
| hour | send attempts, leg 0 | RPC requests, all | of which name a leg's nonce |
|---|---|---|---|
| 1 | 7 | 550 | 134 |
| 2 | 2 (the 30 min cap) | 499 | 124 |
Of the leg-naming requests, 120 an hour are the scan's `canExecute` multicall (one per cycle, as any active order has); the
rest (14, then 4) is 2 per attempt. 7 and 2 are what the back-off's arithmetic gives (30 s doubling to the 30 min cap: attempts
at 0, 30, 90, 210, 450, 930, 1 890 s, then every 1 800 s); only the counts per hour were measured.

### §5.4 The 164 property run (`basket-leg-unfunded.property.test.mjs`, 300 seeds, 8 cycles a tick, ticks 0-8 and the end)
| tree | cycles | short leg-cycles | estimates reached short | restarts | sends | baskets completed | violations |
|---|---|---|---|---|---|---|---|
| here 7bc1241c | 21 600 | 18 320 | 3 091 | 1 075 | 1 775 | 276 / 300 | **0** |
| main 8ebeac6e | 21 600 | 18 320 | 1 204 | 1 075 | 1 499 | 118 / 300 | **20 099 in 213 seeds, all Q4** (failed or counted) |
Q1 (≤ n), Q2 (≤ 2 a tick), Q3 (≤ the journal's picks a tick), Q5 (completed iff every leg at n): 0 on both trees.

**Report only, the pace of the other two legs** in the ticks where exactly one leg was short throughout (988 ticks, 1 976
other-leg ticks), against the same basket with no shortfall: same 1 851, more 122, fewer 3 (main: 1 852 / 69 / 55). Counted
per tick only; why a given tick differs (a leg's own earlier shortfall, a restart) was not traced.

### §5.5 The differential for ordinary orders with errors at the send (`leg-send-ordinary-differential.test.mjs`, 2nd describe)
| tables | orders | sends that met an error | orders failed | misses counted on the ladder | head vs main |
|---|---|---|---|---|---|
| absent | 480 (12 seeds × 40) | 435 | 145 | 165 | identical: status writes, every request, RPC, rows, alerts, log lines |
| present | 480 | 427 | 149 | 161 | identical (scan line: new fields at 0 taken off) |
Errors drawn per order and cycle (half the sends): the two executor errors (viem's own), the two shortfall texts, a nonce
text, a router revert, the keeper's own gas, a provider's 502 page.

### §5.6 Mutants (`adr028-mutants.mjs`), all of goal 167, rerun on 7bc1241c (Node v22.23.5)
| id | fault planted | killed by (first failing tests) |
|---|---|---|
| G1 | the rule applied to an ordinary order | T5 text-balance, T5 text-allowance, T5 balance (6 failing) |
| G1b | G1, seen by the differential alone | both "12 seeds × 40 orders" differentials with errors |
| G2 | the miss counted on the 8-miss ladder | T1, T2, T6 |
| G3 | the leg marked failed after 3 misses in a row | T1, T2, T3 (5 failing) |
| G4 | the rule widened to every other permanent cause | the selectors test, a leg's other causes |
| G5 | the alert once per basket and CYCLE | T4 |
| G6 | the stored reason never cleared | the stored-reason test, T7 |
| G7 | a sent transaction read as unfunded | the selectors test |
| G8 | an expired leg read as unfunded | the selectors test |
| G9 | the two selectors swapped | the selectors test, T1 (3 failing) |
| E1-E10, F1-F5 | §2.4 and §4.3 (E1, E8, E10 retargeted, see the correction) | all killed, each by the tests its row names |
**25 of 25 killed** (control: 5 test files, 37 pass). B19 (goal 158; its text named the never-suppressed list's old end) was
retargeted too and is killed. All 132 mutant texts are in their files exactly once (the harness's pre-check, run alone).

### §5.7 What shares the ADR-026 infra-miss path with an unfunded leg miss
| shared | effect for `unfunded:*` |
|---|---|
| `buildInfraMissPatch` (`retry-policy.js:83`): `status active`, `last_attempt_at`, `last_infra_miss_at`, `last_infra_miss_reason` | the same patch; the reason is a new label |
| `recordInfraMiss` streak and back-off (`retry-policy.js:249`), read by `inRetryBackoff` (`executor.js`) | the same spacing as receipt-unavailable, rpc-auth, keeper-gas, rpc-transport, swap-api; `unfunded:*` is not in `UNRECOGNISED_INFRA_REASONS`, so no infra-miss-streak alert |
| `catchUpLegFills` reads `receipt-unavailable` | an unfunded miss can only follow a send whose count read said "equal" (A), so a lost receipt before it is already recorded: overwriting that label loses nothing, by A's rule. NOT tested together: no property run draws lost receipts AND shortfalls |
| the daily keeper report's 24 h head count (`src/lib/keeper-health-monitor.ts:249`, live orders with `last_infra_miss_at` in 24 h) | **counts an unfunded leg as an order held up by our infrastructure** (report only: `src/` is Do NOT) |
| the column's own comment and the migration header list the labels (`20261104120000_orders_infra_miss.sql:17-20`, `:58-59`) | `unfunded:*` is not listed there (a migration, Do NOT) |
| the API (`order-read-columns.ts:12`) withholds the trail | the reason is stored, not yet readable through the API (owner decision 2 says so) |
