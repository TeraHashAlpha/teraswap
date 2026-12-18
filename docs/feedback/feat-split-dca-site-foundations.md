# feat/split-dca-site-foundations (goal 180)

Base origin/main `8057f21c`. Nothing here creates, changes or cancels a basket or an order. Auditor recommended (a new
public route, a wider read list). Compare:
https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-site-foundations

- [x] 1 columns  [x] 2 numbers  [x] 3 capability  [x] 4 tokens route  [x] 5 report counts  [x] 6 order read
- [x] verify  [x] push

## 1. Per commit
Failing first = the new tests run before that commit's change (the files they test were as on origin/main, or absent).

| commit | where | tests | failing first → after |
|---|---|---|---|
| `06ba50d3` | `supabase/production-columns/orders.json:3,49`, `baskets.json:3-5`, `basket_ticks.json:3-5`; runbook `:477` | `scripts/orders/production-columns.test.ts:151` | 3 failed, 22 passed → 25/25 |
| `82bbbd89` | `executor/basket-params.js:6-53`; `src/lib/basket/params.ts:16-32` | `params.test.ts`, `numbers-guard.test.ts` | "Cannot find module './params'", guard 2 failed → 34/34 |
| `0efec9bd` | `src/lib/basket/capability.ts:20` | `capability.test.ts` | import error → 53/53 |
| `fb3fb258` | `src/app/api/baskets/tokens/route.ts:19`; `src/lib/basket/legs.ts:42`; `env-validation.ts:133`; `.env.example:227` | `tokens/route.test.ts` | import error → 15 files, 211 passed, 1 skipped |
| `e6917cdb` | `keeper-health-monitor.ts:142,240,267`; `daily-health-report.yml:188,460` | `keeper-health-monitor.counts.test.ts`, `__tests__/daily-health-report-keepers.test.ts` | counts 11/11 failed, report 4/4 failed → 19 files pass |
| `8aba8ff6` | `src/app/api/orders/order-read-columns.ts:32,39` | `orders-read-no-signature.test.ts` | 22 failed, 21 passed → 36 files, 672 passed |
| `b32dd427` | runbook `:289`, a seventh, docs-only commit | | |

CHANGED EXPECTATIONS:
- "A FILL WITHIN THE LAST POLL WINDOW" NOW SEEDS `dca_last_exec`, NOT `executed_at`.
- THE INFRA COUNT'S RESULT GAINS `unfunded`; IT SENDS TWO HEAD QUERIES, AND ITS STUB GAINED `like`.
- THE OWNER'S ALLOW-LIST GOES FROM 30 TO 32 COLUMNS; A DATABASE LACKING THE FLOOR COLUMNS NOW ALSO LOSES THE TWO
  INFRA-MISS COLUMNS (the one retry drops every migration column).

## 2. How the site imports the keeper's module
`src/lib/basket/params.ts:6-7` imports `contracts/order-engine/executor/basket-params.js` and `basket-scheduler.js` by
relative path and re-exports them typed. Proof before the commit: a throwaway route, `npm run build` exit 0 ("Compiled
successfully"), `next start` on 127.0.0.1 answered 200 with 148/148 `chooseN` cases equal to the fixture and graceTicks 3
(a wrong expectation gave false). Route removed, server stopped. The verify's build compiles the real route.

## 3. `GET /api/baskets/tokens?chainId=8453` in the tests
tokenIn USDC. 15 legs: AAVE, AERO, COMP, EURC (eur), LINK, MORPHO, USDS (usd), USDT (usd), VIRTUAL, VVV, WETH, YFI, ZRO,
cbBTC, cbETH. DAI absent (no row). 503 when the registry cannot be read; 400 for any chain but Base.

## 4. Report counts, before and after
| example row | before: overdue / infra | after: overdue / infra / unfunded |
|---|---|---|
| DCA mid-way, filled 1 h ago, created 5 d ago | 1 / 0 | 0 / 0 / 0 |
| leg short of balance, not picked | 1 / 1 | 0 / 0 / 1 |
| on-time DCA with an rpc-transport miss | 1 / 1 | 0 / 1 / 0 |

All 8 test rows: before 7 / 3, after 2 / 1 / 2. The keeper writes `dca_last_exec` at every fill (`executor.js:4441`,
`reconcile.js:218`) and `executed_at` only on completion, so "overdue" reads `dca_last_exec`.

Labels the keeper stores in `last_infra_miss_reason` (`retry-policy.js` classifyMissCause and classifySwapApiMiss,
`leg-unfunded.js`): rpc-auth, rpc-transport, receipt-unavailable, keeper-gas, keeper-nonce, keeper-config, unclassified,
paused:rpc-auth, swap-api:{network, misroute, no-tx-data, oracle-unavailable, unknown-code, HTTP status number},
unfunded:{balance, allowance}. None is text from an error, a URL or an address, so the read does not filter.

## 5. Verify (`node -v` v22.23.5), both runs on `b32dd427`
1. Start 19:54:36Z, load 8.05. KILLED by the harness (Mac critically low on memory; another session's run overlapped).
   suite, lint-delta, tsc, build, v1-css, v1v2-parity, rpc-budget, codeql had PASSED; keeper was on Node 20, no failure.
2. Start 20:24:20Z, load 9.80. **PASS**: suite 13634 / 0 failed; lint-delta +0 (87 warnings, as base); tsc 0; build; v1-css;
   parity 126; rpc-budget 36; codeql new 0; keeper 3584 / 0 on Node 20 and on Node 22.

SHAs: verified `b32dd427` (last code commit `8aba8ff6`, then docs only); this file is the one commit after it.

NOT verified: anything live (no production, Supabase, RPC or vendor call: routes and counts ran against stubs, and the
column records are the owner's reads, relayed); the new `like` filter against a real PostgREST; the report's new line in
GitHub Actions (the tests run its embedded scripts); a client component importing the numbers; CI.

## For the next goal
- A later fill does not clear the stored reason, and the read does not return `dca_last_exec`: the interface cannot tell a
  current "wallet short" from an old one. It needs that column, or the server must null a superseded reason. The 24 h
  unfunded count also keeps a leg funded since.
- A terminal order is readable without a read signature, so its miss reason is too, like its other columns.
- A token stays listed up to 1 h (longer while reads fail) after the chain stops confirming it: the creation route must
  check its own legs. The route test pins 16 enabled rows and 15 legs; the January feed batch (DAI) updates both.

## Deviations and further reads
- `basket-params.js` has no imports, so `legExpiry` is `legExpiryFrom(graceTicks)` there, bound to GRACE_TICKS in `params.ts`.
- The route uses `checkRateLimitWithin` (`src/app/api/CLAUDE.md`), dca-floor-cap's limit, its own bucket.
- This file was not created in the branch's first commit (CLAUDE.md convention): missed.
- Read beyond the named files: `src/app/api/CLAUDE.md`, the route and order-read guard tests and fake PostgREST fixture,
  `env-validation.ts`, chains registry/types/tokens, `orders-columns.ts`, `basket-spec-numbers.test.mjs`,
  `basket-selfcheck.js`, `split-routing-types.ts`, `dca-countdown.ts`, `rpc-auth.js`, the daily-report test,
  vitest/next/tsconfig, `agent-verify.sh`, `kv-rate-limiter.ts`, the dca-floor-cap test.
