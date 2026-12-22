# fix/orders-api-accepts-what-the-site-offers (goal 200). Auditor required

- [x] R1 two grids (`orders-accept-grid.test.ts`), rows of legitimate orders recorded on main 4ab2dd3c
- [x] R2 one accept table (`src/lib/order-engine/site-orders.ts`, asked by the route after recovery, before any database call)
- [x] R3 a DCA's signed fields (`orders-accept-dca-fields.test.ts`)
- [ ] R4 unsigned fields the route stores
- [ ] `scripts/agent-verify.sh --codeql`, once, on the last commit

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
