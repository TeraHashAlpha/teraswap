-- ══════════════════════════════════════════════════════════
--  [goal 193 A.3] Cancel a Split DCA basket and its live leg orders, ALL OR NONE.
--
--  POST /api/baskets/[id]/cancel writes ONLY through this function (src/lib/basket/cancel-store.ts), after it checked
--  the owner's signature. One call, one transaction:
--    0. lock_timeout 2 s for every lock wait of the call (55P03), as the two creation functions; the three arguments
--       are required (22023);
--    1. the wallet's advisory transaction lock of create_order_within_ceilings and create_basket_within_ceilings (28002,
--       hashtext('<chain_id>:<wallet>')): a create and a cancel of one wallet on one chain wait for each other, and so do
--       two cancels. NOT the chain's lock (28001): a cancel only takes rows out of the counts that lock protects. The
--       creation functions take 28001 before 28002 and this one never waits for 28001, so they cannot deadlock;
--    2. the basket `p_id` of that wallet and chain, its row locked. None (an unknown id, another wallet's, another
--       chain's): {"refused": "not_found"}, the same answer for the three. 'completed' or 'expired':
--       {"refused": "not_active", "status": "<status>"}. Nothing is written in either case;
--    3. a basket already 'cancelled': its legs as they are now, NOTHING written (`changed` false);
--    4. an 'active' basket: its three orders' rows are locked and read; more than 2 s since the call started raises
--       query_canceled (57014), nothing written; then two writes: the basket becomes 'cancelled', and each of its orders
--       that was 'active' or 'executing' becomes 'cancelled'. An order already 'executed', 'expired', 'failed' or
--       'cancelled' is untouched. Any error in either write aborts both.
--       An 'executing' order may have a transaction in flight: the keeper records that fill and keeps 'cancelled'
--       (contracts/order-engine/executor/executor.js patchFillRow), so it is cancelled here too, and the answer says
--       which ones they were (`was_executing`).
--  It returns {"basket": {"id", "status"}, "changed": <bool>, "legs": [three, in leg order: {"index", "token_out", "n",
--  "order_hash", "order_id", "symbol", "status", "executed", "was_executing", "order_data"}]} or {"refused": "<word>"}.
--  `status` is the order's status after the call. The orders are found by the order hashes the basket holds (the unique
--  index on orders.order_hash) and must carry its basket_id; a leg whose order row is missing has null for the order's
--  own values. NEVER a signature: the columns returned are named one by one, `signature` is not among them.
--
--  Isolation, RLS, privileges: as the creation functions. Written for READ COMMITTED. SECURITY INVOKER (the route calls
--  it with the service role). EXECUTE revoked from PUBLIC, anon and authenticated, granted to service_role only.
--
--  Fail closed: the route answers 503 when this function is missing or errors; it never cancels a basket or a leg any
--  other way. (PATCH /api/orders/[id] still cancels ONE leg: the basket goes on, ADR-027 §8.)
--
--  Reads and writes the columns of 20261116120000_baskets_split_dca.sql (baskets, orders.basket_id) and of schema.sql's
--  orders: both must be applied first. orders.updated_at is left to the table's own trigger, as in the PATCH route.
--
--  OPS: applied to the LIVE database BY THE OWNER, by hand, before BASKET_DCA_ENABLED is set: docs/Runbooks/
--  EXECUTOR-OPERATIONS.md § 11 "Split DCA: the cancel function" (the read before, this file, the read that confirms it).
--  CI does not run migrations against production. Idempotent (CREATE OR REPLACE): safe to re-run. It creates no table,
--  column, index or row. Its first statement sets lock_timeout for the session that runs this file: the CREATE OR
--  REPLACE, REVOKE and GRANT below each take a lock, and wait for it 3 s at most (55P03, nothing changed: run the file
--  again later), never behind a long transaction.
-- ══════════════════════════════════════════════════════════

