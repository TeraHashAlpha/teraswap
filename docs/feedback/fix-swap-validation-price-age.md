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
- [x] Verify: run 1 (ced7317e) red on one CodeQL alert in my script, fixed (3f4c3139); run 2 (3f4c3139) PASS. Compare link below

## Evidence
1. SEC-11 (f34f8632: `v1/swap/route.ts` calls neither `isKnownSwapSelector` nor `validateSwapPrice`): `src/lib/swap-checks.ts:63` `runSwapChecks`,
   called by `swap/route.ts:224` and `v1/swap/route.ts:521`; `swap-checks.parity.test.ts` (3, 300 seeded scenarios) 3/3 fail on f34f8632. SEC-12
   (f34f8632 `swap/route.ts:72-73,298-299,351-352` priced with request decimals): `token-decimals.ts:64`, `swap-checks.ts:98-105,179`;
   `swap/route.decimals.test.ts` 8/8 fail on f34f8632, `token-decimals.test.ts` (9) fails there at import (no module). Price age:
   `chainlink-feeds.ts:232-257` (24 heartbeats), `:276-292` (one rule), `chainlink.ts:376`, 25 h gone from `useChainlinkPrice.ts` (3), `useDepegCheck.ts:127-128`;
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
5. `agent-verify.sh --codeql`, two runs. Run 1 on ced7317e (load 4.48): all PASS but codeql FAIL, 1 new alert, js/http-to-file-access at
   `scripts/chainlink-heartbeats/check.ts:41` (my `--write`); fixed in 3f4c3139 (no file write, plain-format directory text, +1 test). Run 2 on
   3f4c3139 (load 2.16, last code commit): RESULT PASS, suite 12623/0, lint +0/+0, tsc, build, v1-css, parity 126, rpc-budget 36, codeql head 11 = base 11.
   NOT verified: the four pages in a browser; CI (not polled; job `chainlink-heartbeats` never ran on GitHub); keeper (untouched, `--keeper` not run).

## Further reads (beyond the goal's list)
`src/lib/swap-selectors.ts`, `src/lib/calldata-recipient.ts`, `src/lib/defillama.ts` (`validateSwapPrice`), `src/lib/chains/registry.ts`,
`src/lib/chains/token-catalog.generated.ts`, `src/lib/adapters/shared.ts` (`getRpcUrlForChain`), `src/hooks/useDepegCheck.ts`,
`src/lib/price-monitor.ts`, `src/lib/eur-usd-feed.ts`, `src/app/api/fiat/eur-usd/route.ts`, `src/lib/order-engine/executor-feed-registry.test.ts`,
`src/ui/v2/__tests__/verification-checks-applied.test.ts`, `src/ui/v2/landing/landing.test.tsx`, `scripts/dca-feeds/directory.ts`,
`.github/workflows/ci.yml`, `vitest.config.ts`, Chainlink's three directory JSON files.

## Feedback — goal 145 (cf045b79, 6a02ea7a, ced7317e, 3f4c3139)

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
