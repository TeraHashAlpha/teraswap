# Feedback: fix/analytics-volume-no-typed-prices (goal 191)

Spec: `~/Desktop/teraswap-architect-pack/goals/191-details.md` (binding). Audit behind it: A130.

## Task checklist

- [ ] Commit 1: `APPROX_PRICES` leaves the volume path; no trade is valued by symbol; no stored value adds 0 and is unpriced.
- [ ] Commit 2: a stored EXECUTION value counts only as a JSON number from 0 to 10 000 (A130 S-1); above it counts 10 000 and one warn line.
- [ ] Commit 3: MEASURE ONLY, every other place under src/ that trusts an order's symbol from the request.
- [ ] Commit 4: runbook and product-claims words.
- [ ] Evidence 1 to 5 below.
- [ ] ONE `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit (every run listed).
- [ ] Push, compare link, stop (no PR action).

## Commit 3: where else an order's symbol is read as if it were trusted (measured from the code only, nothing changed)

Source of the lie: `POST /api/orders` stores `token_in_symbol`, `token_out_symbol` (and the decimals) from the request body
(`src/app/api/orders/route.ts:962-964`; no catalog check seen there). A swap row is different: `confirm.ts:153,155` rewrites its
symbols from the catalog at confirmation. So the places below matter for ORDER rows (orders and their executions).

| Where (file:line) | What it does with the symbol | What a wrong symbol changes |
|---|---|---|
| `src/lib/order-engine/usd.ts:35,55` `APPROX_PRICES`, `fillUsd` (a second typed table, untouched, still states "shared with the analytics route", now stale) | price by symbol, decimals passed in | the per-fill "~$x" label |
| `src/components/dca/DCAFillsTimeline.tsx:28` (v1), `src/ui/v2/dca/positions-model.ts:145` -> `FillsTimeline.tsx:57` (v2): the only two callers of `fillUsd` | show "~$x" per fill, symbol and decimals from the order | a USDC fill labelled WBTC shows "~$950 000"; display only, no total |
| `src/app/api/analytics/route.ts:304-311,319-326` (this goal left it) | `recentTrades.tokenIn/tokenOut` = order symbols, `amountIn` = `rawToHuman(chunk, symbol)` (decimals by symbol, default 18), `topPairs` keyed by symbol pair | the PUBLIC feed (finished orders only) and Popular Pairs show the typed label and a wrong human amount; USD is no longer touched |
| `src/app/api/history/route.ts:193-194` -> `src/ui/v2/history/HistoryTab.tsx:28,30`, `history-model.ts:55-75` `historyDecimals`; `src/components/WalletHistory.tsx:57-68,235-239` | fill rows carry the order's symbols; the page scales the raw amount by decimals looked up from the symbol | the amount shown (a 6-decimal token labelled "ETH" is shown 10^12 times too small); the wallet's own view |
| `src/app/api/analytics/export/route.ts:26-38,121-132` `humanAmount(..., symbol)`, pair text | CSV (swaps table only, `status` rows of `swaps`) | swaps carry catalog symbols after confirmation; an unconfirmed row keeps the caller's text |
| `src/lib/personal-analytics.ts:126-127` | pair label `token_in/token_out` over `swaps` rows | label only; `amount_in_usd` is read as stored |
| `src/app/api/monitor/route.ts:175-176` | `tokenIn/tokenOut` of `swaps` rows into the monitor | label only |
| `src/app/api/orders/[id]/executions/route.ts:108-109`, `src/hooks/useOrderEngine.ts:325-327`, `src/components/ExecutionTimeline.tsx:27-64` | pass the order's symbols (and decimals) to the order screens as read | the label beside every amount of the order, for whoever can read that order |

Not a finding of this goal, but the same root: the decimals of an order (`token_in_decimals`, `token_out_decimals`) are stored from the body too.
A later goal decides; the candidate rule is the one already used for swaps: derive the symbol (and decimals) from the catalog at write time.
