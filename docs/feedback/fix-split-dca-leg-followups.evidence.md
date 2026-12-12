# Evidence tables: fix/split-dca-leg-followups (goal 168)

The feedback file beside this one (`fix-split-dca-leg-followups.md`) is the summary; these are the tables behind it.

## §1 Commit 1: what public Base nodes print for a SwapFailed revert (measured 2026-12-12)

Script: `contracts/order-engine/executor/measure-swapfailed-node.mjs` (read-only JSON-RPC, stdout only). An `eth_call` and an
`eth_estimateGas` from a derived address to a derived fresh address whose code (a state override: a 14-byte prelude that
CODECOPYs the payload and REVERTs with it) reverts with:

| Payload | What it is | Bytes |
|---|---|---|
| A | `SwapFailed(bytes)` around `Error("ERC20: transfer amount exceeds balance")`: the router's require text | 228 |
| B | `SwapFailed(bytes)` around the raw UTF-8 bytes of the same text: a router reverting with raw text | 132 |
| P | `Error("ERC20: transfer amount exceeds balance")` alone: positive control (a node decodes Error(string)) | 132 |
| N | `InsufficientBalance()`: negative control (no text at all) | 4 |

The script's own header lines (run 2), verbatim (selectors computed from their signatures, never typed):

```
target 0x67e75d19eb3c76992fc8f2b724eb23dcdb58630a (20 bytes), from 0x24fa16e7778b89f329c3641074bc9a184deef186 (20 bytes)
payload A swapfailed(Error(string)): 228 bytes, selector 0xff9fa595, code = 14-byte prelude + payload
payload B swapfailed(raw utf-8): 132 bytes, selector 0xff9fa595, code = 14-byte prelude + payload
payload P error(string) alone: 132 bytes, selector 0x08c379a0, code = 14-byte prelude + payload
payload N InsufficientBalance(): 4 bytes, selector 0xf4d678b8, code = 14-byte prelude + payload
selectors: SwapFailed(bytes) 0xff9fa595, Error(string) 0x08c379a0, InsufficientBalance() 0xf4d678b8
```

### Run 2: every answer (eth_call and eth_estimateGas gave the same code, message and data on every node)

| Endpoint | `web3_clientVersion` | A: message | B: message | P: message | N: message | data = planted (computed), 8 answers |
|---|---|---|---|---|---|---|
| mainnet.base.org | reth/v2.5.2-9e380dd/…/base/v1.5.6 | `execution reverted` | `execution reverted` | `execution reverted: ERC20: transfer amount exceeds balance` | `execution reverted` | 8 of 8 |
| base-rpc.publicnode.com | reth/v2.8.1-2b20e42/…/base/v1.7.0 | `execution reverted` | `execution reverted` | `execution reverted: ERC20: transfer amount exceeds balance` | `execution reverted` | 8 of 8 |
| base.drpc.org | Geth/v10.0.0/drpc (the provider's own label) | `execution reverted` | `execution reverted` | `execution reverted: ERC20: transfer amount exceeds balance` | `execution reverted` | 8 of 8 |
| 1rpc.io/base | reth/v2.5.2-9e380dd/…/base/v1.5.6 | `execution reverted` | `execution reverted` | `execution reverted: ERC20: transfer amount exceeds balance` | `execution reverted` | 8 of 8 |

Every answer: JSON-RPC code 3. Data lengths printed against the planted length: A 228/228, B 132/132, P 132/132, N 4/4.

viem's own error (a `CallExecutionError` from `publicClient.call` with the same state override) through origin/main's
`unfundedCauseOf` (leg-unfunded.js at 08c697db), per node, identical on all four:

| Payload | viem `details` | `unfundedCauseOf` |
|---|---|---|
| A | `execution reverted` | `null` |
| B | `execution reverted` | `null` |
| P | `execution reverted: ERC20: transfer amount exceeds balance` | `"balance"` |
| N | `execution reverted` | `"balance"` |

### Run 1
Same table, with one exception: 1rpc.io/base answered eth_call for payload A with an error object that had neither `code` nor
`message` (the script did not print its raw text then; it was changed to print such an object, and run 2 had none). Its
eth_estimateGas for A answered as the table above.

### Answer
No node printed the router's words in its message, for either SwapFailed shape: 16 SwapFailed answers per run (4 nodes, A and
B, eth_call and eth_estimateGas), 31 of the 32 with message `execution reverted` and the planted data, the 32nd the malformed
answer above. The 8 answers per run that named the text were all the positive control P (counted per payload from the log). A122b's own runs: anvil 1.5.1 printed it for B only. R2-1 is not reachable through these four
production-like endpoints, and commit 2 makes the rule independent of what any node prints.

