# fix/orders-api-accepts-what-the-site-offers (goal 200). Auditor required

- [x] R1 two grids (`src/ui/v2/dca/orders-accept-grid.test.ts`, there because it drives the v2 draft builder), rows of legitimate orders recorded on main 4ab2dd3c
- [x] R2 one accept table (`src/lib/order-engine/site-orders.ts`, asked by the route after recovery, before any database call)
- [x] R3 a DCA's signed fields (`orders-accept-dca-fields.test.ts`)
- [x] R4 unsigned fields the route stores (table below, no code)
- [x] `scripts/agent-verify.sh --codeql`: PASS on d099f389 (14189 tests, CodeQL 0 new). Run 1, on 10cbfa32, was red on two source guards, my files
  (v2 path named outside v2, forwarding header in a test helper): files fixed, guards unchanged

## R1. Site against API, production configuration (DCA on, Limit off)

| chain | version | limit | take-profit | stop-loss | DCA |
|---|---|---|---|---|---|
| 1 | v2 | API only | API only | neither | API only |
| 8453 | v2 | API only | API only | neither | API only |
| 8453 | v3 | API only (site if Limit on) | API only (site if Limit on) | neither | **site and API** |
| 42161 | v3 | neither | neither | neither | **site and API** |

Not listed = neither (v3 on 1, v2 on 42161: no executor). "API only" is the hole: 8 cells. The site signs v2 in no configuration: the DCA
panel mounts on `isDcaLive`, which needs `getOrderExecutorV3(chain)`, the value that makes it sign v3. Names that decide:
`NEXT_PUBLIC_DCA_ENABLED`, `NEXT_PUBLIC_LIMIT_ENABLED`, `NEXT_PUBLIC_ORDER_EXECUTOR_V3_ADDRESS_BASE` / `_ARBITRUM`,
`NEXT_PUBLIC_BASE_FEE_COLLECTOR`, `NEXT_PUBLIC_ARBITRUM_FEE_COLLECTOR`. The four orders of 22 Dec: all four stored by main.

## Proof
On main's route 38 of the 55 named tests fail (the 17 others are controls and the site grid); on the branch 55 pass. 22 Dec replay: the
three limits AND the v2 DCA are refused `order_kind_not_available`, no database call. 112 legitimate DCA rows equal main's byte for byte.
13 older suites post v2 or limit orders to test other checks: they mock `site-orders` open, no assertion changed. The baskets suite sets DCA live.

## R4. Stored from the body, not signed, not derived by the server

| field | shown or used | what a false value does |
|---|---|---|
| `token_in_symbol`, `token_out_symbol` | order lists, history, cancel sheet, public analytics (`analytics/route.ts:202,304`), new-order alert (`executor.js:4483`) | a false token name on public pages; the typed USD estimate of a fill with no stored USD follows it (`volume.ts:91`) |
| `token_in_decimals` (never checked) | keeper route, price floor and single-source $ cap (`executor.js:4866`, `5005`, `5079`); order amounts | too high: the floor's reference and the $ size shrink, so the off-chain floor and cap weaken for that order; too low: its buys are held back. The signed minimum and slippage still bind on chain |
| `token_out_decimals` (v3: checked only when sent; absent = 18) | same | absent on a 6-decimals token: reference too high, buys held back |
| `floor_ack_at` | returned by GET /api/orders, no page shows it; the tier beside it is the server's | a false time within the last 24 h, nothing else |

## Concern
- `minAmountOut` of a DCA has a lower bound only. A ceiling could refuse a real order when prices move, so none was added: an absurd minimum
  is stored and never fills. It counts against the live-order ceilings.
- Decimals reach the keeper unsigned: the server should store the chain's own. Proposed as its own goal.
- Not verified: production env values, a real wallet, the running keeper.
