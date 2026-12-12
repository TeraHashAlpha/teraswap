# Feedback: fix/split-dca-leg-followups (goal 168: follow-ups of A122 and A122b on a Split DCA leg's send path)

Branch cut from origin/main `08c697db` (the merge of PR #773: `leg-chain-count.js` exists, precondition held) in its own
worktree `~/ts-worktrees/split-dca-leg-followups`. Specification: the goal text and `goals/168-details.md` (BINDING) of the
architect pack, with `audits/A122-leg-send-safety-round1-findings.md` and `audits/A122b-pr773-round2-summary.md`. Tables are
in `fix-split-dca-leg-followups.evidence.md` beside this file.
**Auditor required** (the keeper decides whether a leg is sent and how its fills are recorded): open the PR as Draft.

## Checklist
- [x] 1. Measure, change nothing: what public Base nodes print for a SwapFailed revert that wraps the router's text.
- [ ] 2. R2-1: the shortfall rule answers null whenever the revert data's selector is SwapFailed.
- [ ] 3. S-2: the search for a leg's missing fills ends with the database equal to the chain (window start; fills after a held one).
- [ ] 4. A leg whose remainder was filled elsewhere is reconciled: the count is read for a picked leg even when canExecute says no.
- [ ] 5. S-5: one alert per basket or order across a restart loop, only if a cooldown that survives a restart exists.
- [ ] 6. R2-2 and docs (runbook § 11, SPEC-BASKET-DCA §4).
- [ ] Tests failing on origin/main first, one mutant per change killed by a named test, the property (300+ seeds) and the
      differentials (300+ each, ordinary orders and baskets with no fault).
- [ ] ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit (Node 22 first on PATH, load gate); result here; push.

## Further reads (beyond the goal's list)
- `contracts/order-engine/TeraSwapOrderExecutorV3.sol:505-575`: re-checked that the owner's balance (:513) and allowance (:515)
  are checked with the executor's own errors BEFORE `safeTransferFrom` and the router call (:570), and that SwapFailed wraps only
  the router call's failure (:571). R2-1's premise holds.
- `contracts/order-engine/executor/boot-reconcile.js:29-35` (the search's constants), `executor-cycle.fixture.mjs` (the fake
  chain's getLogs, receipts and blocks), `basket.fixture.mjs` `makeBasket` (a leg's interval and created_at).

## Commit 1: measurement (evidence §1)
Four public Base endpoints, two runs. For SwapFailed around `Error("ERC20: transfer amount exceeds balance")` and around the raw
UTF-8 bytes of that text, every node answered code 3, message `"execution reverted"`, data equal to the planted payload (computed),
to eth_call and to eth_estimateGas. **No node printed the router's words in its message** (16 of 16 answers in run 2). The positive
control (`Error(string)` alone) printed the text on all four (8 of 8); the negative control (`InsufficientBalance()`) printed none.
viem's own error from each node through origin/main's `unfundedCauseOf`: SwapFailed shapes `null`, `Error(string)` `"balance"`,
`InsufficientBalance()` `"balance"`. So R2-1 is not triggered on these nodes; anvil 1.5.1 (A122b) remains the only client known
to print the text, for the raw-UTF-8 shape. Commit 2 closes it whatever the node prints.
