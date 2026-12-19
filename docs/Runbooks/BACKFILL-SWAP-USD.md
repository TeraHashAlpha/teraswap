# Backfill the USD value of old confirmed swaps

Goal 183 and 183b, owner decision of 2026-12-18: every confirmed swap counts in the Analytics volume, at a real price, and a
swap counts ONLY by what it sold: what it bought is never its value. New swaps are priced when they are confirmed (Chainlink
first, DefiLlama second). Swaps confirmed before that have no value for what they sold, and the page has been adding a typed
estimate for them. This script prices what those old rows sold, at the time of the swap, and writes it as `amount_in_usd`, the
one column the page counts. It never writes `amount_out_usd`.

Run it yourself, in your own terminal. An agent never runs it (it reads, and with `APPLY=1` writes, the production database).

## What it does

- Reads the confirmed rows of `swaps` (the same ones the page reads, at most 5 000). It never reads a wallet or a transaction hash, so neither can appear in its output.
- A row is a candidate only when `amount_in_usd` is empty (null). A row that already has one is never touched, a `0.00` included. A row whose only value is `amount_out_usd` (the bought side) is a candidate: the page does not count that column, and the script leaves it as it is.
- Each side is priced at the row's `created_at` by DefiLlama, by chain and token address. An answer counts only when it is for that exact chain and address, its `confidence` is at least 0.9, its data point is within 1 hour of the row's time, and the price is finite. Native ETH is priced as the chain's wrapped native. The token's decimals come from the chain (`decimals()`), and an answer that states other decimals is refused.
- Then the same rule as a confirmation for a side priced by the second source (`src/lib/swap-log/usd-rules.ts`): a value is finite, not negative, under 1e15, rounded to cents; the stored value is the smaller of what was sold and 3 times what was bought, only when what was bought is priced too, and never more than 10 000 USD. The line says `capped=yes` when the stored value is below what was sold. What was bought is never the value.
- Because every side here is priced by the second source, this script never writes more than 10 000 USD for one row, whatever a confirmation would have stored for the same swap (a sold side Chainlink priced can count above 10 000 there); the dry run's `rows priced` line says how many rows that ceiling held down.
- An ETH-in router row (`verified_kind` `router`, native ETH sold) is left as it is: ADR-029 8.2 gives it no USD when it was withheld. It is listed as `left=eth_in_router_rule`.
- A price that cannot be read, or that no source has, leaves the row and the run goes on: `left=read_failed` (a read FAILED: the price source or the chain's `decimals()` did not answer, so nothing is known; a `decimals()` that reverts counts here too; run it again), `left=no_price` (the sources ANSWERED and what was sold has no usable price: running again will not change it), `left=bought_unpriced` (what was sold has a price but what was bought has none: the second source alone is not trusted for a sale it cannot cross-check). Order executions (DCA, limit, stop-loss) are not swaps rows and are not touched.
- The first source's historical helper (`fetchHistoricalPrice`) is not used: it accepts a round within 50% of the target age and reads at most 16 rounds, so for an old row it can answer with a price days away.

## Environment (names only; no value is ever printed)

| Name | For |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | the database (read; write only with `APPLY=1`) |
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
2026-12-16 12:16 UTC | id=1a2b3c4d | chain=8453 | UNI -> ETH | sold_raw=1806217274955688211 | bought_raw=5400000000000000 | verified=yes | table_today=21.67 | proposed=7.12 side=sold source=defillama
```

- `id` is the first 8 characters of the row id; `verified` is whether the server verified the row on-chain.
- `table_today` is what the page adds for this row now (the typed estimate, or 0).
- `proposed` is what the page would add after the fill (the page's own rule on the proposed value); `side=sold` says the value is that of what was sold, the only side that ever counts. A raw amount that is not plain digits is printed as `-`.
- `left=...` instead of `proposed` means nothing would be written for that row, and why.

Then the totals: rows read, rows with no sold-side value, rows priced (and how many of them the 10 000 USD ceiling held down), rows left (by reason), the page's total today over the
swaps read, the proposed total, and the difference. The page's own figure also includes order executions, which this script does
not read, so the "page total today" here is lower than the page's.

Before you apply, look at: rows left as `no_price` or `bought_unpriced` (a token nobody prices, or a sale with nothing to cross-check it against: it stays counted as a trade and adds 0); rows with
`capped=yes` (the two sides disagreed by more than 3 times, or the value was held to 10 000); `verified=no` rows (a row the server never verified on-chain: with
`SWAPS_PUBLIC_VERIFIED_ONLY=true` the page does not count it at all); and any line whose `proposed` is far from what you expect
for that day.

## After it has run

Order executions have no stored USD value and keep the typed estimate; removing the typed table from the page (a later change)
would take them to 0 unless they get a value of their own. The API reports `estimatedTradeCount` (counted trades still valued by
the table, executions included) and `unpricedTradeCount` (counted trades that add 0); the page does not show them yet.
