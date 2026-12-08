# fix/swap-validation-price-age

Goal 145: SEC-11 and SEC-12 from A85 (`audits/A85-security-checklist-2026-11-17-main-4a4129ef.txt`), and the price-age rule of
`goals/145-details.md` (owner's decision 2026-11-30). Branch from origin/main `f34f8632` (PR #746). Long tables (E3, E3b, E4):
[`fix-swap-validation-price-age.tables.md`](fix-swap-validation-price-age.tables.md).

## Checklist
- [x] 0. SEC-11 and SEC-12 confirmed on origin/main f34f8632 (orders half of SEC-12 already fixed there: reported, not redone)
- [x] 1. SEC-11: one shared check function for `/api/swap` and `/api/v1/swap` (6a02ea7a)
- [x] 1b. `/api/swap` differential, 800 seeded cases, golden written by origin/main (6a02ea7a)
- [x] 2. SEC-12: decimals from the catalog, else one bounded, cached, chain-aware on-chain read; request value ignored, logged without it (cf045b79)
- [x] 3. Price age: every published heartbeat recorded, one rule on screen and server, visible sentence (ced7317e)
- [x] 3b. Generated feed table with a source per feed; check script, report-only CI job (ced7317e)
- [x] 3c. Effect: old and new limit per feed and side; tokens that gain or lose a price (one public read)
- [x] Tests fail on origin/main first; mutants killed
- [x] Verify: run 1 (ced7317e) red on one CodeQL alert in my script, fixed (3f4c3139); run 2 (3f4c3139) PASS; run 3 (2e10c6c6, comment fix) PASS. Compare link below

## Evidence
1. SEC-11 (f34f8632: `v1/swap/route.ts` calls neither `isKnownSwapSelector` nor `validateSwapPrice`): `src/lib/swap-checks.ts:63` `runSwapChecks`,
   called by `swap/route.ts:224` and `v1/swap/route.ts:521`; `swap-checks.parity.test.ts` (3, 300 seeded scenarios) 3/3 fail on f34f8632. SEC-12
   (f34f8632 `swap/route.ts:72-73,298-299,351-352` priced with request decimals): `token-decimals.ts:64`, `swap-checks.ts:98-105,179`;
   `swap/route.decimals.test.ts` 8/8 fail on f34f8632, `token-decimals.test.ts` (9) fails there at import (no module). Price age:
   `chainlink-feeds.ts:233-258` (24 heartbeats), `:277-293` (one rule), `chainlink.ts:376`, 25 h gone from `useChainlinkPrice.ts` (3), `useDepegCheck.ts:127-128`;
   `price-age-agreement.test.ts` (3, 400 seeded token x age cases) 3/3 fail on f34f8632 (`age 3601s, limit 3600s: { screen: true, server: false }`);
   `scripts/chainlink-heartbeats/lib.test.ts` (9). CHANGED EXPECTATION, 5 tests, all red on f34f8632: `chainlink.test.ts` 2 (ETH/USD limit
   3600 → 5400 s), `chainlink-feeds.test.ts` 1 (ETH/USD, BTC/USD heartbeat null → 3600), `product-claims.test.ts` 1 (sentence),
   `verification-checks-applied.test.ts` 1 (links); `landing.test.tsx` allows the numeral 1.5. Mutants, all killed: v1 skips the selector check
   (2 red), request decimals trusted (7), fallback back to 25 h (6), USDC heartbeat ignored (9), every heartbeat ignored (18), one 409 body field dropped (differential red).
2. `swap/route.differential.test.ts`: 800 seeded requests and upstream answers, golden written by f34f8632; status, body, 4 headers and price-check
   inputs equal 800/800 (also in both verify suites). 200 x118, 400 x383 (8 kinds), 409 x27, 413 x12, 422 x101 (NO_ROUTE 50, PRICE_GUARD 27,
   ORACLE_UNAVAILABLE 24), 429 x63, 502 x55, 503 x41.
3. E3: 64 feeds, published heartbeat and directory entry each; 25 limits move (mainnet), screen = server on every feed. E3b: USDC, USDT, USDe, LUSD,
   BAL gain a server price; none loses one. `check.ts` live 2026-12-04: 65 rows, 64 equal, PEPE not listed, exit 0. 4. E4: one sentence, 4 surfaces.
5. `agent-verify.sh --codeql`, three runs. Run 1 on ced7317e (load 4.48): all PASS but codeql FAIL, 1 new alert, js/http-to-file-access at
   `scripts/chainlink-heartbeats/check.ts:41` (my `--write`); fixed in 3f4c3139 (no file write, plain-format directory text, +1 test). Run 2 on
   3f4c3139 (load 2.16): PASS. Run 3 on 2e10c6c6 (load 2.44, last code commit, a comment fix): RESULT PASS, suite 12623/0, lint +0/+0, tsc,
   build, v1-css, parity 126, rpc-budget 36, codeql head 11 = base 11 (0 new).
   NOT verified: the four pages in a browser; CI (not polled; job `chainlink-heartbeats` never ran on GitHub); keeper (untouched, `--keeper` not run).

## Goal inputs and premise check (no question asked: no premise was false)
- A85 (architect pack) SEC-11 `v1/swap/route.ts:469-558` "runs neither the selector allow-list nor the oracle price check": TRUE on f34f8632
  (0 calls). SEC-12 `swap/route.ts:298-299,:351-352` request decimals: TRUE. SEC-12 `orders/route.ts:746-747`: ALREADY FIXED on f34f8632
  (on-chain `decimals()` at `:688`, `:751`): reported, not redone, as the goal says for a fixed finding.
- `goals/145-details.md` facts, each TRUE on f34f8632: Ethereum 25 of 31 feeds without a recorded heartbeat; screens 25 h
  (`useChainlinkPrice.ts:336`, `:407`, and `:429`); server 60 min; 14 of the 25 publish 23-24 h; the site's "older than 60 min" sentence.
- `docs/feedback/docs-honest-claims-followups.md` feed table (read 2026-11-30) vs this branch's directory read (2026-12-04): the same 25
  Ethereum fallback feeds, 3600 s x10, 82800 s x2, 86400 s x12, PEPE not listed; Ethereum 31 and Arbitrum 15 rows equal. Base 19 rows vs 17:
  +1 cbETH-ETH exchange rate (read only by `useDepegCheck`, not a `resolveFeed` leg, so that recount skipped it), +1 `usdc-usd-svr` (no price
  path reads it, see Edge case). Its open item, the comments saying mainnet majors and stablecoins update hourly: the header is
  rewritten in ced7317e (`chainlink-feeds.ts:184-189`); the second one (`:218-222`, was "stablecoins (all 3600s, still omitted)") I found
  only while writing this section, after run 2, and corrected in 2e10c6c6 (comment only), which got its own run (run 3).
- These reads were done before the code (goal start, before compaction) and again at the end for this reconciliation (2026-12-04).

## Further reads (beyond the goal's list)
`src/lib/swap-selectors.ts`, `src/lib/calldata-recipient.ts`, `src/lib/defillama.ts` (`validateSwapPrice`), `src/lib/chains/registry.ts`,
`src/lib/chains/token-catalog.generated.ts`, `src/lib/adapters/shared.ts` (`getRpcUrlForChain`), `src/hooks/useDepegCheck.ts`,
`src/lib/price-monitor.ts`, `src/lib/eur-usd-feed.ts`, `src/app/api/fiat/eur-usd/route.ts`, `src/lib/order-engine/executor-feed-registry.test.ts`,
`src/ui/v2/__tests__/verification-checks-applied.test.ts`, `src/ui/v2/landing/landing.test.tsx`, `scripts/dca-feeds/directory.ts`,
`.github/workflows/ci.yml`, `vitest.config.ts`, Chainlink's three directory JSON files.

## Feedback — goal 145 (cf045b79, 6a02ea7a, ced7317e, 3f4c3139, 2e10c6c6)

### Edge case
- The adapter request on `/api/swap` still carries the caller's `srcDecimals` / `dstDecimals` (`swap/route.ts`, unchanged): only the price
  check ignores them. The price check now bounds a lie; the adapter inputs were out of scope.
- `orders/route.ts:975-976` stores the caller's token decimals; the keeper sends them to `/api/swap`, which no longer prices with them.
- One recorded heartbeat no price path reads: Base USDC/USD `usdc-usd-svr` `0x4581…9061` (the feed the Base OrderExecutor registers on chain).
  Kept; the check script compares it with the directory too (equal).
- Base ETH/USD `0x7104…Bb70` is not listed in the directory under its own address; it is matched through its on-chain `aggregator()`
  (`0x05c8…7bB0`, `eth-usd-shared-svr-2`). If Chainlink moves it to a new aggregator, the check reports `unpublished`.

### Concern
- The owner's rule moves limits both ways (E3). Server: 24 mainnet feeds from 60 min to 90 min, 34.5 h or 36 h (mainnet USDC can now be
  priced from a 34 h round). Screens: 14 mainnet daily feeds from 25 h to 34.5 h / 36 h; 10 hourly ones tighter, 25 h to 90 min. ADR-018's
  accepted risk and open question on long-heartbeat feeds now cover 14 more feeds (amendment 2026-12-04).
