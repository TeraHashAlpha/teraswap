-- [goal 189] The USD value of what an order execution (DCA, limit, stop-loss fill) SOLD.
--
-- Nullable, no default, no index. NULL means "no stored value": the Analytics volume keeps counting the fill by the typed
-- estimate until a value is written (src/lib/swap-log/volume.ts). Rows are filled by scripts/swaps/backfill-usd.ts.
-- THE OWNER APPLIES THIS BY HAND (docs/Runbooks/BACKFILL-SWAP-USD.md). RLS and grants of the table are unchanged.

ALTER TABLE public.order_executions ADD COLUMN IF NOT EXISTS amount_in_usd NUMERIC;

-- ROLLBACK: ALTER TABLE public.order_executions DROP COLUMN IF EXISTS amount_in_usd;
