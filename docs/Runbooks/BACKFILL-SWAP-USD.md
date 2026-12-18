# Backfill the USD value of old confirmed swaps

Goal 183, owner decision of 2026-12-18: every confirmed swap counts in the Analytics volume, at a real price. New swaps are
priced when they are confirmed (Chainlink first, DefiLlama second). Swaps confirmed before that have no value on either side,
and the page has been adding a typed estimate for them. This script prices those old rows at the time of the swap.

Run it yourself, in your own terminal. An agent never runs it (it reads, and with `APPLY=1` writes, the production database).

## What it does

- Reads the confirmed rows of `swaps` (the same ones the page reads, at most 5 000). It never reads a wallet or a transaction hash, so neither can appear in its output.
- A row is a candidate only when BOTH `amount_in_usd` and `amount_out_usd` are empty. A row that already has a value is never touched.
- Each side is priced at the row's `created_at` by DefiLlama, by chain and token address. An answer counts only when it is for that exact chain and address, its `confidence` is at least 0.9, its data point is within 1 hour of the row's time, and the price is finite. Native ETH is priced as the chain's wrapped native. The token's decimals come from the chain (`decimals()`), and an answer that states other decimals is refused.
- Then the same rules as a confirmation: a value is finite, not negative, under 1e15, rounded to cents; and when both sides are priced the stored in side never exceeds 3 times the smaller side (the smaller side is taken, and the line says `capped=3x`).
- An ETH-in router row (`verified_kind` `router`, native ETH sold) is left as it is: ADR-029 8.2 gives it no USD when it was withheld. It is listed as `left=eth_in_router_rule`.
- A price that cannot be read, or that no source has, leaves the row (`left=read_failed`, `left=no_price`) and the run goes on. Order executions (DCA, limit, stop-loss) are not swaps rows and are not touched.
- The first source's historical helper (`fetchHistoricalPrice`) is not used: it accepts a round within 50% of the target age and reads at most 16 rounds, so for an old row it can answer with a price days away.

## Environment (names only; no value is ever printed)

| Name | For |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | the database (read; write only with `APPLY=1`) |
| `RPC_URL_1`, `RPC_URL_8453`, `RPC_URL_42161` | the `decimals()` read per chain (a public endpoint when unset, as in `verify-stored-swaps.ts`) |
| `APPLY=1` | write. Anything else, or unset, is a dry run |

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

It is safe to run twice: a row it filled is no longer a candidate, so the second run writes nothing. Each write is one update
conditioned on the row still being `confirmed` with both columns still empty, so a value stored meanwhile is never overwritten
(it is counted as "changed meanwhile").

## How to read the output

One line per candidate row (an illustration with made-up numbers, not a real row):

```
2026-12-16 12:16 UTC | id=1a2b3c4d | chain=8453 | UNI -> ETH | sold_raw=1806217274955688211 | bought_raw=5400000000000000 | verified=yes | table_today=21.67 | proposed=7.12 | side=sold source=defillama
```

- `id` is the first 8 characters of the row id; `verified` is whether the server verified the row on-chain.
- `table_today` is what the page adds for this row now (the typed estimate, or 0).
- `proposed` is what the page would add after the fill (the page's own rule on the proposed values); `side` says which stored value counts, `sold` (`amount_in_usd`) first, else `bought`.
- `left=...` instead of `proposed` means nothing would be written for that row, and why.

Then the totals: rows read, rows with both values empty, rows priced, rows left (by reason), the page's total today over the
swaps read, the proposed total, and the difference. The page's own figure also includes order executions, which this script does
not read, so the "page total today" here is lower than the page's.

Before you apply, look at: rows left as `no_price` (a token nobody prices: it stays counted as a trade and adds 0); rows with
`capped=3x` (the two sides disagreed by more than 3 times); `verified=no` rows (a row the server never verified on-chain: with
`SWAPS_PUBLIC_VERIFIED_ONLY=true` the page does not count it at all); and any line whose `proposed` is far from what you expect
for that day.

## After it has run

Order executions have no stored USD value and keep the typed estimate; removing the typed table from the page (a later change)
would take them to 0 unless they get a value of their own. The API reports `estimatedTradeCount` (counted trades still valued by
the table, executions included) and `unpricedTradeCount` (counted trades that add 0); the page does not show them yet.
