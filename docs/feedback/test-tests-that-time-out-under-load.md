# test/tests-that-time-out-under-load (goal 202)

- [x] Before/after timings · cause, fix, mutant for three vitest files · keeper silence explained
- [ ] agent-verify once on the last commit (result in the report), push

## Cause and fix (Node v22.23.5; test files only, no assertion dropped, no timeout changed)

| file | cause | fix | assertion before → after |
|---|---|---|---|
| token-sheet.arrows-stocks | `screen.queryByRole('button', {name})` costs 100–160 ms after each re-render, up to 9 per test (render: 17–47 ms) | `queryByLabelText` + `isInaccessible` | arrow in the document and not hidden → the same; agreed with the old query on all 33 calls. Only difference: a button named by its text and not `aria-label` is not found |
| growth-and-cap | guard audit of the whole catalog run once per row (~1000 × 0.6 ms); pipeline ~30 ms | audit once | no shipped row is fatal → the same |
| log-quote.callers | every `src` file parsed three times inside tests | parse once, at collection | the same `expect`s on the same values |

## Slowest single test, ms (min / median / max; limit 5000)

| file | alone ×20 before | alone ×20 after | beside its directory ×5 before | after |
|---|---|---|---|---|
| token-sheet | 639 / 729 / **6417 (1 fail)** | 198 / 235 / 515 | 1551 / 1803 / 2000 | 265 / 421 / 645 |
| growth-and-cap | 584 / 643 / 850 | 160 / 166 / 252 | 821 / 970 / 1028 | 240 / 360 / 442 |
| log-quote | 679 / 930 / 1058 | 87 / 88 / 100 | 1308 / 1640 / 2153 | 105 / 112 / 142 |

Not a fully quiet machine: other sessions ran suites. Each run waited for load1 < 10; load1 was 6.4–9.8 before, 4.5–8.1 after.

Mutants, all caught after the change: arrow always visible (5 fail) · one shipped row's symbol changed (13 fail) · landing preview passes `logQuote: true` (2 fail).

## Feedback — keeper-suite (PR #810, run 51126662465 attempt 1)

### Concern
- Nothing was stuck. `ok 351` printed at 18:14:53, the job was cancelled at 18:15:00 (30 min). The file after it is `leg-followups-differential.test.mjs`; all 3796 tests passed in the re-run, 1485 s. `node --test` prints in file order, so a long file silences those behind it.
- No open handle or timer to fix. The limit stays close: 18–26 min on recent successful runs. Making it faster means fewer seeds/draws or a CI change; left alone (needs its own goal).
- Not reproduced locally; read from both attempts' job logs. `gh run view --job <id> --log` returns the latest attempt: use `gh api .../jobs/<id>/logs`.

## Slow tests noticed, left alone (seconds of silent wait in CI, attempt 1 / attempt 2)
- `basket-leg-boot-read-2.property` 594 / 418 · `basket-leg-restart-2.property` 396 / 275 · `basket-leg-pruned-node-2.property` 147 / 79

Read beyond the list: TokenSheet, use-token-list, ScrollRow, row-geometry, refresh-decision, guard-gate, catalog-guard, keeper-tests.yml.
