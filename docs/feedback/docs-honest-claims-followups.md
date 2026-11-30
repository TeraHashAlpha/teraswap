# docs/honest-claims-followups

Docs and tests only: no change to `src/` code or to visible text. Follows A112 / A112b (`fix/remove-post-execution-claim`, PR #737).

## Checklist
- [x] 1. Internal docs that say the post-execution validator runs
- [x] 2a. R2-2: `verification-checks-applied.test.ts` ignores names inside type nodes
- [x] 2b. R2-3 / R2-4: the after-swap claim guard reads all of `src` and covers the new wordings
- [x] 3. Report only: the 60 min price-age claim and the 25 h fallback
- [x] Verify run, both SHAs, compare link

## Owner answers (asked 2026-11-30, before building)
- R2-3 premise: the after-swap guard already read help, swap screens and hooks (it skipped only `src/contexts`,
  `src/proxy.ts` and the validator). In A112b, R2-3 is the Permit2 guard. Owner: **after-swap guard only**; the Permit2 guard
  stays with goal 141.
- Docs scope: owner: **also fix the two unlisted diagram lines** of the technical overview; `QUESTIONS.md` keeps its dated
  text and gets a **dated note**.

## Evidence
1. `docs/TERASWAP-TECHNICAL-OVERVIEW.md`: layer count, Layer 5 NOT WIRED (table = uncalled code; its `warning` Telegram alert never existed), diagram (P45, "Validation", "Execution audit").
2. `ROADMAP.md` (9G line): 9G made the validator chain-aware; today it is not wired and its route answers 404.
3. `QUESTIONS.md`: dated note under the 2026-05-28 "503 when unset" paragraph (404 since PR #736); that text is unchanged.
4. `.claude/skills/tx-analyzer/SKILL.md`: description and "When to use" start from a reported short output; no P45 alert exists.
5. `.claude/skills/tx-analyzer/prompts/analyze-tx.md`: the P45 context clue became "Short output report"; no automated signal.
6. `docs/ADR/ADR-006-positive-slippage-sharing.md`: 3 dated status notes, one under each mention; 6 lines added, 0 removed.
7. `docs/ADR/ADR-007-morpho-vault-curator.md`: 1 dated status note; 2 lines added, 0 removed.
8. R2-2, type nodes / interfaces / aliases are not a use (class `extends` is). M1, drop the v2 `useDepegCheck` call and keep `typeof`: main's test GREEN 6/6, new RED.
9. R2-4 reach: all of `src` minus `src/app/api`, tests and the validator; no allow-list. M2 claim in `contexts/ThemeContext.tsx`, M3 in `proxy.ts`: old GREEN, new RED.
10. R2-4 words, each planted in `help-content.ts`, old GREEN, new RED: M4 transaction, M5 after it settles, M6 after it lands, M7 after confirmation, M8 double-check, M9 make sure. 0 real hits.
11. No assertion removed or changed (additions only). Tailwind CLI, main's tests vs these: v1 sheet and v2 sheet byte-identical (R2-1 gets no new class).
12. Feeds on the 25 h fallback: Ethereum 25 of 31 (28 of 30 priced tokens touch one: 24 fully, 4 on one leg); Base 0 of 17; Arbitrum 0 of 15.
13. Chainlink's directory: 14 of those 25 have a 23-24 h heartbeat (incl. USDC, USDT), 10 have 1 h, PEPE is not listed. A flat 60 min fallback would block the 14 when quiet.
14. `scripts/agent-verify.sh` run once on `e1fef19a`, the last commit before this file (start 14:42:56, 1-min load 2.89; no `--codeql` / `--keeper`): PASS. Suite 12404/0 in 587 files, lint +0/+0, tsc 0, build ok, v1-css 65,960 B, v1v2-parity 123/0, rpc-budget 36/0. This file's commit comes after it.
15. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...docs/honest-claims-followups

## Section 3: price age (report only; nothing changed)

Visible sentence (`src/config/product-claims.ts:348-349`, shown on both landings and both Docs pages): "Prices older than 60 min are
rejected (feeds with a published heartbeat use a per-feed limit)."

| Chain | Feeds | On the 25 h fallback | Recorded heartbeat: ceiling = 1.5 x | Priced tokens: all legs 25 h / one leg / none |
|---|---|---|---|---|
| Ethereum (1) | 31 | **25** | 6: all 36 h | 30: **24 / 4** / 2 (APE, PAXG) |
| Base (8453) | 17 | 0 | 17: 30 min x3, 36 h x14 | 16: 0 / 0 / 16 |
| Arbitrum (42161) | 15 | 0 | 15: 6.4 min x2, 43.9 min x2, 1.5 h x2, 36 h x9 | 15: 0 / 0 / 15 |

- **All legs on 25 h (24):** 1INCH, AAVE, BAL, COMP, CRV, DAI, ENS, ETH/WETH, FRAX, FXS, LINK, LUSD, MATIC, MKR, PEPE, RPL, SNX,
  SUSHI, UNI, USDC, USDT, USDe, YFI, stETH.
- **One leg on 25 h (4):** WBTC (BTC/USD leg), GRT, LDO, SHIB (ETH/USD leg). The other leg of each has a 36 h ceiling.
- PEPE counts as configured but never prices: `constants.ts` records that its feed address has no code, so the hook blocks it as unreadable.
- Counted by running `listConfiguredFeedTokens` + `resolveFeed` + `getFeedHeartbeatSec` over the registry, plus ETH/WETH on
  Ethereum (special-cased in `getChainlinkFeed`, so the lister omits it). Native ETH and WETH count once.

**The 25 Ethereum fallback feeds by directory heartbeat** (`reference-data-directory.vercel.app/feeds-mainnet.json`, read
2026-11-30, matched by proxy address; a published list, not an on-chain measurement):

| Heartbeat | Feeds |
|---|---|
| 3,600 s (10) | AAVE, BTC, COMP, DAI, ETH, FRAX, LINK, MKR, STETH, UNI |
| 82,800 s (2) | USDC, USDe |
| 86,400 s (12) | 1INCH, BAL, CRV, ENS, FXS, LUSD, MATIC, RPL, SNX, SUSHI, USDT, YFI |
| not listed (1) | PEPE |

**Code path:** `SwapBox.tsx:282,285` and `ui/v2/swap/SwapCard.tsx:226-227` (also the DCA forms, `DCAPanel.tsx:528-529`,
`use-dca-form.ts:184-185`) -> `useChainlinkPrice` -> `resolveFeed` (`chainlink-feeds.ts:615`) -> `evaluateFeedLeg` with
`globalStalenessSec: 90_000` (`useChainlinkPrice.ts:336` preferred leg, `:407` first leg, `:429` second leg) ->
`getFeedStalenessSec` (`chainlink-feeds.ts:241-244`: recorded heartbeat x 1.5, else the fallback) -> `chainlink.ts:377`
`outdated` -> hard block. A stale preferred leg (Base cbETH) falls back to its composition first. `useDepegCheck.ts:127-128`
passes 90,000 too, but both its legs have a recorded heartbeat.

**Other limits, same registry:** the server reader (`chainlink.ts:465`) falls back to 3,600 s and honours recorded
heartbeats. On `/api/swap` an old price drops out of the USD estimate (`computeTokenAmountUsd` returns null); the route does
not refuse a swap for its age, though with nothing else able to price either side it asks for consent (409). `price-monitor.ts:88` (v1 conditional-order panel) applies a flat 3,600 s and ignores recorded heartbeats.

**What the sentence would have to say to be true of the swap screens today:** "Old Chainlink prices are rejected. Where
TeraSwap records a feed's update interval, the limit is 1.5 times that interval (6.4 minutes to 36 hours today); the other
feeds, all on Ethereum and including ETH, USDC and USDT, use 25 hours." The numbers should come from the registry. "Published
heartbeat" is not the code's test: 24 of the 25 fallback feeds have a published one and the code does not use it.

**What limit makes today's sentence true:** 3,600 s (`CHAINLINK_MAX_STALENESS_SEC`) at `useChainlinkPrice.ts:336, :407, :429`.
Alone, that is risky on Ethereum:
- The 14 feeds with 23-24 h heartbeats would be blocked whenever their last update is over an hour old. A feed also updates
  on a price move, so how often that is was not measured; for stablecoins expect it to be common.
- The 10 hourly feeds would get a limit equal to their heartbeat, with no room for a late update (elsewhere the code uses 1.5x).
- The other route: record the 24 published heartbeats in `FEED_HEARTBEAT_SEC` **and** set the fallback to 3,600 s. Each then
  gets 1.5 x (1.5 h, 34.5 h or 36 h) and the sentence reads true. The same table feeds the server reader, so the 14 slow feeds
  would loosen there from 60 min to 34.5-36 h. That is a fund-flow gate change: owner decision plus audit.

## Feedback

### Concern
- `chainlink-feeds.ts:181-182` and `:209-211` say the Ethereum majors and stablecoins update about hourly, which is why they
  have no recorded heartbeat. The directory shows 23 h for USDC and USDe and 24 h for USDT and LUSD (and 24 h for 10 more of
  the fallback feeds). By the code, server reads drop those prices once they are 60 min old. How often that happens, and what
  it does to the price tier and the USD estimate in production, was not measured. Nothing changed.

### Test gap
- A112b R2-3 stays open (goal 141): the Permit2 cap guard reads no help, swap-screen or hook strings and not the condition at
  `ui/v2/swap/QuotePanel.tsx:267`. Today `PERMIT2_CAP_RE` over all of `src` matches 6 strings in 4 files
  (`Permit2EducationModal.tsx:123,:131`, `QuoteBreakdown.tsx:515`, `Permit2Sheet.tsx:53,:69`, `QuotePanel.tsx:269`).
  `help-content.ts:70,:122` do not match it.
- The after-swap guard still does not read `src/app/api`, JSON or CSS strings, or `.js` / `.jsx` files (none under `src`
  today). Wordings outside the listed ones still pass, for example "once confirmed", "after it confirms" or "ensure".
- `usesName` is a name search: it does not prove that the call it finds is reached at run time.

### Further reads (beyond the files the goal and the A112 summary name)
- Validator state: `api/monitor/validate-execution/route.ts` (and PR #736 against its first parent), `post-execution-validator.ts`,
  `src/app/api/CLAUDE.md`, grep hits in `docs/Runbooks/` and `docs/security/` (they already say the route is closed).
- Tests: `src/ui/v2/CLAUDE.md`, the files in the applied-check links (`chainlink.ts`, `useDepegCheck.ts`, `use-swap-gates.ts`,
  `gates.ts`, `SwapBox.tsx`, `SwapCard.tsx`), `tailwind.config.ts` and `tailwind.v2.config.ts` through the CLI,
  `scripts/agent-hooks.test.mjs` (no ellipsis character in skill docs), `scripts/agent-verify.sh` (header).
- Price age: `constants.ts` (feed map, 3,600 s), `product-claims.ts`, `price-monitor.ts`, `api/swap/route.ts`,
  `api/swap-price-tier/route.ts`, and Chainlink's public directory (above).
