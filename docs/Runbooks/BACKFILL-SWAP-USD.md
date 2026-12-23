# Backfill the USD value of old confirmed swaps and order executions

Goal 183 and 183b, owner decision of 2026-12-18: every confirmed swap counts in the Analytics volume, at a real price, and a
swap counts ONLY by what it sold: what it bought is never its value. New swaps are priced when they are confirmed (Chainlink
first, DefiLlama second). Swaps confirmed before that have no value for what they sold. Until goal 191 the page added a typed
estimate (a price table keyed by the token's symbol) for them; **it does not any more**: a row with no `amount_in_usd` adds 0 and is
counted as a trade without a price. This script prices what those old rows sold, at the time of the swap, and writes it as
`amount_in_usd`, the one column the page counts. It never writes `amount_out_usd`.

Goal 189 adds a second pass for **order executions** (DCA, limit, stop-loss fills): the same rules, written to
`order_executions.amount_in_usd`. Do the migration step below first.

Run it yourself, in your own terminal. An agent never runs it (it reads, and with `APPLY=1` writes, the production database).

## Step 0: the migration (once, by hand)

`supabase/migrations/20261219120000_order_executions_amount_in_usd.sql`. In the Supabase SQL editor:

```sql
ALTER TABLE public.order_executions ADD COLUMN IF NOT EXISTS amount_in_usd NUMERIC;
```

Confirm it with this read:

```sql
select column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'public' and table_name = 'order_executions' and column_name = 'amount_in_usd';
```

Expected: one row, `amount_in_usd | numeric | YES | (empty)`. No row means it is not applied. No default, no index.

The order of the deploy and this step does not matter: without the column every execution adds 0 and is counted as a trade
without a price, and the script's executions pass ends with `the database could not be read (kind: query)` after the swaps report.

**For the column snapshot** (`supabase/production-columns/`): `order_executions` has no snapshot there today (`orders`,
`baskets`, `basket_ticks` do), and no check needs one for this change. If one is wanted, run this and send the one line it
returns, with the date; an agent never edits a snapshot from the migration:

```sql
select string_agg(column_name, ', ' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = 'order_executions';
```

## What it does

- Reads the confirmed rows of `swaps` (the same ones the page reads, at most 5 000). It never reads a wallet or a transaction hash, so neither can appear in its output.
- A row is a candidate only when `amount_in_usd` is empty (null). A row that already has one is never touched, a `0.00` included. A row whose only value is `amount_out_usd` (the bought side) is a candidate: the page does not count that column, and the script leaves it as it is.
- Each side is priced at the row's `created_at` by DefiLlama, by chain and token address. An answer counts only when it is for that exact chain and address, its `confidence` is at least 0.9, its data point is within 1 hour of the row's time, and the price is finite. Native ETH is priced as the chain's wrapped native. The token's decimals come from the chain (`decimals()`), and an answer that states other decimals is refused.
- Then the same rule as a confirmation for a side priced by the second source (`src/lib/swap-log/usd-rules.ts`): a value is finite, not negative, under 1e15, rounded to cents; the stored value is the smaller of what was sold and 3 times what was bought, only when what was bought is priced too, and never more than 10 000 USD. The line says `capped=yes` when the stored value is below what was sold. What was bought is never the value.
- Because every side here is priced by the second source, this script never writes more than 10 000 USD for one row, whatever a confirmation would have stored for the same swap (a sold side Chainlink priced can count above 10 000 there); the dry run's `rows priced` line says how many rows that ceiling held down.
- An ETH-in router row (`verified_kind` `router`, native ETH sold) is left as it is: ADR-029 8.2 gives it no USD when it was withheld. It is listed as `left=eth_in_router_rule`.
- A price that cannot be read, or that no source has, leaves the row and the run goes on: `left=read_failed` (a read FAILED: the price source or the chain's `decimals()` did not answer, so nothing is known; a `decimals()` that reverts counts here too; run it again), `left=no_price` (the sources ANSWERED and what was sold has no usable price: running again will not change it), `left=bought_unpriced` (what was sold has a price but what was bought has none: the second source alone is not trusted for a sale it cannot cross-check). Order executions (DCA, limit, stop-loss) are not swaps rows: the second pass below handles them.
- The first source's historical helper (`fetchHistoricalPrice`) is not used: it accepts a round within 50% of the target age and reads at most 16 rounds, so for an old row it can answer with a price days away.

## Environment (names only; no value is ever printed)

| Name | For |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | the database (read; write only with `APPLY=1`) |
| `SWAPS_PUBLIC_VERIFIED_ONLY` | set it here only if production has it `true`: it decides which swaps the page counts, so which executions sharing a transaction with a swap are skipped |
| `RPC_URL_1`, `RPC_URL_8453`, `RPC_URL_42161` | the `decimals()` read per chain. **Set the one of every chain you have rows on, `RPC_URL_1` included.** Unset, the script falls back to a public endpoint, and that endpoint may not answer (on 2026-12-18 it did not, for chain 1) |
| `APPLY=1` | write. Anything else, or unset, is a dry run |

## Before it reads a row: the chain check

For each chain that has a candidate row, the script first reads one `decimals()` (the chain's wrapped native token). A chain that
does not answer ends the run before anything is priced or written, with exit code 1 and one line on stderr:

```
backfill-usd: chain 1 could not be read (set RPC_URL_1)
```

Set `RPC_URL_<chain id>` to an endpoint you trust and run it again. Why: without a `decimals()` a side cannot be converted to
USD, and before this check a chain that did not answer left every one of its rows behind, one slow read at a time. The line
carries only the chain id and the variable's name, never the endpoint.

## When the database cannot be read

The script ends with exit code 1 and one line on stderr that names the KIND of failure, in fixed words (never the error text, the
URL or a key): `backfill-usd: the database could not be read (kind: <kind>)`.

| Kind | Meaning | What to check |
|---|---|---|
| `url` | `SUPABASE_URL` is not an https URL, or its host did not resolve | the value of `SUPABASE_URL` (by name; do not paste it anywhere) |
| `auth` | the database answered 401 or 403 | `SUPABASE_SERVICE_ROLE_KEY` (the service role key, for this project) |
| `query` | the database answered, with anything else | the `swaps` table and the columns the script reads (a migration not applied) |
| `network` | no answer at all (refused, reset, timed out) | your connection, then run it again |

## Run

The same two commands run both passes: the swaps report first, then the order executions report.

1. Dry run (writes nothing):

   ```
   npx --yes tsx --tsconfig tsconfig.json scripts/swaps/backfill-usd.ts > backfill-dry.txt
   ```

2. Read the file (below). Compare the totals with the Analytics page.

3. Apply, only when the lines and the totals look right to you:

   ```
   APPLY=1 npx --yes tsx --tsconfig tsconfig.json scripts/swaps/backfill-usd.ts > backfill-apply.txt
   ```

It is safe to run twice: a row it filled is no longer a candidate. The second run is NOT always empty: a row a first run left
because a price read failed (`left=read_failed`) or had no price yet (`left=no_price`, `left=bought_unpriced`) is a candidate
again, and a later run writes it when its prices can be read; rows the first run priced are never rewritten. Each write is one
update of `amount_in_usd` alone, conditioned on the row still being `confirmed` with `amount_in_usd` still empty, so a value
stored meanwhile is never overwritten (it is counted as "changed meanwhile").

## How to read the output

One line per candidate row (an illustration with made-up numbers, not a real row):

```
2026-12-16 12:16 UTC | id=1a2b3c4d | chain=8453 | UNI -> ETH | sold_raw=1806217274955688211 | bought_raw=5400000000000000 | verified=yes | table_today=0.00 | proposed=7.12 side=sold source=defillama
```

- `id` is the first 8 characters of the row id; `verified` is whether the server verified the row on-chain.
- `table_today` is what the page adds for this row now: its stored value, or 0 (no row is valued by its symbol any more; the name is from before goal 191).
- `proposed` is what the page would add after the fill (the page's own rule on the proposed value); `side=sold` says the value is that of what was sold, the only side that ever counts. A raw amount that is not plain digits is printed as `-`.
- `left=...` instead of `proposed` means nothing would be written for that row, and why.

Then the totals: rows read, rows with no sold-side value, rows priced (and how many of them the 10 000 USD ceiling held down), rows left (by reason), the page's total today over the
swaps read, the proposed total, and the difference. The page's own figure also includes order executions, which have their own
totals (below), so the swaps' "page total today" is lower than the page's.

Before you apply, look at: rows left as `no_price` or `bought_unpriced` (a token nobody prices, or a sale with nothing to cross-check it against: it stays counted as a trade and adds 0); rows with
`capped=yes` (the two sides disagreed by more than 3 times, or the value was held to 10 000); `verified=no` rows (a row the server never verified on-chain: with
`SWAPS_PUBLIC_VERIFIED_ONLY=true` the page does not count it at all); and any line whose `proposed` is far from what you expect
for that day.

## The order executions report

It follows the swaps report under `order executions (DCA, limit, stop-loss), counted apart from the swaps:`.

- **Which rows:** confirmed executions the page counts (they have their order, and their transaction is not already counted by a
  swap or by a newer execution), with `amount_in_usd` empty. A stored value, `0` included, is never priced again or overwritten.
  Transaction hashes are read for that one check and never printed; no wallet is read.
- **What was sold** (`sold_raw`): one fill of the order (the order's amount over its number of fills), the same amount the page
  values. Older rows hold the whole order's amount in their own `amount_in`; where the row differs, the line ends with
  `recorded_amount_in=` so you can see it.
- **What was bought** (`bought_raw`): the row's `amount_out`. A row with none recorded (`0`) prints `-` and is
  `left=bought_unpriced`: there is nothing to cross-check the sale against, and it stays without a value (the page adds 0 for it).
- **Rules:** those of the swaps pass (price at the fill's time, the 3-times rule, at most 10 000 USD per row, `left=` reasons
  `no_price`, `bought_unpriced`, `read_failed`).

A line (made-up numbers):

```
2026-12-09 10:00 UTC | execution id=1a2b3c4d | chain=8453 | USDC -> WETH | sold_raw=25000000 | bought_raw=10000000000000000 | table_today=0.00 | proposed=25.00 side=sold source=defillama | recorded_amount_in=100000000
```

**The totals** are apart from the swaps': executions read, counted by the page, without a value, priced (and held to the
ceiling), left (by reason), what they add to the page today, what they would add, and the difference. Add the two
`proposed` totals to compare with the Analytics page.

Before you apply, look at: the `difference` line; every `capped=yes` line; how many rows are `left=bought_unpriced`.

## After it has run

A new fill has no stored value: it adds **0**, and is counted as a trade without a price, until you run the script again, or until the
keeper writes the value itself (a later, audited change). The API's `unpricedTradeCount` (counted trades that add 0, executions
included) shows how many are left. `estimatedTradeCount` is still in the answer and is always 0: no trade is valued by a typed table
any more (goal 191); the table `APPROX_PRICES` is gone from the volume path (the one in `src/lib/order-engine/usd.ts` only labels a
fill's "~$" on the DCA screens).

An execution's stored value counts only as a JSON number from 0 to 10 000 (the ceiling the script itself never exceeds): text is not
a value, and above 10 000 the row counts 10 000 and the API logs one line, `[analytics] execution value above the ceiling`, with how many.
