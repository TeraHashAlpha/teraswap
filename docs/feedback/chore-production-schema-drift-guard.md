# chore/production-schema-drift-guard (goal 156)

## Checklist
- [x] 1. Production snapshot of `orders` and the test that reads the names from the code
- [x] 2. Declared-vs-production lists
- [x] 3. Migration recording the manual `error` column
- [x] 4. `order_executions`: no usable production read in the repo; SQL printed for the owner
- [x] 5. Runbook section
- [x] `scripts/agent-verify.sh --keeper` once, push

## Evidence
1. `scripts/orders/production-columns.test.ts:49` (reader: `scripts/orders/orders-columns.ts`; snapshot: `supabase/production-columns/orders.json`). With `error` removed: 1 failed, 9 passed:
   `error (select, src/app/api/orders/order-read-columns.ts:0)` + `error (update, contracts/order-engine/executor/executor.js:857)`, `:1225`, `:1460`. A temporary `zz_col` planted in 13 places (read list, keeper PATCHes, creation INSERT, new row, cancel PATCH, embed): 13/13 red.
2. Declared by a `.sql` file, not in production: `basket_id` only. In production, declared by no file: none. (43 declared, 42 in production; 36 of the 42 are in `schema.sql` only, no migration, as `error` was.)
3. Item 3: `supabase/migrations/20261204120000_add_orders_error_column.sql`, marked applied by hand 2026-12-04, not run anywhere. Item 5: `EXECUTOR-OPERATIONS.md` § 10.
   Item 4: no `order_executions` snapshot. `DCA-VISIBILITY-DATA-2026-07.md:32` predates `next_best_out` / `next_best_source`, which the keeper writes, and its line 27 lists `error` as a live `orders` column. Owner runs:
   `select string_agg(column_name, ', ' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = 'order_executions';`
4. Verify once on `1d60a2d3` (last code commit, load 9.46), RESULT PASS: suite 12592/0, lint-delta +0, tsc 0, build, v1-css, parity 123/0, rpc-budget 36/0, keeper Node 20 and 22 2926/0. Pushed head = this docs commit. https://github.com/TeraHashAlpha/teraswap/compare/main...chore/production-schema-drift-guard
   NOT verified: CI; any database; column types, constraints, indexes, other tables; SQL functions other than the creation INSERT; row fields used after `select=*`; `scripts/` and `workers/` are not scanned.

## Feedback

### Concern
- `schema.sql` was wrong about one production column, so its constraints and indexes are unverified too (`unique_order_hash`, which duplicate refusal relies on, among them). Tests still build their database from `schema.sql` (`src/test-utils/orders-db-fixture.ts`).
- `basket_id` absent means `20261116120000_baskets_split_dca.sql` is likely not applied (`baskets`, `basket_ticks` not read).

### Further reads (beyond the goal's list)
- The goal's `156-details.md`; `order-ceilings.ts`; `orders/stats`, `[id]/executions`, `history`, `analytics` routes; `keeper-health-monitor.ts`; `monitoring-loop.ts`; `order-engine/config.ts`.
- Keeper: `reconcile.js`, `retry-policy.js`, `order-scan.js`, `record-execution.js`, `backfill-execution.mjs`, `list-missing-fills.mjs` (header), `kms-signer.js` (two lines).
- `fake-postgrest.ts`, `DCA-VISIBILITY-DATA-2026-07.md` + its prompt, the other `.sql` files (scanned for item 2), `vitest.config.ts`, `package.json`, `tsconfig.json`, `agent-verify.sh` (header).