- `/api/v1/swap` now answers 409 `unpriced_ack_required` for a pair no oracle prices, and 400 / 422 as `/api/swap` does: keyed API callers
  meet these for the first time. No public API doc in this repo lists the v1 body; `unpricedAck` is documented only in the route header.
- Not changed, flat 60 min for every feed: `price-monitor.ts` (v1 conditional-order panel). Not a swap gate, not in the sentence: the EUR/USD
  display (`eur-usd-feed.ts`, 25 h). Keeper and on-chain `maxStaleness` untouched (Do NOT).
- The `chainlink-heartbeats` CI job fetches about 6 MB from reference-data-directory.vercel.app on each run (report-only).
- `tsx` is not in this worktree's `node_modules`: `npx --yes tsx` (as `npm run tokens:sync` does) ran it from the npx cache, present since
  2026-10-23; nothing was downloaded or installed this session.
- A public-node read of mainnet GRT/ETH failed once at block 26556875 and answered on a re-read (E3 "no read"): node behaviour, not code.

- The heartbeat check writes no file since 3f4c3139 (CodeQL js/http-to-file-access): regenerate
  `docs/Reports/CHAINLINK-FEED-HEARTBEATS.md` by redirecting the script's stdout; an unreadable directory exits 2 before printing, so a
  redirect then leaves an empty file (git checkout restores it).

