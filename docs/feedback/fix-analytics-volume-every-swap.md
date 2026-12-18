# Feedback: fix/analytics-volume-every-swap (goal 183)

Owner decision of 2026-12-18: every confirmed swap counts in the Analytics volume, whatever the token, at a real price.
Specification (binding): `~/Desktop/teraswap-architect-pack/goals/183-details.md`. This branch gets an Auditor: the owner opens the PR as Draft.

## Task checklist

- [x] Commit 1: measure, change nothing (this file, the table below)
- [x] Commit 2: the page's rule in one function (`in` USD, else `out` USD, else the table until the script has run), `unpricedTradeCount` and `estimatedTradeCount`
- [x] Commit 3: a second price at confirmation (DefiLlama, by chain and address, confidence at least 0.9, at most 1 hour old, 3 times cap)
- [x] Commit 4: `scripts/swaps/backfill-usd.ts` for the owner (dry run by default, `APPLY=1` fills only empty values) and its runbook section
- [x] Commit 5: tests (each proven to fail without its change)
- [x] `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit, Node 22, load gate (run 2 PASS; run 1 found one defect of mine, fixed)
- [x] This file final (evidence 1 to 5), commit, push, compare link, stop

## Premises of the goal text that did not match the repository

1. `docs/ADR/ADR-029-*` does not exist on origin/main (`1a2fd63f`): `docs/ADR/` ends at `ADR-027-basket-dca-three-orders.md`. ADR-029 is cited by number in code and comments (`src/lib/swap-log/confirm.ts`, `src/app/api/analytics/route.ts`) and in `docs/feedback/fix-swap-log-verified-on-chain.md`, but its text is not in this tree. The rules this goal must keep (8.2 and 9.2: an ETH-in router row, USD only when the out side is worth between half and twice, the in side stored as the smaller; 9.1: a row main stored for a transaction is read-only) were taken from the comments of `confirm.ts` and `route.ts`, which quote them. Nothing in this branch edits or relies on the ADR text itself. Owner: if the ADR file lives on an unmerged branch, the Auditor should read it there.
2. The command guard refused one command of this session: a scratch vitest file, written by a shell heredoc, that would have run the page's real code over the twelve rows. Reason given: raw-text scan, "push :" appears in the command text (the file held an array `push` call). As the goal says, that step was stopped and not reworded. The twelve rows below are worked out by hand from the code instead (commit 1 is "from the code only"); the "after" figures come from the commit 5 tests, which run through vitest.

## Feedback: commit 1, measurement (no code changed)

Sources read: `src/app/api/analytics/route.ts`, `src/lib/swap-log/confirm.ts`, `src/lib/swap-log/public-filter.ts`, `src/lib/swap-log/symbols.ts`, `src/lib/chainlink.ts` (`computeTokenAmountUsd`, `fetchHistoricalPrice`), `src/lib/defillama.ts`, `scripts/swaps/verify-stored-swaps.ts`, and, only to answer "why no feed on Base", `src/lib/chains/chainlink-feeds.ts` with `src/config/dca-feed-registrations.json`.

### How the server fills the two columns today (`confirm.ts` `recordFound`)

`usdOfSide` prices a derived side with `computeTokenAmountUsd` only (Chainlink price times the ERC-20 `decimals()` read; native ETH is priced as the chain's wrapped native). It returns `null` when the token has no feed, a feed leg is stale or misidentified, the sequencer is down, or `decimals()` cannot be read. Both columns are written, each on its own: `amount_in_usd` from the sold side, `amount_out_usd` from the bought side. Only an ETH-in `router` row is treated differently (ADR-029 8.2 and 9.2, `ethInUsd`).

The page (`swapToEvent`) reads `amount_in_usd` only. If that is not above 0 it takes 0 for an ETH-in router row whose USD was withheld, else `estimateUsdValue(amount_in, token_in_symbol)` from the typed `APPROX_PRICES` table (symbol keyed, 0 for a symbol not in the table, 18 decimals for a symbol not in `TOKEN_DECIMALS`). `amount_out_usd` is never read by the page.

### Table: each kind of row, what the server stores, what the page adds today

| Kind of row | `amount_in_usd` | `amount_out_usd` | Page adds today |
|---|---|---|---|
| ERC-20 with a Chainlink feed sold (any kind) | stored, from the feed | stored if the bought side has a feed, else null | the stored `amount_in_usd` |
| ERC-20 without a feed sold, for a token with one | null: the sold side has no price | stored | the table's guess for the sold symbol, or 0 if the symbol is not in the table. The bought side's stored value is ignored |
| Neither side has a feed | null | null | the table's guess for the sold symbol, or 0 |
| Native ETH sold through the FeeCollector (`verified_kind` `fee_collector`) | stored (ETH priced as the wrapped native, which has a feed) | stored if the bought side has a feed | the stored `amount_in_usd`; if the bought side was not pricable the in side is still stored |
| Native ETH sold through a router direct (`verified_kind` `router`, `token_in` native) | `min(in, out)` when both sides are priced and the smaller is at least half the larger, else null | the out value in the same case, else null | stored value, or 0 when withheld (`ethInUsdWithheld`): the table is deliberately not used |
| Rows written before ADR-029 (no `verified_kind`) | not derivable from the files this goal allows reading (the old writer is `/api/log-swap`, not read here); the page treats them "as before" | same | the stored in value if above 0, else the table's guess |
| Order execution (`order_executions`, DCA, limit, stop-loss) | no column: the route selects `id, created_at, tx_hash, amount_in, amount_out, status, order_id` and the parent order, no USD column; `amount_out` is `'0'` because the keeper does not parse logs | no column | the table's guess for the sold symbol over the per-chunk raw amount (`orders.amount_in / dca_total`), else 0. Always an estimate today |
| Pending, failed, abandoned | not read: the page filters `status = confirmed` | not read | 0, and not a trade |

The second source (DefiLlama) is not read anywhere on this path today: `defillama.ts` is used for the swap-time price guard (`validateSwapPrice`) and `swap-checks.ts`, never by confirmation.

### Why "UNI sold for ETH" (2026-12-16 12:16, on Base) stored no `amount_in_usd`

`computeTokenAmountUsd(UNI, amount, 8453)` calls `fetchChainlinkPriceRaw`, which starts with `resolveFeed`; for chain 8453 that reads the Base token-to-feed map, which is the hand-written Base entries plus the enabled rows of `src/config/dca-feed-registrations.json`. The enabled Base rows are USDC, WETH, AERO, COMP, EURC, MORPHO, USDT, VIRTUAL, YFI, ZRO, cbBTC, cbETH, AAVE, LINK, USDS, VVV: no UNI. (UNI has an enabled feed row on Arbitrum.) `resolveFeed` therefore answers null, `fetchChainlinkPriceRaw` returns null, `computeTokenAmountUsd` returns null, and `usdOfSide` stores null for the sold side. The bought side, ETH, is priced as the Base wrapped native, which has a feed, so `amount_out_usd` is very likely stored for that row; the owner's read does not include that column, so it is not measured. The page ignores it and adds the table's guess for UNI.

### The twelve rows of the details file: what the page adds today

UNI on the table: 12 USD. Raw amounts divided by 10^18 unless stated. Stored values are the owner's.

| # | Row (UTC) | Status | Stored `amount_in_usd` | Page adds today | Why |
|---|---|---|---|---|---|
| 1 | 2026-12-18 10:02 USDC to SKY | pending | null | 0, not a trade | filtered out |
| 2 | 2026-12-18 09:53 SKY to 0x5086...0c72 | confirmed | null | 0 (a trade) | SKY not in the table: price 0 |
| 3 | 2026-12-16 12:16 UNI to ETH | confirmed | null | 21.67 | 1.806217274955688211 UNI times 12 (the table); the ETH received is ignored |
| 4 | 2026-12-16 12:15 ETH to UNI | confirmed | 6.87 | 6.87 | stored |
| 5 | 2026-12-12 20:42 EURCV to USDC | confirmed | null | 0 (a trade) | EURCV not in the table (and read as 18 decimals) |
| 6 | 2026-12-12 15:09 ETH to USDC | pending | null | 0, not a trade | filtered out |
| 7 | 2026-12-11 21:15 ETH to USDC | pending | null | 0, not a trade | filtered out |
| 8 | 2026-12-11 21:09 ETH to USDC | pending | null | 0, not a trade | filtered out |
| 9 | 2026-12-11 07:53 USDC to USDT | confirmed | 99.98 | 99.98 | stored |
| 10 | 2026-12-10 09:04 0x5086...0c72 to SKY | confirmed | null | 0 (a trade) | the symbol is the short address label: not in the table |
| 11 | 2026-12-08 10:16 SKY to USDC | pending | null | 0, not a trade | filtered out |
| 12 | 2026-12-07 17:59 ETH to SKY | confirmed | 402.41 | 402.41 | stored |

Sum for the twelve rows: 530.93 USD, of which 509.26 is stored and 21.67 is the typed table. Confirmed rows: 7 (rows 2, 3, 4, 5, 9, 10, 12); three of them add 0 (2, 5, 10), one adds only the table's guess (3). The owner's production read (16 rows of 116 confirmed rows have a stored value, 3 567.11 USD, against a page total of 23.6K) means about 20.0K of the page's volume is the typed table, order executions included (not separable from the owner's read).

### Findings recorded at commit 1

- Order executions never carry a stored USD value. After the script of commit 4 has run for swaps, the typed table is still the only valuation of DCA, limit and stop-loss fills. Removing it later (named out of scope by the goal) would take every execution to 0. Not changed by this goal.
- `fetchHistoricalPrice` (the first source's historical helper) is present but accepts a round "within 50% of the target age" and reads at most 16 rounds: for a row weeks old it can return a price days away. It cannot meet the 1 hour rule of commit 4 as it is; see commit 4.

## Feedback: commit 2, the page's rule in one function

- `swapVolume(row)` in `src/lib/swap-log/volume.ts` is the rule; the route calls it for swaps and `executionVolume` for order executions. Order: stored `amount_in_usd` above 0; else an ETH-in router row whose USD was withheld adds 0 and nothing else is tried (ADR-029 8.2 kept exactly); else stored `amount_out_usd` above 0; else the typed table (until the script has run); else 0. A stored value that is not finite (NaN, Infinity, text) is "no value" now; before, an `Infinity` would have been added to the totals.
- The typed table (`APPROX_PRICES`) moved with its helpers from the route to `volume.ts` and is marked there TO REMOVE. It is not deleted (the goal says it goes in a later change).
- The fee keeps its rule (`fee_collected` times 0.1% of the volume), now on the new value.
- `dashboard.unpricedTradeCount` (counted trades that add 0) and `dashboard.estimatedTradeCount` (counted trades valued by the table) are all-time counters over the events the totals count, after the de-duplication by transaction hash. Decision to confirm with the Auditor: they include order executions, not only `swaps` rows, because executions are valued only by the table and the owner needs that number before deleting it (see the finding in commit 1).
- Order executions store no USD value (the route selects none), so they keep the table's estimate; nothing in this goal can fill them.
- CHANGED EXPECTATION: `src/app/api/swaps-readers.differential.test.ts`, reader `GET /api/analytics`, flag OFF and the flag-value loop. The golden (main's answer, `5465ceb0`) is unchanged; the test now removes exactly the two new keys before the byte comparison and asserts their values (12 and 0: the seed prices every swap, the 12 executions are estimate-only). Every other reader and every other byte stay pinned.
- Other tests: `src/app/api`, `src/lib/swap-log`, `src/ui/v2/analytics` run green (113 files, 2048 tests, 1 skipped as before).

## Feedback: commit 3, a second price at confirmation

What changed (`confirm.ts` is the only verification file touched, and only in how a side is priced and stored):

- `usdOfSide` asks the first source (`computeTokenAmountUsd`, Chainlink) as before. Only when it answers null (no price) is the second source asked: `secondSourceUsd` in `src/lib/swap-log/second-price.ts`. A first-source value that fails the finite / not negative / under 1e15 check is a refused price, not a missing one, and is NOT sent to the second source.
- The second source is DefiLlama, by chain slug (`getChainConfig(chainId).slug`) and token ADDRESS, never by symbol; native ETH is priced as the wrapped native, as before. `fetchDefiLlamaPriceChecked` (new, in `defillama.ts`) accepts an answer only when: the response key equals `<slug>:<address>` (case ignored, exactly one such key); `price` is a finite number above 0; `confidence` is a number present in the answer, from 0.9 to 1 (the field is `confidence`; the existing `fetchDefiLlamaPrice` defaults it to 1 when missing and accepts 0.5, which is why it is not reused); `timestamp` is a number present in the answer, at most 3 600 s older than now and at most 300 s ahead (clock skew). Beyond the goal's list, `secondSourceUsd` also requires the chain's own `decimals()` (1 to 30, the first source's read) and refuses the side when the answer states different `decimals`. The cap (under 1e15, not negative, finite) and the cents rounding stay in `usdOfSide`, one rule for both sources. No cache: a stored value must not be a cached one.
- The 3 times rule (`capTradeUsd`, `src/lib/swap-log/usd-rules.ts`): both sides priced, by any source, and the in side more than 3 times the out side: the stored `amount_in_usd` becomes the out value; `amount_out_usd` stays as priced; one line `[log-swap] usd_capped_to_smaller_side chain=<id>` (fixed words and the chain id, no wallet, hash or amount). It does not apply to an ETH-in router row, whose own rule (ADR-029 8.2 and 9.2: both sides within a factor of 2, in stored as the smaller) is stricter and is unchanged. When the OUT side is the larger one the in side is already the smaller and is stored as priced.
- Test isolation: `src/test-utils/setup.ts` now mocks `@/lib/swap-log/second-price` for every test file so no test reaches DefiLlama by accident; with it, every existing confirmation test answers exactly as before (null from the second source). A test that wants the second source mocks it or imports the real one with its dependencies handed in.

What it changes for the security trackers that read the same values (`runTrackers`, thresholds untouched: `LARGE_TRADE_USD` 50 000, `ORACLE_DEVIATION_WARN` 0.02):

- `trackOracleUnavailable` (fires for a side with an amount and no USD): fewer events. Every side the second source prices stops raising it; a token nobody prices still raises it.
- `trackLargeTrade` (trade value `amount_in_usd ?? amount_out_usd` at or above 50 000): a trade of a token no source priced before had value 0 and could never trip it; now it can, which is the point. The 3 times rule bounds the value to 3 times the smaller side when both sides are priced, so one inflated price on one side cannot create a large trade by itself. A one-sided trade priced only by the second source has no such cross-check (it needs a confidence of at least 0.9 from DefiLlama).
- `trackOracleDeviation` (deviation of the two sides as priced, at or above 2%, computed BEFORE the cap as in A107 R4-1): new events are possible on rows that had a side unpriced before (for example UNI sold for ETH on Base): the deviation then compares Chainlink on one side with DefiLlama on the other, and the two sources can differ by more than 2% for a thin token. Expect some of these to describe source disagreement and not a bad swap. The wallet-activity line is unchanged.
- Cost: a side with no first price now waits for at most one DefiLlama read (3 s timeout, in parallel with the on-chain `decimals()` read, and both sides run in parallel). `confirmSwap` is bounded by the route's `maxDuration`, which this goal did not read; 3 s extra is inside the 20 s chain-search budget's spirit but is not measured here.

## Feedback: commit 4, the owner's script

- `scripts/swaps/backfill-usd.ts` (thin CLI) and `scripts/swaps/backfill-usd-lib.ts` (the logic, price read and database injected), runbook `docs/Runbooks/BACKFILL-SWAP-USD.md`. Dry run by default; `APPLY=1` writes. Environment by name only (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `RPC_URL_<chain id>` for `decimals()`); the script never prints a value of any of them. It selects no wallet and no transaction hash column, so neither can be printed. Symbols and raw amounts, which are database text, go through `forLog` before they are printed.
- A candidate is a confirmed row with BOTH USD columns null. Each write is one update conditioned on `status = confirmed` AND both columns still null, writing only the columns it priced, in batches of 20: a value stored meanwhile is never overwritten (counted as "changed meanwhile"), and a second run finds the filled rows no longer empty.
- Prices are read at the row's `created_at` from DefiLlama's historical endpoint (`searchWidth=1h`) under the same acceptance rule as confirmation (exact key, confidence at least 0.9, data point within 1 hour of the row's time either side, finite price), then `cleanUsd` and `capTradeUsd`, shared with `confirm.ts`.
- Not used: the first source's historical helper `fetchHistoricalPrice`. The goal says "if the repo already has a helper": it has one, but it accepts a round "within 50% of the target age" and reads at most 16 rounds, so for a row weeks old it can answer with a price days away; it cannot meet the 1 hour rule. Owner: say so if you want it as a first attempt with a 1 hour check on the round's own timestamp (it also costs up to 16 RPC reads per side).
- Judgment calls to confirm: (a) an ETH-in router row is never filled (ADR-029 8.2 gives it no USD when withheld, the page adds 0 for it, and "stays exactly as it is"); it is listed as `left=eth_in_router_rule`. (b) `created_at` is the row's time, not the block time; a row confirmed through a claim long after the swap can be priced at the wrong day by the gap. (c) If a stored value is 0 on both sides (a dust-priced out side, after the 3 times rule), the page's rule "above 0" falls through to the typed table until the table is removed.
- Security review note (automated, on the commit): a trade with ONE side priced, and only by the second source, has no cross-check and no 3 times rule. This is what the goal asks for ("a token nobody prices stays null", otherwise counted at a real price) and is the case the confidence, freshness and exact-address rules guard. Evidence 4 says what it could gain.

## Feedback: commit 5, tests, and the proof that each one fails without its change

New test files (all run in the normal vitest include set): `src/lib/swap-log/volume.test.ts`, `src/app/api/analytics/route.volume.test.ts`, `src/lib/defillama.checked.test.ts`, `src/lib/swap-log/second-price.test.ts`, `src/lib/swap-log/confirm.second-price.test.ts`, `scripts/swaps/backfill-usd.test.ts`, and the shared fixture `src/lib/__fixtures__/analytics-volume-twelve-rows.ts` (the twelve rows: the owner's real stored values, everything else made up and labelled so).

How each was proven: a harness planted ONE mutation at a time in the committed source (the change the test is for, removed or bent), ran the new tests together with the existing swap-log, analytics and differential tests, recorded whether anything failed, and restored the file from git. The baseline (no mutation) passed. 69 mutations; a test that still passed with its change removed is a finding, so each survivor was fixed before the next run.

- First run: 66 applied, 63 killed. S3 (decimals above 30 accepted) SURVIVED: the "answer states other decimals" guard hid the 1 to 30 range check, so the test did not isolate it. The test now gives an answer with no decimals and decimals 0, 31 (refused) and 1, 30 (accepted); S3 is killed. B17 and B20 were not applied (a wrong indentation in my mutation text, not a code finding); corrected and rerun, both killed.
- Final: 69 of 69 killed, 0 survived.

| id | file | mutation planted | result (tests failing) |
|---|---|---|---|
| V1 | `volume.ts` | the bought side's stored value is never used | killed (8) |
| V2 | `volume.ts` | the ETH-in router withheld rule is gone | killed (2) |
| V3 | `volume.ts` | the withheld rule is tried AFTER the bought side | killed (1) |
| V4 | `volume.ts` | a stored Infinity counts | killed (1) |
| V5 | `volume.ts` | a table-valued swap is not marked as an estimate | killed (4) |
| V6 | `volume.ts` | an execution is not marked as an estimate | killed (8) |
| V7 | `volume.ts` | the sold side's stored value is never used | killed (16) |
| R1 | `analytics/route.ts` | executions have no basis (not counted) | killed (7) |
| R2 | `analytics/route.ts` | a stored bought-side value counts as an estimate | killed (3) |
| R3 | `analytics/route.ts` | swaps always report basis in | killed (2) |
| R4 | `analytics/route.ts` | unpriced trades are counted as estimated | killed (3) |
| R5 | `analytics/route.ts` | the fee rule changes | killed (7) |
| D1 | `defillama.ts` | confidence floor 0.5 instead of 0.9 | killed (1) |
| D2 | `defillama.ts` | confidence above 1 accepted | killed (1) |
| D3 | `defillama.ts` | missing confidence and timestamp are defaulted | killed (2) |
| D4 | `defillama.ts` | no age limit | killed (1) |
| D5 | `defillama.ts` | no limit on a future timestamp | killed (2) |
| D6 | `defillama.ts` | key matched by address only (any chain) | killed (1) |
| D7 | `defillama.ts` | two matching keys accepted | killed (1) |
| D8 | `defillama.ts` | a price of 0 accepted | killed (1) |
| D9 | `defillama.ts` | no check of the address and slug before the request | killed (1) |
| D10 | `defillama.ts` | the address is not lowercased in the request | killed (2) |
| D11 | `defillama.ts` | no search width on the historical read | killed (1) |
| D12 | `defillama.ts` | no check of the time | killed (1) |
| S1 | `second-price.ts` | an answer with other decimals is accepted | killed (1) |
| S2 | `second-price.ts` | no check of the token and amount | killed (1) |
| S3 | `second-price.ts` | decimals above 30 accepted | killed (1) |
| S4 | `second-price.ts` | the fractional part is dropped | killed (1) |
| S5 | `second-price.ts` | a zero amount is no price | killed (1) |
| S6 | `second-price.ts` | the chain id instead of the slug is asked | killed (1) |
| S7 | `second-price.ts` | the time is not passed | killed (1) |
| S8 | `second-price.ts` | an unknown chain is asked as ethereum | killed (2) |
| C1 | `confirm.ts` | the second source is never asked | killed (5) |
| C2 | `confirm.ts` | the second source is always asked | killed (6) |
| C3 | `confirm.ts` | a refused first-source value falls through to the second | killed (1) |
| C4 | `confirm.ts` | a throwing second source breaks the confirmation | killed (1) |
| C5 | `confirm.ts` | native ETH is asked as the placeholder | killed (16) |
| C6 | `confirm.ts` | no 3 times rule | killed (4) |
| C7 | `confirm.ts` | an ETH-in router row uses the 3 times rule instead of its own | killed (5) |
| C8 | `confirm.ts` | the log line carries the wallet | killed (1) |
| C9 | `confirm.ts` | no log line | killed (1) |
| C10 | `confirm.ts` | the deviation alert sees the capped values | killed (3) |
| C11 | `confirm.ts` | no usability check on a priced side | killed (4) |
| U1 | `usd-rules.ts` | ratio 4 | killed (1) |
| U2 | `usd-rules.ts` | ratio 2 | killed (2) |
| U3 | `usd-rules.ts` | capped but the in side is not replaced | killed (5) |
| U4 | `usd-rules.ts` | a negative value is stored | killed (1) |
| U5 | `usd-rules.ts` | a value at the cap is stored | killed (3) |
| U6 | `usd-rules.ts` | no rounding to cents | killed (6) |
| B1 | `backfill-usd-lib.ts` | a row with ONE value is a candidate | killed (9) |
| B2 | `backfill-usd-lib.ts` | the status of a returned row is not checked | killed (1) |
| B3 | `backfill-usd-lib.ts` | the write does not require status confirmed | killed (2) |
| B4 | `backfill-usd-lib.ts` | the write does not require the in column empty | killed (2) |
| B5 | `backfill-usd-lib.ts` | the write does not require the out column empty | killed (2) |
| B6 | `backfill-usd-lib.ts` | no batches | killed (1) |
| B7 | `backfill-usd-lib.ts` | an ETH-in router row is priced | killed (1) |
| B8 | `backfill-usd-lib.ts` | no 3 times rule in the script | killed (1) |
| B9 | `backfill-usd-lib.ts` | no usability check in the script | killed (5) |
| B10 | `backfill-usd-lib.ts` | priced now, not at the row's time | killed (1) |
| B11 | `backfill-usd-lib.ts` | database symbols printed raw | killed (1) |
| B12 | `backfill-usd-lib.ts` | the wallet is read | killed (1) |
| B13 | `backfill-usd-lib.ts` | a dry run writes | killed (1) |
| B14 | `backfill-usd-lib.ts` | a failed read stops the run | killed (1) |
| B15 | `backfill-usd-lib.ts` | only the first page is read | killed (1) |
| B16 | `backfill-usd-lib.ts` | the id is not shortened | killed (1) |
| B17 | `backfill-usd-lib.ts` | native ETH is asked as the placeholder in the script | killed (1) |
| B18 | `backfill-usd-lib.ts` | unconfirmed rows are read | killed (3) |
| B19 | `backfill-usd-lib.ts` | a row with no price is written empty | killed (3) |
| B20 | `backfill-usd-lib.ts` | a null out value is written | killed (3) |

Not covered by a mutation (stated, not hidden): the `src/test-utils/setup.ts` mock of `second-price` is protective, not asserting (without it the old tests would reach DefiLlama; it has no behaviour to pin). The 5-minute future allowance of a current read is pinned by D5 with a case at 300 and 301 s.

CHANGED EXPECTATION (commit 2, named again here): `src/app/api/swaps-readers.differential.test.ts`, the `/api/analytics` reader, now removes the two new counters before the byte comparison against main's recorded answer and pins their values (12 and 0). Nothing else in an existing test was changed: the existing swap-log, log-swap, analytics and script tests pass as they were.

One more commit on the branch that is not one of the five: `1b49165d` (commit 4 follow-up): the script asks the wrapped native by its lowercase address (the registry returns it checksummed). It was found by the commit 5 tests and is its own commit because commit 4 could not be amended.

## Evidence (goal 183)

### 1. Commit 1's table

The full table, the twelve rows and the reason for "UNI sold for ETH on Base" are in "Feedback: commit 1" above. In one screen: the server stores `amount_in_usd` and `amount_out_usd` each from its own side's Chainlink read (null when that side has no price); an ETH-in router row stores both or neither (ADR-029 8.2, 9.2); an order execution stores no USD at all. The page read only `amount_in_usd`, then the typed table: so a sold token without a feed (UNI on Base, SKY, EURCV, an unlisted token) added the table's guess or 0 even when the bought side was priced and stored. UNI sold for ETH on Base stored no `amount_in_usd` because the Base token-to-feed map (the hand-written entries plus the enabled rows of `src/config/dca-feed-registrations.json`) has no UNI.

### 2. The twelve rows: what the page adds, before and after

Stored values of rows 4, 9 and 12 are the owner's. Everything else is made up (row 3's ETH received 6.30; the prices of the script run), and says so in `src/lib/__fixtures__/analytics-volume-twelve-rows.ts`. "After commit 2" is the page's new rule on the stored data; commit 3 changes only swaps confirmed from now on (a priced side at confirmation); the old rows change only when the owner runs the script (last column, the made-up prices of the fixture).

| # | Row | Before | After commit 2 | After the script (made-up prices) |
|---|---|---|---|---|
| 1 | USDC to SKY, pending | not read | not read | not read |
| 2 | SKY to 0x5086...0c72 | 0 | 0 (counted, unpriced) | 1 093.33 |
| 3 | UNI to ETH (Base) | 21.67 (the table) | 6.30 (the stored ETH received) | 6.30 (has a value: the script never touches it) |
| 4 | ETH to UNI (Base) | 6.87 | 6.87 | 6.87 |
| 5 | EURCV to USDC | 0 | 0 (counted, unpriced) | 110.00 |
| 6, 7, 8 | ETH to USDC, pending | not read | not read | not read |
| 9 | USDC to USDT | 99.98 | 99.98 | 99.98 |
| 10 | 0x5086...0c72 to SKY | 0 | 0 (counted, unpriced) | 143.62 |
| 11 | SKY to USDC, pending | not read | not read | not read |
| 12 | ETH to SKY | 402.41 | 402.41 | 402.41 |
| | Sum | 530.93 | 515.56 | 1 862.51 |

Counters on the same rows after commit 2: `unpricedTradeCount` 3 (rows 2, 5, 10), `estimatedTradeCount` 0; after the script both are 0. Pinned by `route.volume.test.ts` and `backfill-usd.test.ts`.

### 3. The script's dry run on the fixture

Produced by RUNNING the script's `run()` (the body of `scripts/swaps/backfill-usd.ts`) in dry-run mode on the twelve-row fixture, through the fake database with the made-up prices, in a throwaway test whose output was captured to a file (the test was deleted, it is not in the branch). The captured output is identical, line for line, to what the first test of `scripts/swaps/backfill-usd.test.ts` pins. The thin CLI wrapper itself was not executed (it needs the Supabase environment, which this goal forbids). The three pending rows and the four rows that already hold a value are not candidates:

```
2026-12-18 09:53 UTC | id=r2 | chain=1 | SKY -> 0x5086...0c72 | sold_raw=15618951006835366823986 | bought_raw=437000000000000000000 | verified=yes | table_today=0.00 | proposed=1093.33 side=sold source=defillama
2026-12-12 20:42 UTC | id=r5 | chain=1 | EURCV -> USDC | sold_raw=100000000000000000000 | bought_raw=116000000 | verified=yes | table_today=0.00 | proposed=110.00 side=sold source=defillama
2026-12-10 09:04 UTC | id=r10 | chain=1 | 0x5086...0c72 -> SKY | sold_raw=57449825963825288394 | bought_raw=2000000000000000000000 | verified=yes | table_today=0.00 | proposed=143.62 side=sold source=defillama

