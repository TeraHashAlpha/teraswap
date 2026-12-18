# Feedback: fix/analytics-volume-every-swap (goal 183)

Owner decision of 2026-12-18: every confirmed swap counts in the Analytics volume, whatever the token, at a real price.
Specification (binding): `~/Desktop/teraswap-architect-pack/goals/183-details.md`. This branch gets an Auditor: the owner opens the PR as Draft.

## Task checklist

- [x] Commit 1: measure, change nothing (this file, the table below)
- [x] Commit 2: the page's rule in one function (`in` USD, else `out` USD, else the table until the script has run), `unpricedTradeCount` and `estimatedTradeCount`
- [x] Commit 3: a second price at confirmation (DefiLlama, by chain and address, confidence at least 0.9, at most 1 hour old, 3 times cap)
- [x] Commit 4: `scripts/swaps/backfill-usd.ts` for the owner (dry run by default, `APPLY=1` fills only empty values) and its runbook section
- [x] Commit 5: tests (each proven to fail without its change)
- [ ] `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit, Node 22, load gate
- [ ] This file final (evidence 1 to 5), commit, push, compare link, stop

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