## §2 Per commit: failing first, mutants

Failing first: `failfirst.sh` (scratchpad) extracts `contracts/order-engine/executor` of origin/main `08c697db` with
`git archive`, links this worktree's `node_modules`, copies ONLY the named test and fixture files from the branch, prints that
`leg-unfunded.js`, `leg-chain-count.js`, `executor.js` and `reconcile.js` are byte-equal to 08c697db's, and runs the tests.
Mutants: `node contracts/order-engine/executor/adr028-mutants.mjs <ids>` (a scratch copy per mutant, a control run first).

### Commit 2 (R2-1)
| Test (basket-leg-unfunded.test.mjs, `[168 R2-1]`) | 08c697db | branch |
|---|---|---|
| the controls (viem's error, SwapFailed data, the text on the outer error) | pass | pass |
| SwapFailed selector computed, equal to the loop's | FAIL (no export) | pass |
| unfundedCauseOf null for 3 texts x 2 shapes, with and without swapReason; controls still a cause | FAIL `'balance' !== null` | pass |
| R2-1 x 6 kinds through the keeper: failed at once, `insufficient_*`, rows equal to 8ebeac6e | FAIL x 6 (`'active' !== 'failed'`) | pass |

| Mutant | Planted | Result |
|---|---|---|
| I1 | the SwapFailed check removed | KILLED, 7 failing (basket-leg-unfunded.test.mjs) |
| H1 (retargeted) | the check removed AND swapReason fed to the text rule | KILLED, 11 failing |
| G4, G9 (goal 167, re-run) | unchanged | KILLED, 2 and 7 failing |

### Commit 3 (S-2)
| Test (basket-leg-fill-search.test.mjs) | 08c697db | branch |
|---|---|---|
| W: the next record lost to a restart, the next search from the recorded fill's block | FAIL (the database never reaches the chain's count) | pass |
| R: the held fill's write fails once, the next cycle records it and the one after | FAIL (fill #3 missing) | pass |
| R2: the fill after the held one fails for two cycles | FAIL | pass |
| B: a leg left executing, three fills missing, the newest after the lock, a restart | FAIL (rows #1, #2, #4: #3 missing) | pass |
| bounds: 10 000 blocks a call, 20 calls a cycle, the row's receipt read once | FAIL (range starts 300 blocks before the fill's block) | pass |
| no receipt for the row's transaction: range from before the row's creation | FAIL (never reaches the count) | pass |
| property (basket-leg-fill-search.property.test.mjs, 300 seeds) | FAIL, 181 violations, lag up to 49+ | pass, 0 |

| Mutant | Planted | Result |
|---|---|---|
| I2 | the range from dca_last_exec again | KILLED, 3 failing (W, bounds, no receipt) |
| I3 | a held fill drops the fills after it | KILLED, 2 failing (R, R2) |
| I4 | the reconcile records the held fill, not the ones after it | KILLED, 2 failing (R, R2) |
| I5 | no receipt: the range from dca_last_exec | KILLED, 1 failing (no receipt) |
| I6 | a leg left executing more than one fill behind: plain boot reconcile | KILLED, 1 failing (B) |

