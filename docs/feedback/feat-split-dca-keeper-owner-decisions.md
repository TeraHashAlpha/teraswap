# Feedback: feat/split-dca-keeper-owner-decisions (goal 162: three owner decisions and one audit low)

Branch cut from origin/main `79ed6657` in its own worktree. Specification: the goal text and `goals/162-details.md`
(BINDING, A to D) of the architect pack; R3-1 of `audits/A118c-pr766-round3-summary.md`; SPEC-BASKET-DCA. Tables are in
`feat-split-dca-keeper-owner-decisions.evidence.md` beside this file. **Auditor required** (the keeper decides which order
fills and when): open the PR as Draft.

## Checklist
- [x] 1. A: pegged tokens (USDS `deviationBps`; EURC with its EUR / USD peg feed; the band test against the peg).
- [x] 2. B: a basket decision accepts a source quote up to 3 600 s old (`BASKET_DECISION_MAX_AGE_SEC`).
- [x] 3. C: a leg whose order is cancelled, expired or failed is STOPPED; it no longer refuses the basket.
- [x] 4. D: R3-1, 5 minutes of deadline hits with no due basket decided: one alert, no capability refresh.
- [x] 5. Docs: the spec, ADR-027 note, runbook.
- [x] Measured: C.1 (can an order leave 'failed'), C.8 (the pace with a reverting leg), A.7 (the weekend report).
- [x] Properties P1 to P5, at least 300 seeds; the seven mutants, each killed by a named test.
- [x] Keeper suite by hand; ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit; result here; push.

## 1. Per commit (failing-first counts: evidence §1; changed expectations with their decision: evidence §8)
| Commit | Where | Tests |
|---|---|---|
| 66a0fc9f A | `price-sources.js:97,109`, `basket-prices.js:93`, `basket-scheduler.js:346` | `basket-peg`, `basket-prices`, `basket-scheduler` |
| a55ef032 B | `basket-prices.js:36,117`, `price-sources.js:490` | `basket-decision-age` (unit and shipped cycle) |
| a0d40633 C | `basket-coordinator.js:178,409,619,672`, `basket-scheduler.js:348,358`, `basket-wiring.js:719`, `executor.js:1897`, `alert.js:391` | `basket-stopped-leg` (shipped cycle), `basket-coordinator*`, `basket-scheduler` |
| 0f61d60d D | `basket-wiring.js:174,321,340`, `basket-capability.js:127`, `executor.js:1893` | `basket-step-slow` (unit and shipped cycle) |
| f26e7c8b docs | SPEC §1, §2, §4, §4a, §8; ADR-027 §8; runbook § 11 (with C and D: a test pins its rows) | `basket-spec-numbers` |

## 2. Feeds (evidence §2, §3)
Every threshold, heartbeat and address is the plain entry of Chainlink's directory for Base and was read back on two RPCs, with
broken copies caught as the control: USDS 0.5 %, EURC 0.3 %, EUR / USD 0.1 % and 3 600 s. Weekends of 27 Nov and 4 Dec: the
EUR / USD feed kept its hourly heartbeat (largest gap 3 631 s, limit 7 200 s), so a daily EURC leg would have skipped 0 of 14 ticks.

## 3. Measured
- **C.1.** Nothing takes an order out of `failed` on purpose; only a race, a late reconcile or a manual edit does (evidence §4).
- **C.8.** A leg that stays `active` and reverts at every tick pulls the other two forward: both complete at a median of 78 % of
  the order (healthy: 100 %), 23 % of their chunks ahead of their own calendar (worst 50 %). Nothing is bought beyond its count
  (evidence §5). In the shipped keeper 8 such misses in a row mark the order `failed`, and the leg is then stopped.

## 4. Properties and mutants
P1 to P5 hold over 3 families of 300 seeds (evidence §6). The seven mutants and two more are killed, each by a named test
(evidence §7); the 36 older basket mutants too. `B18` was stale since PR #766 and stopped the whole tool: retargeted.

## Findings for the owner and the Auditor
- **A short balance or allowance stops a leg for good.** That miss marks the order `failed` at once (`retry-policy.js:584`). Before,
  the whole basket waited; now it goes on without the leg, and nothing brings it back. The decision asks for this; the user
  should be told why.
- **Not covered by D (not changed).** Fast reads with journal inserts that time out at 10 s end the step before its 15 s deadline:
  nothing is decided, and neither `basket-step-slow` nor the refresh rule sees it (measured: 25 cycles in 12 minutes, 0 decided,
  0 deadline hits, every read good). Only `basket-blocked` does, after 3 ticks.
- `basket-leg-stopped` skips the ops cooldown (`alert.js:391`): it is sent once per basket and process, so one held back would be
  lost. After a restart, each basket with a stopped leg alerts once more. Besides the basket, the leg and the status, the text
  has only the chain id and the runbook's name.
- D: a basket refused for its own rows does not count as due. Otherwise one broken basket would keep `basket_capable` off for up
  to half a tick after the database recovers.
- P5 is asked only of a leg that returns with a tick still to decide: after the last grace tick's decision there is none left.
- For the interface goal: the card's per-leg states (SPEC §9) have no "stopped" yet.

## 5. Verification
Node `v22.23.5` first on PATH. Load gate (`$2+0 < 10` on the field it reads): 15.66 waits, 9.5 runs, 1.40 at the start. One run
of `scripts/agent-verify.sh --codeql --keeper`, on the last code commit `f26e7c8b` (base `79ed6657`): **RESULT: PASS**, every check
(suite 12 836 passed, 0 failed; CodeQL 0 new; keeper 3 239 passed, 0 failed on Node 20 and on 22; evidence §9). After it only
this file and the evidence file changed. Compare:
https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-keeper-owner-decisions

**NOT verified:** a real PostgreSQL (none installed: the idle row with no prices was checked against the migration's constraints
by reading); the fork test (no `BASE_FORK_RPC_URL`); a weekend on which EUR / USD really stops; production (never called); CI.
