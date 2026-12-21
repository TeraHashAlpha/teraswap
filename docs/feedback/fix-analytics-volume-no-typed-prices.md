# Feedback: fix/analytics-volume-no-typed-prices (goal 191)

Spec: `~/Desktop/teraswap-architect-pack/goals/191-details.md` (binding). Audit behind it: A130.

## Task checklist

- [x] Commit 1: `APPROX_PRICES` leaves the volume path; no trade is valued by symbol; no stored value adds 0 and is unpriced.
- [x] Commit 2: a stored EXECUTION value counts only as a JSON number from 0 to 10 000 (A130 S-1); above it counts 10 000 and one warn line.
- [x] Commit 3: MEASURE ONLY, every other place under src/ that trusts an order's symbol from the request.
- [x] Commit 4: runbook and product-claims words.
- [x] Evidence 1 to 5 below.
- [x] ONE `caffeinate -i scripts/agent-verify.sh --codeql` (every run listed in Evidence 5; RESULT FAIL, for two reasons, both explained there).
- [x] Branch pushed, compare link reported, stop (no PR action).

## Commit 3: where else an order's symbol is read as if it were trusted (measured from the code only, nothing changed)

Source of the lie: `POST /api/orders` stores `token_in_symbol`, `token_out_symbol` (and the decimals) from the request body
(`src/app/api/orders/route.ts:962-964`; no catalog check seen there). A swap row is different: `confirm.ts:153,155` rewrites its
symbols from the catalog at confirmation. So the places below matter for ORDER rows (orders and their executions).

| Where (file:line) | What it does with the symbol | What a wrong symbol changes |
|---|---|---|
| `src/lib/order-engine/usd.ts:35,55` `APPROX_PRICES`, `fillUsd` (a second typed table, untouched, still states "shared with the analytics route", now stale) | price by symbol, decimals passed in | the per-fill "~$x" label |
| `src/components/dca/DCAFillsTimeline.tsx:28` (v1), `src/ui/v2/dca/positions-model.ts:145` -> `FillsTimeline.tsx:57` (v2): the only two callers of `fillUsd` | show "~$x" per fill, symbol and decimals from the order | a USDC fill labelled WBTC shows "~$950 000"; display only, no total |
| `src/app/api/analytics/route.ts:304-311,319-326` (this goal left it) | `recentTrades.tokenIn/tokenOut` = order symbols, `amountIn` = `rawToHuman(chunk, symbol)` (decimals by symbol, default 18), `topPairs` keyed by symbol pair | the PUBLIC feed (finished orders only) and Popular Pairs show the typed label and a wrong human amount; USD is no longer touched |
| `src/app/api/history/route.ts:193-194` -> `src/ui/v2/history/HistoryTab.tsx:28,30`, `history-model.ts:55-75` `historyDecimals`; `src/components/WalletHistory.tsx:57-68,235-239` | fill rows carry the order's symbols; the page scales the raw amount by decimals looked up from the symbol | the amount shown (a 6-decimal token labelled "ETH" is shown 10^12 times too small); the wallet's own view |
| `src/app/api/analytics/export/route.ts:26-38,121-132` `humanAmount(..., symbol)`, pair text | CSV of the wallet's `swaps` rows only | swaps carry catalog symbols after confirmation; an unconfirmed row keeps the caller's text |
| `src/lib/personal-analytics.ts:126-127` | pair label `token_in/token_out` over `swaps` rows | label only; `amount_in_usd` is read as stored |
| `src/app/api/monitor/route.ts:175-176` | `tokenIn/tokenOut` of `swaps` rows into the monitor | label only |
| `src/app/api/orders/[id]/executions/route.ts:108-109`, `src/hooks/useOrderEngine.ts:325-327`, `src/components/ExecutionTimeline.tsx:27-64` | pass the order's symbols (and decimals) to the order screens as read | the label beside every amount of the order, for whoever can read that order |

Not a finding of this goal, but the same root: the decimals of an order (`token_in_decimals`, `token_out_decimals`) are stored from the body too.
A later goal decides; the candidate rule is the one already used for swaps: derive the symbol (and decimals) from the catalog at write time.

