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
