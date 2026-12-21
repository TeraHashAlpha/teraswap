# Feedback: feat/split-dca-create-and-read-baskets (goal 188, Split DCA API first half)

Specification: `teraswap-architect-pack/goals/188-details.md` (BINDING), with `audits/177-split-dca-api-ground.md`.
Base: origin/main `3db4a653` (fetched 2026-12-19). Node v22.23.5 first on PATH (`/opt/homebrew/opt/node@22/bin`), `npm ci` exit 0.

## Task checklist

- [x] Commit 1: the checks of `POST /api/orders` moved into shared functions; that route answers exactly as on origin/main
      (differential over at least 2 000 generated requests, 0 differences, kept as a test). Three commits: 1a records
      the golden on the unchanged route (twice: the second also records database calls and log lines), 1b moves the
      checks.
- [x] Commit 2: one migration, a function inserting a basket and its three orders in one transaction under the existing
      ceilings; runbook section "Split DCA: before the flag"
- [x] Commit 3: `POST /api/baskets`
- [x] Commit 4: `GET /api/baskets`
- [x] Commit 5: tests (one per C/D rule, all-or-none at each of the 4 inserts, property of 500 baskets read back by the
      keeper's coordinator)
- [x] Commit 6: the production-column check stays green, no snapshot edited
- [x] Commit 7: SPEC corrections (§3 `t0` from the client and `minFill`; §7 rewritten as built); this file
- [x] ONE `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit, load gate checked first: PASS
      on `2d595089` (E7)
- [x] Push with the literal branch name, compare link, no PR action (this file's last commit is the head pushed; the
      owner opens the PR as a Draft, Auditor required)

## Evidence (one screen; the detail of each is in the appendix at the end)

1. **Differential of `POST /api/orders`**: 2 332 generated requests (280 valid, 896 single-field corruptions, 352 limits,
   432 floor acknowledgements, 72 body cases, 300 mixes) against the golden recorded on origin/main's route: **0
   differences** in status, body, database calls and log lines; 4 negative controls each turned it red.
2. **The function and all or none**: `create_basket_within_ceilings` (migration 20261219120000, SECURITY INVOKER,
   service_role only, body sha-256 `bcd29bf069550856020edc802d2d302abe4bef57c28044d6128bce486feca76d`), on a scratch
   Postgres 15.19: **12/12**; a failure injected at
   each of the 4 inserts (and a 23502 at leg 2) leaves **0 baskets, 0 orders**; 4 migration mutants each red.
3. **Every 4xx/5xx of both routes, with its words**: POST answers 400, 403, 409, 413, 422, 429, 500, 503; GET 400,
   401, 429, 503. Every refusal is fixed words with a field's name at most. Table: appendix E3.
4. **Property**: 500 generated baskets, all 48 combinations: **500 accepted, 1 500 legs equal to the derivation, 500
   read by the keeper's coordinator, 0 refused**; replayed through the real function on Postgres: **500 stored, 500
   read by the keeper, 0 refused**. Rule mutants: **95/95 killed** (P5); column-guard mutants 7/7 (P6).
5. **`firstBuy: now`**: the schema's place is positional, **leg 0** (`20261116120000_baskets_split_dca.sql:172`,
   `basket-scheduler.js:29`); no column invented; the route requires `firstLeg: 0`.
6. **"Canonical route" for a DCA order**: **nothing decides it** (`config.ts:388`, `:401` serve only the pinned non-DCA
   route); every leg uses `MIN_FILL_USD.otherRoute` (16 USD). SPEC §3 now says so.
7. **Verify**: ONE run, `agent-verify.sh --codeql` on `2d595089`, node v22.23.5, load 1.23 at start: **RESULT PASS**
   (suite 14 026 / 0 failed, lint +0, tsc 0, build, v1-css, parity, rpc-budget, CodeQL 0 new). Compare:
   https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-create-and-read-baskets. NOT verified:
   production, the migration applied there, a running keeper reading a created basket (E7).

## Feedback — P2 (commit 2, the migration)

### Concern
- The leg-hash lookup compares `lower(order_hash)`: no index serves it, so it is a sequential scan of `orders` inside the
  chain lock (measured 11.6 to 13.1 ms over 20 000 orders and 2 000 baskets). The unique index on `orders.order_hash`
  already refuses an equal text; `lower()` only adds the other letter case, which the server never writes (its hashes
  are lower case, and the function refuses an upper-case leg hash). A `lower(order_hash)` index would make it an index
  probe; not added here (the goal's migration is "one function"; an index on `orders` is an owner step, as
  `idx_orders_basket_id`). Worth measuring again on production's row count.

### Edge case
- A leg's class (`p_trust[i]`) comes from the route, but the existing rows are classed by `p_trusted` (token in and
  feed), exactly as in `create_order_within_ceilings`. A leg the route calls untrusted whose token and feed `p_trusted`
  calls trusted is counted as trusted by the NEXT creation. The orders function has the same split; kept identical on
  purpose (the same ceilings), seen while writing the pools test.

### Test gap
- `contracts/order-engine/executor/backfill-chain-rpc.test.mjs` (3 tests that run the runbook's recovery scripts) cannot
  run in this worktree: the keeper's own `node_modules` is not installed (the goal installs the root only, and forbids
  installing anything else), so the copied scripts fail `ERR_MODULE_NOT_FOUND: viem`. Not caused by this change (it
  needs `--keeper`, which this goal's verify does not run). The 6 keeper tests that READ the runbook
  (`runbook-basket-section`, `runbook-scan-section`, `runbook-rpc-inventory`, `basket-step-slow`, `basket-stopped-leg`,
  `basket-leg-alert-storable`, plus the two redact tests) pass with the new § 11 subsection: 179 of 182, the 3 above.

## Feedback — P3 (commit 3, `POST /api/baskets`)

### Edge case
- **Gate order (A).** The specification lists flag, chain, capability, rate limit and body limit "in this order". In a
  POST the chain is IN the body, which the body cap (A.4) must bound first, and `src/app/api/CLAUDE.md` puts the
  per-client limit before any database read. The route runs: the flag (no I/O), the body cap (a header check), the rate
  limit, the body, the chain, then the capability, the freeze flag and the v3 executor. Only the answer to a request
  that fails several gates at once differs; nothing signed or stored does.
- **Defaults** (B lists `firstBuy`, `thresholdBps` and `mode` without `?`): `firstBuy` absent = `'reference'` (C.6),
  `thresholdBps` absent = `RULE9_DEFAULT_THRESHOLD_BPS` (C.2), and `mode` absent = `RULE9_DEFAULT_MODE` (the same
  pattern; the specification names no default for it).
- An optional field sent as `null` (`stableLeg`, `bandBps`, `bandAck`, `firstLeg`) counts as absent: the F answer itself
  says `stableLeg: null` when there is no stable leg.
- **Unknown keys** are refused in the body, in each `legs[i]` and in each order object (B says "unknown keys: 400"; an
  ordinary order ignores unknown keys, a leg does not). The 400 does not name the key (it is the client's text).
- **The client's `orderHash`** must be exactly the server's hash, lower case (400 `Order does not match the basket`,
  field `orderHash`). `POST /api/orders` only logs a mismatch (observe mode); a leg refuses it. This is how the route
  refuses "a leg hash in upper case" (E): the stored hash is always the server's, so the check is on what the client
  claims.
- **Symbols and decimals** stored in a leg row are the registry's (`readBasketTokens`), not the client's; a client copy
  that differs is refused (field by name). The orders route stores the client's text.
- **Words.** The shared checks' bodies carry values for some rules (a chunk amount, the client's decimals, the freeze
  reason, USD figures). A leg's refusal keeps the shared check's STATUS and uses fixed words per rule
  (`LEG_CHECK_WORDS`), plus `leg`, and only server words beside them (`requiredTier` for floor consent, `field`
  tokenIn/tokenOut).

### Concern
- **Signed fields the specification does not pin.** C.7 pins amountIn, dcaTotal, dcaInterval, expiry, type, owner and
  the tokens; the rest of a leg (minAmountOut, maxSlippageBps, router, routerDataHash, priceFeed, targetPrice,
  priceCondition, nonce) gets the checks of an ordinary v3 DCA order (D), as SPEC §3.6 says ("derived as for a single
  DCA today"). The keeper's `basket-coordinator.js` note S-9 lists exactly these as "must be checked by the API". A leg
  signed with a real `priceFeed` and a condition, or a non-zero `routerDataHash`, passes D and may never fill when the
  coordinator picks it (the keeper builds DCA fills from a fresh quote). Pinning them (zero feed, `'0'` target,
  `above`, zero routerDataHash, the default router) would change what a user may sign: an owner decision, not taken
  here.
- `firstBuy: 'now'`: SPEC §4 line 89 says the API refuses a 'now' basket whose leg 0 has no price at tick 0, and
  enforces a minimum capital. Goal 188 does not ask for either and neither is built.

## Feedback — P4 (commit 4, `GET /api/baskets`)

### Edge case
- **Gates** in the specification's order (the chain is a query parameter here): the flag, the chain (`chainId` must be
  exactly `8453`), 60 per minute per client (`baskets-read:<client ip>`), the wallet, its read signature, then the
  reads. Every answer, 4xx and 5xx included, is `Cache-Control: private, no-store` (the orders reads' helper).
- **The read signature is the orders one** (`verifyOrdersReadAccess`, typed data `OrdersReadAccess`, headers
  `x-orders-read-issued` / `x-orders-read-signature`): one signature a day reads both. Required for every basket,
  whatever its status (G: stricter than orders, whose terminal rows need none).
- **`unfunded`**: `src/lib/basket/read.ts` `unfundedOf` is the keeper's rule (`leg-unfunded.js` `unfundedReasonOf`),
  written a second time because the site cannot import that module: it imports `retry-policy.js`, which imports
  `rpc-auth.js`, which imports `node:fs` / `node:os`. A test compares the two on generated rows (commit 5). How a mark
  ends: **the keeper never clears an `unfunded:*` reason** (PR #797's clearing, `reconcile.js:229`, is for
  `receipt-unavailable` only). The reason stops counting when the leg's next fill is recorded (`dca_last_exec` at or
  after `last_infra_miss_at`), or when a later miss of another kind replaces it (`buildInfraMissPatch`).
- **`stopped`** is G's literal rule: the order's status is one of the keeper's `STOPPED_LEG_STATUSES` (cancelled,
  expired, failed). The keeper's `isStoppedLeg` also needs chunks left; the two differ only for a leg whose every chunk
  was bought and whose status is one of those three.
- **The journal**: one read per basket (`.eq('basket_id', id).order('tick', desc).limit(200)`), not one read for all 20:
  PostgREST caps a response at its `max-rows` (1 000 on a default Supabase project), which a single read of 20 × 200 rows
  could reach and cut silently. Answered in tick order (the reference row `-1` first). 200 rows hold the whole journal of
  any basket this API can create: the 90-day expiry bound allows at most 85 cycles (a day each), so at most
  85 + 3 grace + 1 reference rows.
- **`progress`**: `ticksDecided` counts the journal rows past the reference tick; `chunksBought` sums the legs'
  `dca_executed`; `chunksTotal` the basket's `leg{i}_n`; `nextTickAt` and `endsAt` are unix seconds from the keeper's
  `basketTimeline` (imported through `params.ts`); `nextTickAt` is null once the basket is not `active` or its last tick
  has started. `progress` is null for a stored row the timeline refuses (no basket written by the function is one).
- The legs are read with `.in('basket_id', ids).eq('wallet', wallet)`: the wallet filter keeps another wallet's row out
  even if a basket id were shared.
- Every read is bounded at 3 s (as the signature lookup and the ceilings call are); any read error, a timeout included,
  answers 503 with fixed words, the detail only in the log.

### Concern
- The legs read uses `orders.basket_id`. Without the owner's `idx_orders_basket_id` (runbook § 11 "Split DCA: before
  the flag", step 4) every GET scans `orders`. The runbook puts that index before the flag.
- The read names `last_infra_miss_reason` / `last_infra_miss_at` (migration 20261104120000). A database without them
  fails the read (42703) and GET answers 503. Production has them: the keeper writes them (ADR-026) and migration
  20261116120000, which the baskets need, came later.
- At this commit alone `scripts/orders/production-columns.test.ts` fails 2 tests: the new `.from('baskets')` and
  `.from('basket_ticks')` reads are "not read by this guard yet". Commit 6 extends the collector (the goal's order).

## Feedback — P5 (commit 5, the tests)

### Edge case
- C.7 refuses only when `legAmounts` gives a leg 0 units: `chooseN` never refuses small capital, it gives every leg at
  least one chunk (n clamps to 1). A leg whose chunk is below its minimum fill gets n = 1, and the D dust rules
  (`dust_input`, `dust_min_out`) then decide it. The C.7 test uses capital '3' (3 units of USDC): one leg gets 0.
- The D rules a basket leg can never reach, and the B/C rule that refuses the request first: the address rules,
  `order_type`, `chain_id`, the `expiry_*` and `amount_*` rules, `dca_interval` and `dca_total` → C.8 / C.2 (the server
  derives them and refuses any other value); `same_tokens` and `native_*` → C.1 / C.3; `dca_frozen` and the executor
  check → A.3; `price_feed` → C.8; the `router_*` rules → only pinned or non-DCA orders; `dca_chunk` → C.7 (a chunk is
  at least $16, far above 10 000 wei); `unpriceable_output`, `price_feed_required`, `stop_loss_deferred`, `limit_chain`
  → not DCA orders. Each still runs on every leg (the shared function is called unchanged); no test can make them fire
  through this route.
- A trusted-registry pool needs a registry feed that is not zero: `feedFor` refuses a zero feed, so such a token is
  never "trusted". The trusted-pool test uses a real feed tag.

### Test gap (closed): every rule removed in turn
Mutant runs on the committed tree of commit 5 (`30a98183`), `/private/tmp/claude-501/s/455409828606/scratchpad/mutants-188.mjs`:
each rule replaced by a no-op (or its constant moved by one), `route.test.ts` run, the file restored and its hash
checked. **95 mutants, 95 killed, 0 survived**, tree clean afterwards:

| Group | Mutants | Killed |
|---|---|---|
| B (body shape: unknown keys, addresses, checksum, capital, split, cadence, cycles, t0, firstBuy, threshold, mode, legs, orders) | 17 | 17 |
| C.1 to C.8 (token sold, legs, stable and band, t0 window, firstBuy, 90-day bound, capital, the 17 signed fields, nonces) + E (server hash) | 37 | 37 |
| D (18 shared-check returns a leg can reach, the 3-order active limit, the lookup's 503, a signature that exists) | 21 | 21 |
| A (flag, chain, capability, freeze, limiter; POST and GET) | 8 | 8 |
| G (wallet, read signature, no-store, unfunded end, stopped, next tick, wallet filter, 20 / 200 limits, both orders, ticks counted) | 12 | 12 |

### Concern
- `src/lib/basket/create-basket-within-ceilings.pg.test.ts` named token and feed addresses as typed hex (commit 2). It
  now uses generated values only (address hygiene); the test is unchanged otherwise and passes 12/12 on the scratch
  Postgres 15.19 (11 skipped without `ORDERS_SQL_TEST_DSN`).

## Feedback — P6 (commit 6, the production-column check)

### Edge case
- The collector read only the keeper's requests on `baskets` / `basket_ticks` and returned any site `.from('baskets')`
  as "not read by this guard yet". It now reads, for those two tables, the site's supabase-js chains (as the `orders`
  chains are read: a select list, filter column or body that is not written out, or an unknown method, is refused), the
  basket row POST /api/baskets hands to `createBasketWithinCeilings`, the three leg rows handed to it (through
  `legBodies.map(...)`: `keys()` now follows a `.map` callback's return) and the two INSERT column lists of
  `create_basket_within_ceilings` (`basketFunctionInsert`). Every column is in the production snapshots; **no snapshot
  was edited**.
- The basket row in `src/lib/basket/create.ts` set its 15 leg columns with computed keys (``basket[`leg${i}_n`]``),
  which the collector refuses by design. They are now written out; the row is the same (route tests 137/137, property
  500/500 after the change).
- The rows the route hands over equal the INSERT lists exactly (test): the basket row is every INSERT column but
  `status`; the leg rows (`orderRow`, which also carries `status: 'active'`) are every INSERT column but `basket_id`;
  the leg INSERT is the order function's INSERT plus `basket_id`. A key the function would silently drop
  (`jsonb_populate_record` ignores unknown keys) or a column it would leave NULL now fails the test.

### Test changed (named in CAPITALS in the test)
- `production-columns.test.ts`, "the basket collector refuses what it cannot read": `db.from('baskets').select('id')`
  in a src file was expected to be unresolved (1); it is now read (`['id']`, 0 unresolved). The refusals moved to the
  goal 188 block (an unreadable select, filter, body, method or table, a computed key, a missing or empty row).
- Same file, "not vacuous: the keeper's reads and writes on it were reached": it now looks at the keeper's sites only,
  because the collection also holds the site's reads since this goal; its expected columns are unchanged. The
  `describe.each` title says "the keeper and the site" now.

### Test gap (closed): the extension removed in turn
`/private/tmp/claude-501/s/455409828606/scratchpad/mutants-188-collector.mjs`, 7 mutants, 7 killed after one new case.
The first run left "an empty row accepted" alive. No test handed the function an empty row, so a case was added.

## Feedback — P7 (commit 7, the SPEC)

### Edge case
- `contracts/order-engine/executor/runbook-basket-section.test.mjs:348` (keeper folder, read-only here) pins the SPEC's
  exact phrase "a server flag `BASKET_DCA_ENABLED` (503 otherwise)". The first rewrite of §7 dropped it, and that test
  went red (1 of 887 in the SPEC-reading keeper files). The rewritten §7 keeps the phrase word for word.
- Run by hand afterwards: every keeper test file that reads the SPEC (`basket-coordinator`, its property,
  `basket-peg`, `basket-prices`, `basket-scheduler`, `basket-spec-numbers`, `runbook-basket-section`): **899/899**; the
  site's `src/lib/basket/params.test.ts` (also pins SPEC lines): 14/14.

### Concern
- `scripts/agent-verify.sh` without `--keeper` does not run the keeper's `node --test` suite, so a SPEC edit that breaks
  a keeper doc test passes the verify. The goal names `--codeql` only. CI's keeper jobs run them, and so did the hand
  run above.

## Command-guard refusals (goal rule: say so here)

- Worktree setup: a presence check for environment files in the setup command was refused by the guard's raw-text scan
  (the text named an environment file). Not a code edit: that step was dropped (STOP that step), the worktree was
  created without it.
- Reading a memory file: a shell `cd` into the harness memory folder was refused (only pure readers may name it). The
  file was read with the Read tool instead.
- Commit 1: a `python3` heredoc editing the differential test was refused by the raw-text scan because the CODE text
  contained `push(` followed by a colon (the push-refspec pattern). The same edit was made with the Edit tool.
- Commit 4: a `python3` heredoc appending the GET test was refused by the raw-text scan because the CODE text contained
  `push(` and, later, a `+` (the push-plus pattern). The same edit was made with the Edit tool.
- Commit 6: a `python3` heredoc editing `scripts/orders/orders-columns.ts` was refused by the raw-text scan because the
  CODE text contained `sites.push(` followed by a colon (the push-refspec pattern). The same edits were made with the
  Edit tool.
- Commit 6: a `python3` heredoc writing this file's P5 and P6 sections was refused by the raw-text scan (its PROSE quotes
  the scanned words of the refusals above). The same text was written with the Edit tool.

## Appendix: evidence detail (the one-screen summary is under "Evidence" at the top)

**E1.** Differential counts. `src/app/api/orders/route.create-differential.test.ts` posts **2 332** generated requests to
   the real `POST /api/orders`, each signed by its own key under the real EIP-712 domain, with every dependency
   answering from the case (rate limit, database configured or not, active-orders RPC, signature lookup, the creation
   function's 11 answers, freeze flag, token-on-chain, floor tier, on-chain decimals, both price sources, trust class).
   Kinds: 280 valid (8 templates: v3 DCA Base and Arbitrum, v3 Limit, v3 TP, v3 SL, v2 Limit Mainnet, v2 DCA Base, v3 DCA
   on a chain with no v3 executor, each under 35 dependency states), 896 single-field corruptions (29 fields x 16
   corruptions, each signed after and before the change), 352 limits (22 bounds on both sides, signed and unsigned),
   432 floor acknowledgements (tier x age x acked tier), 72 body cases (exactly 10 000 bytes, 10 001 declared and
   streamed, 6 raw texts), 300 seeded mixes. Statuses on origin/main: 201 x603, 400 x1446, 403 x9, 409 x100, 413 x16,
   422 x34, 429 x23, 500 x50, 503 x51. Each record: status, sha-256 of status+body, and sha-256 of every database call
   with its arguments (the row sent to `create_order_within_ceilings` included) plus every logged line.
   The golden was recorded by `ORDERS_DIFFERENTIAL_WRITE=1` on a tree whose `route.ts` was origin/main 3db4a653 byte for
   byte (commits 1a: `git diff --quiet origin/main -- src/app/api/orders/route.ts` true, the shared module absent), and
   compared twice there (0 differences, so the record is deterministic). **After the move: 0 differences of 2 332.**
   Negative controls, one at a time in the shared module, each turned the differential red: a body text
   (`Signature mismatch!`, 9 of 12 tests red), the active-orders argument (`p_max_orders` 19, 10 red), a log line's event
   name (10 red), a row column's default (`token_out_decimals ?? 6`, 2 red); the file was restored (same sha-256 prefix
   `3d922213cf190acf` before and after) and the differential green again.

**E2.** The function's SQL and the all-or-none test. `supabase/migrations/20261219120000_add_create_basket_within_ceilings.sql`
   creates `create_basket_within_ceilings(p_basket jsonb, p_orders jsonb, p_trust jsonb, p_trusted jsonb)`, plpgsql,
   SECURITY INVOKER, `search_path = public, pg_temp`, EXECUTE revoked from PUBLIC / anon / authenticated and granted to
   service_role only; no table, column, index or row. One call: `lock_timeout` 2 s; the arguments checked (22023: three
   orders, each a DCA order of the basket's wallet, chain and token sold, buying its leg's token, `dca_total` = the leg's
   `n`, the leg's hash in lower case); the same advisory locks as the orders function (28001 chain, then 28002
   `hashtext('<chain>:<wallet>')`), so a basket and an ordinary order of one wallet wait for each other; the same ceilings
   with the three rows counted together (wallet: live + 3 within 36; pools: only once live + 3 is over 400, then
   `class_needed` without classes, and per leg the untrusted legs within 400 and the trusted within 2 000, a row trusted
   exactly as the orders function says); a leg hash any order (any letter case) or any basket's leg column holds:
   `{refused: 'exists'}`; past 2 s since the call started: 57014; then the basket insert (status `active`) and the three
   leg inserts in leg order (each with `basket_id`, status `active`). Returns `{basket, orders: [3 rows]}` or
   `{refused}`. Its body's sha-256, as PostgreSQL stores it (`prosrc`), is
   `bcd29bf069550856020edc802d2d302abe4bef57c28044d6128bce486feca76d` (8 055 characters), the same computed from the
   file and by the database (both printed; the runbook's confirming read expects it, and a test keeps that line and the
   file in step).
   **Run** on a scratch postgres:15 (Docker, `postgres:15` already on the Mac, `--pull never`, 127.0.0.1:55432, the
   database created and dropped by the test; 15.19), `src/lib/basket/create-basket-within-ceilings.pg.test.ts`,
   **12 passed of 12** (without `ORDERS_SQL_TEST_DSN`: 1 passed, 11 skipped, as in CI):
   - **all or none**: a trigger raises at the basket insert, at leg 0, at leg 1, at leg 2 (four runs): each time the
     call errors (P0001) and 0 baskets, 0 orders remain; the same basket without the injection writes 1 basket and 3
     legs (the control). And a NOT NULL violation the table raises at leg 2 (23502): 0 and 0.
   - the wallet ceiling: 33 live + 3 = 36 written; 34 live refused `wallet`, 0 rows; one of the 34 cancelled: written.
   - the pools: 397 live + 3 written with no class; 398 live: `class_needed`; three untrusted legs `untrusted`; three
     trusted written; then (398 untrusted + 3 trusted) three untrusted refused, two untrusted + one trusted written
     (exactly 400). 1 997 trusted + 3 trusted written (2 000), the next refused `trusted`.
   - `exists`: a leg hash held by an order (same case; upper case), by a basket's leg 1, by a basket's leg 2 in upper
     case: `{refused: 'exists'}` each time, row counts unchanged.
   - 22023 for an upper-case leg hash, legs out of order, a leg of another wallet, `dca_total` not `n`, a leg not DCA, two
     orders, a class that is neither; the well-formed basket then written (control).
   - privileges: anon `f`, authenticated `f`, service_role `t`, `prosecdef` `f`; the runbook's confirming read, run
     there, gives exactly the row the runbook expects.
   - 6 baskets of one wallet at 30 live, started together behind a barrier: exactly 2 written (36), 4 refused `wallet`.
   - the chain lock held 3.5 s by another session: the call errors 55P03 after 2 029 ms, nothing written.
   - the hash lookup (step 3) over 20 000 orders and 2 000 baskets, under `EXPLAIN ANALYZE`, five runs: 13.1, 11.7, 11.6,
     11.6, 11.7 ms (no index on `lower(order_hash)`, a sequential scan; see Concern below).
   **Negative controls**, one mutant of the migration at a time (`perl` on the file, restored after each, sha-256 prefix
   `82ac4fed2bbd389c` before and after): the wallet test as one row (`v_live >= 36`): the wallet case red; the basket
   lookup off: the `exists` case red; `lower()` off on the orders lookup: the `exists` case red; the untrusted test
   without the new legs: the pools case red. Each run: 1 red of 10.
   Runbook: `docs/Runbooks/EXECUTOR-OPERATIONS.md` § 11 "Split DCA: before the flag (goal 188)": what must be there
   first (one read), the function (the file, as it is on `main`), the confirming read and the row it must give, the
   index `idx_orders_basket_id` as a separate step (`CONCURRENTLY`, alone, outside a transaction; its `indisvalid`
   read; what to do with an invalid one), the flag last, and the rollback (the flag first, then the function).

**E3.** Every 4xx/5xx of both routes, with the words. Read from the committed code (`src/app/api/baskets/route.ts`,
`src/lib/basket/create.ts` `BASKET_WORDS` / `LEG_CHECK_WORDS`, `src/lib/body-limit.ts`,
`src/lib/order-engine/read-auth.ts`), in the order the routes check. Each row is exercised by `route.test.ts`, except
those marked "not reachable by a leg" (P5). No answer carries a value the client sent, database text or vendor text.

`POST /api/baskets`

| Status | When | Body |
|---|---|---|
| 503 | flag not exactly `'true'` | `{error: 'Split DCA is not available'}` |
| 413 | body over 30 000 bytes, declared or streamed | `{error: 'Request body too large'}` |
| 429 | over 5 per minute for this client | `{error: 'Rate limit exceeded. Try again in 60 seconds.'}` + `X-RateLimit-Remaining: 0`, `X-RateLimit-Reset` |
| 400 | not JSON / not an object | `'Invalid JSON body'` / `'Request body must be a JSON object'` |
| 400 | `chainId` not 8453 | `'Split DCA is available on Base only (chainId=8453)'` |
| 503 | no database configured | `'Split DCA is not available'` |
| 503 | capability not capable | `{error: 'Split DCA is paused. Try again in a few minutes.', reason}`, reason one of `no-row`, `not-capable`, `stale`, `future`, `paused`, `read-failed` |
| 403 | DCA freeze on | `{error: 'New DCA orders are temporarily paused. Existing orders are unaffected and you can still cancel them.', frozen: true}` |
| 503 | no v3 executor for the chain | `'Split DCA is not available'` |
| 400 | B: an unknown key (body, a leg, an order) | `'Unknown field in the request'` (+ `leg` for an order) |
| 400 | B: `wallet`, `tokenIn` or a leg not an address that normalises | `{error: 'Invalid address', field}` |
| 400 | B: `capital`, `t0`, `firstBuy`, `thresholdBps`, `mode`, `legs`, `orders` malformed; C.4 `stableLeg`, `bandBps`, `bandAck` wrong or present without a stable; C.6 `firstLeg` with `reference` | `{error: 'Invalid value', field}` |
| 400 | split / cadence not offered | `'Split not offered'` / `'Cadence not offered'`, + `field` |
| 400 | cycles under 6, or (C.2) a leg expiry past the 90-day order limit | `{error: 'Cycles out of range', field: 'cycles'}` |
| 503 | the Split DCA token list cannot be read | `'The token list cannot be read right now. Try again in a minute.'` |
| 400 | C.1 token sold not USDC | `{error: 'Split DCA sells USDC only', field: 'tokenIn'}` |
| 400 | C.3 two legs the same / a leg is the token sold | `'The three legs must be different tokens'` / `'A leg cannot buy the token sold'`, `field: 'legs'` |
| 403 | C.3 a leg not in the list | `{error: 'Token not available for Split DCA', token}` (the server's lowercase address) |
| 400 | C.4 more than one stable | `{error: 'At most one leg may be a stable coin', field: 'legs'}` |
| 400 | C.4 band above 10 % without `bandAck: true` | `{error: 'Peg band above 10% needs confirmation', requires: 'bandAck'}` |
| 400 | C.5 `t0` outside now − 300 s … now + 60 s | `{error: 'Start time too far from now', serverNow}` |
| 400 | C.6 `firstBuy: 'now'` without `firstLeg: 0` | `{error: 'With firstBuy "now" the token bought first must be leg 0', field: 'firstLeg'}` |
| 400 | C.7 a leg gets 0 units | `{error: 'Capital too small for this split and number of cycles', field: 'capital'}` |
| 400 | C.8 a signed field not as derived; two equal nonces; E the client's `orderHash` not the server's | `{error: 'Order does not match the basket', leg, field}` |
| 400 / 403 / 409 / 422 / 503 | D: a leg refused by the shared checks (the status of `POST /api/orders` for that rule: 400 for the format, signature, slippage, dust, token-on-chain and floor-time rules; 403 freeze; 409 floor acknowledgement; 422 decimals and price coverage; 503 token check unavailable) | `{error: LEG_CHECK_WORDS[rule], leg}` (+ `requiredTier` for the floor rules, `field` `tokenIn`/`tokenOut` for the token rules) |
| 429 | the active-orders limit, the three counted together | `'This wallet created too many orders in the last hour. Try again later.'` |
| 503 | signature lookup failed | `'Could not check for an existing order. Try again shortly.'` |
| 409 | a leg's signature already stored | `'One of the three orders already exists'` |
| 409 | ceilings: wallet / untrusted pool / trusted pool | `{error, code}`, code `wallet_order_limit` (`'This wallet has too many active orders on this network for three more. Cancel one, or wait for one to finish, then try again.'`), `untrusted_pool_full`, `trusted_pool_full` (the words of `POST /api/orders`) |
| 409 | the function's `exists`, or a 23505 | `'One of the three orders already exists'` |
| 500 | the function's insert refused (a 22/23 class error other than 22023) | `'Could not save the basket. Try again.'` |
| 503 | the function missing, any other error, a timeout, a second `class_needed` | `'Could not create the basket right now. Try again shortly.'` |
| 500 | anything thrown | `'Internal error'` |

`GET /api/baskets` (every answer `Cache-Control: private, no-store`)

| Status | When | Body |
|---|---|---|
| 503 | flag not exactly `'true'` | `{error: 'Split DCA is not available'}` |
| 400 | `chainId` query not `8453` | `'Split DCA is available on Base only (chainId=8453)'` |
| 429 | over 60 per minute for this client | as POST |
| 400 | `wallet` not a 0x + 40 hex address | `{error: 'Invalid address', field: 'wallet'}` |
| 401 | no or bad read signature | `{error: 'Reading baskets requires a wallet signature: <reason>', code: 'READ_AUTH_REQUIRED'}`, reason one of the six fixed words of `verifyOrdersReadAccess` (`Missing or malformed read signature`, `Missing or malformed issuedAt`, `Read signature expired: sign again`, `issuedAt is in the future`, `Signature does not match the requested wallet`, `Read signature verification failed`) |
| 503 | no database, a read error, a 3 s timeout, anything thrown | `{error: 'Could not read baskets right now. Try again shortly.'}` |

**E4.** Property counts. `src/app/api/baskets/route.property.test.ts`, seed 188, 500 baskets, all 48 combinations of
   split (4) × cadence (3) × firstBuy (2) × stable leg or none (2); drawn: the legs and their order, capital
   (100 to 1 000 000 USDC), cycles (6 up to the 90-day bound of the cadence), t0 (now − 300 to now + 60), band
   (default, ≤ 10 %, above 10 % with the acknowledgement), threshold, mode. Through the real route and the real shared
   checks: **500 accepted (201), 1 500 legs equal to the server's derivation, 500 read by the keeper's coordinator
   (`coordinateBasket`: its own `readBasket` and `readOrders` on the stored rows), 0 refused.** Replayed through the
   real function on the scratch Postgres 15.19: **500 stored, the rows read back with `to_jsonb`, 500 read by the
   keeper, 0 refused** (`{"generated":500,"accepted":500,"keeperRead":500,"keeperRefused":0,"legsEqual":1500,
   "combos":48,"pgStored":500,"pgKeeperRead":500,"pgKeeperRefused":0,"pg":true}`). The negative control: the same
   reader answers `orders_mismatch` for a stored leg whose `token_out`, `dca_total`, `order_data.owner` or `basket_id`
   differs, and `basket_unreadable` for an odd cadence.

**E5.** `firstBuy: now`: where the first leg lives. The schema has a place, and it is positional: **leg index 0**. Sources:
   `supabase/migrations/20261116120000_baskets_split_dca.sql:11` (header) and `:172` (`COMMENT ON COLUMN
   baskets.first_buy`: "now: the first purchase is at t0 and leg 0 is the token the user chose"); SPEC-BASKET-DCA.md §4
   lines 50 and 78; the keeper learns it from the order of the legs only: `basket-scheduler.js:29` (in 'now' mode the
   ties of tick 0 give the first chunk to leg 0), `basket-coordinator.js` `readBasket` reads `leg0..2_*` in that order.
   No column was invented. The route therefore requires `firstLeg: 0` with `firstBuy: 'now'` (400 `With firstBuy "now"
   the token bought first must be leg 0`, field `firstLeg`) and refuses `firstLeg` with `'reference'`; the client puts
   the chosen token at leg 0, so it takes the split's first weight. Not built (SPEC §4 line 89, not in goal 188): the
   check at creation that leg 0 has a price at tick 0, and a minimum capital; see Concern.

**E6.** What decides "canonical route": **nothing, for a DCA order**. `getCanonicalRouteRouter` / `CANONICAL_ROUTE_ROUTER_KEY`
   (`src/lib/order-engine/config.ts:388`, `:401`) exist only for the pinned non-DCA Limit/Take-Profit route; a DCA
   signs `getDefaultRouter(chainId)` (`src/components/DCAPanel.tsx`), and the keeper builds each DCA fill from a fresh
   `/api/swap` quote (`contracts/order-engine/executor/swap-route.js:155-176`), not from a route the order names. So
   every leg uses `MIN_FILL_USD.otherRoute` (`src/lib/basket/create.ts`, C.7), as the specification says to when
   nothing decides it.

**E7.** The verify run, `node -v`, SHAs, compare link, NOT verified.

**Every verify run of this goal: ONE**, `caffeinate -i scripts/agent-verify.sh --codeql`, on `2d5950896d863bf0518a6ef382fdd0c51187d12e`
(commit 7, the head holding every code commit; the commit after it changes this file only). Log:
`/Users/tiagocruz/ts-worktrees/split-dca-create-and-read-baskets.verify/verify-1.log`.
- Before it: origin/main fetched, still `3db4a653` (nothing to merge); `git worktree list --porcelain` 1 706 bytes; no
  other agent-verify or CodeQL process; the scratch Postgres stopped by its ID (`docker stop 4cbf6df3c81c`) and the
  Docker app quit. Docker was not running before this session: opening it had restarted three old `w3pi-*` containers
  (restart policy, one in a restart loop), so quitting it put the machine back as it was.
- The load gate: `LC_ALL=C sysctl -n vm.loadavg | awk '{exit !($2+0 < 10)}'`, first tested on `{ 15.66 … }` (hold)
  and `{ 9.5 … }` (start); load read twice 30 s apart (1.28, 1.25), then re-read in the launching command itself:
  `{ 1.23 1.54 1.76 }`. Nothing else of mine ran beside it.
- `node -v` **v22.23.5** (`/opt/homebrew/opt/node@22/bin/node`), tree clean, 2026-12-19 19:12:42Z to 19:23:17Z, exit 0.

```
branch: feat/split-dca-create-and-read-baskets @ 2d595089 (base origin/main @ 3db4a653)
suite:       PASS 14026 tests passed, 0 failed, 665 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1397 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      SKIP not requested (--keeper)
26 files changed, 5228 insertions(+), 936 deletions(-)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...feat/split-dca-create-and-read-baskets
RESULT: PASS
```

Commits (all SSH-signed, "Good git signature", ED25519): 1a `4fea6db8`, 1a' `c898aa84`, 1b `14d11655`, 2 `eca06bd5`,
3 `2bdcfa0e`, 4 `3c59603e`, 5 `30a98183`, 6 `8bc96729`, 7 `2d595089`, then this file's last edit.

Run by hand, outside the verify (the verify's suite skips them: no `ORDERS_SQL_TEST_DSN`, no `--keeper`): the Postgres
tests on the scratch postgres:15.19 (`create-basket-within-ceilings.pg.test.ts` 12/12, the property's replay 500/500,
both before the container was stopped); the keeper test files that read the SPEC, 899/899 (P7).

**NOT verified**:
- production: no call to production, Supabase, an RPC or a price API was made. Every database answer in the route
  tests comes from the in-memory double, and every vendor answer from mocks.
- the migration applied anywhere but the scratch database. Production gets it by the owner's hand (runbook § 11
  "Split DCA: before the flag"), and the route answers 503 until then.
- a real keeper process reading a basket this route created. The property runs the keeper's own `coordinateBasket`
  in-process on the stored rows, not the running keeper against Supabase.
- supabase-js and PostgREST themselves: the rpc call, `abortSignal`, the max-rows cap and the error codes as
  production returns them (the code maps them from the documented codes).
- CI: no CI was run or watched (no PR; the owner opens it as a Draft, Auditor required).

---

# Round 2 (goal 188b, audit A129: blocked 0C/1H)

Specification: `teraswap-architect-pack/goals/188b-details.md` (BINDING), from `audits/A129-pr-baskets-round1-findings.md`.
Start: branch head `5accf9f4`; origin/main `f689ad6d` merged first (signed merge commit `f10fd92f`, no conflict:
PR #800 order executions, PR #801 light mode). Node v22.23.5 first on PATH, `npm ci` exit 0.

## Round 2 task checklist

- [x] Commit 1, S-1 (`6532c9b3`, tests completed in `e29adab4`): every signed field of a leg decided by the server
      (routerDataHash and no routerData, priceFeed, targetPrice, condition, router, minAmountOut, maxSlippageBps); a
      re-signed leg that differs is 400 with the field's name; one test per field, each failing on `5accf9f4`; the
      property against the keeper's own pre-send checks
- [x] Commit 2, the lows (`ebbd2798`): S-2 the differential's golden records the limiter's arguments (the x60 window
      mutant now fails); S-3 the nonce range (400, never 500); the migration renamed `20261220120000_…`; the runbook's
      `SET lock_timeout = '3s';` and the confirming read before as well as after
- [x] Commit 3, this section: evidence 1 to 5, S-4 (the third changed expectation named)
- [x] `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit, load gate checked first: run 1 on
      `e29adab4` red (my comment text, one test), fixed in `df8a7604`; run 2 on `df8a7604` (Evidence 5)
- [ ] Push with the literal branch name, compare link, no PR action

## Owner answers (asked once, 2026-12-20; they supersede the goal text)

- **minAmountOut.** The goal pins it to "the value a DCA order signs today". There is no single value: a v3 DCA on
  Base signs `deriveSigningMinAmountOut` (`src/lib/order-engine/v3-min-derivation.ts:220`), the fair value of its
  amountIn at the user's live prices (Chainlink first, DefiLlama fallback) times (1 − maxSlippageBps), or a fixed
  10^(decimals − 4) without a live price; the server reads prices later and cannot reproduce that number. Asked with
  three options (a cap at what the leg spends; the same derivation within a tolerance X; no new pin). **Answer: cap at
  what the leg spends.** A leg whose signed floor is worth MORE than the USDC the leg spends (USDC counted at $1, as the
  basket counts capital) is 400 `field: 'minAmountOut'`; the floor is valued by the reads the shared dust check already
  makes (DefiLlama and Chainlink), the lower of the two; the existing dust minimum stays the lower bound; a leg the
  server cannot price keeps the single-DCA rule of today (non-zero). No new number.

## Feedback — Round 2 (6532c9b3, ebbd2798, e29adab4, df8a7604)

### Evidence 1: the newly pinned fields (C.8, `src/lib/basket/create.ts`)

A leg that differs: 400 `{ error: 'Order does not match the basket', leg, field }`, nothing written. Tests in
`src/app/api/baskets/route.test.ts`, group "every other signed field is the server's (goal 188b S-1)".

| Field | Pinned value | Where the value comes from | Test (re-signed by the owner's test key unless said) |
|---|---|---|---|
| routerDataHash | the zero hash, or absent (`create.ts:405`) | the DCA forms sign it (`useOrderEngine.ts:833`); a non-zero hash makes the keeper refuse every fill (executor.js routerData comparison) | "routerDataHash (a pinned route hash)"; "routerDataHash null" |
| routerData | absent from `orderData` (`create.ts:406`) | the forms send it for a non-DCA only (`useOrderEngine.ts:1039`) | "routerData beside the zero hash" (+ the control without it: 201) |
| priceFeed | the zero address, viem `zeroAddress` (`create.ts:400`) | `dca-model.ts:97` | "priceFeed (a price feed)" |
| targetPrice | `'0'` or `0` (`create.ts:401`) | `dca-model.ts:96` | "targetPrice (a target price)"; "zero written another way" (`'0x0'`) |
| condition (`priceCondition`) | `'above'` (`create.ts:199, :402`) | `dca-model.ts:95` `PriceCondition.ABOVE` | "priceCondition (the condition 'below')" |
| router | `getDefaultRouter(chainId).address`, lower case; none for the chain: 503 (`create.ts:439, :399`) | `config.ts:376`, Base `augustusV6` (`config.ts:340`); the only router both DCA forms sign (`DCAPanel.tsx:819`, `use-dca-form.ts:319`): no route choice, so no STOP | "router (another of the chain's whitelisted routers)", taken from `getWhitelistedRouters(8453)`, never typed |
| maxSlippageBps | a whole number 1 to `MAX_ORDER_SLIPPAGE_BPS` (500, `types.ts:60`), the same on the three legs (`create.ts:375, :396`) | POST /api/orders' v3 limits | "a slippage other than leg 0's"; "above the v3 cap (501)"; "not a whole number"; "0 / 501 / 2.5 on the three legs" |
| minAmountOut | worth no more than the USDC the leg spends (`create.ts:490`), valued by the dust check's lower estimate (`order-create-checks.ts:669, :752`); unpriced: the shared non-zero rule | owner answer 2026-12-20 | "one unit above the spend (400) / exactly the spend (201)"; "the lower of the two estimates decides"; "a leg no source prices" (201) |
| nonce (S-3) | a whole number 0 to 2^31 − 1, the three different (`create.ts:361, :397`) | `orders.nonce INTEGER` (`contracts/order-engine/schema.sql:50`) | "nonce 2^31 as a number / as text / 2^53 − 1 / a uint256 as text"; control "2^31 − 1 and 0 accepted" |

**Each refusal test fails on `5accf9f4`** (a detached tree at that commit, the new `route.test.ts` and
`basket-request.ts` copied in): S-1 15 failed (11 stored the leg, 201; 2 refused by the shared slippage check without
the field's name; the 2 moved D cases gave the shared check's words); S-3 4 failed (all 201, as the memory store
accepts what Postgres refused with a 500). The accepted-value controls passed there too. The three "on the three legs"
tests (added in `e29adab4`) were not run on `5accf9f4`. **Mutant table** on the committed tree (19 mutants, one at a
time; `create.ts`, the dust estimate in `order-create-checks.ts`, and the orders route's limiter arguments): on
`ebbd2798` 16 killed, 3 survived (slippage cap + 1, 0 allowed, fractions allowed: the one-leg tests were refused first by
"the same on the three legs"); with `e29adab4`'s tests, **19 of 19 killed**.

### Evidence 2: the property, against the keeper's own pre-send checks

`route.property.test.ts`, seed 188, 500 baskets over 48 combinations, at `e29adab4`, Node v22.23.5:

| | accepted / stored | read by the coordinator, refused | legs picked by the keeper | picks through the pre-send checks, refused |
|---|---|---|---|---|
| memory store | 500 | 500, 0 | 1 500 (3 166 polls) | 1 500, **0** |
| scratch postgres:15.19, the real function | 500 | 500, 0 | 1 500 | 1 500, **0** |

**Keeper code that RAN** (`src/test-utils/keeper-presend.ts`): `coordinateBasket` and `basketTimeline`
(basket-coordinator.js, tick by tick until each leg was picked once, each pick then filled), `legRefusal`,
`createLegIndex`, `isV3Dca` (basket-legs.js), `createBasketTables` booted `present` (basket-wiring.js),
`resolveExecutorRouting` and the `orderStruct` literal (sliced from executor.js, keeper-order-struct.ts),
`computeNetChunkAmount`, `sourceForRouter`, `buildSwapRoutePayload` (swap-route.js), `resolvePinnedRouterData`
(pinned-route.js), and **the routerData comparison near executor.js:4947, sliced from the shipped file and run** on a
freshly built route. **Reproduced, not run**: the answer basket-wiring.js:609 builds from the picks; the decimals line
executor.js:4866-4867. **Could not run** (a chain or the database): `canExecute` and the contract's checks,
basketRefusal's re-reads (`readPickRowAgain`, `readPickBasketAgain`), `lockOrder`, fetchSwapRoute's HTTP call, the
deviation gate, the keeper's REST reads (`createBasketStep`, basket-db.js). **Negative controls**: a signed route hash is
refused by the sliced comparison (cause `routerDataMismatch`); a router with no source by `sourceForRouter`; `legRefusal`
refuses no pick, another basket's pick, a stale pick; the walk reports a leg routed with the wrong decimals.

### Evidence 3: POST /api/orders, differential still 0

2 332 cases, 12 of 12, **0 differences** in status, body, the calls-and-logs digest and now the limiter's arguments,
against the golden re-recorded on origin/main `f689ad6d`. The new golden against round 1's: 2 332 of 2 332 equal in
status, body digest, error and calls digest. `src/app/api/orders/` is not touched; `checkNewOrder` hands back one more
field (`minOutUsd`) that the orders route never reads. GET and PATCH: not touched.

### Evidence 4: S-2, S-3, the migration

- **S-2**: A129's mutant (`ORDER_CREATE_RATE_LIMIT.windowMs * 60` in the route): round 1's differential and golden
  **12 of 12 passed** (A129 reproduced); round 2's **10 of 12 blocks fail**, e.g. `limiter arguments (main
  [checkRateLimitWithin, orders:<32 hex>, 10, 60000] / now [..., 10, 3600000])`. `limit + 1` is killed the same way. The
  key's hex is an HMAC under a per-process random salt, so it is recorded as its shape.
- **S-3**: a nonce outside 0 to 2^31 − 1 is 400 field `nonce`, never a 500. On Postgres the top value is stored and 2^31
  fails the insert with 22003 (`create-basket-within-ceilings.pg.test.ts`): the bound is the column's.
- **Migration**: `supabase/migrations/20261220120000_add_create_basket_within_ceilings.sql` (`git mv`; no other file
  has the prefix, a test checks). Its first statement is `SET lock_timeout = '3s';`; the function body and its sha
  (`bcd29bf0…ca76d`) are unchanged. Followed: the runbook (2 places), `SPEC-BASKET-DCA.md:153`, `store.ts:3`,
  `scratch-pg.ts:17`, `orders-memory-db.ts:20`, the pg test's header. Left alone: `scripts/swaps/backfill-usd.ts:7`
  (main's other `20261219120000`). Runbook: step 2 the read BEFORE (expect no row), 3 the file, 4 the read AFTER, 5 the
  index (no `SET`: it must run alone, and CONCURRENTLY blocks no writer), 6 the flag; the rollback's `DROP` gets the
  `SET` too. The pg test runs the runbook's own read text before (a database without the function: no row) and after.
  Postgres: pg test **15 of 15**, scratch postgres:15.19. Keeper tests that read SPEC and the runbook, by hand (the
  verify has no `--keeper`): 14 files, **1 005 of 1 005**; `backfill-chain-rpc.test.mjs` cannot run here (no keeper
  `node_modules`).

### Changed expectations (each named in CAPITALS in its test)

- `route.test.ts` D: `price_condition` and `slippage` now answer C.8's mismatch with the field
  (`priceCondition`, `maxSlippageBps`), not the shared check's words; same status, nothing written.
- `route.create-differential.test.ts`: the golden re-recorded on `f689ad6d`, each case with `limiter`.
- The pg test's title says "step 4" (it said "step 3": the runbook's steps moved); its expectation is unchanged.
- **S-4 (A129)**: round 1's third changed expectation, not named in round 1's FEEDBACK:
  `src/app/api/route-sweep.test.ts:122-123`, `'baskets/route.ts'` added to the routes that read their body through
  `readJsonObject` ("EXPECTATION CHANGED IN GOAL 188" in the test).

### Edge case

- `routerDataHash: null` is refused (field `routerDataHash`); POST /api/orders takes null as zero
  (`order-create-checks.ts:428`). The forms always send the zero hash. `targetPrice: '0x0'` is refused too: it signs the
  same number as `'0'`, but the forms never send it.
- Round 1's test helper signed a generated router tag (`0x4444…`), which the server never compared; it now signs config's
  `getDefaultRouter(8453)`, and a floor from `deriveSigningMinAmountOut` at the client prices 1 (USDC) and 2 000 (each
  leg, the route mocks' DefiLlama default).
- The cap catches a floor no fill can ever clear, not one within the leg's slippage of the market (the owner's words).

### Known (pre-existing, not changed)

- POST /api/orders does not pin a DCA's router, routerDataHash or priceFeed either (A129, pre-existing); the goal keeps
  its answers unchanged.

### Further reads (beyond the goal's list)

executor.js :3590-3640 (basketRefusal), :4108-4135 (fetchSwapRoute's source), :419 (OWN_REFUSAL); swap-route.js
:80-180; basket-legs.js :20-147; basket-wiring.js :31-75, :113-124, :200-300, :371-500, :590-625; basket-coordinator.js
:250-290, :670-690, :730-775; executor-routing.js; pinned-route.js; basket-step.test.mjs and executor-cycle.fixture.mjs
(heads); SPEC-BASKET-DCA.md §3; useOrderEngine.ts (grep, :820-833, :1004-1053); DCAPanel.tsx :760-900;
`src/ui/v2/dca/use-dca-form.ts`, `dca-model.ts:60-140`; `v3-min-derivation.ts`; `config.ts:300-420`; `types.ts`;
`dca-custom.ts:82-89`; `src/lib/basket/numbers-guard.test.ts`, `params.ts`; `client-ip-key.ts`, `body-limit.ts:38`;
`src/test-utils/keeper-order-struct.ts`; `scripts/orders/orders-columns.ts:38-70`; schema.sql:50.

### Command guard, tooling, scratch

- The command guard refused one command: `cd` into the session memory folder under the home `.claude` path and `cat`
  (only pure readers may name it). Not a code-text refusal: that step was dropped and the memory files were read with
  the Read tool. Every branch file was edited with Edit or Write, except the golden (805 512 bytes): the test's own
  writer (`ORDERS_DIFFERENTIAL_WRITE=1`) wrote it in the detached tree at `f689ad6d`, and `cp` brought it in.
- The first Postgres run used a URL DSN; `scratch-pg.ts` appends ` dbname=` to it, so it needs the keyword form
  (`host=… port=… user=… dbname=…`). That run left one database in my container, gone with the container.
- Scratch: my postgres:15.19 container (`--pull never`, 127.0.0.1:55432), stopped by its own ID `af41fb71df04`
  (`--rm`); the three `w3pi-*` containers were left as found. Two detached scratch worktrees (at `5accf9f4`, later at
  `ebbd2798` for the mutants; at `f689ad6d` for the golden), removed before the verify. Worktree listing 1 292 bytes.

### Evidence 5: the verify runs

Each `caffeinate -i scripts/agent-verify.sh --codeql`, Node first on PATH `/opt/homebrew/opt/node@22/bin/node`,
`node -v` **v22.23.5**, base origin/main `f689ad6d` (fetched before each run, unchanged). The load gate
(`LC_ALL=C sysctl -n vm.loadavg`, awk `$2+0 < 10`) was tested first on `{ 15.66 … }` (HOLD) and `{ 9.5 … }` (START)
before each run; nothing else of mine ran beside it (my container stopped, the scratch worktrees removed).

- **Run 1**, on `e29adab4` (load `{ 1.95 2.81 3.23 }`), 20:12:37Z to 20:23:17Z: **FAIL (2 failed)**. suite 14 129
  passed, **1 failed** (671 files); v1v2-parity 125 passed, **1 failed**; lint-delta PASS (+0/+0), tsc PASS 0, build
  PASS, v1-css PASS, rpc-budget PASS 36, codeql PASS (security-extended head 4, base 4, new 0; pack 2.5.0, CLI 2.27.5).
  Both failures are ONE test, `src/ui/v2/isolation.test.ts` "no source outside the switch, admin route and v2 routes
  references ui/v2": `expected [ 'lib/basket/create.ts' ] to deeply equal []`. My defect, not a flake: two S-1
  comments in `create.ts` named files of the new interface by their path. Fixed in `df8a7604` (comments only; the
  isolation test and the basket route tests pass by hand, 163 of 163). Fix attempt 1 of 3.
- **Run 2**, on `df8a7604` (load `{ 1.74 2.50 3.13 }`), 20:24:05Z to 20:34:34Z: **RESULT: PASS**. suite PASS 14 130
  passed, 0 failed (671 files); lint-delta PASS (+0 errors, +0 warnings; head and base 0/87); tsc PASS 0 errors;
  build PASS; v1-css PASS; v1v2-parity PASS 126; rpc-budget PASS 36; codeql PASS (head 4, base 4, new 0; pack 2.5.0,
  CLI 2.27.5); keeper SKIP (not requested).

**SHAs**: start `5accf9f4`; merge of origin/main `f10fd92f`; S-1 `6532c9b3`; lows `ebbd2798`; tests `e29adab4`; comment
fix `df8a7604` (the verified code commit); this FEEDBACK commit on top. All SSH-signed (`G`).

**Not verified**: no chain, so `canExecute`, the contract's checks and a real fill of a basket leg; the keeper's REST reads
of the stored rows (`createBasketStep`, basket-db.js) and basketRefusal's re-reads; the Postgres parts (pg test 15,
the property's replay) ran by hand on my scratch postgres:15.19, not in the verify (no `ORDERS_SQL_TEST_DSN`), and not
on Supabase's own Postgres; the keeper tests by hand on Node 22 only (CI runs them on 20 and 22), and
`backfill-chain-rpc.test.mjs` not at all; the runbook's SQL in the Supabase SQL editor (its single-run behaviour with
`SET lock_timeout` and the `CREATE INDEX CONCURRENTLY` step); the minAmountOut cap against live prices (mocked
DefiLlama and Chainlink only); CI (no PR, not polled).