### Test gap
- `token-decimals.test.ts` cannot fail by assertion on origin/main (the module is new); its proof is the route test and the mutant.

Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/swap-validation-price-age

---

# Round 2 (goal 145b, audit A116 round 1 at 3546d0fa: blocked 1C/1H)

Specification: `goals/145b-details.md` (BINDING). Merged origin/main 4bc9967e first (7b043ea9, ordinary signed merge, no conflict;
`product-claims.ts` and `constants.ts` auto-merged; `gen-claude-state --check` and `check-agents-parity` OK), then `npm ci` (exit 0).

## Owner answers (asked once, 2026-12-04; they supersede the goal text)
- S-1, a side that HAS a reference price (DefiLlama or Chainlink) but no server decimals: the spec's consent path (409, and
  `unpricedAck: true` executes unchecked) would move `unpricedAck` seeds from refused on main (422 PRICE_GUARD, deviation) to
  executable, which the same spec forbids. Owner: "Priced, no decimals = 422". Such a side answers 422 ORACLE_UNAVAILABLE whatever
  its value and ack (its value is unknown, so it is taken as above 10,000 USD; the existing body, whose text says "high-value
  swap", is unchanged). The consent path applies only when the side without decimals has no price on either source; there a
  valued other side above 10,000 USD is 422 ORACLE_UNAVAILABLE. A second branch test (both sides off-catalog and priced) flips
  from 409 to 422.
- S-2 scope: "Leave them, list as outside": the three display-only readers with no age check (v1 `OrderDashboard` LivePrice,
  v2 `OrdersTab` LivePrice, `useEthGasCost`), the EUR/USD display (its own owner rule) and the sequencer grace are listed with
  their rule and why they are outside; keeper and on-chain `maxStaleness` reported, not changed.

## Checklist (round 2)
- [x] 0. Merge origin/main, `npm ci`; read 145b, A116, 145, 145-details and the named sources; one question asked
- [x] 1. S-1: no server decimals fails closed (decision table), on-chain 0 accepted (0 to 36), test :139 flipped, five Auditor scenarios failing first on 2e10c6c6
- [x] 1b. Differential vs origin/main 4bc9967e, 1,200 seeds, truthful request decimals: no seed refused on main and executable here; every other class counted
- [x] 2. S-2: `price-monitor.ts:88` on getFeedStalenessSec, `getChainlinkPriceUSD` in price-age-agreement.test.ts; every reader listed
- [x] 3. S-3: the decimals read is aborted at its deadline (signal through rpcCall)
- [x] 4. Math.floor for 1.5 x heartbeat; 382 s / 383 s test for a 255 s heartbeat
- [x] 5. Mutants: no-decimals treated as fine, flat 60 minutes back, Math.round back (and the S-3 abort)
- [x] 6. One verify (`agent-verify.sh --codeql`) on the last code commit; evidence 1-5; push; compare link

## Evidence (round 2; tables R1-R5 in `fix-swap-validation-price-age.tables.md`)
1. S-1 (5595d5bd): `swap-checks.ts:180-190` (a priced side without server decimals: 422 ORACLE_UNAVAILABLE `:184`; an unpriced one with the other
   side above 10,000 USD: `:188`), `:207` consent, `:226` no price check without both decimals; `token-decimals.ts:28-29,102` (0 to 36),
   `chainlink.ts:742` `readErc20Decimals`. Decision table R1. Auditor's five (`route.no-decimals.test.ts`) 5/5 fail on 2e10c6c6 (1-4: 200; 5: 409).
2. `route.no-decimals.differential.test.ts`, 1,200 seeds against origin/main 4bc9967e (golden), truthful decimals: refused on main and executable
   here 0 (2e10c6c6: 40, all 422 PRICE_GUARD → 200); 671 with decimals on both sides identical; 529 with a side without: 173 same, 356 in 4 classes (R2).
3. S-2 (e7d587db): `price-monitor.ts:91` `getFeedStalenessSec(feedAddress)`; the monitor is the third reader of `price-age-agreement.test.ts` (400 seeds
   + 4 boundary tests); 5 tests fail on e1a00eaf and on 2e10c6c6. Of its 55 direct feeds 48 get a longer limit, 6 a shorter, 1 the same. Readers R3:
   4 on the one rule, 7 outside with the reason; keeper (600 s quote age) and V3 on chain (per-feed `maxStaleness`, else 300 s) reported, not changed.
4. S-3 (a6f8ff74): `chainlink.ts:251,260` signal to fetch, `token-decimals.ts:60-85` aborts at 2.5 s; 3 tests fail on 5595d5bd. Floor (e1a00eaf):
   `chainlink-feeds.ts:295`, Arbitrum USDC/USD priced at 382 s and refused at 383 s on screen, server and monitor; 5 tests fail on 2e10c6c6. Mutants
   (R4): 4 of 4 killed: no decimals fine 9 red, flat 60 min 5, Math.round 5, no abort 1.
5. CHANGED EXPECTATIONS: 7, CAPITALS in each file (R5). ONE verify on e7d587db (17:45:49Z, load 2.01; gate self-test 15.66 WAIT, 9.5 GO; no other run): RESULT PASS, suite 12624/0 (601 files), lint +0/+0, tsc, build, v1-css, parity 126, rpc-budget 36, codeql head 11 = base 11 (0 new). SHAs: code e7d587db, docs = the commit adding this line.
   `git diff --stat 2e10c6c6 e7d587db`: 98 files +3087 -685 (main merged in); round 2's own (7b043ea9..e7d587db): 22 files +907 -105. Compare:
   https://github.com/TeraHashAlpha/teraswap/compare/main...fix/swap-validation-price-age. NOT verified: a hostile token on a live node (fetch
   stubbed); the v1 panel in a browser; CI (not polled); keeper (untouched, no `--keeper`); the docs commit (ADR-018, FEEDBACK) is after the verify.

