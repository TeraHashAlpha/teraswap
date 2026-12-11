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

## Round 2 (audit A121: S-1 and S-5; tests only)
A121 blocked round 1 at 0C/1H on S-1, a missing test; the code is correct. This round changes the test file and the mutation
tool's list only. Read beyond the goal's list: `basket-coordinator.js` (`basketTimeline` :258, `coordinateBasket` :748,
`readTickRow` :440, `readJournal` :485, `writeTick` :568, the call limits :156), `basket-db.js` (`withTimeLimit` :65,
`readJournals` :240, `insertTick` :330, `setBasketStatus` :365), `basket-capability.js` :91-210, `scan-housekeeping.js:101`,
`executor.js:455-465`, the `basket_ticks` constraints (migration `20261116120000`), the fixtures, `adr028-mutants.mjs`.

**Tests** (`basket-step-slow.test.mjs`, new describe at :325, the shipped cycle with its timers faked; T1 to T4 and the :181
test hold the limits of the existing `now` test at :267: the alert at 5:00, the last refresh then, the stamp past 5 minutes one
cycle after 10:00, `true` with the first decision)
- T1 :463 (30 s and 75 s): 20 baskets in the default mode first seen 100 s after t0, reads of 8 s.
- T2 :470 (30 s, 75 s): the same at tick 0, with the reference rows the keeper stored.
- T3 :476 (30 s, 75 s): reads of 8 s and refused journal inserts (503), mixed.
- T4 :488: `journal_unreadable` in that mix. Through the wiring it comes only from a stored row the coordinator refuses
  (readTicks answers from the cycle's own journal read): tick 0 rows in another version's shape (a rollback), which the
  table's constraints admit.
- T5 not added: removing `price_error` is killed by the existing test at :158 (the run below).

**Mutants.** Before: the whole keeper suite at fd2e4e9c (3 239 tests). After: D10 to D16 in `adr028-mutants.mjs`, 7 of 7 killed.

| Mutant | Before | Killed by |
|---|---|---|
| D10 :330 the reference branch read as `false` | survived | T1 (both cadences), the :181 test |
| D11 :180 without `basket_step_deadline` | killed (15) | 23 tests, among them :79, :267, T1 to T4 |
| D12 :181 without `db_trouble_this_cycle` | survived | the :181 test (:514) |
| D13 :182 without `price_error` | killed (1) | :158, existing |
| D14 :183 without `journal_unreadable` | survived | T4 |
| D15 :184 without `journal_write_failed` | survived | T3 (both cadences) |
| D16 :493 `seen.journals = journals` removed | survived | the :493 test (:528) |

**S-5.** :181: a test must show a cycle inside the deadline, nothing decided, every due basket waiting on `db_trouble`, and the
run standing. Only a timed-out status write can come first (its own reason, `status_write_failed`, is not in STILL_DUE). That is
realistic: the oldest basket comes first in the read (created_at ascending) and finishes first, and writes timing out while
reads answer is A121's own S-3 shape. Added (:514). :493: a test must show a step at its deadline after the journal answered,
every tick already decided: nothing due, no alert, the refresh going on. Realistic: reads of 6 s while the tick is decided.
Added (:528). S-2, S-3 and S-4 are untouched.

**Verification.** New tests 9 of 9, keeper suite 3 248 passed, 0 failed, 2 skipped (env-gated) on Node `v22.23.5` and on
`v20.20.2`. Load gate (`$2+0 < 10`): `{ 15.66 3 3 }` printed WAIT field2=15.66, `{ 9.5 3 3 }` GO field2=9.5; at the start GO
field2=2.50, then 2.17 after 30 s. ONE run of `scripts/agent-verify.sh --keeper` on eee54424, `node -v` `v22.23.5` first on
PATH, 21:18 to 21:26 UTC: **RESULT: PASS** (suite 12 836 passed, 0 failed; lint-delta +0; tsc, build, v1-css, v1v2-parity,
rpc-budget PASS; keeper 3 248 passed, 0 failed on Node 20 and 22; CodeQL not asked). No red, no other run. Its base was
origin/main 1f340574, not merged (the goal says so). SHAs: tests eee54424, this docs commit after it. `git diff --stat f26e7c8b HEAD`:
```
 contracts/order-engine/executor/adr028-mutants.mjs |  24 +++
 .../executor/basket-step-slow.test.mjs             | 240 +++++++++++++++++++++
 ...at-split-dca-keeper-owner-decisions.evidence.md | 227 +++++++++++++++++++  (round 1's docs commit fd2e4e9c)
 .../feat-split-dca-keeper-owner-decisions.md       | 109 +++++++++-
 4 files changed, 596 insertions(+), 4 deletions(-)
```
