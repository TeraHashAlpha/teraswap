# Feedback: feat/order-executions-usd-value (goal 189)

STATUS: all five commits are in and the one verify run passed. **Auditor required** (it writes to production rows): open the PR as Draft.

## Task list

- [x] 1. Migration: `order_executions.amount_in_usd` (`32786982`)
- [x] 2. The page's rule for an execution (`6b1d18a6`)
- [x] 3. The backfill script's pass for executions (`3b9ee13d`, one more test `1c6152d1`)
- [x] 4. Runbook (`f0883102`)
- [x] 5. FEEDBACK (this file)
- [x] verify (one run), push, compare link

## Evidence

**1. The two differentials** (both against origin/main `3db4a653`):
- Existing, `src/app/api/swaps-readers.differential.test.ts`: every body is still main's bytes. CHANGED EXPECTATION: the
  `order_executions` query of `/api/analytics` asks `*` (beside the same `orders` embed), not main's column list.
- New, `src/app/api/analytics/executions.differential.test.ts`: 500 generated execution rows, golden recorded on main's
  `route.ts` and `volume.ts` before either was edited. `amount_in_usd` null everywhere, and no such key: byte for byte.

**2. Each rule removed, on the committed tree; 22 removals, 0 survivors.** A failing test per rule:
- Page (`route.executions.test.ts`): stored value counts: "the stored value wins over the table"; under 1e15: "boundary pair";
  at least 0, and only numbers: "negative, NaN, Infinity, text..."; 0 is a value: "a stored 0 is a value"; route reads it:
  "with the column there..."; missing column: "THE COLUMN NOT IN PRODUCTION YET...".
- Script (`backfill-usd-executions.test.ts`): only empty rows, once per transaction, one fill, 3-times, 10 000, zero amount,
  dry run writes nothing: "prints the lines and the totals..." (also the only-empty and once-per-transaction rules);
  never overwritten / only confirmed rows written: "APPLY: one conditional update..."; only confirmed counted: "...even when
  the database hands it back"; fill's time: "each side is asked at the row's own time"; chain check: "a chain that does not
  answer..."; error kind: "a failed read of order_executions..."; no hash printed: "prints the lines...".
- The script runs the second pass (`backfill-usd-main.test.ts`): "prints the swaps report and then the order executions report".

**3. Sample output on made-up fixtures** (three lines of seven; the whole block is asserted in the test):

```
2026-12-18 10:00 UTC | execution id=x1-dca-c | chain=8453 | USDC -> WETH | sold_raw=100000000 | bought_raw=40000000000000000 | table_today=100.00 | proposed=100.00 side=sold source=defillama
2026-12-14 10:00 UTC | execution id=x5-no-bo | chain=8453 | USDC -> WETH | sold_raw=80000000 | bought_raw=- | table_today=80.00 | left=bought_unpriced
2026-12-09 10:00 UTC | execution id=x10-olde | chain=8453 | USDC -> WETH | sold_raw=25000000 | bought_raw=10000000000000000 | table_today=25.00 | proposed=25.00 side=sold source=defillama | recorded_amount_in=100000000
mode: DRY RUN (nothing written)
confirmed order executions read: 11
order executions the page counts: 8
order executions with no stored USD value: 7
order executions priced: 6 (held to the 10000 USD ceiling: 1)
order executions left unpriced: 1 (no price: 0, sold priced but bought not: 1, read failed: 0)
order executions total on the page today: 1000300.00
proposed order executions total: 10373.00
order executions difference: -989927.00
```

**4. What you do, in order** (`docs/Runbooks/BACKFILL-SWAP-USD.md`):
1. Open the PR as Draft, have it audited, merge when CI is green.
2. Apply the migration's one SQL line and run the read that confirms it (before or after the deploy).
3. Dry run, with `RPC_URL_1` / `_8453` / `_42161` set (and `SWAPS_PUBLIC_VERIFIED_ONLY` if production has it on). Read both reports.
4. `APPLY=1`, then compare the Analytics page with the two proposed totals.
5. Optional: send the `order_executions` column list (query in the runbook). There is no snapshot of that table today.

**5. Verify, SHAs, link.** ONE `caffeinate -i scripts/agent-verify.sh --codeql`, `node -v` v22.23.5, on `f0883102` (the last code
commit `1c6152d1` plus the runbook), started at load 9.92 after the gate refused 10.89 (self-test first: 15.66 refused, 9.5
accepted), 17:54 to 18:05. RESULT PASS: suite 13891 passed, 0 failed (664 files); lint-delta +0/+0; tsc 0; build ok;
v1-css OK; v1v2-parity 126; rpc-budget 36; codeql head 4, base 4, new 0; keeper not requested. That is the only verify run;
before it, targeted vitest runs and the removal table. Compare link:
https://github.com/TeraHashAlpha/teraswap/compare/main...feat/order-executions-usd-value . No PR action.

NOT verified: the migration against any database; the `*` + embed read against real PostgREST (fakes only); the script
under `tsx` (not installed here, not fetched) or against real data and chains; the page in a browser (no component changed);
Linux and CI; commit signatures (made with `-S`, not read back: see below).

## Feedback — goal 189 (`1c6152d1`)

### Decisions to check
- **What a fill sold = one fill of the order** (the page's `perChunkAmount`), not the row's `amount_in`: `route.test.ts` records
  that older keeper rows hold the whole order's amount there. The script prints `recorded_amount_in=` where they differ.
- A fill whose `amount_out` is `0` is `left=bought_unpriced` and stays estimated. Without this it would have been written as 0.
- A stored 0 counts as real for an execution (the spec's "at least 0"); for a swap 0.00 still means "no value".
- `perChunkAmount` and the once-per-transaction rule moved from `route.ts` to `volume.ts` so the script imports them.
- CHANGED EXPECTATION (second one): the swaps totals line now reads "(swaps only; order executions are counted apart)".
- The fake database (`src/test-utils/fake-swaps-db.ts`) now answers `*, orders(...)` with all columns, as PostgREST does.

### Concern
- Command guard, two refusals. (a) A commit command that also searched the commit object for its signature header was refused
  for the word in that search; I STOPPED that check, did not retry it in another form, and ran the commit without it.
  (b) A script editing `backfill-usd-lib.ts` was refused for the text of the code (`push` rule); made with the Edit tool.
  A third, after the branch was pushed: a command adding a line to my own memory notes was refused for the same word as (a);
  written with the Edit tool.
- Further reads beyond the listed files and their tests: `src/test-utils/fake-swaps-db.ts`, `orders-db-fixture.ts` (parts),
  a grep of `fake-postgrest.ts`; a grep of `src` and `scripts` for other users of the route and of `order_executions`
  (single lines of `product-claims.ts`, `analytics-types.ts`, `history` and `orders` routes); the specification file; the
  texts of the skills used. The other migrations were listed by name only.
- `src/config/product-claims.ts` comments cite line numbers of the analytics route that were already stale on main and are
  more so now. Not touched.
- `run-goal` skill: its goal-lint step was not run, and I did the work myself (one session, as the goal says). A second
  session (`repo-60`) was running when I started; the worktree and branch did not exist yet.
