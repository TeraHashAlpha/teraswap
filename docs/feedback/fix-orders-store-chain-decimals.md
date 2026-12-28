# fix/orders-store-chain-decimals (goal 201). Auditor required

- [x] R1 the route stores both tokens' on-chain decimals, refuses a different claim, refuses when unreadable
- [x] R2 every panel order stored exactly as on main
- [x] R3 the keeper's fallback to 18: measured, never reached, keeper unchanged
- [x] R4 read-only report of stored rows that differ
- [x] `scripts/agent-verify.sh --codeql`: PASS on 238b57ba, one run, Node 22.23.5 (suite:       PASS 14380 tests passed, 0 failed, 682 files)

## Proof
1. `orders-chain-decimals.test.ts`, real route and reader over a stubbed network: 44 of 72 fail on main's four source files, 72 pass here.
   Omitted `tokenOutDecimals` on USDC: main stores 18, now 6. 19 and 20 claimed for WETH: main stores them, now 422. A failed read: 422, no row.
2. A133's table with the keeper's own functions: the control gives its numbers (19 passes the half route, 20 the cap too, 6 refuses a fair
   one). Through the route, 104 pairs of claims: 16 stored, all [18, 6]; 88 refused.
3. 435 generated orders (0, 6, 8, 18 decimals; both chains) have the sha-256 of the row main c4986da6 stored. The 112 of goal 200 still match.
   `route.create-differential`: 20 of 2 332 cases differ from main, each listed in the file with its new answer.
4. postgres:15, schema.sql and migrations: both columns NOT NULL; the creation function with a null or missing value fails 23502, no row. Every
   writer since the columns exist (2026-03-11) sends a number, and an order lives 90 days at most.
5. Scratch database, 1300 rows, 34 planted (3 more on cancelled orders): exactly the 34 listed, table hash unchanged, only GET sent, read-only role.

RPC reads of decimals per accepted order: output priced 2 before, 2 now (main read tokenOut twice); output unpriced 4 before, 2 now.
No limit changed.

## What the panels send
Both send the token's catalog or imported decimals through `useOrderEngine`. Catalog against the recorded on-chain values: Base 495 of 495
and Arbitrum 417 of 417 equal (native ETH is signed as WETH). An import reads them on chain. None differs, so nothing to stop for.

### Edge case
- Arbitrum's catalog has a 0-decimals token (CAW). The route's reader takes 1 to 30, so using it as is would have refused selling CAW, which main
  accepts. tokenIn is read with 0 to 36; tokenOut keeps 1 to 30, so buying CAW is still refused.
- The Split DCA path keeps its token table and its own reads: its behaviour is unchanged.

### Concern
- An order whose tokenIn decimals cannot be read is now refused even when the output is priced: a brief RPC failure blocks creation (R1 asks for it).
- Three older v2 suites did not mock `decimals()`. My first run of them sent a few reads for made-up addresses to public RPCs; mocked since.
- Production's NOT NULL was not read. To check: `select column_name, is_nullable from information_schema.columns where table_name = 'orders'
  and column_name like 'token\_%\_decimals';`