mode: DRY RUN (nothing written)
confirmed swaps read: 7
rows with both USD values empty: 3
rows priced: 3
rows left unpriced: 0 (no price: 0, read failed: 0, ETH-in router rule: 0)
page total today (swaps only, order executions not read): 515.56
proposed total: 1862.51
difference: +1346.95
```

No wallet and no transaction hash is read (the select is `BACKFILL_COLUMNS`, asserted), so none can be printed; with `APPLY=1` the same lines and totals are followed by `written: 3, changed meanwhile (left): 0, write failed: 0`, and a second run finds 0 candidates.

### 4. What an attacker could gain by making the page count a made-up value, and what stops it

What there is to gain: a bigger public volume number (all-time, per source, per pair, the daily chart, recent trades and the fee figure, 0.1% of the volume of a swap that collected a fee), and monitoring noise (a "large trade" or "oracle deviation" alert). No funds, no keys, no contract state and no user's balance are involved: the page is a display.

What stops it, in the order a value has to get past:
- The caller supplies nothing that is priced: only a wallet and a transaction hash. The server reads that transaction on the chain, from that wallet, to the FeeCollector, a known router or CoW, and derives the tokens and the amounts from the receipt (ADR-029 7.2; `confirm.ts`). A swap that did not happen, or is not that wallet's, is rejected and counts nothing.
- A price is accepted only from Chainlink (the server's own read, staleness and identity checked) or, when Chainlink has none for that side, from DefiLlama for that exact chain and address, with `confidence` from 0.9 to 1 present in the answer, a timestamp within the last hour present in the answer (never defaulted), a finite price above 0, and decimals that agree with the chain's. A made-up token without such a price adds 0 and is counted as an unpriced trade.
- When both sides are priced, by any source, the stored in side is at most 3 times the smaller side: pricing one side high does not raise the trade's value beyond 3 times the other side. An ETH-in router row keeps its stricter rule (both sides within a factor of 2, the smaller stored), so ETH refunded without a log cannot become volume. No stored value can reach 1e15, be negative or be non-finite.
- Nothing is overwritten: the script writes only empty columns, in a conditional update, on a confirmed row; the page's rule reads stored values only; the typed table, which does use the caller's symbol and amount for a row with no value, is the old path and is removed in a later change.
- Self-trading real tokens stays possible, and costs gas plus the 0.1% fee; it always could be counted.

What is not stopped, said plainly: a trade with ONE side priced and that side priced only by DefiLlama has no second price to cross-check and no 3 times rule. An attacker would need a token that DefiLlama prices at confidence 0.9 or more above what it is worth (a thin pool the aggregator trusts) and a real swap of it; the value is then bounded only by 1e15. The automated security review of the commit flagged exactly this. It is what the goal asks for (a real price for a token the first source cannot price), and an absolute ceiling for a value priced only by the second source would be a one-line addition if the owner wants one: owner decision, not taken here. The backfill script prints `verified=yes|no` per row so the owner can see which old rows the server never verified on-chain before applying.

### 5. The verify runs, node, SHAs, compare link

`node -v` printed `v22.23.5` at the start of both runs (`/opt/homebrew/opt/node@22/bin` first on PATH). Both runs: `caffeinate -i scripts/agent-verify.sh --codeql`, started only after the load gate (second field of `LC_ALL=C sysctl -n vm.loadavg` under 10 as a number, awk `$2+0 < 10`; self-test first: 15.66 gave WAIT, 9.5 gave GO). Load at the starts: 1.94 and 3.12. Nothing else of mine ran beside either (the mutation harness had finished and was not running).

| Run | Tip | Result |
|---|---|---|
| 1 | `f350f58d` (code of `9ed0f14c` merged with origin/main `3b26e46f`, no file overlap) | suite FAIL: 13616 passed, 1 failed. lint-delta, tsc, build, v1-css, v1v2-parity, rpc-budget, codeql PASS (CodeQL: head 4, base 4, new 0). The failing test was `src/lib/order-engine/usd-scope-guard.test.ts` ("NO module outside the display/analytics allowlist imports the approximate price table"): my `volume.test.ts` imported `APPROX_PRICES` for one assertion. A defect in my own diff, not flaky and not on main. |
| fix | `10ebb6c4` | New commit (no amend): the redundant assertion and the import are removed (the UNI price is already pinned through `estimateUsdValue`); the guard and its allowlist are NOT changed. The guard and the file pass alone; lint and tsc clean. |
| 2 | `10ebb6c4` | suite PASS 13617 tests passed, 0 failed, 651 files; lint-delta PASS (+0 errors, +0 warnings; head 0 err / 87 warn, base 0 err / 87 warn); tsc PASS 0 errors; build PASS; v1-css PASS; v1v2-parity PASS 126 tests; rpc-budget PASS 36 tests; codeql PASS security-extended (head 4, base 4, new by rule+file+message 0; pack 2.5.0, CLI 2.27.5); keeper SKIP (not requested; no keeper code touched). RESULT: PASS. |

- Last code commit: `10ebb6c4` (verified, run 2). The final feedback commit is the branch tip after it and changes only this file (its SHA is in the report, a file cannot contain its own).
- Base: origin/main `3b26e46f` (merged in once, `f350f58d`, a signed merge commit; main had moved by 5 keeper files, no overlap).
- Compare link: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/analytics-volume-every-swap
- **NOT verified:** nothing was run against production, Supabase or any RPC, and no public price API was called (every price in tests and in the dry run is a recorded or made-up fixture). The script was never run for real, in dry-run or apply mode, against a database: its behaviour on the owner's data is verified only on the fixture and the fake database. The real DefiLlama answer shape is verified only through the fixture (`defillama.checked.test.ts`), not live. The twelve-row "after the script" figures use made-up prices. No Auditor pass yet (the owner opens the PR as Draft, "Auditor required").

### Left for the Auditor and the owner

- Counters include order executions (`estimatedTradeCount` counts an execution valued by the table). Decision flagged, not asked.
- Executions store no USD, so removing the table later (a later goal) would zero them; the script reads swaps only.
- A stored 0 on both sides falls through to the table under the page's "above 0" rule.
- The script prices at `created_at` seconds, not block time; the 1 hour rule makes the difference harmless for a confirmed row.
- `src/test-utils/setup.ts` mocks the second-price module for every test; tests that want the real one use `vi.importActual`.
- The one-sided second-source price has no ceiling (evidence 4); an absolute ceiling is the owner's call.
- No ADR-029 file exists on origin/main; its rules were taken from the comments in `confirm.ts` and `route.ts`.

---

## Round 2 (goal 183b, after audit A126: blocked 0C/1H)

Owner decision of 2026-12-18, binding: a swap counts ONLY by what it sold; a swap whose sold token no source prices is a trade that adds 0.
Specification: `~/Desktop/teraswap-architect-pack/goals/183b-details.md`. Round 1 head `8123cbf7` (code `10ebb6c4`). Round 2 adds new commits only (no amend, no rebase, no force-push).

### Round 2 task checklist

- [x] S-1 and S-2 (commit `828ad1bc`): the page reads `amount_in_usd` only; the stored value follows the rule at confirmation
- [x] S-3 (commit `9faa3164`): the trackers read the sold side as priced, before any cap
- [x] The script follows the rule; S-4, S-5, S-6 (commit `73081d99`)
- [x] This section (evidence 1 to 3, Known); evidence 4 is added after the verify run
- [x] `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit, Node 22, load gate; evidence 4; push; stop