## Decisions and deviations (nothing here changes the spec; read it as what I had to choose)

- `executionVolume(chunkRaw, symbol, stored)` became `executionVolume(stored)` and returns `aboveCeiling` too: the symbol and the amount are no
  longer inputs, so they cannot be used by mistake. The three call sites in `scripts/swaps/backfill-usd-lib.ts` lost their two unused
  arguments; no rule of that script moved (its tests changed only where it prints what the PAGE adds today, named below).
- `VolumeBasis` is now `'in' | 'none'` (the `'estimate'` member had no producer left). `estimatedTradeCount` is the constant 0 in the
  route; `analytics-types.ts` and `analytics-model.ts` only got their comments changed. No component was edited: the page's own
  `volume-basis.test.tsx` gained one case showing that the production shape (7 of 144 unpriced, 0 estimated) prints no "estimated" word.
- A stored execution value that a database returns as TEXT (a NUMERIC through some drivers) is now "no value", by the spec. Through
  PostgREST NUMERIC is a JSON number today (the test rows are numbers); if a future driver returns text, every execution would show as
  unpriced, which is visible in `unpricedTradeCount` and fails closed.
- The ceiling counts only executions that survive the one-per-transaction rule, so a clamped fill whose transaction a swap row already
  counts is not in the warn line.
- `src/lib/order-engine/usd.ts` (its own `APPROX_PRICES`, `fillUsd`) was not touched, as told; its header still says it is "shared with
  the analytics route", which is stale since commit 1. A later goal can fix the comment.
- No sentence of `src/config/product-claims.ts` says the page estimates or cites the typed table (searched "estimat", "typed",
  "approx"); only the line-number cites of the privacy comment were re-checked and a note added. The runbook was rewritten where it said
  the page estimates (five places) and in its two example lines.