## Goal inputs check (round 2)
`goals/145b-details.md` §1 S-1: every bullet done (R1, the 0 to 36 bounds, :139 flipped, the five, the differential), with the owner's answer for a
priced side without decimals (above). §2 S-2: `:88` (now `:91`) on the rule, the agreement test, every reader listed (R3). §3: S-3 and Math.floor
done. A116 S-1, S-2, S-3 and the pre-existing Math.round: fixed. A116's other pre-existing items (the "(0h old)" text, the monitor reading
mainnet only, the v1 recipient and slippage, `runSwapChecks` outside a try, Velora's request decimals, `if (toAmount)`): not touched (own goals or
Do NOT), listed below where round 2 met them. ADR-018 "Consequences" said the monitor still applied a flat 60 minutes: corrected in the docs commit.

## Further reads (round 2, beyond the goal's list)
`src/lib/depeg-gate.ts`, `src/lib/price-quorum.ts`, `src/app/api/swap-price-tier/route.ts`, `src/hooks/useEthGasCost.ts`,
`src/components/OrderDashboard.tsx`, `src/ui/v2/orders/OrdersTab.tsx`, `src/lib/chains/sequencer-check.ts`, `src/lib/eur-usd-feed.ts`,
`src/config/eur-usd-feed.json`, `src/lib/price-monitor.test.ts`, `scripts/chainlink-heartbeats/check.ts` and `lib.ts`,
`contracts/order-engine/executor/price-sources.js`, `order-floor.js`, `contracts/order-engine/TeraSwapOrderExecutor.sol`, `TeraSwapOrderExecutorV3.sol`,
`docs/ADR/ADR-018-feed-self-identification.md`.

