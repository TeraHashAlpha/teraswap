-- ══════════════════════════════════════════════════════════
--  [chore/production-schema-drift-guard] orders.error: record of a change ALREADY APPLIED BY HAND to the live
--  database by the owner on 2026-12-04. Nothing is left to run on production.
--
--  Why: contracts/order-engine/schema.sql declares `error`, but no migration ever added it and the production
--  `orders` table did not have it. The order reads name it (PR #709), so every read from the server failed with
--  42703 and the site could not show an order's progress from the database.
--
--  The statement below is the one the owner ran. It is here so a database built from supabase/migrations/ gets the
--  column too. Idempotent (IF NOT EXISTS): safe to re-run. TEXT, nullable, no default, no index, no RLS change.
--  The keeper writes it on a permanent failure (retry-policy.js buildOrderFailurePatch).
--
--  The column list of production is kept in supabase/production-columns/orders.json
--  (docs/Runbooks/EXECUTOR-OPERATIONS.md § 10).
-- ══════════════════════════════════════════════════════════

ALTER TABLE orders ADD COLUMN IF NOT EXISTS error TEXT;

-- ROLLBACK (not intended: without the column every order read and the keeper's failure write fail again):
--   ALTER TABLE orders DROP COLUMN IF EXISTS error;
