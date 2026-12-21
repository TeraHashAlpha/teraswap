# SPEC: Split DCA (phase 1, Base)

> Name (owner, 2026-11-16): the product is called **Split DCA** in everything a user sees. "Basket" stays only as the internal name (ADR-027, files, tables, this spec's history); it must not appear in the interface, Help, Docs or metadata.

> Source: ADR-027; owner decisions 2026-11-07; analyst package v3.1 (`engine_discrete.py` is the reference implementation). Fund-flow: yes, Auditor before merge of §4, §5, §6. Contract: untouched. Facts below were read in the repo at `7e566fd` and on-chain on 2026-11-13; an agent re-checks any fact it builds on.

## 1. Product, in the user's words

"Pick three tokens and a split. Each cycle we buy the one that did worst since the previous cycle: the one that fell most or, when all rose, the one that rose least. At the end, the split is the one you chose, unless a token can no longer be bought."

Copy rules (binding): the split you ask for is fulfilled; about one purchase per cycle; protections. Never "buys at the best time", never "cheaper", never a risk-profile name for a split. History is never a promise.

## 2. Phase 1 scope

| Item | Value |
|---|---|
| Chain | Base (8453) |
| Token sold | USDC |
| Legs | exactly 3, different, each registered in `tokenUsdFeeds` on the Base executor (read on-chain 2026-11-13): WETH, cbBTC, VIRTUAL, COMP, and one stable leg at most: USDT, DAI, USDS or EURC (owner, 2026-12-11). Read from the executor feed registry, never a typed list |
| Stable leg | owner decision 2026-11-13: phase 1 must offer one (a user may want only ETH, cbBTC and a stable). Peg band of §4a applies; EURC is pegged to the euro and its band is tested against EUR/USD |
| Token list copy | the interface says plainly which tokens are available today, and: "New tokens are added every month." (owner, 2026-11-13) |
| Splits | 25-25-50, 40-40-20, 33-33-33, 30-30-40 (shown as numbers) |
| Cadence `T` | daily, every 3 days, weekly |
| Cycles `N` | minimum 6; maximum by the 90-day order limit: default mode `(N + 4) × T + margin` (85 daily, 25 every 3 days, 8 weekly); "buy now" mode `(N + 3) × T + margin` (86, 26, 9) |
| First purchase | Two modes (owner, 2026-11-16). **Default:** the prices of the three tokens are recorded when the order is created and the first purchase is one cycle later, compared against them. **"Buy the first one now"** (a box the user ticks): the first purchase happens at creation and the user chooses which of the three tokens it is; from the second cycle on, the rule decides. The interface always says when the first purchase happens |
| Rule 9 | per leg, threshold 25% by default, user-configurable; soft mode by default; rigid mode behind a warning with real numbers |
| Fee | 0.1% per purchase, charged by the contract as today |

Out of phase 1: AERO and other tokens with no registered feed, Arbitrum, mainnet.

## 3. The three signed orders

For capital `C` (USDC, in token units), weights `w_i`, `N`, `T`, start time `t0`. **Corrected by goal 188:** `t0` is chosen by the CLIENT, not the server, because every leg's expiry depends on it and is signed before the request exists. The server accepts it only within `serverNow − 300 s … serverNow + 60 s`, otherwise 400 "Start time too far from now" with `serverNow`, and derives everything from the client's `t0`.

1. `amountIn_i = floor(w_i × C)` for legs 1 and 2; leg 3 takes `C − amountIn_1 − amountIn_2`. For 33-33-33 the weights are thirds, not 0.33.
2. `n_i` (the leg's `dcaTotal`): `floor(w_i × N)`; hand the units missing to reach `N` to the largest remainders (ties: lower leg index); then `n_i = max(n_i, 1)`; then `n_i = min(n_i, max(1, floor(w_i × C_usd ÷ minFill)))`.
3. `minFill` = 3 USD when the leg's signed router is the canonical route, 16 USD otherwise. Values from the owner decisions of 2026-11-07; they are the sizes at which the 0.1% fee equals the gas of a fill measured on Base (0.003 and 0.016 USD). One constant pair, exported once, used by API and UI. Goal 188 found that nothing in the repo decides "canonical route" for a DCA order: the canonical-route router is only for the pinned non-DCA Limit and Take-Profit route, a DCA signs the chain's default router, and the keeper quotes each fill afresh. So every leg uses 16 USD (`MIN_FILL_USD.otherRoute`) until something does.
4. `dcaInterval = T ÷ 2` for every leg.
5. `expiry = t0 + (N + 4) × T + 3 600 s` in the default mode (reference at `t0`, `N` cycles, 3 grace cycles, one cycle of room for the last second slot); `t0 + (N + 3) × T + 3 600 s` in "buy now" mode.
6. Everything else (router, `routerDataHash`, `minAmountOut`, `maxSlippageBps`, nonce) is derived exactly as a single-token DCA order is today.

One approval of USDC for `C` covers the three orders. Three signatures.

## 4. Selection rules (keeper), per basket, per tick

**Reference (owner, 2026-11-16).** When the keeper first sees a new basket (within one poll of `t0`), it records the resolved price of each leg as the reference and buys nothing. That row is the "previous cycle" of the first purchase: it gives `last_i` its first value and nothing else. `entry_i` (the base price of rule 9) is NOT the reference: it is the decision price at the leg's first tick with a price, that is, the first purchase cycle, exactly as in the engine and in the analyst's runs (corrected 2026-11-16 after the implementer measured it on the unedited engine; an earlier version of this spec said the reference set both). A leg with no reference price gets `last_i` at its first tick with a price. This is how the analyst's runs were produced (a real price before the first cycle), so the evidence and the product now match.

Ticks happen at `t0 + (t + 1) × T`, `t = 0 … N + 2` (`N` nominal cycles and 3 grace cycles). Each tick has a second slot at `+ T ÷ 2`.

**"Buy the first one now" mode.** No reference row. Ticks happen at `t0 + t × T`; at tick 0 no leg has a previous price, every variation is 0, and the tie rule gives the first chunk to leg index 0. The token the user chose is therefore stored as leg index 0 of the basket: no special case in the selection module, and it is exactly the engine's behaviour with no previous price (audited on PR #692). The prices of tick 0 are the previous prices of tick 1.

State per leg: `done_i` (chunks executed, from the order row), `last_i` (decision price at the previous tick with a price), `entry_i` (the decision price at the leg's first tick with a price, in both modes; never the reference), `peak_i` (reporting only, kept by the wiring, not by the selection module). State per basket: `cooldown` (the leg PICKED for the first chunk of the previous tick, whether or not that chunk executed).

At tick `t`:

1. **Price `P_i`**: the ADR-024 resolved price of the leg (Chainlink, else the quorum). For a basket decision each source's quote may be up to 3 600 s old (owner, 2026-12-11; one constant, `BASKET_DECISION_MAX_AGE_SEC`): the decision only chooses which leg buys. The purchase itself is priced and floored by the ordinary path at execution time, whose own limit (600 s by default) does not change. No usable price: the leg is out of this tick ("no price").
2. **Variation** `v_i = P_i ÷ last_i − 1`. At the first tick `last_i` is the reference price. Only a leg with no previous price at all has `v_i = 0`.
3. **Protected (rule 9)**: `P_i ≤ entry_i × (1 − threshold)`. In soft mode protection stops blocking when `t ≥ N − k_soft` and in grace cycles; in rigid mode it always blocks. `k_soft = max(1, ceil(N ÷ 4))`, no cap (analyst v3.2, 855 428 positions per candidate: 0 incomplete positions; the earlier fixed 10 never blocked a basket of 10 cycles or fewer, and any cap at 10 left long baskets incomplete). One exported function; the interface shows the order's K.
4. **Eligible**: not complete (`done_i < n_i`), not stopped (S-2 below), has a price, not blocked by rule 9, and for the stable leg inside the band (§4a).
5. **Due**: `due_total = M` if `t ≥ N − 1`, else `min(M, ceil(M × (t + 1) ÷ N))`, with `M = Σ n_i`; `due = due_total − Σ done_i`. Both sums are over the legs that are not stopped (owner, 2026-12-11).
6. **First chunk (rule 4)**: the eligible leg with the lowest `v_i` (signed minimum); tie: the leg furthest behind its own count (`(n_i − done_i) ÷ n_i`, highest first). **Rule 5**: if that leg is `cooldown` and another leg is eligible, `cooldown` goes to the back of the line.
7. **Catch-up**: while fewer than `due` chunks are picked, add the eligible leg furthest behind its own count (tie: lowest `v_i`), never more than 2 chunks of one leg in the tick and never beyond `n_i`.
8. **Execution**: each leg's first chunk of the tick is submitted in the first slot; a second chunk of the same leg in the `+ T ÷ 2` slot (the contract refuses it earlier).
9. After the tick: `cooldown` = the leg picked for the first chunk (none if nothing was picked); `last_i = P_i` for every leg that had a price.
10. A tick with no purchase records why, in this priority: calendar (nothing due), all complete (every leg complete or stopped), no price, rule 9, rule 5.

**Rules for the wiring (from the audit of the selection module, 2026-11-16).**
- Decide each (basket, tick) exactly once and store the decision and the next state before sending anything; the second slot executes the stored decision and never decides again.
- A missed tick (keeper down) is a tick with no prices: cooldown becomes none, `last_i` and `entry_i` do not change.
- Do not decide tick `t + 1` while tick `t` still has unresolved transactions.
- `last_i`, `entry_i` and `cooldown` are derived from the journal rows, `done_i` from the order rows; no second mutable copy. Decision prices are stored as double precision, never rounded.
- The selection module itself returns each leg's variation, protected flag and reason; the wiring journals those values and never recomputes them.
- Stable leg: its decision price and `bandAdd` come as a pair (own feed within `maxStaleness` with the feed's deviation threshold added, else the quorum price with nothing added); a leg with a peg feed brings its peg too (§4a).
- Known edges, both harmless and reported: a price exactly on the band edge may count as out of band; a price exactly on the rule 9 threshold, to the last digit, may count as not protected.
- A basket needs a minimum capital so that no leg's amount is zero.

**Coordinator rules (binding for the keeper wiring; from the two audits of 2026-11-16).**
- Modes: `first_buy = 'reference'` (default) or `'now'`. Reference mode: at first sight of the basket, if before `t0 + T ÷ 2`, write the reference row (journal tick index −1: prices only, no picks). Seen later than that: no reference row, and the first tick runs with `last` null. In `'now'` mode leg index 0 is the token the user chose.
- State is rebuilt from rows at every decision, as after a restart: `last_i` = the latest journal row with a price for that leg (reference row included); `entry_i` = the first TICK row with a price (never the reference row); `cooldown` = the stored next-cooldown of the previous tick's row (none if that tick has no row); `done_i` from the order rows, never from the picks.
- Decide once: a (basket, tick) row that exists is read, never decided again. The row is written before any pick is returned as executable; if the write fails nothing executes.
- A pick is executable from its slot time (slot 1 = tick time, slot 2 = tick time + `T ÷ 2`) until the next tick's time. A pick that did not execute is due again by the calendar.
- A tick may be decided only from its time until its time + `T ÷ 2` (owner, 2026-11-16; the same deadline as the reference row). After that it is a missed tick: never decided late, and the next tick treats it as a tick with no prices. Reason: a late decision would compare prices over a fraction of a cycle and bunch two purchases together, which is not what was modelled; the calendar and the three grace cycles recover the chunk.
- A reason for a blocked poll is returned to the caller for its log and is not a journal row (a row would stop the next poll from deciding). The wiring keeps the last blocked reason per basket somewhere the closing report can read.
- The tables are read-only for users (own wallet); a basket is created and cancelled only through the API. `baskets.stable_leg` names the leg the band applies to.
- The keeper has no due-time gate of its own for DCA orders (it locks every active one and lets the contract's `canExecute` decide), so the journal check for a leg order sits BEFORE the lock, and no basket may exist on a chain before that wiring is deployed there.
- No decision for tick `t + 1` while a pick of tick `t` has a transaction in flight.
- The journal stores, per leg, the decision price (double precision), its source, `bandAdd`, and the selection module's per-leg output exactly as returned ("paused" is reason `rule9`; a null variation means no previous price, not 0).
- Fail closed: a missing or unreadable basket row, a leg order that does not match the basket (token, `n`, owner, chain), or an error thrown by the selection module means nothing executes for that basket in that poll, with a recorded reason. It never falls back to the ordinary DCA path.
- `'now'` mode delivers the user's token first only if leg 0 has a price at tick 0 and, when it is the stable leg, is inside its band: the API refuses to create such a basket otherwise. The API also enforces a minimum protection threshold above 0 and a minimum capital.
- Status: `completed` when every leg is complete; `expired` after the last grace tick (a basket with a stopped leg stays `active` until then and is never `completed`).
- Added after the audit of 2026-11-16 (blocked, 0C/3H), binding:
  - **The clock is read again after every wait and before the journal write.** A tick or a reference row is written only if that second reading is still before the deadline; `decided_at` is that reading; a pick is returned only if its tick is still the current one. A read that straddles the deadline ends as a missed tick.
  - **A leg must be executable (S-2); a stopped leg does not block the others (owner, 2026-12-11).** A leg with chunks left whose order is `cancelled`, `expired` or `failed` is STOPPED: never picked, never returned as executable, out of the calendar (step 5), and the other two legs go on. It is read from the order rows at every decision and never stored: a leg whose order is active again is bought again. The whole basket is still refused for that poll (no decision, no pick, a reason) when a leg's status is outside the schema's list, is `executed` with chunks left, or its signed `expiry` has come while its row says `active` or `executing`.
  - **The coordinator is told its chain.** It refuses, before any read or write, a basket whose `chain_id` is not the keeper's, and passes the chain to the price resolver.
  - **Every injected call has a time limit**, stated in the coordinator's contract and enforced by the wiring; a call that does not answer in time is a price or store error with a reason, never a silent stall of the keeper loop.
  - The reference row is refused when first sight is earlier than `t0` by more than a small clock skew. The wiring's clock never steps back.
  - A leg is recognised from its signed order (the order hash computed from the signed fields), not only from the `basket_id` column: the same signed order stored again as an ordinary order must never run on the ordinary DCA path. The API computes order hashes on the server.

A chunk that was picked and did not execute (no route, floor, revert, infra) stays due: the calendar counts executed chunks, so the next tick picks it up. ADR-024 and ADR-026 apply unchanged to each leg order: a skipped cycle or an infra miss never counts against the order.

**A stored pick is never sent twice (goal 167 A, 2026-12-12).** The calendar counts the chunks the DATABASE has recorded, and a fill whose receipt could not be read is not recorded yet. So immediately before a leg's transaction is built, the keeper reads the V3 executor's own count for the order (`dcaExecutions`, one read, 5 s limit) and compares it with the pick's: equal, the leg is sent; higher, the pick was filled already: nothing is sent, the missing fills are found in the order's `OrderExecuted` logs and recorded once each, in chain order, so the database counts what the chain counts; lower, or no answer: nothing is sent this cycle, nothing counts against the order, the pick stays due (a count below the database's is alerted, once per order; since goal 168 also across restarts, below). A leg's last chunk whose receipt was lost is never sent again (the executor says the order is complete), so its fill is read the same way once per lost receipt.

**The database ends equal to the chain (goal 168, audits A122 and A122b, 2026-12-12).** The search for a leg's missing fills reads the order's `OrderExecuted` logs from the block its last recorded fill was mined in (the row's transaction; without a receipt for it, from before the order's creation), never from the time that fill was recorded, which for a fill found on the chain can be long after it was mined. A found fill whose write does not land is held for the reconcile together with the fills found after it, which are recorded in order right after it: no found fill is dropped. The order's row stays `executing` until the last of them is recorded, so a restart finds them again (goal 168c, audit A123b). A leg left `executing` at a restart with two or more fills unrecorded has its missing fills searched for at boot and then every cycle, whatever the picks or its status, its row held `executing` meanwhile, until every one of them is recorded; a failed read waits out the infrastructure back-off (30 s doubling to 30 min). A search not finished 2 hours after it began, by the wall clock from its start stored in the keeper's state directory (the same across restarts, goal 168c), or logs that do not hold exactly the missing fills, gives up: the fill the first boot reconcile found is recorded, with another one a later boot found (a different transaction) after it in chain order, and the alert says so once (goal 168b, audit A123). Every fill a boot path records is numbered from the chain: the executor's count at the fill's own block, never a count read at a boot or when the write lands; a node that cannot serve that block's state holds the fill, never a guessed number; a fill made after the last one recorded is found by the executor's count at a block, the row held `executing` meanwhile (goal 168d, audit A123c). A leg picked in a tick whose executor's `canExecute` says no (filled outside this keeper, possibly its whole remainder, so it is complete and never ready again) has its count read once per pick and row count in each process, and again each cycle while the search for its missing fills is not finished (after a failed read, once the same back-off has passed); a count above the database's is recorded the same way. The count-before-send rule above is unchanged. The four leg alerts (a stopped leg, a count below the database's, fills not found, a leg's owner short) are sent once per basket or order, also across keeper restarts on one machine: the first one Telegram accepts leaves a mark in the keeper's state directory, which a later process reads. A send that failed leaves none: the alert is pending in the keeper's state directory, tried again no more than once every 10 minutes and by any later process at its first cycle, until Telegram accepts it (goals 168b, 168c); a send that timed out (no answer in 10 s) is tried again 10, 20 and 40 minutes later, then hourly (goal 168d). The keeper's state files are written to a temporary file and renamed over, never cut in place (goal 168d).

**A leg whose owner is short of balance or allowance (goal 167 B, owner decisions 2026-12-12).** A wallet that is short when the keeper looks never passes the executor's `canExecute`: nothing is attempted, nothing counted, the chunk stays due. One that turns short between that check and the send is seen at the send's own gas estimate, before any transaction: the V3 executor's `InsufficientBalance()` or `InsufficientAllowance()` (by selector), or a node's revert text naming the shortfall. For a leg, that miss is the owner's wallet, not the order: the order stays `active`, nothing is counted on the 8-miss ladder (it is an ADR-026 infrastructure miss: `last_infra_miss_reason` is `unfunded:balance` or `unfunded:allowance`, current until the leg's next fill), the chunk stays due, nothing is journaled, and the next attempt waits for the infrastructure back-off (30 s doubling to 30 min). Funded again, the chunk is bought within the 2-per-leg limit; never funded, the basket ends `expired` after its last grace tick, as any basket short of its counts. A transaction that was sent and reverted stays on the ladder; every other cause, and every ordinary order, is decided as before.

**A cancelled leg stays cancelled (goal 167 C).** Recording a fill never moves an order out of `cancelled`, `expired` or `failed`, for every order: a basket cancelled while one of its legs had a transaction in flight keeps that leg `cancelled`, with the fill recorded and its true count; no leg of it is picked again.

### 4a. Peg band (stable leg only)

Band 1% by default; the user may widen it up to 10% without a warning; above 10% one warning, read from `results/v31/aviso_banda.csv` (three wording rules, D = 2 137 days); if the user refuses, the basket is not created (server error, not only interface). The stable's own USD feed is accepted up to its `maxStaleness`; the leg is out of band when `|p ÷ peg − 1| + deviation > band`, where `deviation` is the feed's own deviation threshold and `peg` is 1 for a dollar stable; otherwise the quorum price decides (no deviation of its own added); no price, the leg skips the tick. USDT/USD and DAI/USD on Base: deviation threshold 0.3%, heartbeat 86 400 s, `maxStaleness` 90 000 s, the same as USDC/USD (analyst v3.2, confirmed against the directory and on-chain); the code reads them from the feed config, never a typed constant. USDS/USD: 0.5%, EURC/USD: 0.3%, each with the same heartbeat and `maxStaleness` (directory and on-chain, 2026-12-11). The token sold never pauses. An out-of-band tick records "band" as the reason, after "no price" and before rule 9.

**The peg (owner, 2026-12-11).** USDT, DAI and USDS are pegged to the dollar, EURC to the euro. EURC's `peg` is the price of the Chainlink EUR/USD feed on Base (deviation threshold 0.1%, heartbeat 3 600 s), accepted up to 7 200 s old (its heartbeat + 3 600 s); its deviation threshold is added to the leg's own in the band test. No usable peg price, for any reason: the leg has no price this tick, and it is never tested against 1. Variation, rule 9 and every stored price stay in USD; the journal's entry for the leg carries the `peg` it was tested against.

**Reference and acceptance.** The rules above are `engine_discrete.run_discrete` with `L = 2`, `rule = 'hamilton'` and `k_soft = max(1, ceil(N ÷ 4))`. The implementation is a pure module with no I/O. Its test suite replays test vectors exported from the Python engine (the 4 splits × 3 cadences, one strong-fall scenario, one no-price scenario, one rigid-mode scenario, one stable-out-of-band scenario, one restart mid-basket) and must match pick for pick. In soft mode the vectors must show deviation 0.00 pp on completed baskets; rigid-mode vectors show unbought chunks and are asserted as such, not as failures. Until this suite is green in the repo, the sentence "the split you ask for is fulfilled" does not appear in the product.

## 5. Data

New table `baskets`: id, wallet, chain_id, token_in, capital, cadence_s, cycles, t0, mode, threshold_bps, band_bps, band_ack_at, status, created_at, and for each of the 3 legs: token_out, weight (numerator, denominator), n, order_hash. New column `orders.basket_id` (null for every existing order).

New table `basket_ticks` (the decision journal, one row per basket per tick, written BEFORE any transaction of that tick is sent): basket_id, tick index, decided_at, and per leg: price, price source, variation, eligibility reason, chunks picked; plus the first-chunk leg and the idle reason. Unique on (basket_id, tick). A restarted keeper reads the row and continues; it never decides the same tick twice.

No visitor data beyond what the orders already hold. Row-level security as for `orders`.

## 6. Keeper

- A leg order (`basket_id` not null) is **never** executed by the ordinary DCA due-time path. It executes only when the journal row of the current tick picked it. This check sits before the lock and is fail-closed: basket row missing or unreadable means no execution.
- The keeper publishes `basket_capable = true` in `keeper_runtime_config` for its chain at boot (same mechanism as `no_price_fill_cap_usd`).
- A missed tick (keeper down) is not replayed: the next tick's calendar and the 2-per-leg limit do the catching up.
- Leg orders keep every existing gate: router constraint, deviation guard, oracle floor, freeze flag, retry ladder, redaction of logs and alerts.
- Just before a leg's transaction, the keeper reads the V3 executor's count for the order and sends only when it equals the pick's (§4, goal 167 A): one RPC read more per leg send. A higher count is recorded from the chain (the scan line's `chain_ahead=N`); a lower one is the alert `basket-leg-chain-behind`; logs that cannot account for the missing fills are the alert `basket-leg-fill-unrecorded`. A leg's execution row is written before its order is patched, so a failed write leaves the order where the boot reconcile reads it.
- A fill's order patch lands with its status only on an order still `active` or `executing`; an order the user or the keeper moved to `cancelled`, `expired` or `failed` keeps its status and gets the fill's count and transaction (goal 167 C; every order).
- A leg whose owner is short of balance or allowance at its send (§4, goal 167 B): not failed, not counted, the chunk stays due; the scan line's `unfunded=N` (legs this cycle) and one `basket-leg-unfunded` alert per basket and keeper process, the first time: the basket, the leg index and which of the two, nothing else. The operator does nothing.
- One Telegram alert per new basket, not three.

## 7. API

> **Corrected by goal 188** (built: `src/app/api/baskets/route.ts`, `src/lib/basket/create.ts`, `src/lib/basket/read.ts`). Where the goal's binding specification (Architect, 2026-12-19) differed from this section, it decided; the lines below say what was built. Cancel was built by goal 193 (`src/app/api/baskets/[id]/cancel/route.ts`, `src/lib/basket/cancel.ts`, `src/lib/basket/cancel-store.ts`), whose binding specification (Architect, 2026-12-21) replaced the earlier order "chain first, then database".

- **Gates of the create and the read, in this order** (the cancel has its own, below).
  1. Behind a server flag `BASKET_DCA_ENABLED` (503 otherwise). It must be exactly `'true'`, otherwise 503 "Split DCA is not available". It is off by default and is never `NEXT_PUBLIC`. **It gates CREATION only** (goal 193b): `GET /api/baskets` and the cancel never read it, so an owner can always read and cancel their own baskets. `GET /api/baskets/tokens` reports it as `enabled`; an interface hides creation by it, never the list or the cancel.
  2. The chain is **pinned in the route** to Base (8453), whatever the capability row says. Another chain gets 400.
  3. Rate limits use `checkRateLimitWithin`, in their own per-client buckets: POST 5 per minute, GET 60 per minute. A POST body is at most 30 000 bytes (413).
- **POST also needs**, in this order:
  1. The keeper's capability for 8453. It counts only when `basket_capable` is true **AND** its stamp is fresh: at most 5 minutes old (`CAPABLE_FRESH_MS`) and not in the future. A missing, false, stale, future-dated, paused or unreadable row answers 503 "Split DCA is paused. Try again in a few minutes." with the capability's own reason word.
  2. The DCA freeze flag, read and failing open exactly as `POST /api/orders` does (403).
  3. A v3 executor configured for the chain (503).
- **`POST /api/baskets`.**
  - **The body** is the basket parameters plus the three signed orders, in leg order. Unknown keys get 400.
  - **What the server decides.** It recomputes §3 from the parameters, with `t0` from the client. Any order whose signed fields differ gets 400 "Order does not match the basket", with the leg and the field's NAME, never a value. The three nonces must differ.
  - **The tokens.** The token sold must be USDC. The three legs must be different and must be in the chain's Split DCA token list (`readBasketTokens`, the list `GET /api/baskets/tokens` serves): otherwise 403 "Token not available for Split DCA", and 503 when the list cannot be read.
  - **The legs' checks.** Each leg then passes every check an ordinary v3 DCA order passes, through the same shared functions `POST /api/orders` calls, with one exception: a leg's `dcaTotal` may be 1. That includes the server's order hash, never the client's.
  - **The write.** The basket and its three orders are written by ONE database function, `create_basket_within_ceilings` (migration 20261220120000). The owner applies it by hand: `docs/Runbooks/EXECUTOR-OPERATIONS.md` § 11 "Split DCA: before the flag". It is one transaction, all or none, under the advisory locks and ceilings of `create_order_within_ceilings`, with the three rows counted together. The route fails closed (503) while the function is missing.
  - **The answer.** 201 returns the basket and its legs (`index, tokenOut, symbol, n, amountIn, orderId, orderHash, status`). Never a signature, `order_data` or another wallet's data.
- **Basket legs never go through `POST /api/orders`.** That route keeps its 2-365 rule and never writes `basket_id`. The order hash, which is unique, enforces this:
  - the basket function refuses a leg hash that any order or basket already holds, with 409 "One of the three orders already exists";
  - `POST /api/orders` refuses a stored leg with 409, because its signature already exists;
  - so a signed order is either an ordinary DCA order or a leg, never both.
- **`GET /api/baskets?wallet=&chainId=8453`.**
  - **Who may read.** Only with the wallet's read signature (`verifyOrdersReadAccess`, the orders read headers), for every basket whatever its status. That is stricter than `GET /api/orders`; otherwise 401.
  - **What it answers.** The wallet's newest 20 baskets, each as POST answers it, plus:
    - per leg: `executed`, `lastFillAt`, `stopped` (order status cancelled, expired or failed) and `unfunded` (`balance`, `allowance` or null). `unfunded` follows the keeper's own rule: an `unfunded:*` miss recorded after the leg's last fill; the next recorded fill ends it.
    - `progress { ticksDecided, chunksBought, chunksTotal, nextTickAt, endsAt }`, from the keeper's own timeline function;
    - `journal`: the last 200 `basket_ticks` rows, oldest first.
  - **Never** a signature or `order_data`. A read failure answers 503, and every answer is `private, no-store`.
- **Refusals** are fixed words with a field's name at most: no value the client sent, no database or vendor text.
- **`POST /api/baskets/[id]/cancel`** with `{ wallet, chainId, signature }`: the database first, with ONE signature and no gas; the keeper stops at its next look. The on-chain cancels come afterwards and are the user's own backstop, never required by the API.
  - **Gates, in the order they run:** a body of at most 2 000 bytes (413); its own per-client bucket, 20 per minute (429); the chain, pinned to 8453 (400; it is in the body, so it is read after the first two).
  - **What does NOT gate it:** `BASKET_DCA_ENABLED`, the keeper's capability, `paused` and the DCA freeze flag. They stop baskets from being created; a user can cancel whatever they say.
  - **The signature** is `CancelBasket { id: string, action: 'cancel' }` under the domain a single order's cancel signs (`getCancelOrderDomain(chainId)`). The signer must be the declared wallet (400 "Signature verification failed") and the basket's. A `CancelOrder` signature over the same id does not pass, and a `CancelBasket` one cancels no order.
  - **One answer for "not yours":** an unknown id, another wallet's basket and another chain's are the same 404 "Basket not found".
  - **The write** is ONE database function, `cancel_basket` (migration 20261221120000, applied by hand: `docs/Runbooks/EXECUTOR-OPERATIONS.md` § 11 "Split DCA: the cancel function"), all or none, under the wallet's advisory lock of the two creation functions. The basket goes `active` to `cancelled`; each leg order that is `active` or `executing` goes to `cancelled`; an order already `executed`, `expired`, `failed` or `cancelled` is not touched. While the function is missing the route answers 503 and nothing is written.
  - **A leg that was `executing`** may already have a transaction in flight. It is cancelled too and the answer says so (`wasExecuting`): the keeper records that fill and the order stays `cancelled` (§6).
  - **Already cancelled:** 200 with the same shape, nothing written. Only the first answer carries `wasExecuting: true`; a repeated cancel answers `false` for every leg. **`completed` or `expired`:** 409 "Basket is not active" with the status.
  - **The answer:** `{ basket: { id, status }, legs: [{ index, tokenOut, symbol, orderId, orderHash, status, executed, n, wasExecuting, onChain }], executor }`. `onChain` is the sixteen fields of the order the owner signed, which is all `TeraSwapOrderExecutorV3.cancelOrder` takes (it needs no signature: the sender must be the order's owner), or null when the stored fields do not hash to the order's hash. `executor` is that contract's address. Never a signature.
  - **On chain** (the interface, a later goal): three transactions, one per leg, sent by the owner; or revoking the USDC approval as the one-transaction alternative, with its side effect on other open orders. A cancel made only on the chain is noticed by the keeper itself (goal 184).
  - `PATCH /api/orders/[id]` still cancels one leg alone: that leg is stopped and the basket goes on (ADR-027 §8 c).

## 8. Later (specified, not built in phase 1)

- **More tokens, monthly batch (owner, 2026-11-13)**: the repo keeps a list of candidates (weekly job, read-only); once a month the owner chooses, a PR enables the rows and an Auditor reads it, and the owner sends the two admin transactions per token from `docs/Runbooks/dca-feed-registration.md` (queue, 48 h, execute within 7 days). A registered token appears as a possible leg by itself, because the leg list is read from the executor. Batch 1 (Base, owner 2026-11-13): MORPHO, AAVE, LINK, USDS, AERO, cbETH, ZRO, YFI. wstETH cannot be registered today: Chainlink has only WSTETH / ETH on Base and the executor needs a USD feed.
- **EURC** as a leg: no longer later work, a stable leg of phase 1 since 2026-12-11 (§2, §4a).
- **Arbitrum.**

## 9. Interface (v1 and v2 together)

- Create: three tokens, split, amount, cadence, cycles, protection (threshold, mode). A summary before signing: per leg the total, the chunk, the number of purchases; the end date including the 3 extra cycles; "three signatures".
- Soft mode text (v3.2, K = the order's `k_soft`): "In soft mode, protection pauses the token until the last K cycles of the order (the last quarter). In those cycles, and in the 3 extra ones, it buys what was left behind, even if the price is still low."
- Rigid mode warning (v3.2, marked as history, never a promise): "In rigid mode, protection never stops pausing: if the token does not recover before the order ends, that part is not bought and stays in your wallet. In the history we measured (2022 to 2026), this happened in 10% of simulated orders and left up to 71% of the amount unbought."
- No leg above 50% (the four splits respect it; the 3 extra cycles are sized for that).
- Card per basket: split asked against split so far, next cycle, per-leg state (buying, paused by protection, no price, complete).
- **Closing report**: split asked and fulfilled; purchases with transaction links; cycles with no purchase and why; legs not fully bought and why, with the still-active approval and a revoke action; fee and number of purchases. Never "what you would have earned".
- Fiat values are display only.

## 10. Order of work (each line one goal, one PR)

1. Docs (Haiku): analyst package to `docs/Reports/basket-dca/`, this spec and ADR-027 into the repo, the stale notes (ADR-015, ADR-024 "255 s", fee 0.20% in FILL-ECONOMICS-CALIBRATION, Arbitrum state in DEPLOYMENTS.md).
2. Selection module + test vectors (Opus): pure module in the keeper folder, vectors exported from the Python engine (v3.2). No keeper wiring.
3. Data + keeper wiring (Opus), then **Auditor**.
4. API (Sonnet), then **Auditor** (same pass as 3 if both are ready).
5. Interface v1 + v2 (Sonnet), behind `BASKET_DCA_ENABLED`.
6. Owner: keeper rollout on the host, then the flag.

## 11. Do NOT

Change the contract. Execute a leg outside a journal decision. Let a basket be created on a chain whose keeper has not published the capability. Show a performance claim. Type a token or feed address by hand.
