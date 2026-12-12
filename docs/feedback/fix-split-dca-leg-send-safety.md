# Feedback: fix/split-dca-leg-send-safety (goal 167: a Split DCA leg's send path)

Branch cut from origin/main `8ebeac6e` (PR #771, `basket-scheduler.js` accepts a per-leg `stopped`: precondition held) in its own
worktree. Specification: the goal text, `goals/167-details.md` and `goals/164-details.md` (BINDING) of the architect pack, and
`audits/A121-pr771-round1-findings.md`. Tables are in `fix-split-dca-leg-send-safety.evidence.md` beside this file.
**Auditor required** (the keeper decides whether a transaction is sent and how a fill moves a row): open the PR as Draft.

## Owner decision (2026-12-12, asked once after commit 1's measurements; it supersedes the goal text where they differ)
Commit 1 found two premises false (evidence §1): (1) a shortfall CAN reach an on-chain revert, but only through the race
between the send's own gas estimate and the block; (2) on main a V3 leg's shortfall at the gas estimate is NOT "failed at
once". It is counted 1 of 8 on the ladder, because the executor's error carries only its selector and the permanent rule
reads text. Answer: **"A, C, B by selector"**. Build A and C as written. B applies to a leg's pre-send miss recognised by the
executor's two error selectors (`InsufficientBalance()` 0xf4d678b8, `InsufficientAllowance()` 0x13be252b) or by the text
rules. A mined revert stays on the 8-miss ladder as today (that is its bound). Ordinary orders are unchanged.

## Checklist
- [x] 1. Measure, change nothing: the double send as a failing test; the balance and allowance checks before a send and the
      race after them; every writer of `orders.status`.
- [x] 2. A: the contract's count is read before a leg's send (equal: send; higher: no send, missing fill recorded once through
      the reconcile path; lower or failed read: no send this cycle, nothing on the ladder).
- [ ] 3. B: 164's rule for the race (by selector, owner decision above): order stays active, not counted, chunk stays due,
      reason stored, one alert per basket.
- [ ] 4. C: recording a fill never moves a row out of cancelled, expired or failed; the fill is still recorded.
- [ ] 5. Docs: SPEC §4 and §6, the runbook's basket section, an ADR-028 note if its request numbers change.
- [ ] Tests: A1-A5, the property run, B T1-T7, C1-C3, the differential for ordinary orders, the RPC budget, every mutant of the
      two details files, through the shipped keeper with timers faked.
- [ ] Keeper suite by hand; ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit; result here; push.

## Further reads (beyond the goal's list)
`reconcile.js` (the reconcile list's own patch), `revert-decode.js` (which errors it decodes), `scan-housekeeping.js` (the scan
line), `basket-coordinator.js:655` (`executablePicks`), `basket-wiring.js:609` (a pick's `done`), `TeraSwapOrderExecutorV3.sol`
(:289-290, :387, :400-409, :482-515), `src/app/api/orders/[id]/route.ts:169-175` (the cancel), `backfill-execution.mjs:88`,
`src/app/api/orders/order-read-columns.ts` (what the API returns), viem's `writeContract` with a local account.

## Feedback — commit 1 (measure, change nothing)

### Edge case
- **The double send reproduces on main through the shipped keeper** (`basket-leg-chain-count.test.mjs` A1, committed as a
  `todo`: it fails on main with `2 !== 1`). The pick is sent at +100 s, the receipt read fails, the row is left `active`
  (ADR-026 infra miss), the process restarts. The hold for reconcile lived in memory, the boot reconcile reads only `executing`
  rows, and `legRefusal` (`basket-legs.js:145`) compares the pick with the DATABASE's count. Half a tick later the contract's
  interval has passed and the same pick is sent again: chain 2, database 1.
- **The same trigger on an ORDINARY DCA order (A.7, report only):** main sends the next chunk at the order's next interval, as
  the contract allows. Nothing is sent twice in one interval, but the database stays one fill behind the chain for the rest of
  the order (4 of 4 on the chain, `dca_executed` 3, status `expired` after expiry, never `executed`). The missing fill is never
  recorded (evidence §1.3).

### Concern
- **A shortfall can reach an on-chain revert, only through a race.** Before a send, balance and allowance are checked three
  times: the scan's `canExecute` multicall, the path's own `canExecute` (`executor.js:2818`), and the send's `eth_estimateGas`
  (viem's `writeContract` with a local account estimates before it signs; the contract reverts at `:511-515`). A wallet that
  stays short is never sent (measured: 0 transactions). A shortfall that appears between `:2818` and the estimate throws before
  any broadcast. Only one that appears between the estimate and the block (about one Base block, 2 s) is mined and reverts.
  Gas is spent once, the receipt carries no reason, and main counts it 1 of 8 on the ladder (bound: 8 per order). Evidence §1.1.
- **164's premise is false for a V3 leg.** The estimate's error carries only the executor's selector (viem: "reverted with the
  following signature: 0xf4d678b8"), no text. `classifyFailure` reads text (`retry-policy.js:584`), so main counts it
  `order:revert`, 1 of 8, and leaves the row active. Only a text naming the shortfall ("exceeds balance") marks the order
  failed at once, and the V3 executor never produces one. Evidence §1.1.
- `canExecute` checks `amountIn / dcaTotal` (`:400-409`); `executeOrder` checks the cumulative `executeAmount` (`:486-495`). The
  last chunk can be up to `dcaTotal - 1` wei larger than the check. Report only (the contract is out of scope).
- **Writers of `orders.status`** (evidence §1.4): six write by id alone, with no status condition. Of those, C changes the three
  that record a fill; the unlock and failure writes take a row the keeper itself locked (`executing`), and are reported only.

## Feedback — commit 2 (A: the executor's count before a leg's send)

### Edge case
- **The rule as written leaves a leg's LAST chunk unrecorded.** A pick sent, its receipt lost, a restart: rule A's read happens
  only before a send, and the contract refuses the last chunk's next send (`canExecute` false: the order is complete), so the
  gate never runs for it. The property run found it (P3). Added `catchUpLegFills` (`executor.js:1360`, called at `:2858`): a leg
  picked this cycle, not ready, `active`, whose `last_infra_miss_reason` is `receipt-unavailable` and later than its last fill,
  has its count read ONCE per miss and process; ahead, the missing fills are recorded as at the gate. The scan's lean records
  lack those columns, so it reads the basket step's own whole-row leg read (`legRowsNow`, `:466`). Test A6.
- **A leg's execution row that fails to write, then a restart, lost the row for good.** The order patch (count +1, `active`)
  came before the row; a restart then had nothing `executing` to reconcile. For a LEG only, the row is now written first and the
  patch only once it landed (`legRowFirst`, `:1421`, called at `:3510`; `:3539` takes its result): a failed write leaves the row
  `executing`, which the boot reconcile reads. Test A7. Ordinary orders write as before (differential).
- **`reconcile.js` numbered every fill with the chain's CURRENT count** (`:119-122`): two missing fills would both be numbered 2.
  A fill found by the log search carries its own number (`executionNumber`); a number above the chain's count waits. Mutant E6.
- The gate is two lines in the order loop (`execution-path-unchanged.test.mjs` lists them, CHANGED EXPECTATION).

### Concern
- **Log-search depth (A.3):** from the order's last recorded fill (`dca_last_exec`, else `created_at`) less 600 s, to the latest
  block; blocks estimated with `MIN_BLOCK_TIME_S` (Base 2 s), 10 000 blocks a call, at most 20 calls a cycle, continued next
  cycle (`leg-chain-count.js:73`). Bounded by the order's life (a leg lives at most (N+3)T + 1 h). A fill older than the last
  recorded one is not looked for (it is recorded). If the logs hold a different number than missing: nothing recorded, the leg
  not sent, alert `basket-leg-fill-unrecorded` once per order and process (operator: `list-missing-fills.mjs`).
- **A.7 on an ordinary order: unchanged** (Do NOT). Main records the last fills of an ordinary DCA order the same way it loses
  them (evidence §1.3); the catch-up and the write order apply to legs only.
- **Requests per send:** a leg's send cycle 20 calls on main, 21 here (one `dcaExecutions`, just before `writeContract`); idle 3,
  unchanged; after a lost receipt, one more read in one cycle (and the reconcile's own). Ordinary orders: identical calls
  (differential, 320 orders).
- A read error at the gate counts in the scan's `read_errors` (as the scan's own failed reads do), not in `basket_read_errors`.