### Evidence 1. The rule, as a table of cases, and the test that pins each

The value of a swap is the value of what it SOLD, decided once, when it is stored (`src/lib/swap-log/usd-rules.ts:48` `soldValueUsd`, applied at `confirm.ts:478`; the page counts the stored `amount_in_usd`, `volume.ts:87-88`). What it bought is stored as priced in `amount_out_usd` and is never read by the page, old rows included. "First" is the server's Chainlink read, "second" is DefiLlama under `second-price.ts`.

| Sold side | Bought side | Stored `amount_in_usd` | Page adds | Pinned by |
|---|---|---|---|---|
| first | unpriced | the sold value | the sold value | `usd-rules.test.ts` row 1; `confirm.second-price.test.ts` "first-source sold side with the bought side unpriced" |
| first | priced, sold at most 3 times it | the sold value | the sold value | `usd-rules.test.ts` rows 2, 6 |
| first | priced, sold more than 3 times it | the bought value (the smaller side; round 1's cap, kept, see Known 1) | that value | `usd-rules.test.ts` rows 3, 4; `confirm.second-price.test.ts` "both sides priced by the first source keep the cap" |
| none (the Auditor's attack) | priced 13 680 000, either source | null | 0, counted in `unpricedTradeCount`, fee 0 | `confirm.second-price.test.ts` "S-1, the Auditor's attack" and "bought side priced only by the second source"; `route.volume.test.ts` "the Auditor's attack" (null, 0 and "0.00" sold) |
| priced but stored as 0.00 | priced 13 680 000 | 0 | 0 ("no value", like null) | `confirm.second-price.test.ts` "S-1: ... priced 0.004"; `volume.test.ts` 2b; `usd-rules.test.ts` row 7 |
| second | unpriced | null | 0, unpriced | `usd-rules.test.ts` "sold by the second source only, bought unpriced"; `confirm.second-price.test.ts` "second-source sold side with the bought side unpriced" |
| second | first, any size | the smaller of the sold value and 3 times the bought value (no 10 000 limit) | that value | `usd-rules.test.ts` rows 12, 13, 14; `confirm.second-price.test.ts` the "CHANGED (was 100)" case (1000 against 100 gives 300), "above 10 000" |
| second | second | the smaller of the sold value and 3 times the bought value, and at most 10 000 (`HIGH_VALUE_THRESHOLD_USD`) | that value | `usd-rules.test.ts` rows 15 to 20 and the boundary cases; `confirm.second-price.test.ts` "the highest one swap adds is 10 000" |
| ETH sold through a router | any | ADR-029 8.2 / 9.2, unchanged (`ethInUsd`) | the stored value, or 0 when withheld | `confirm.second-price.test.ts` "an ETH-in router row keeps its own rule" (3 cases); `volume.test.ts` 5 and 7 |
| a row from before ADR-029 holding only `amount_out_usd` (1 000 000 000) | | not rewritten | what main added: the table's estimate of what it sold, else 0; never that value | `volume.test.ts` 2c; `route.volume.test.ts` "a row written before ADR-029 with only amount_out_usd" |
| no stored sold value (null, 0.00, text), symbol in the typed table | | | the table's estimate of the sold amount, counted in `estimatedTradeCount`, until the owner's backfill | `volume.test.ts` 3, 6, 8; `route.volume.test.ts` the counters |

All of the new cases fail on `8123cbf7` (32 tests: 13 in `volume.test.ts`, `confirm.second-price.test.ts` and `route.volume.test.ts`, 4 for S-3, 15 in `backfill-usd.test.ts`; the S-6 test was proven by a mutant that removes the `.catch` on the first source: killed).

CHANGED EXPECTATIONS (named, none loosened; each follows from the rule, none was weakened to pass):
- `volume.test.ts` 2: CHANGED from "the stored bought value (6.3), basis out" to "the table's estimate of the sold amount (24), basis estimate".
- `volume.test.ts` 8 is STRENGTHENED, not changed: it still expects the estimate for a bad stored value, and now also the estimate's USD (24) with `amount_out_usd` set to the same bad value.
- `route.volume.test.ts` "AFTER": CHANGED from 515.56 (row 3 = 6.30, the ETH it bought) to 530.93 (row 3 = 21.67, the table's estimate of the UNI it sold). The counters: `estimatedTradeCount` CHANGED from 0 to 1 (row 3). "the two counters": row b CHANGED from the stored bought value 5 to the table's 12, so `estimatedTradeCount` CHANGED from 1 to 2 and the total from 27 to 34. The fee test: the base CHANGED from the bought 6.30 to the sold side's 21.67.
- `confirm.second-price.test.ts` "a priced second-source side is held to the same rule as a Chainlink one": CHANGED from 100 to 300 (the rule for a second-source sold side is 3 times the bought value, 183b). The tracker test: CHANGED from "no large trade; deviation amount 100" to "large trade at 60 000; deviation amount 60 000" (S-3).
- `backfill-usd.test.ts`: every count CHANGED with the rule: four candidates not three (row 3, which holds only a bought-side value, is now one), only `amount_in_usd` written (never `amount_out_usd`), the totals 530.93 / 1 867.95 / +1 337.02 instead of 515.56 / 1 862.51 / +1 346.95, the write filters name `amount_in_usd` only, a row left with a sold price but no bought price (`bought_unpriced`).

### Evidence 2. The Auditor's attack, and the most one swap can add

The attack (a token nobody prices sold, 1000 wei of it, into the caller's own pool that pays out 13 680 000 USD of WETH): on `8123cbf7` the page added 13 680 000 and a 13 680 fee figure. Now the sold side has no value (null, or 0.00 when it is worth under half a cent): the page adds 0, the fee figure adds 0, and the trade is counted once in `unpricedTradeCount` (pinned through the real confirmation, then through the real route). Even a row that is hand-written with a 13 680 000 `amount_out_usd` adds 0 (`route.volume.test.ts`).

The highest value ONE swap can add with no first-source price on either side: **10 000 USD** (`HIGH_VALUE_THRESHOLD_USD`), and only when DefiLlama prices BOTH the sold and the bought token under its own confidence (at least 0.9), timestamp (at most 1 hour old) and decimals checks (`second-price.ts`). With a first-source price on the bought side, the limit is 3 times that bought value, and the sold token must still hold a DefiLlama price that passes the same checks; with a first-source price on the sold side, the value is that Chainlink-priced amount, at most 3 times what was bought. The 0.1% fee figure is 0.1% of whatever the swap adds.

Row 5 (EURCV sold for USDC on mainnet) corrected: round 1's evidence 2 gave it 0 "unpriced"; the Auditor noted its out value may be stored. Under the new rule it adds **0** whether or not `amount_out_usd` holds 116.00: EURCV has no first-source price and is not in the typed table, and the bought side is never a value (`route.volume.test.ts` "row 5 (EURCV sold for USDC on mainnet) adds 0 even when its bought side holds 116.00"). Row 3 (UNI sold for ETH on Base) is also corrected: round 1's 6.30 was the ETH it BOUGHT; it adds the table's 21.67 until the owner's backfill, then 11.74 on the fixture's made-up prices.

| Rows (7 confirmed of the 12) | main | round 1 head | round 2 | after the script (made-up prices) |
|---|---|---|---|---|
| 2, 5, 10 | 0, 0, 0 | 0, 0, 0 | 0, 0, 0 (unpriced) | 1 093.33, 110.00, 143.62 |
| 3 | 21.67 | 6.30 | 21.67 (estimate) | 11.74 |
| 4, 9, 12 | 6.87, 99.98, 402.41 | same | same | same |
| Sum | 530.93 | 515.56 | 530.93 | 1 867.95 |

### Evidence 3. S-3 to S-6: file:line and test

| Finding | Where | Test |
|---|---|---|
| S-3 | `src/lib/swap-log/confirm.ts:189-235` `runTrackers`: `soldUsd` (192) is the sold side as priced (`priced.in`), before any cap; `trackLargeTrade` (217) and `trackOracleDeviation` (232) get it. An ETH-in router row keeps its stored value (ADR-029 9.2). The "oracle unavailable" test (221) reads the priced sides, so a second-source sold side with no bought price (stored null) is not reported as unpriced. Thresholds untouched | `confirm.second-price.test.ts` "A126 S-3" (5 tests: 60 000 sold for 15 000 fires `large_trade` at 60 000 and the deviation event reports 60 000; 49 999.99 does not fire and 50 000 does; second-source 80 000 stored as 300 still fires at 80 000; second-source sold with the bought side unpriced; a sold side nobody prices) and the CHANGED tracker test |
| S-4 | `scripts/swaps/backfill-usd-lib.ts:134-135`: raw amounts print `validRaw(...) ?? '-'` | `backfill-usd.test.ts:329` "A126 S-4" |
| S-5 | `docs/Runbooks/BACKFILL-SWAP-USD.md:45`: the second run is not always empty; a later run writes the rows a failed price read left behind | `backfill-usd.test.ts:212` "A126 S-5" (first run: a read fails, row left; second run: written; third run: nothing) |
| S-6 | `confirm.ts:128` (`.catch(() => null)` on the first source, then the second) | `confirm.second-price.test.ts:122` "A126 S-6"; mutant: dropping the `.catch` fails exactly that test |
| (script rule) | `backfill-usd-lib.ts:168` `soldValueUsd`; candidate = `amount_in_usd` empty (226); one conditional update of `amount_in_usd` alone (318); `amount_out_usd` never written | `backfill-usd.test.ts` the twelve rows, the filters, "ONLY amount_in_usd", the 3-times and the 10 000 cases |

### Known (the Auditor's pre-existing items, and what this round decided)

Pre-existing, not fixed here (the goal's list):
- The withheld rule (ADR-029 8.2) has no test that it applies to router rows only (mutant A8 survives on main).
- main turned a stored "Infinity" into a null total; this branch's `storedUsd` already reads it as "no value" (pinned in `volume.test.ts` 8).
- main's `large_trade` already fires on the BOUGHT side when the sold side is null. Kept on purpose, monitoring only (`confirm.ts:193-195`): an unpriced sale that received 13 680 000 still raises an alert. The page never does this.
- With the verified-only flag off, main already counts caller-written `amount_in_usd` of rows from before ADR-029.

Decisions of this round the Auditor should check (none changes what confirms a swap, an ADR-029 check, the fee, a threshold, or the page):
1. A first-source sold side with a priced bought side still counts the bought value when it is more than 3 times larger (round 1's cap, which the Auditor's "What held" accepted). 183b's line "sold side priced by the first source: that value" is read together with S-3's "before any cap", which only makes sense if a cap remains for that case. If the Architect meant "no cap for a first-source sold side", it is one line in `soldValueUsd`.
2. The one-sided second-source ceiling that round 1 left to the owner is now answered by the rule itself (no value without a priced bought side; at most 10 000 with no first-source side).
3. The wallet-activity line's `amountUsd` follows the same trackers (the sold side as priced); its bought-side fallback is the same monitoring one.
4. The script's candidate is `amount_in_usd` empty (a row holding only a bought-side value is a candidate; a stored 0.00 is never overwritten). Its output texts changed with the rule: `capped=yes`, "rows with no sold-side USD value", a reason `bought_unpriced`.
5. `usd-rules.ts` imports `HIGH_VALUE_THRESHOLD_USD` from `defillama.ts` (a constant; one definition of the repo's single-source limit).

Unverified: the attack on-chain; DefiLlama's confidence for an attacker's token; production's flag, the stored out values of the 100 rows; the script's CLI wrapper (`backfill-usd.ts`); nothing was run against production, Supabase, an RPC or a price API.

### Evidence 4. The verify run, node, SHAs

`node -v` printed `v22.23.5` (`/opt/homebrew/opt/node@22/bin` first on PATH). One run only: `caffeinate -i scripts/agent-verify.sh --codeql`, started when the second field of `LC_ALL=C sysctl -n vm.loadavg` was 9.96, under 10 as a number (awk `$2+0 < 10`; self-test first on the real `{ a b c }` format: 15.66 gave WAIT, 9.5 gave GO). The machine was busy with other sessions' work (another worktree's vitest, browsers) for about 20 minutes first; the gate waited, nothing of theirs was touched, and nothing else of mine ran beside the verify.

| Run | Verified tip | Result |
|---|---|---|
| 1 (the only one) | `8eaccaf6` (base origin/main `20e1d1a5`) | suite PASS 13 669 passed, 0 failed, 652 files; lint-delta PASS (+0 errors, +0 warnings; head 0 err / 87 warn, base 0 err / 87 warn); tsc PASS 0 errors; build PASS; v1-css PASS; v1v2-parity PASS 126 tests; rpc-budget PASS 36 tests; codeql PASS security-extended (head 4, base 4, new by rule+file+message 0; pack 2.5.0, CLI 2.27.5); keeper SKIP (not requested; no keeper code touched). RESULT: PASS (exit 0) |

- Last code commit: `73081d99` (round 2: `828ad1bc` S-1/S-2, `9faa3164` S-3, `73081d99` script, S-4, S-5, S-6). The verified tip `8eaccaf6` adds only this file after it (`13a92206`, `8eaccaf6`). The final feedback commit, the branch tip after it, changes only this file; its SHA is in the report (a file cannot contain its own).
- Targeted tests before the commits: `src/lib/swap-log`, `scripts/swaps`, `src/app/api/analytics`, `src/app/api/log-swap`: 22 files, 428 tests passed.
- Compare link: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/analytics-volume-every-swap
- **NOT verified:** nothing was run against production, Supabase or any RPC, and no public price API was called (every price in tests is a recorded or made-up fixture). The attack was not run on-chain; the script (`backfill-usd.ts` CLI wrapper) was not run, in dry run or apply mode, against a database; DefiLlama's confidence for an attacker's token is not measured; production's `SWAPS_PUBLIC_VERIFIED_ONLY` and the stored out values of the 100 rows are not read. No Auditor pass yet on round 2 (the owner opens the PR as Draft, "Auditor required").

## Round 3 (goal 183c, after A126b: blocked 0C/1H on R2-1)

Commits: `2e35dfb0` R2-1 (usd-rules.ts, confirm.ts header, tests), `405cb4db` R2-2 and R2-3 (runbook, the dry run's totals line, the route comment). The worktree under `~/ts-worktrees/analytics-volume-every-swap` was not gone (clean, at `0036177f`, no other process in it): it was reused after `npm ci` under Node 22.

### Evidence 1. The Auditor's check 2 table, what each row adds now (sold / bought)
| Sold / bought | Round 2 | Now | Pinned by |
|---|---|---|---|
| first 5000 / first or second 100 | 100 | 100 | `usd-rules.test.ts` rows 3, 4 |
| first 5000 / 13.68M or unpriced | 5000 | 5000 | `confirm.second-price.test.ts` R2-1 "first-source sold side is untouched" |
| first 60 000 / first 59 000 | 60 000 | 60 000 | same, and `usd-rules.test.ts` |
| first 0.004 / anything | 0, unpriced | 0, unpriced | unchanged |
| second 5000 / 100 | 300 | 300 | unchanged |
| second 5000 / unpriced | 0, unpriced | 0, unpriced | unchanged |
| second 8000 / first 50 000 | 8000 | 8000 | R2-1 "under the ceiling" |
| second 1e12 / second 13.68M | 10 000 | 10 000 | R2-1 "bought side by the second source" |
| **second 1e12 / first 13.68M** | **41 040 000** (fee 41 040) | **10 000** (fee 10) | R2-1 "the Auditor's row", through `confirmSwap` then `computeDashboard` |
| second 100 000 / first 50 000 | 100 000 | 10 000 | CHANGED, below |
| none / any | 0, unpriced | 0, unpriced | unchanged |

CHANGED EXPECTATIONS (named; each follows from the rule, none loosened): `usd-rules.test.ts` "second 100 000 against first 50 000" 100 000 to 10 000; `usd-rules.test.ts` "exactly 10 000 is allowed" (title and cases, now also with a first-source bought side); `confirm.second-price.test.ts` "second-source sold side and a first-source bought side above 10 000" `{in: 100 000}` to `{in: 10 000}`; `backfill-usd.test.ts` totals line `rows priced: 4` to `rows priced: 4 (held to the 10000 USD ceiling: 0)`. The new tests failed on `0036177f` first (6 failures, among them 41 040 000 against 10 000).

### Evidence 2. The most one swap adds with no first-source SOLD price
**10 000 USD** (`HIGH_VALUE_THRESHOLD_USD`), whichever source priced the bought side: `usd-rules.ts` `soldValueUsd` takes `min(sold, 3 x bought, 10 000)` for every second-source sold side, and only when the bought side is priced. Test: `confirm.second-price.test.ts` "goal 183c, R2-1" (second 1e12 with first 13 680 000 bought and with second 13 680 000 bought: stored 10 000, the page adds 10 000, fee figure 10, through the real confirmation and the real route) and `usd-rules.test.ts` rows with `second(1e12), first(13_680_000)`.

### Known (R2-2, R2-3)
- The backfill script prices every side from the second source at the row's own time, so it can never write more than 10 000 USD for one row, even where a confirmation would have stored more (a sold side Chainlink priced: live 50 000 sold / 49 900 bought stores 50 000, the script 10 000). A first-source sold side with an unpriced bought side is stored live, but the script leaves it (`bought_unpriced`). Large old sales therefore count lower than a live one. Said in the runbook; the dry run's `rows priced` line now counts the rows the ceiling held down; not rebuilt (Architect's decision).
- A sale confirmed during a first-source outage is stored once, as a second-source side (10 000 at most), and is not corrected later.
- `analytics/route.ts` comment: now says the value of what was bought is never read.

### Evidence 3. The verify run
`node -v` printed `v22.23.5` (`/opt/homebrew/opt/node@22/bin` first). One run: `caffeinate -i scripts/agent-verify.sh --codeql`, started by a runner that waited for the second field of `LC_ALL=C sysctl -n vm.loadavg` under 10 as a number (awk `$2+0 < 10`, tested first: 15.66 gave WAIT, 9.5 gave GO); it started at 6.89 and nothing else of mine ran beside it. Another session's keeper run had held the load near 26 before that.

| Run | Verified tip | Base | Result |
|---|---|---|---|
| 1 (the only one) | `405cb4db` | origin/main `09ee531e` | suite PASS 13 679 passed, 0 failed, 652 files; lint-delta PASS (+0/+0); tsc PASS; build PASS; v1-css PASS; v1v2-parity PASS 126; rpc-budget PASS 36; codeql PASS (head 4, base 4, new 0) |

- Last code commit `405cb4db`; the FEEDBACK commit after it changes only this file. Compare link: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/analytics-volume-every-swap
- **NOT verified:** nothing was run against production, Supabase, an RPC or a price API; the attack was not run on-chain; DefiLlama's confidence for an attacker's token is unmeasured; the script's CLI wrapper was not run. No PR action taken.
