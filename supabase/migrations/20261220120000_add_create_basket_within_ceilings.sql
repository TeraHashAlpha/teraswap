-- ══════════════════════════════════════════════════════════
--  [goal 188 E] A Split DCA basket and its three leg orders, ALL OR NONE, under the creation ceilings of
--  create_order_within_ceilings (20261201180000_add_create_order_within_ceilings.sql), with the three rows counted
--  together.
--
--  POST /api/baskets writes ONLY through this function (src/lib/basket/create.ts). One call, one transaction:
--    0. lock_timeout 2 s for every lock wait of the call (55P03), as the orders function; the arguments are checked
--       (22023): p_basket an object; p_orders an array of exactly three objects, in leg order, each one a DCA order of
--       the basket's wallet, chain and token sold, buying its leg's token, with dcaTotal = the leg's n and the leg's
--       order hash, written lower case (0x + 64 hex: the server's hash is never upper case); p_trust NULL or one class
--       per leg;
--    1. the SAME two advisory transaction locks as the orders function, in the same order: the chain (28001,
--       chain_id), then the wallet on that chain (28002, hashtext('<chain_id>:<wallet>')). A basket and an ordinary
--       order of one wallet on one chain wait for each other: their ceilings count each other's rows;
--    2. the SAME three ceilings, live = 'active' or 'executing', the three new rows counted together:
--         wallet     live + 3 must stay within 36 per wallet per chain, any class;
--         pools      only once live + 3 on the chain exceeds 400 (below that no pool can overflow): without p_trust
--                    nothing is inserted and the answer is {"refused": "class_needed"}; with it, the untrusted legs
--                    must fit within 400 live untrusted orders and the trusted legs within 2,000 live trusted ones
--                    (a row is trusted exactly as in the orders function: its token_in is one of p_trusted's tokens
--                    and its price_feed is the zero address or that token's feed);
--       for ONE new row these are the orders function's own tests (live >= 36, live >= 400, ...);
--    3. a leg hash that ANY order row or ANY basket already holds (compared lower case) refuses the call:
--       {"refused": "exists"} (the unique index on orders.order_hash would refuse an equal text anyway; this also
--       sees another letter case, and a basket's leg columns, which have no unique index);
--    4. the time check: more than 2 s since the call started raises query_canceled (57014); nothing is inserted;
--    5. the four inserts: the basket (status 'active'), then its three orders in leg order, each with basket_id = the
--       new basket's id and status 'active'. Any error in any of them (a CHECK, a NOT NULL, the unique order hash)
--       aborts the whole call: no basket row and no order row remain.
--  It returns {"basket": <row>, "orders": [<leg 0 row>, <leg 1 row>, <leg 2 row>]} or {"refused": "<word>"}.
--
--  Isolation, RLS, privileges: as the orders function. Written for READ COMMITTED. SECURITY INVOKER (the route calls
--  it with the service role). EXECUTE revoked from PUBLIC, anon and authenticated, granted to service_role only.
--
--  Fail closed: the route answers 503 when this function is missing or errors (an insert's own data error: 500; a
--  unique-hash violation: 409); it never writes a basket or a leg any other way.
--
--  Reads the columns of migration 20261116120000_baskets_split_dca.sql (baskets, orders.basket_id) and of schema.sql's
--  orders, floor_tier / floor_ack_at included: both must be applied first.
--
--  OPS: applied to the LIVE database BY THE OWNER, by hand, before BASKET_DCA_ENABLED is set: docs/Runbooks/
--  EXECUTOR-OPERATIONS.md § 11 "Split DCA: before the flag" (the SQL, the read that confirms it, and the separate
--  CREATE INDEX CONCURRENTLY of idx_orders_basket_id). CI does not run migrations against production.
--  Idempotent (CREATE OR REPLACE): safe to re-run. It creates no table, column, index or row.
--
--  [goal 188b, A130 S-2] Named 20261220120000 (it was 20261219120000, a prefix main's
--  20261219120000_order_executions_amount_in_usd.sql also has); it had been applied nowhere. Its first statement sets
--  lock_timeout for the session that runs this file: the CREATE OR REPLACE, REVOKE and GRANT below each take a lock, and
--  wait for it 3 s at most (55P03, nothing changed: run the file again later), never behind a long transaction.
-- ══════════════════════════════════════════════════════════

SET lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.create_basket_within_ceilings(
  p_basket  jsonb,
  p_orders  jsonb,
  p_trust   jsonb DEFAULT NULL,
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
  c_legs          CONSTANT integer := 3;
  v_chain     integer;
  v_wallet    text;
  v_token_in  text;
  v_hashes    text[] := ARRAY[]::text[];
  v_order     jsonb;
  v_hash      text;
  v_class     text;
  v_untrusted integer := 0;
  v_trusted_n integer := 0;
  v_live      integer;
  v_trusted   integer;
  v_basket    baskets;
  v_row       orders;
  v_rows      jsonb := '[]'::jsonb;
  v_started   CONSTANT timestamptz := clock_timestamp();
BEGIN
  -- 0. Each lock wait of this call gives up after 2 s (55P03), as in create_order_within_ceilings.
  SET LOCAL lock_timeout = '2s';
  IF p_basket IS NULL OR jsonb_typeof(p_basket) <> 'object' THEN
    RAISE EXCEPTION 'create_basket_within_ceilings: p_basket must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF p_orders IS NULL OR jsonb_typeof(p_orders) <> 'array' OR jsonb_array_length(p_orders) <> c_legs THEN
    RAISE EXCEPTION 'create_basket_within_ceilings: p_orders must be an array of the three leg orders' USING ERRCODE = '22023';
  END IF;
  IF p_trust IS NOT NULL AND (jsonb_typeof(p_trust) <> 'array' OR jsonb_array_length(p_trust) <> c_legs) THEN
    RAISE EXCEPTION 'create_basket_within_ceilings: p_trust must be null or one class per leg' USING ERRCODE = '22023';
  END IF;
  IF p_trusted IS NOT NULL AND jsonb_typeof(p_trusted) <> 'array' THEN
    RAISE EXCEPTION 'create_basket_within_ceilings: p_trusted must be a JSON array' USING ERRCODE = '22023';
  END IF;
  v_chain    := (p_basket->>'chain_id')::integer;
  v_wallet   := lower(p_basket->>'wallet');
  v_token_in := lower(p_basket->>'token_in');
  IF v_chain IS NULL OR v_wallet IS NULL OR v_token_in IS NULL THEN
    RAISE EXCEPTION 'create_basket_within_ceilings: chain_id, wallet and token_in are required' USING ERRCODE = '22023';
  END IF;

  -- Each leg order belongs to this basket, in leg order.
  FOR i IN 0 .. c_legs - 1 LOOP
    v_order := p_orders->i;
    v_hash  := p_basket->>format('leg%s_order_hash', i);
    IF jsonb_typeof(v_order) IS DISTINCT FROM 'object'
       OR v_hash IS NULL OR v_hash !~ '^0x[0-9a-f]{64}$'
       OR v_order->>'order_hash' IS DISTINCT FROM v_hash
       OR v_order->>'order_type' IS DISTINCT FROM 'dca'
       OR (v_order->>'chain_id')::integer IS DISTINCT FROM v_chain
       OR lower(v_order->>'wallet') IS DISTINCT FROM v_wallet
       OR lower(v_order->>'token_in') IS DISTINCT FROM v_token_in
       OR lower(v_order->>'token_out') IS DISTINCT FROM lower(p_basket->>format('leg%s_token_out', i))
       OR (v_order->>'dca_total')::integer IS DISTINCT FROM (p_basket->>format('leg%s_n', i))::integer
    THEN
      RAISE EXCEPTION 'create_basket_within_ceilings: order % is not leg % of the basket', i, i USING ERRCODE = '22023';
    END IF;
    v_hashes := v_hashes || v_hash;
    IF p_trust IS NOT NULL THEN
      v_class := p_trust->>i;
      IF v_class = 'untrusted' THEN
        v_untrusted := v_untrusted + 1;
      ELSIF v_class = 'trusted' THEN
        v_trusted_n := v_trusted_n + 1;
      ELSE
        RAISE EXCEPTION 'create_basket_within_ceilings: p_trust must hold trusted or untrusted per leg' USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  -- 1. The locks of create_order_within_ceilings: the chain, then the wallet. Held until commit or rollback.
  PERFORM pg_advisory_xact_lock(28001, v_chain);
  PERFORM pg_advisory_xact_lock(28002, hashtext(v_chain::text || ':' || v_wallet));

  -- 2a. The wallet: the three legs must fit within 36 live orders on this chain, any class.
  SELECT count(*) INTO v_live
    FROM orders
   WHERE wallet = v_wallet AND chain_id = v_chain AND status IN ('active', 'executing');
  IF v_live + c_legs > c_max_wallet THEN
    RETURN jsonb_build_object('refused', 'wallet');
  END IF;

  -- 2b. The two pools: only once the chain's live orders plus the three legs exceed 400.
  SELECT count(*) INTO v_live
    FROM orders
   WHERE chain_id = v_chain AND status IN ('active', 'executing');
  IF v_live + c_legs > c_max_untrusted THEN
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
    IF v_untrusted > 0 AND v_live - v_trusted + v_untrusted > c_max_untrusted THEN
      RETURN jsonb_build_object('refused', 'untrusted');
    END IF;
    IF v_trusted_n > 0 AND v_trusted + v_trusted_n > c_max_trusted THEN
      RETURN jsonb_build_object('refused', 'trusted');
    END IF;
  END IF;

  -- 3. A leg hash an order or a basket already holds, in any letter case.
  IF EXISTS (SELECT 1 FROM orders WHERE lower(order_hash) = ANY (v_hashes))
     OR EXISTS (
       SELECT 1 FROM baskets
        WHERE lower(leg0_order_hash) = ANY (v_hashes)
           OR lower(leg1_order_hash) = ANY (v_hashes)
           OR lower(leg2_order_hash) = ANY (v_hashes)
     ) THEN
    RETURN jsonb_build_object('refused', 'exists');
  END IF;

  -- 4. More than 2 s since the call started (the lock waits, the counts, the lookups): give up, insert nothing.
  IF clock_timestamp() - v_started > interval '2 seconds' THEN
    RAISE EXCEPTION 'create_basket_within_ceilings: % since the call started (bound 2 s), nothing inserted', clock_timestamp() - v_started
      USING ERRCODE = 'query_canceled';
  END IF;

  -- 5a. The basket. Its id and created_at are the table's defaults; its status is always 'active'.
  INSERT INTO baskets (
    wallet, chain_id, token_in, capital, cadence_s, cycles, t0, first_buy, mode, threshold_bps, stable_leg, band_bps,
    band_ack_at,
    leg0_token_out, leg0_n, leg0_weight_num, leg0_weight_den, leg0_order_hash,
    leg1_token_out, leg1_n, leg1_weight_num, leg1_weight_den, leg1_order_hash,
    leg2_token_out, leg2_n, leg2_weight_num, leg2_weight_den, leg2_order_hash,
    status
  )
  SELECT r.wallet, r.chain_id, r.token_in, r.capital, r.cadence_s, r.cycles, r.t0, r.first_buy, r.mode, r.threshold_bps,
         r.stable_leg, r.band_bps, r.band_ack_at,
         r.leg0_token_out, r.leg0_n, r.leg0_weight_num, r.leg0_weight_den, r.leg0_order_hash,
         r.leg1_token_out, r.leg1_n, r.leg1_weight_num, r.leg1_weight_den, r.leg1_order_hash,
         r.leg2_token_out, r.leg2_n, r.leg2_weight_num, r.leg2_weight_den, r.leg2_order_hash,
         'active'
    FROM jsonb_populate_record(NULL::baskets, p_basket) AS r
  RETURNING * INTO v_basket;

  -- 5b. The three leg orders, in leg order: the columns POST /api/orders writes, plus basket_id. Status 'active'.
  FOR i IN 0 .. c_legs - 1 LOOP
    INSERT INTO orders (
      wallet, order_type, token_in, token_in_symbol, token_out, token_out_symbol, amount_in, min_amount_out,
      target_price, price_feed, price_condition, expiry, nonce, signature, order_hash, dca_interval, dca_total,
      router, order_data, token_in_decimals, token_out_decimals, chain_id, floor_tier, floor_ack_at, basket_id, status
    )
    SELECT r.wallet, r.order_type, r.token_in, r.token_in_symbol, r.token_out, r.token_out_symbol, r.amount_in, r.min_amount_out,
           r.target_price, r.price_feed, r.price_condition, r.expiry, r.nonce, r.signature, r.order_hash, r.dca_interval, r.dca_total,
           r.router, r.order_data, r.token_in_decimals, r.token_out_decimals, r.chain_id, r.floor_tier, r.floor_ack_at, v_basket.id, 'active'
      FROM jsonb_populate_record(NULL::orders, p_orders->i) AS r
    RETURNING * INTO v_row;
    v_rows := v_rows || jsonb_build_array(to_jsonb(v_row));
  END LOOP;

  RETURN jsonb_build_object('basket', to_jsonb(v_basket), 'orders', v_rows);
END;
$$;

COMMENT ON FUNCTION public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb) IS
  'POST /api/baskets: a Split DCA basket and its three leg orders in one transaction, all or none, under the advisory locks and ceilings of create_order_within_ceilings (36 live per wallet per chain, 400 untrusted / 2,000 trusted per chain), the three rows counted together; refuses a leg hash any order or basket holds. Returns {"basket": row, "orders": [3 rows]} or {"refused": "wallet"|"untrusted"|"trusted"|"class_needed"|"exists"}. Lock waits give up after 2 s (55P03); past 2 s since the call started it raises 57014 and inserts nothing. goal 188 E.';

REVOKE ALL ON FUNCTION public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb) TO service_role;

-- ROLLBACK (incident response only; not run automatically). Unset BASKET_DCA_ENABLED FIRST (the route then answers 503
-- before it calls the function), then:
--   DROP FUNCTION IF EXISTS public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb);
-- No table, column, index or row is created by this migration, so nothing else is to be undone. Baskets and legs it
-- created stay (they are ordinary rows the keeper serves); cancel them through the API, never by deleting rows.