### Commit 4 (the remainder filled elsewhere)
| Test (basket-leg-pick-count.test.mjs) | 08c697db | branch |
|---|---|---|
| the whole remainder filled elsewhere: recorded at the next pick, leg executed | FAIL (fills #2, #3 missing) | pass |
| an unfunded picked leg: one read per pick and process | FAIL (`[0,…]`, no read) | pass |
| the read fails: retried, never on the ladder | FAIL (no read) | pass |
| the send and idle cycles of a funded leg unchanged | pass (control) | pass |
| property widened to the whole remainder (300 seeds) | FAIL, 442 violations (commit 3's tree: 330) | pass, 0 |

| Mutant | Planted | Result |
|---|---|---|
| I7 | the picked leg's count never read | KILLED, 3 failing |
| I8 | read every cycle | KILLED, 2 failing |
| I9 | read, the chain ahead not recorded | KILLED, 1 failing |

### Commit 5 (S-5)
| Test | 08c697db | branch |
|---|---|---|
| restart loop of 20, `basket-leg-unfunded`, 2 baskets | FAIL, 42 alerts | pass, 2 |
| restart loop of 20, `basket-leg-stopped` | FAIL, 21 | pass, 1 |
| restart loop of 20, `basket-leg-chain-behind` (loop > 1 h) | FAIL, 21 | pass, 1 |
| restart loop of 20, `basket-leg-fill-unrecorded` | FAIL, 21 | pass, 1 |
| a mark that cannot be read: said again | FAIL (no mark exists) | pass |
| basket-stopped-leg.test.mjs, CHANGED EXPECTATION | FAIL, 2 after the restart | pass, 1; mark removed: 2 |

| Mutant | Planted | Result |
|---|---|---|
| I10 | the mark of an earlier process never consulted | KILLED, 6 failing |
| I11 | the mark expires after an hour (the boot alert's cooldown) | KILLED, 2 failing |
| I12 | one mark per kind, not per basket or order | KILLED, 1 failing |
| I13 | `basket-leg-stopped` left out | KILLED, 3 failing |

## §3 Property and differentials

### S-2 property at commit 3 (300 seeds, each fill elsewhere leaves the keeper a chunk)
`{"seeds":300,"made":656,"restarts":1334,"failedCycles":721,"keeperSends":2944,"byLeg":[107,104,89],"byWrite":{"row":121,"patch":143},"kMax":4,"lagMax":19}`
Lag (cycles the database stayed unequal to the chain after the last fault; 4 cycles a tick), seeds per value:
`0:4 1:20 2:44 3:57 4:44 5:28 6:31 7:30 8:13 9:3 10:7 11:5 12:2 13:5 14:3 15:2 18:1 19:1`. Bound asserted: 20.
On 08c697db: 181 violations (database != chain), lag up to 49 and more.

### The same property at commit 4: 1 to n fills made elsewhere (the whole remainder included)
`{"seeds":300,"made":766,"restarts":1316,"failedCycles":810,"keeperSends":2834,"byLeg":[107,104,89],"byWrite":{"row":139,"patch":156},"kMax":5,"lagMax":20,"wholeRemainder":110}`
Lag: `0:15 1:8 2:31 3:49 4:45 5:32 6:22 7:24 8:20 9:8 10:11 11:8 12:8 13:2 14:4 15:3 16:3 17:3 18:1 19:1 20:2`. Bound 20.
Commit 3's tree (94fa48d0): 330 violations, lag up to 53. 08c697db: 442 violations, lag up to 53.

### Differentials against 08c697db, no fault (leg-followups-differential.test.mjs)
| Run | Size | RPC calls main / branch | dcaExecutions main / branch | DB requests main / branch | Result |
|---|---|---|---|---|---|
| ordinary, basket tables absent | 8 seeds x 40 = 320 orders, 466 transactions | 3 212 / 3 212 | 0 / 0 | 2 249 / 2 249 | identical |
| ordinary, basket tables present | 320 orders, 466 transactions | 3 208 / 3 208 | 0 / 0 | 2 248 / 2 248 | identical |
| baskets | 100 seeds x 3 = 300 baskets, 1 325 fills, 300 completed | 27 440 / 27 440 | 1 325 / 1 325 | 33 814 / 33 814 | identical |
Identical = every database request (method, table, query, body), every RPC call in order, every transaction, every row, the
journal without `created_at`, every alert without its wall-clock `Time:`, every log line. Commit 4's read is asked by neither
side with no fault: a pick is sent the first time it is examined, and a sent pick is no longer a pick.

### Requests before and after (commit 4)
| Case | 08c697db | branch |
|---|---|---|
| send cycle of a funded leg | the PR #773 list (1 dcaExecutions, before the send) | same |
| idle cycle | `getBalance, latestRoundData, getBalance` | same |
| unfunded leg picked, 8 cycles of its tick | 0 dcaExecutions | 1 (first cycle), then 0; 1 more after a restart |
| the cycle that records a remainder filled elsewhere | nothing recorded, ever | 21 calls: 1 count read; search: getBlockNumber, 1 receipt, 1 range; per fill (2): receipt, one-block range, count read |