SET lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.cancel_basket(
  p_id       uuid,
  p_wallet   text,
  p_chain_id integer
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_wallet    CONSTANT text := lower(p_wallet);
  v_basket    baskets;
  v_changed   boolean := false;
  v_live      uuid[];
  v_executing uuid[];
  v_legs      jsonb;
  v_started   CONSTANT timestamptz := clock_timestamp();
BEGIN
  -- 0. Each lock wait of this call gives up after 2 s (55P03), as in the creation functions.
  SET LOCAL lock_timeout = '2s';
  IF p_id IS NULL OR p_wallet IS NULL OR p_chain_id IS NULL THEN
    RAISE EXCEPTION 'cancel_basket: p_id, p_wallet and p_chain_id are required' USING ERRCODE = '22023';
  END IF;

  -- 1. The wallet's lock of the creation functions. Held until commit or rollback.
  PERFORM pg_advisory_xact_lock(28002, hashtext(p_chain_id::text || ':' || v_wallet));

  -- 2. The basket of this wallet on this chain. The row lock keeps the keeper's 'completed' / 'expired' write out.
  SELECT * INTO v_basket
    FROM baskets
   WHERE id = p_id AND wallet = v_wallet AND chain_id = p_chain_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('refused', 'not_found');
  END IF;
  IF v_basket.status NOT IN ('active', 'cancelled') THEN
    RETURN jsonb_build_object('refused', 'not_active', 'status', v_basket.status);
  END IF;

  IF v_basket.status = 'active' THEN
    -- 4a. The three orders, locked (the keeper's writes on them wait), with the status each has now.
    SELECT coalesce(array_agg(l.id) FILTER (WHERE l.status IN ('active', 'executing')), ARRAY[]::uuid[]),
           coalesce(array_agg(l.id) FILTER (WHERE l.status = 'executing'), ARRAY[]::uuid[])
      INTO v_live, v_executing
      FROM (
        SELECT o.id, o.status
          FROM orders o
         WHERE o.order_hash IN (v_basket.leg0_order_hash, v_basket.leg1_order_hash, v_basket.leg2_order_hash)
           AND o.basket_id = v_basket.id
         ORDER BY o.id
           FOR UPDATE
      ) AS l;

    -- 4b. More than 2 s since the call started (the lock waits): give up, cancel nothing.
    IF clock_timestamp() - v_started > interval '2 seconds' THEN
      RAISE EXCEPTION 'cancel_basket: % since the call started (bound 2 s), nothing cancelled', clock_timestamp() - v_started
        USING ERRCODE = 'query_canceled';
    END IF;

    -- 4c. The two writes: the basket, then its live orders.
    UPDATE baskets SET status = 'cancelled' WHERE id = v_basket.id;
    UPDATE orders SET status = 'cancelled' WHERE id = ANY (v_live);
    v_changed := true;
  END IF;

  -- The three legs in leg order, as they are now.
  SELECT jsonb_agg(
           jsonb_build_object(
             'index', leg.i,
             'token_out', leg.token_out,
             'n', leg.n,
             'order_hash', leg.order_hash,
             'order_id', o.id,
             'symbol', o.token_out_symbol,
             'status', o.status,
             'executed', o.dca_executed,
             'was_executing', coalesce(o.id = ANY (v_executing), false),
             'order_data', o.order_data
           ) ORDER BY leg.i
         )
    INTO v_legs
    FROM (VALUES
           (0, v_basket.leg0_token_out, v_basket.leg0_n, v_basket.leg0_order_hash),
           (1, v_basket.leg1_token_out, v_basket.leg1_n, v_basket.leg1_order_hash),
           (2, v_basket.leg2_token_out, v_basket.leg2_n, v_basket.leg2_order_hash)
         ) AS leg(i, token_out, n, order_hash)
    LEFT JOIN orders o ON o.order_hash = leg.order_hash AND o.basket_id = v_basket.id;

  RETURN jsonb_build_object(
    'basket', jsonb_build_object('id', v_basket.id, 'status', 'cancelled'),
    'changed', v_changed,
    'legs', v_legs
  );
END;
$$;

COMMENT ON FUNCTION public.cancel_basket(uuid, text, integer) IS
  'POST /api/baskets/[id]/cancel: marks a Split DCA basket of this wallet and chain and its live leg orders (active or executing) cancelled in one transaction, all or none, under the wallet advisory lock of the two creation functions. A basket already cancelled is returned with nothing written. Returns {"basket": {"id", "status"}, "changed": bool, "legs": [3]} (never a signature) or {"refused": "not_found"} or {"refused": "not_active", "status": text}. Lock waits give up after 2 s (55P03); past 2 s since the call started it raises 57014 and cancels nothing. goal 193.';

REVOKE ALL ON FUNCTION public.cancel_basket(uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cancel_basket(uuid, text, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_basket(uuid, text, integer) TO service_role;

-- ROLLBACK (incident response only; not run automatically). In one run:
--   SET lock_timeout = '3s';
--   DROP FUNCTION IF EXISTS public.cancel_basket(uuid, text, integer);
-- The route then answers 503 to every cancel and nothing is cancelled; the user still has the on-chain cancels and the
-- revoke of the allowance, and PATCH /api/orders/[id] per leg. No table, column, index or row is created by this
-- migration, so nothing else is to be undone. Baskets already cancelled stay cancelled.
