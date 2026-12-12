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