- The golden of the new differential was recorded on origin/main `f689ad6d` in a detached worktree (`~/ts-worktrees/analytics-volume-no-typed.main`,
  `node_modules` symlinked to this branch's, nothing installed): `STORED_DIFF_WRITE_GOLDEN=... npx vitest run
  src/app/api/analytics/stored-values.differential.test.ts` (1 test, passed), file `src/app/api/analytics/__goldens__/stored-values.main.json`.

## Changed expectations (each is in capitals in its test)

- `src/lib/swap-log/volume.test.ts`: cases 2, 2c, 3, 6, 8 (a row with no stored sold value: was 24 or 3500 by the table, now 0 and "none"); the `executionVolume` cases (new signature).
- `src/app/api/analytics/route.volume.test.ts`: twelve rows AFTER (509.26, was 530.93; row 3 adds 0), the counters (4 unpriced, 0 estimated; was 3 and 1), the pre-ADR-029 row (0, was 24), the five-row counters test, the execution counters test, the fee on row 3 (0, was 0.02167).
- `src/app/api/analytics/route.executions.test.ts`: text numbers (no value now), `1e15` and the boundary pair (10 000 ceiling), null and bad values (0 and unpriced, was 100 estimated), the column-not-in-production case.
- `src/app/api/analytics/route.test.ts`: the execution fixture stores `amount_in_usd: 3500` (so the totals keep their numbers) and one case now proves a fill with none adds 0.
- `src/app/api/analytics/executions.differential.test.ts`: the two "byte for byte main" tests now assert main's counts and listed trades, unpriced = main's estimated + unpriced, 0 estimated, executions at 0 (their golden is unchanged).
- `src/app/api/swaps-readers.differential.test.ts`: the 12 seeded executions carry the 100 that main's table gave them, and the counters are 0 and 0 (was `estimatedTradeCount` 12); the body is still main's bytes.
- `scripts/swaps/backfill-usd.test.ts`, `backfill-usd-executions.test.ts`: `table_today` (and three totals) print what the page adds today, which is 0 for a row with no stored value.

## Evidence

All on Node 22.23.5. "main" is origin/main `f689ad6d`; to measure it I ran the same test file in a detached worktree of it.

**Evidence 1: the attack row of A130** (a 10 000 USDC order labelled WBTC, nothing bought; `route.no-typed-prices.test.ts`)

| Row | origin/main adds | branch adds |
|---|---|---|
| execution, no stored value, label WBTC | 9 500 000 (100 "WBTC" at 95 000) | 0, one trade, `unpricedTradeCount` 1, `estimatedTradeCount` 0 |
| execution, stored value 10 000, label WBTC / USDC / SKY / empty | 10 000 | 10 000 |
| swap row, no stored value, label WBTC, same amount | 9 500 000 | 0, unpriced |

The test file failed on main with `expected 9500000 to be +0` (two cases) and passes on the branch.

**Evidence 2: the differential on 2 000 generated rows** (1 600 executions, 400 swaps, every row with a stored number; more than 100
executions above the ceiling, more than 30 exactly at it (the test asserts those bounds), swaps above 10 000 included; `stored-values.differential.test.ts`, golden recorded on main):
on the rows held to the ceiling the branch's answer is main's bytes with 0 estimated, 0 unpriced and no warn line; on the raw rows
(the ones above the ceiling counted at 10 000) it is the same bytes, and exactly one line `[analytics] execution value above the ceiling` with
`{ count: N }`, N being the number of those rows (the test asserts the exact N). The negative control: counted as stored, those rows would add
more than 1 000 000 and the bytes would differ.

**Evidence 3: the owner's production shape** (144 swaps, 137 with a value, 7 without; the symbols include WBTC, ETH, USDC, UNI):
total = the sum of the 137 stored values (12 863.75), `tradeCount` 144, `unpricedTradeCount` 7, `estimatedTradeCount` 0. On main the same rows add 12 863.88
(the table valued the 7 by symbol). The page's own test prints "137 of 144 trades counted at a real price · 7 without a price (count as a trade, add 0)" and no "estimated".

**Evidence 4: one test per rule, each fails with the rule removed.** 16 mutants, planted one at a time on the committed tree, each run
against the seven test files; all killed, tree restored after each (`git status` clean at the end). Script outside the repo.

| Mutant (the rule removed) | Killed by (first failures) |
|---|---|
| M1 a swap with no stored value is valued by its symbol again | typed-prices swap case, volume.test "nothing values by symbol", executions differential (4 failing) |
| M2 an execution with no stored value is valued by its symbol again | the attack row, both executions differential cases (3) |
| M3 a stored execution value as text counts | volume.test A130 S-1, route.executions text case, negative control (3) |
| M4 a negative stored value counts | volume.test, route.executions bad values (2) |
| M5 NaN / Infinity count | volume.test, route.executions bad values (2) |
| M6 no ceiling on executions | volume.test ceiling, boundary pair, warn count (4) |
| M7 the ceiling excludes the ceiling itself (`>=`) | ceiling pair, warn count, negative control (5) |
| M8 above the ceiling the row adds 0 | ceiling pair, boundary pair, warn count (4) |
| M9 no warn line | warn count, differential raw rows (2) |
| M10 one warn line per row | warn count, differential raw rows (2) |
| M11 the warn line carries an id | warn count, differential raw rows (2) |
| M12 the warn counts a clamped fill a swap row replaced | the dedupe case (1) |
| M13 `estimatedTradeCount` counts the unpriced | 15 tests |
| M14 swaps clamped at 10 000 too | swap-not-clamped, both differential cases (3) |
| M15 an execution with no value is counted as priced | 11 tests |
| M16 a stored 0 on an execution is "none" | stored-0 cases, differential (4) |

**Evidence 5: every verification run**

Load gate: `LC_ALL=C sysctl -n vm.loadavg`, second field read as a number with `awk '{ exit !(($2+0) < 10) }'`; tested first with
`15.66` (exit 1, wait) and `9.5` (exit 0, start). The machine sat at 13 to 18 for about 50 minutes (Spotlight `mds_stores` and other
sessions' Chromium, none mine) before the gate opened; nothing of mine ran meanwhile.

**Run 1 (the only full run)**: started 2026-12-21 18:56:36, load `{ 9.57 11.09 13.85 }`, `node -v` v22.23.5, on `f8a11143` (the last CODE
commit then was `03b3e793`; the commits after it only touched docs), `caffeinate -i scripts/agent-verify.sh --codeql`, ended 19:10:51, exit 1.
Its base was origin/main `ce962804` (main had moved since I branched from `f689ad6d`; no merge done).

| check | result |
|---|---|
| suite | FAIL: 13 947 passed, 4 failed, 668 files |
| lint-delta | FAIL: errors +0, warnings +1 (head 88, base 87) |
| tsc | PASS 0 errors |
| build | PASS |
| v1-css | PASS |
| v1v2-parity | PASS 126 tests |
| rpc-budget | PASS 36 tests |
| codeql | PASS: head 4, base 4, new 0 (pack 2.5.0, CLI 2.27.5) |

- **The 4 suite failures are not in this diff**: `src/lib/adapters/shared.test.ts` ("mainnet (chainId 1) returns getRpcUrl() exactly",
  "omitted chainId defaults to mainnet") and `src/lib/adapters/uniswapv3.test.ts` (the same two for the Quoter): each expects
  `https://eth.mainnet.test` and receives `https://ethereum-rpc.publicnode.com`. I ran those two files once on a checkout of origin/main
  `f689ad6d` (the detached worktree, same Node 22, same machine): the same 4 fail there, 15 others pass. This branch touches no adapter, no
  RPC code, no env. It looks like this machine's environment feeding `getRpcUrl()`; not investigated further, not touched.
- **The lint warning was mine**: `@typescript-eslint/no-unused-vars` on `scripts/swaps/backfill-usd-lib.ts` (`order` unused in the
  executions loop after commit 1 dropped its use). Fixed in a new commit after the run (no amend): `npx eslint` on the touched files and
  trees (`scripts/swaps`, `src/lib/swap-log`, `src/app/api/analytics`, `src/ui/v2/analytics`, the readers differential) exits 0 with no
  output, and the 303 tests of `scripts/swaps`, `src/lib/swap-log` and `src/app/api/analytics` pass.
- Run 1 was on a tree whose last code commit I then changed (the lint fix), so it is not a verify of the last code commit. The stop hook
  of the goal said so; I made a second run for that reason alone (the goal says ONE; this deviation is mine, stated here).

**Run 2**: started 2026-12-21 19:30:22, load `{ 3.00 4.64 6.85 }` (gate: under 10 as a number, and no other `agent-verify.sh` running: another
session's verify in `split-dca-cancel-basket` was left to finish first), `node -v` v22.23.5, on `f5c52933` (last code commit `0519e2a8`; the one
after it is this file), `caffeinate -i scripts/agent-verify.sh --codeql`, ended 19:41:29, exit 1, `RESULT: FAIL (1 failed)`. Base origin/main `ce962804`.

| check | result |
|---|---|
| suite | FAIL: 13 947 passed, 4 failed, 668 files (the same 4 adapter tests as run 1, nothing else) |
| lint-delta | PASS: errors +0, warnings +0 (head 87, base 87) |
| tsc | PASS 0 errors |
| build | PASS |
| v1-css | PASS |
| v1v2-parity | PASS 126 tests |
| rpc-budget | PASS 36 tests |
| codeql | PASS: head 4, base 4, new 0 |

So the only red left is the 4 tests of `src/lib/adapters/shared.test.ts` and `uniswapv3.test.ts`, which also fail on origin/main `f689ad6d` on this
machine (run 1 section above) and which this branch does not touch. Not rerun, skipped or worked around.

Other runs: the mutant table (Evidence 4: one baseline run and 16 mutant runs of 7 test files), the one golden recording on main (1 test), and
the two adapter files on main (above). Nothing ran beside run 1 or run 2.

## Command guard

One refusal, about how a command was WRITTEN (layer 0 raw-text scan: the word "push" followed by a plus sign in the text of a shell
heredoc, which was only prose for this file). Nothing had run. I committed the code fix with a short command and wrote this file with the
Edit tool, as the goal allows. No other command was refused; the mutant script and the verify launcher are in the session scratchpad,
outside the repo.
