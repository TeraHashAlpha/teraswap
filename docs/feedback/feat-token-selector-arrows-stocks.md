# feat/token-selector-arrows-stocks

Base: origin/main `03308a89` (the goal counted at `5bb223e2`; the catalog files are identical at both).

## Checklist
- [ ] Pipeline: tokenized-stock rule in `category.ts`, name passed from `verify.ts`
- [ ] Catalog files regenerated offline, category-only proof
- [ ] Stocks tab, v1 and v2
- [ ] Row arrows: v1 category row, v2 category and popular rows
- [ ] New tests, each seen failing before its code existed
- [ ] Real browser, production build, v1 and v2, 1440 and 375
- [ ] `scripts/agent-verify.sh` once on the last code commit
- [ ] Evidence 1-4

## Premises that were false (asked once, before any code; the owner chose every first option)
1. A category-only change shows no Stocks tab: on Base and Arbitrum both selectors build tabs from the suggested subset, which holds
   none of the stock tokens. Owner: the tab reads the chain's full catalog; default view and other tabs unchanged.
2. The written rule catches 18 Base tokens, not 19 (TTWOC's name is cut at 60 characters, `…(Coinbase Tokenized Stoc`), and 174 on
   Arbitrum; 35 more end ` Tokenized Stock (Reality)`. Owner: all three families (19 + 209).
3. v1's popular row wraps (nothing off-screen) and v1's category row already moved with drag and wheel. Owner: v1 arrows on the
   category row only.
4. `npm run tokens:sync` fetches live data, so it cannot give a category-only diff. Owner: offline, repo resolver + build.ts's
   serialiser.