## Feedback — goal 145b (5595d5bd, a6f8ff74, e1a00eaf, e7d587db)

### Concern
- Visible text unchanged (Do NOT): the 422 body says "high-value swap" also for a small trade refused for a priced side without decimals (owner
  accepted); the 409 body says neither token has coverage also when one side has a price.
- Keeper: ORACLE_UNAVAILABLE counts as infrastructure (ADR-026) where main answered PRICE_GUARD (an order miss) for 166 differential seeds (R2).
  Keeper orders use catalog tokens, whose decimals always resolve, so this is not reachable for them today.
- `computeTokenAmountUsd` makes its own `fetchErc20Decimals` read for the server Chainlink leg, with no deadline and no abort (pre-existing;
  S-3 covers the `token-decimals.ts` read only).
- S-2 accepts older prices in the v1 monitor on 48 of 55 direct feeds (up to 36 h, inside each feed's published heartbeat x 1.5), as the screens
  and the server already do; the monitor only shows a price and pre-fills a trigger.
- `getTokenPriceUSD` (`price-monitor.ts:110`) passes no chain id, so the v1 panel prices every token from mainnet feeds (A116 pre-existing;
  CLAUDE.md asks for chain-aware pricing). Not changed here.
- A second age rule remains in `src/`: `price-quorum.ts` drops any quote older than 600 s (keeper parity, ADR-024), after the one rule. The visible
  sentence speaks of Chainlink prices being rejected past 1.5 x the heartbeat; the price tier (`/api/swap-price-tier`) counts a Chainlink price
  between 600 s and that limit as absent. For the Architect: in or out of the sentence's scope.

# Round 3 (goal 145c, audit A116b at 3d64d75a / code e7d587db: 0C/0H approved)

## Owner answers (asked 2026-12-04, and once more 2026-12-07 for a second premise found by measuring; they supersede the goal text)
1. Item 2 (R2-2, the 409 sentence) is DROPPED: both differential goldens hold main's old sentence (167 and 9 records), so the
rewording turns 3 tests in 2 files red (measured on Node 22, then restored). `swap-checks.ts` stays as audited; R2-2 stays open.
2. "12 significant digits" alone cannot pass on both Nodes (deviations are a subtraction of nearly equal numbers; seed 108 is 1.9e-16 on Node 22 and 0 on Node 26). Chosen: 12 digits, and `deviation` / `oracleDeviation` also within 1e-12.

## Checklist (round 3)
- [x] origin/main has not moved (4bc9967e is the merge-base): no merge. `npm ci` under Node v22.23.5.
- [x] R2-1: floats compared to 12 significant digits (+ 1e-12 for the two deviations); golden regenerated on Node 22 from main 4bc9967e
- [x] R2-1: both tests green on Node 22 and the default node; mutant proofs
- [x] R2-2: dropped (owner)
- [ ] verify on Node 22, evidence, push

## Evidence (round 3, code c3efdcac)
1. R2-1: `route.no-decimals.differential.test.ts:209-225` (`floatsAgree`, `sameAnswer`, used at :273 and :291) and `route.differential.test.ts:235-251` (used at :267). THE FORM OF THIS COMPARISON CHANGED (was byte for byte): a float field matches at 12 significant digits, `deviation`/`oracleDeviation` also within 1e-12, because a runtime `10 ** n` is one bit off on Node 20/22 and exact on 26; status, code, headers, every other field and key order stay exact; the safety test is untouched. Golden rewritten on v22.23.5 by running the file in the main checkout 4bc9967e: 17 records differ from the Node 26 golden, 0 in a status or non-float field; 4 differ beyond 12 digits (seeds 108, 700, 784, 1145; all about 2e-16 absolute). Both files 5/5 on v22.23.5, v26.13.1 (default) and v20.20.2. Mutants on Node 22, RED: status 200 to 409 and 422 to 200, code + "X", `toAmount` + "1", `error` + "!", `content-type` changed, float key removed, `oracleDeviation` + 1e-9, every `oraclePriceIn` x (1+1e-9), `estimatedValueUsd` x (1+1e-9); GREEN: `oracleDeviation` + 1e-13, every `oraclePriceIn` x (1+1e-13), `estimatedValueUsd` x (1+1e-13). Other stored-value float comparisons on this branch: only `route.differential.test.ts` + its golden (fixed the same way); the rest compare integers (`Math.floor`), echoed inputs (`slippage` 0.5) or two live results (`chainlink.test.ts:538`, `:599`).
2. R2-2: DROPPED by the owner, so there is no before/after and no test changed. The sentence is in `swap-checks.ts:214` and in the two goldens (main's answers) only; no file under `src/hooks`, `src/components` or `src/ui/v2` holds it, and all three `/api/swap` callers (`useSwap.ts:773`, `:1002`, `useSplitSwap.ts:474`) catch the 409 and park in idle with no message. R2-2 stays open.
3. `git diff --stat e7d587db..HEAD -- src`: 3 files, +58 -4: two test files and one golden (`route.no-decimals.differential.golden.json`); no non-test file under `src/`; `src/lib/swap-checks.ts` has no change.

## Feedback — goal 145c (c3efdcac)

### Test gap
- The "counted class" test of `route.no-decimals.differential` compares only status and code for a seed that differs from main by design, so a float stored for such a seed (e.g. record 22) is never read: mutating it stays green. Not a fault of this change; the floats that matter sit in the seeds it does compare.

### Concern
- The two near-zero deviations are the reason for the 1e-12 floor; any future golden that stores a deviation computed from a difference of nearly equal numbers needs the same rule.

## Verify (round 3)
4. `scripts/agent-verify.sh --codeql`, ONE run, started 2026-12-07 18:29:29Z with `node -v` = v22.23.5 first on PATH, loadavg `{ 4.00 3.65 3.10 }` (gate `awk '$2+0 < 10'` tested first: 15.66 closed, 9.5 open, 10.00 closed, 9.99 open), on 4013d7bf (docs only on top of the last code commit c3efdcac; origin/main still 4bc9967e, no merge): RESULT PASS. suite 12624 passed, 0 failed, 601 files; lint-delta +0 errors +0 warnings; tsc 0 errors; build ok; v1-css OK; v1v2-parity 126/0; rpc-budget 36/0; codeql head 11, base 11, new 0 (pack 2.5.0, CLI 2.27.5). keeper not requested. Code SHA c3efdcac; this docs commit is the second SHA. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/swap-validation-price-age. NOT verified: CI (not polled, owner reads it); R2-2 is not fixed (dropped by the owner); no PR action taken.
