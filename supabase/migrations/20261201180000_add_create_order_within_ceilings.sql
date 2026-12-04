-- ══════════════════════════════════════════════════════════
--  [goal 150b R2 / audit A114 S-3] The creation ceilings of POST /api/orders, made ATOMIC.
--
--  Why: the route counted live orders, then inserted, in separate requests with no lock. Requests that arrive
--  together all read the same count and all insert: measured by audit A114, an untrusted pool at 399 plus 100
--  parallel POSTs ended at 499 (ceiling 400), a wallet at 35 plus 20 parallel POSTs at 55 (ceiling 36).
--
--  Now ONE function counts and inserts in ONE transaction:
--    1. two advisory TRANSACTION locks, always in this order: the chain (key 28001, chain_id), then the wallet on
--       that chain (key 28002, hashtext('<chain_id>:<wallet>')). Every creation on a chain waits for the one
--       before it to commit or roll back; the locks end with the transaction (no unlock to forget);
--    2. the three ceilings, counting rows whose status is `active` or `executing` (owner answer 4c, 2026-11-30):
--         wallet     36 live orders per wallet per chain, any class            (owner decision 6.b)
--         untrusted  400 live UNTRUSTED orders per chain                        (owner decision 6.a)
--         trusted    2,000 live TRUSTED orders per chain                        (goal 150b R1.1)
--    3. the time check: more than 2 s since the call started raises query_canceled (57014); nothing is inserted;
--    4. the insert, with status 'active'. It returns {"order": <the row>} or {"refused": "<ceiling>"}.
--
--  Time bound [goal 150c R2-4 / audit A114b; owner answer 2026-12-03]: below the route's 3 s abort
--  (ORDER_CEILING_TIMEOUT_MS), so a call the route gave up on cannot insert after it answered 503.
--    lock_timeout = 2 s (SET LOCAL, first statement): EACH lock wait of the call, the two advisory locks and any
--      row or index lock of the insert, gives up after 2 s with 55P03 (lock_not_available); nothing is inserted.
--    No statement_timeout: PostgreSQL arms that timer when the top-level statement starts (postgres.c
--      enable_statement_timeout) and a SET inside a function does not re-arm it, so it would bound nothing in this
--      call. Step 3 bounds the whole call instead (two lock waits of 1.9 s each would otherwise pass).
--    The route maps both codes to 503 (src/lib/order-engine/order-ceilings.ts: every code outside classes 22/23).
--
--  The class of an order (ADR-028 §4.1) is decided in the APP from the signed tokenIn and priceFeed and the
--  chain's executor registry (src/lib/order-engine/trust-class.ts); the function never reads the chain:
--    p_trust    'trusted' | 'untrusted' | NULL. NULL = not decided yet. The two pool ceilings can only be reached
--               once the chain holds 400 live orders of any class; below that the row is inserted without a class.
--               At 400 or more and p_trust NULL, nothing is inserted and the answer is {"refused": "class_needed"}:
--               the route decides the class (an on-chain read) and calls again. Each call decides under its own
--               locks, so the second call is as atomic as the first.
--    p_trusted  the chain's trusted tokens, [{"token": "0x…", "feed": "0x…"}, …], lower case. A stored row is
--               TRUSTED when its token_in is one of them and its price_feed is the zero address or that token's
--               feed; every other live row is UNTRUSTED (a legacy empty price_feed included: stricter).
--
--  Isolation: written for READ COMMITTED (PostgREST's and Postgres's default): every statement after the lock takes
--  a new snapshot, so the counts see every creation that committed before this one got the lock. Under REPEATABLE
--  READ the snapshot could predate the lock: do not call it from such a transaction.
--
--  Fail closed: the route answers 503 when this function is missing or errors (only a unique-hash violation keeps its
--  409, and an insert's own data error its 500, as before); it never falls back to an insert without the ceilings.
--
--  RLS: SECURITY INVOKER (the route calls it with the service role, which bypasses RLS as its insert always did).
--  EXECUTE is revoked from PUBLIC, anon and authenticated and granted to service_role only: through PostgREST a
--  browser cannot call it.
--
--  OPS: apply to the LIVE Supabase DB MANUALLY, BEFORE the merge of the PR that ships the route calling it (CI does
--  NOT run migrations against prod). The route refuses every new order with a 503 while the function is missing.
--  It reads the columns of schema.sql including floor_tier / floor_ack_at (20261011120000_orders_floor_tier_consent.sql):
--  that migration must be applied first. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9.
--  Idempotent (CREATE OR REPLACE): safe to re-run.
-- ══════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.create_order_within_ceilings(
  p_order   jsonb,
  p_trust   text  DEFAULT NULL,
  p_trusted jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_max_wallet    CONSTANT integer := 36;
  c_max_untrusted CONSTANT integer := 400;
  c_max_trusted   CONSTANT integer := 2000;
  c_zero          CONSTANT text    := '0x0000000000000000000000000000000000000000';
  v_chain   integer;
  v_wallet  text;
  v_live    integer;
  v_trusted integer;
  v_row     orders;
  v_started CONSTANT timestamptz := clock_timestamp(); -- [goal 150c R2-4] when this call started
BEGIN
  -- 0. [goal 150c R2-4] Each lock wait of this call gives up after 2 s (55P03). No statement_timeout: see the header.
  SET LOCAL lock_timeout = '2s';
  IF p_order IS NULL OR jsonb_typeof(p_order) <> 'object' THEN
    RAISE EXCEPTION 'create_order_within_ceilings: p_order must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF p_trust IS NOT NULL AND p_trust NOT IN ('trusted', 'untrusted') THEN
    RAISE EXCEPTION 'create_order_within_ceilings: p_trust must be trusted, untrusted or null' USING ERRCODE = '22023';
  END IF;
  IF p_trusted IS NOT NULL AND jsonb_typeof(p_trusted) <> 'array' THEN
    RAISE EXCEPTION 'create_order_within_ceilings: p_trusted must be a JSON array' USING ERRCODE = '22023';
  END IF;
  v_chain  := (p_order->>'chain_id')::integer;
  v_wallet := lower(p_order->>'wallet');
  IF v_chain IS NULL OR v_wallet IS NULL THEN
    RAISE EXCEPTION 'create_order_within_ceilings: chain_id and wallet are required' USING ERRCODE = '22023';
  END IF;

  -- 1. The locks: the chain, then the wallet. Held until this transaction commits or rolls back.
  PERFORM pg_advisory_xact_lock(28001, v_chain);
  PERFORM pg_advisory_xact_lock(28002, hashtext(v_chain::text || ':' || v_wallet));

  -- 2a. The wallet: 36 live orders on this chain, any class.
  SELECT count(*) INTO v_live
    FROM orders
   WHERE wallet = v_wallet AND chain_id = v_chain AND status IN ('active', 'executing');
  IF v_live >= c_max_wallet THEN
    RETURN jsonb_build_object('refused', 'wallet');
  END IF;

  -- 2b. The two pools: only once the chain holds 400 live orders of any class.
  SELECT count(*) INTO v_live
    FROM orders
   WHERE chain_id = v_chain AND status IN ('active', 'executing');
  IF v_live >= c_max_untrusted THEN
    IF p_trust IS NULL THEN
      RETURN jsonb_build_object('refused', 'class_needed');
    END IF;
    SELECT count(*) INTO v_trusted
      FROM orders o
     WHERE o.chain_id = v_chain
       AND o.status IN ('active', 'executing')
       AND EXISTS (
             SELECT 1
               FROM jsonb_to_recordset(coalesce(p_trusted, '[]'::jsonb)) AS t(token text, feed text)
              WHERE o.token_in = lower(t.token)
                AND lower(o.price_feed) IN (c_zero, lower(t.feed))
           );
    IF p_trust = 'untrusted' AND v_live - v_trusted >= c_max_untrusted THEN
      RETURN jsonb_build_object('refused', 'untrusted');
    END IF;
    IF p_trust = 'trusted' AND v_trusted >= c_max_trusted THEN
      RETURN jsonb_build_object('refused', 'trusted');
    END IF;
  END IF;

  -- 3. [goal 150c R2-4] More than 2 s since the call started (the lock waits and the counts): give up, insert nothing.
  IF clock_timestamp() - v_started > interval '2 seconds' THEN
    RAISE EXCEPTION 'create_order_within_ceilings: % since the call started (bound 2 s), nothing inserted', clock_timestamp() - v_started
      USING ERRCODE = 'query_canceled';
  END IF;

  -- 4. The insert: the columns POST /api/orders writes, read from p_order; the status is always 'active'.
  INSERT INTO orders (
    wallet, order_type, token_in, token_in_symbol, token_out, token_out_symbol, amount_in, min_amount_out,
    target_price, price_feed, price_condition, expiry, nonce, signature, order_hash, dca_interval, dca_total,
    router, order_data, token_in_decimals, token_out_decimals, chain_id, floor_tier, floor_ack_at, status
  )
  SELECT r.wallet, r.order_type, r.token_in, r.token_in_symbol, r.token_out, r.token_out_symbol, r.amount_in, r.min_amount_out,
         r.target_price, r.price_feed, r.price_condition, r.expiry, r.nonce, r.signature, r.order_hash, r.dca_interval, r.dca_total,
         r.router, r.order_data, r.token_in_decimals, r.token_out_decimals, r.chain_id, r.floor_tier, r.floor_ack_at, 'active'
    FROM jsonb_populate_record(NULL::orders, p_order) AS r
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('order', to_jsonb(v_row));
END;
$$;

COMMENT ON FUNCTION public.create_order_within_ceilings(jsonb, text, jsonb) IS
  'POST /api/orders: count and insert under advisory locks (chain, then wallet). Ceilings: 36 live per wallet per chain, 400 live untrusted and 2,000 live trusted per chain. Returns {"order": row} or {"refused": "wallet"|"untrusted"|"trusted"|"class_needed"}. Each lock wait gives up after 2 s (55P03); past 2 s since the call started it raises 57014 and inserts nothing. goal 150b R2, audit A114 S-3; goal 150c R2-4.';

REVOKE ALL ON FUNCTION public.create_order_within_ceilings(jsonb, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_order_within_ceilings(jsonb, text, jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_order_within_ceilings(jsonb, text, jsonb) TO service_role;

-- ROLLBACK (incident response only; not run automatically). Roll the route back FIRST (a route that calls the
-- function answers 503 to every new order once it is gone), then:
--   DROP FUNCTION IF EXISTS public.create_order_within_ceilings(jsonb, text, jsonb);
-- No table, column, index or row is created by this migration, so nothing else is to be undone.
