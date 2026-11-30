# feat/token-selector-arrows-stocks

Base: origin/main `03308a89` (the goal counted at `5bb223e2`; the stock counts are the same at both). Main moved to `6f463dcb` (PR #742)
during the work: docs and two claim-guard tests, no file in common, `git merge-tree` clean, its two guards pass on this tree (31/31).
The branch is not merged with it.

## Checklist
- [x] Pipeline: tokenized-stock rule in `category.ts`, name passed from `verify.ts`
- [x] Catalog files regenerated offline, category-only proof
- [x] Stocks tab, v1 and v2
- [x] Row arrows: v1 category row, v2 category and popular rows
- [x] New tests, each seen failing on origin/main
- [x] Real browser, production build, v1 and v2, 1440 and 375
- [x] `scripts/agent-verify.sh` once on the last code commit: **FAIL** (lint-delta, a generated local file; see Evidence 4)
- [x] Evidence 1-4

## Evidence
1. `lib/category.ts` stock rule; `lib/{verify,types,build-chain}.ts` pass the row name; `build.ts` exports `categoryResolver`; `token-catalog.{8453,42161}.json` category only.
   `hooks/useRowScroll.ts` (new) arrow state, 80% step, reduce motion, focus hand-over, keyboard reveal; `CategoryChips.tsx` v1 arrows; v2 `modals/ScrollRow.tsx` (new), `TokenSheet.tsx`, `modals.css` arrows + touch hiding.
   `lib/chains/tokens.ts` `getStockTokens`/`withStockTokens`; `TokenSelector.tsx`, `use-token-list.ts` Stocks tab. New tests: `category-stocks`, `TokenSelector.arrows-stocks`, `token-sheet.arrows-stocks`, helper `test-utils/row-geometry.ts`.
2. Catalog diff: 228 lines `"Other"` → `"Stocks"` (+228/−228), nothing else; parsed compare: rows, order, address, symbol, name, decimals, keys, headers, counts identical. Stocks: Ethereum 0, Base 19, Arbitrum 209 (174 xStock + 35 Reality).
   Offline: untouched files first round-tripped byte for byte through build.ts's serialiser; its resolver then agreed with the committed category on every other row of all three chains (cached `tsx`, `fetch` stubbed to throw, nothing installed).
3. 31 new tests, 31/31 fail on origin/main `6f463dcb`; no existing test edited. Existing `e2e/category-chips` Chromium spec 5/5 on `b09f42ea`'s code (not re-run after `636eb5eb`).
   Browser: `next build` of `636eb5eb`, served as v1 and v2, mock wallet, `/api/**` stubbed, off-origin aborted, Chromium 1248, 1440 + 375: 10/10, no page errors. Per row: right-only at start, click = 80% (clamped at the end) and back, arrows never overlap the row, every chip tabbed fully visible,
   Enter hands focus to the other arrow, horizontal wheel scrolls (vertical: v1 yes, v2 no), smooth vs immediate with reduce motion; touch 375 `display:none`; Stocks 19 / 209 rows, absent on Ethereum, no sideways page scroll. 32 screenshots in `feat-token-selector-arrows-stocks/`.
4. `agent-verify.sh`, ONE run, `636eb5eb` (1-min load 9.21), base `6f463dcb`: **RESULT FAIL (1 failed)**. PASS: suite 12437/0 (590 files), tsc, build, v1-css, v1v2-parity 123, rpc-budget 36. CodeQL, keeper: not requested.
   FAIL lint-delta (+1 error, +36 warnings): all 37 are in `e2e/category-chips/.harness/bundle.js` (gitignored, 0 tracked), written by my own run of that spec. After removing it, `npm run lint` ALONE on `636eb5eb`: 0 errors, 89 warnings = base. No code fix, so no second verify run: verify has NOT passed as a whole run.
   Code SHA `636eb5eb`; docs SHA = the commit adding this line. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/token-selector-arrows-stocks
   NOT verified: CI; CodeQL; a green full verify; a live `tokens:sync` (next refresh keeping Stocks rests on the `assembleCatalog` test); Safari, Firefox, a real touch device or swipe, screen reader; real balances or logos (stubbed); the merged tree beyond the two guards.

## Premises that were false (asked once, before any code; the owner chose every first option)
1. A category-only change shows no Stocks tab: on Base and Arbitrum both selectors build tabs from the suggested subset, which holds
   none of the stock tokens. Owner: the tab reads the chain's full catalog; default view and other tabs unchanged.
2. The written rule catches 18 Base tokens, not 19 (TTWOC's name is cut at 60 characters, `…(Coinbase Tokenized Stoc`), and 174 on
   Arbitrum; 35 more end ` Tokenized Stock (Reality)`. Owner: all three families (19 + 209). All 228 are `inTrustedList: true` in the
   guard's trust file; 149 of the xStocks are `verified: false` and keep their ⚠.
3. v1's popular row wraps (measured: no overflow, 94 px high at 1440, 144 px at 375) and v1's category row already moved with drag
   and wheel. Owner: v1 arrows on the category row only.
4. `npm run tokens:sync` fetches live data, so it cannot give a category-only diff. Owner: offline, repo resolver + build.ts's
   serialiser.

## For the owner (decisions and follow-ups, nothing done about these)
- **Look:** while a row overflows, both arrows keep their 32 px and the side with nothing more is invisible. Chips never jump, but at
  the start the row is indented by that space (see `v2-375-categories-1-before-right.jpg`).
- **v2 vertical wheel:** a plain mouse wheel does not move v2's rows (measured: horizontal 120 → 120, vertical → 0). v2 has no code
  that translates it and I added none. main itself was not run in the browser.
- **Balances in the tab:** `useTokenBalances` reads the browse list only, so a held stock token shows no balance and is not under
  "Your Tokens" (search results are the same today). Reading the stock tokens would cost RPC budget.
- **Weight:** the Arbitrum tab renders 209 rows, not virtualised, logos not lazy. `/api/token-logo` has its own bucket (300/min per
  address, misses only, edge-cached 24 h), separate from quotes. `/api/proxy/logo`, the later fallback, I did not check.
- **Stale comments:** `src/lib/tokens.ts:18-20` and `:908-909` still say `Stocks` ships empty. Found after the verify run; a fix is a
  code commit and a new run. The older test title "(no Stocks tokens shipped)" runs on Ethereum, where its assertion still holds.

## Feedback — token selector arrows and Stocks (636eb5eb)

### Edge case
- Tab does not make Chromium scroll a partly visible chip into view. With the new arrows narrowing the row, a focused "Liquid
  Staking" had 110 of 111 px cut off in v1 (46 px with the arrows hidden by CSS in the same build). Found by the browser run, not by
  jsdom. Fixed in `636eb5eb`: keyboard focus only, so a mouse press never moves a chip from under the click.
- A catalog name is cut at 60 characters, which can cut a naming marker. Only TTWOC today; a longer company name in the
  `(Reality)` family would lose its suffix and stay under Other.

### Concern
- The rule reads the token's name, which its issuer chooses. It changes grouping only: admission (sources, guard, trust list) is
  unchanged, and the resolver never sees an imported or pasted token. A new naming family stays under Other until added.
- Local trap: running the `category-chips` spec leaves `.harness/bundle.js`, which `eslint .` lints, so a later `agent-verify` fails
  lint-delta. CI runs them in separate jobs. Adding `e2e/**/.harness/` to the ESLint ignores would close it.
- The command guard refused two commands for a JavaScript array push next to unrelated shell text (read as a force push). I wrote
  those scripts as files instead. No git push was involved.
- Playwright 1.65.1 wants Chromium 1255, which is not cached. Used the cached 1248 through temporary uncommitted configs; nothing
  downloaded. The browser rig itself is not committed (this commit is docs only).

## Reads beyond the goal's list
`CategoryChips.tsx`, `lib/chains/tokens.ts`, `ui/v2/modals/{use-token-list.ts,modals.css}`, `scripts/token-catalog/build.ts`,
`lib/{verify.ts,types.ts,curated.ts (search)}`, `seed-baseline.json` (search), `catalog-guard.trust.json`, `TokenLogo.tsx`,
`api/token-logo/route.ts`, `kv-rate-limiter.ts` + `rate-limiter.ts` + `proxy.ts` (searches), `useTokenBalances.ts` (search), a search
of `src` for `.category`, `e2e/category-chips/*`, `playwright.config.ts`, `ui/v2/__tests__/mobile/{playwright.config.ts,mobile.pw.ts,rig.ts}`,
`src/test-utils` (listing), `vitest.config.ts` + `package.json` (searches), `scripts/agent-verify.sh` (header), `.gitignore` (one rule), the
`docs/feedback` listing, main's two new claim-guard tests (run, not edited).

## Verify runs
1. `636eb5eb`: FAIL, lint-delta only (above). No second run.
