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
- [ ] 1. Measure, change nothing: the double send as a failing test; the balance and allowance checks before a send and the
      race after them; every writer of `orders.status`.
- [ ] 2. A: the contract's count is read before a leg's send (equal: send; higher: no send, missing fill recorded once through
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
