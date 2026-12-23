# Runbook — Executor Operations

**Scope:** deploying, operating, monitoring, and rotating the self-hosted TeraSwap order executor (`contracts/order-engine/executor/executor.js`). For security incidents involving the executor's private key, see `executor-compromise.md` — this document is for routine operations only.

**Audience:** on-call engineer, founder, infrastructure lead.

**Companion runbook:** [`executor-compromise.md`](./executor-compromise.md) — incident response when the executor key is suspected compromised.

---

## 1. Architecture Overview

The executor is a long-running Node.js process that:

1. Reads every `active` order of its chain from Supabase (Limit / Take-Profit / DCA) and asks the contract's `canExecute` which are executable now, without locking any (§ 9: trusted orders in batches, untrusted ones alone with a gas limit).
2. For each order that answered yes: locks it, calls `canExecute` again on `TeraSwapOrderExecutor`, and runs every gate.
3. Builds aggregator calldata via `/api/swap`, then calls `executeOrder(orderHash, routerData)` on the contract.
4. Writes the resulting tx hash + status back to Supabase.

| Tunable | Value | Source |
|---------|-------|--------|
| Poll interval | 30 s | `POLL_INTERVAL_MS` in `executor.js` |
| Stale-lock recovery window | 60 s | `LOCK_TIMEOUT_MS` in `executor.js` |
| Gas tier — NORMAL ceiling | 30 gwei | `executor.js:101` |
| Gas tier — ELEVATED ceiling | 80 gwei | `executor.js:101` |
| Gas tier — URGENT ceiling | 100 gwei | `executor.js:101` |
| EIP-1559 priority fees | per-tier | `executor.js:107` |

**Dependency chain:** Supabase (order source) → Ethereum RPC → `TeraSwapOrderExecutor` contract → Supabase (status update). A failure in any link halts execution for that order but does not crash the process — see § 4 for the failure-mode mapping.

**Current state (2026-05-15):** Executor SHOULD NOT be running in production yet. The `order_executions` table is empty by design until launch.

---

## 2. Environment Variables

All variables are sourced from `contracts/order-engine/executor/.env.executor`. The example template lives at `.env.executor.example` in the same directory.

| Variable | Type | Required | Purpose |
|----------|------|----------|---------|
| `CHAIN_ID` | config | yes | `1` for mainnet |
| `RPC_URL` | secret | yes | Mainnet RPC endpoint (Alchemy / Infura / etc.) |
| `EXECUTOR_PRIVATE_KEY` | secret | conditional | Plaintext executor wallet key — **mainnet hard-fails on this**, KMS/Vault is required |
| `KMS_KEY_ID` + `KMS_REGION` | secret | conditional | AWS KMS asymmetric signing key (ECC_SECG_P256K1). Set this OR Vault, not both |
| `VAULT_ADDR` + `VAULT_TOKEN` + `VAULT_KEY_NAME` | secret | conditional | HashiCorp Vault Transit engine credentials (alternative to KMS) |
| `SUPABASE_URL` | config | yes | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | secret | yes | Service-role key — bypasses RLS for order reads/updates |
| `CONTRACT_ADDRESS` | config | yes | `TeraSwapOrderExecutor` mainnet address |
| `MAX_GAS_PRICE_GWEI` | config | no | Hard ceiling; overrides per-tier limits when set lower |
| `METRICS_PORT` | config | no | Prometheus scrape port — defaults to 9090 in PM2 config |
| `OPS_ALERT_COOLDOWN_MS` | config | no | One ops alert of a kind per this many ms (default 600000 = 10 min; `0` = every alert sends). Kinds about a sent transaction, a freeze or a reconcile are never held back (§ 9) |

**Secrets handling:**
- Plaintext `EXECUTOR_PRIVATE_KEY` triggers a hard-fail on startup when `CHAIN_ID=1` (commit `539bd02`). To run on mainnet you MUST set either the KMS or Vault block — see `kms-signer.js` for the resolution order.
- Never check `.env.executor` into git. The file is in `.gitignore`; only `.env.executor.example` is tracked.
- `RPC_URL` is treated as a secret because it embeds the provider API key.

---

## 3. Deployment

The executor runs under PM2 using the bundled `ecosystem.config.cjs`. Single instance only — multiple instances would race for the same orders.

```bash
# First-time setup on the executor host
cd contracts/order-engine/executor
npm ci                                  # install dependencies
cp .env.executor.example .env.executor  # then edit with real values
pm2 start ecosystem.config.cjs          # registers `teraswap-executor`
pm2 save                                # persist across reboots
pm2 startup                             # follow printed instructions to wire systemd
```

Routine operations:

```bash
pm2 status                              # is teraswap-executor "online"?
pm2 logs teraswap-executor              # tail combined stdout/stderr
pm2 restart teraswap-executor           # graceful restart (5s delay)
pm2 stop teraswap-executor              # stop without removing from PM2
```

**Rolling out a keeper code change (owner-manual; Arbitrum first, then Base):** both keepers run
from this checkout under PM2 (`teraswap-keeper-arbitrum`, and `teraswap-executor` = Base, both in
`ecosystem.config.cjs`), so one pull + one install covers both; restart them one at a time.

```bash
cd contracts/order-engine/executor
git pull --ff-only                        # main, after the PR merged
npm ci --ignore-scripts                   # lockfile install, no lifecycle scripts on the host
pm2 restart teraswap-keeper-arbitrum      # Arbitrum first
pm2 logs teraswap-keeper-arbitrum --lines 50
pm2 restart teraswap-executor             # then Base
pm2 logs teraswap-executor --lines 50
```

Proof the `fix/unpriced-ack-paths` keeper change (ADR-024 amendment 2026-10-26) is live — one line
per cycle, after the per-order `DCA price quorum:` lines and before `Cycle done:` (on a cycle that
asked at least one DCA token; an idle cycle prints no such line):

```
  DCA price sources: tokens=4 chainlink=3 defillama=4 coingecko=4
  Cycle done: 0 executed, 2 skipped
```

`coingecko=0` with a reason in parentheses (`429 twice on 0x…`, `budget 20000 ms exhausted, …`,
`HTTP 400 on 0x…`) means that leg was absent THIS cycle and the quorum ran on the other two — read
the reason before touching anything; `coingecko` now climbs with the token count (one request per
token) instead of collapsing to 0 whenever two or more DCA tokens are registered.

**Verify it's running:**

| Check | Command / location |
|-------|--------------------|
| Process status | `pm2 status` — `teraswap-executor` should be `online` |
| Poll heartbeat | Logs show `Poll interval: 30s` on startup, then `Poll #N` lines every 30s |
| Prometheus metrics | `curl http://<host>:9090/metrics` |
| On-chain activity | Etherscan: executor EOA → `executeOrder` calls when work exists |

**Logs:** `./logs/error.log` and `./logs/out.log` (relative to the executor directory). `merge_logs: true` in the PM2 config interleaves multi-instance output — currently single-instance, so files map 1:1 to the process. There is no built-in rotation; configure host-level logrotate or PM2's `pm2 install pm2-logrotate` for production.

**Auto-restart policy** (from `ecosystem.config.cjs`):
- `autorestart: true` with `restart_delay: 5000` ms
- `max_restarts: 50` per session; crash-loops past that stop the process and require manual `pm2 restart`
- `max_memory_restart: 256M` — graceful restart if RSS climbs above this

---

## 4. Monitoring & Alerting

The executor itself does NOT push alerts. Alerting goes through the existing TeraSwap monitoring pipeline:

| Signal | Source | Alert path |
|--------|--------|-----------|
| Executor stopped polling | Absence of `OrderExecuted` events in P47 on-chain monitor | Telegram via `on-chain-monitor.ts` |
| Suspicious tx from executor EOA | P47 watches `OrderExecuted` topic | Telegram |
| Critical post-execution validation | None: `/api/monitor/validate-execution` is closed: every method answers 404, and nothing called it (the validator module remains, uncalled) | No alert and no auto-disable |
| Gas-cap hit (no execution despite triggered order) | Supabase: `order_executions` row with `status='skipped'` and `reason` containing `gas` | Manual audit |
| Execution failure streak | Repeated rows with `status='failed'` for the same order | Manual audit |
| Process OOM / crash loop | PM2 logs, `pm2 status` | Host-level monitoring (out of scope here) |
| RPC provider rejects the key (allowlist / invalid key / 401 / 403) | Keeper itself (`rpc-auth.js`, INC-2026-10-30-001) | Telegram `🔐 RPC AUTH REJECTED — Urgency: HIGH`: once at boot (rate-limited across pm2 restarts), or once after 3 consecutive rejections at runtime, then at most hourly; one `RPC auth recovered` once EVERY origin that was refused (event watcher `getBlockNumber` / `getLogs` / `poll`, `balance-read`, `cycle`) has answered once [A71b S-1]. State: `/health` `paused: "rpc-auth"`, `/metrics` `teraswap_executor_paused{reason="rpc-auth"} 1`, heartbeat `alive but PAUSED`, Supabase `keeper_runtime_config.paused` → monitor tick alert `keeper-paused-<chain>` (hourly) + daily report ❌ "Keeper state" row (`GET /api/monitor/keepers`). [A74 S-10/S-11] A streak that sees no new auth error for 15 min ages out, and a paused cycle (it attempts nothing) reports nothing for `cycle` — so after the key is fixed the pause can take up to 15 min to clear if `cycle` was one of the refused origins. [A74 S-12] The boot-alert rate limit (`~/.teraswap-keeper`) is refused — every boot alerts — when HOME is group/other-writable, or the state file is a link/hard link/not ours: `chmod go-w ~`. Fix: § 7 |

**Where to look first:**
- `pm2 status` and `pm2 logs teraswap-executor` for process health.
- Supabase `orders` table — `status` column moves `active → executing → filled` (success) or `active → failed` (gas exhausted, revert, RPC failure).
- Supabase `order_executions` table — one row per attempt, with `tx_hash` and `reason`.
- Telegram ops channel (`@teraswap_monitor_bot`) for any P0/P1 alerts that fired.

---

## 5. Incident Response

For suspected key compromise, stop reading and follow [`executor-compromise.md`](./executor-compromise.md) instead — that runbook is alert-only and timelocked.

**Routine restart** (process unhealthy, no security concern):

```bash
pm2 restart teraswap-executor
pm2 logs teraswap-executor --lines 100   # confirm it restarted clean
```

**Pause execution without removing the executor wallet** (gas-price spike, congestion, planned maintenance):

Option A — stop the process:
```bash
pm2 stop teraswap-executor
```
Orders remain `active` in Supabase; they will be picked up when the executor resumes.

Option B — flip orders to `paused` in Supabase (covers cases where the process is on a host you don't control):
```sql
UPDATE orders SET status = 'paused', paused_at = now() WHERE status = 'active';
```
Reverse with `UPDATE orders SET status = 'active', paused_at = NULL WHERE status = 'paused';` once resumed.

**Resume after a gas spike subsides:**
1. Check current gas: `curl -s https://api.etherscan.io/api?module=gastracker&action=gasoracle&apikey=$ETHERSCAN_KEY | jq .result.SafeGasPrice`
2. Confirm below the URGENT tier (100 gwei) if you want full execution coverage.
3. `pm2 start teraswap-executor` (or reverse the SQL paused-flag above).
4. Tail logs for the next two poll cycles (60 s) and confirm a `Gas: X gwei | tier: NORMAL` line.

---

## 6. Key Rotation

Rotating the executor wallet key is a 48 h timelocked operation on-chain plus an off-chain config swap. Do this proactively every 6 months OR immediately on any suspicion of compromise (see `executor-compromise.md` for the latter).

**Procedure:**

1. **Generate the new key** in your KMS / Vault. Capture the new EOA address.
2. **Queue the contract change** — call `proposeExecutor(newAddress)` from the admin wallet. This starts the 48 h timelock; the event `ExecutorChangeProposed` fires and the P47 monitor will alert.
3. **Fund the new EOA with gas** (ETH for `executeOrder` transactions).
4. **Wait 48 h.** No way to short-cut this — it's a contract-level guard.
5. **Execute the change** — call `executeExecutorChange()` from the admin wallet. `ExecutorChangeExecuted` fires.
6. **Update the executor host's config** — point `KMS_KEY_ID` / `VAULT_KEY_NAME` at the new key.
7. **Restart the executor:** `pm2 restart teraswap-executor`.
8. **Verify** on the next poll cycle that the executor's signing address matches the new whitelisted address. The startup log line is `Executor: 0x...`; cross-check it against the contract's `executor()` view.
9. **De-whitelist the old key** by re-running steps 2–5 with `proposeExecutor` pointing at the new address only — `whitelistExecutor(old, false)` if your contract version exposes it, otherwise the swap in step 5 already revokes the prior executor.
10. **Decommission the old KMS / Vault key** once the new one has executed at least one successful order.

**Do NOT** skip the test-execution step. A misconfigured signer fails silently on the first `executeOrder` call — verify with at least one real on-chain execution before considering the rotation complete.

---

## 7. Changing an RPC key (new key, rotation, allowlist, or any restriction)

**Why this exists:** in INC-2026-10-30-001 a domain allowlist went onto a key that the Base keeper's
`RPC_URL` also used. Its consumers had been checked by grepping for the **key prefix**, which missed the
keeper (the key sits inside a URL path in a host env file). Every keeper RPC call was refused for ~20 h.
**Inventory by RPC hostname, never by key.** Do not paste key values into tickets, chats or this file.

1. **Inventory every consumer by hostname** (e.g. `g.alchemy.com`). Print variable names and hosts only,
   never the path or query:
   - Keeper host, every env file of every keeper (`.env.executor` = Base, `.env.executor.arbitrum`, …),
     plus any backup copy (INC-2026-09-08-001 found one under the home directory). Run both commands
     (macOS and Linux `grep`/`sed`; pinned by `contracts/order-engine/executor/runbook-rpc-inventory.test.mjs`):
     ```bash
     cd contracts/order-engine/executor
     HOST='<provider-host>'   # hostnames are case-insensitive: both greps below use -i (-iF)
     # (a) every assignment whose value is a URL — `VAR=…`, `VAR = …`, `export VAR=…`, indented, quoted
     #     or not. Prints "file  VAR  scheme://host": never the userinfo, path or query (where keys live).
     grep -HE "^[[:space:]]*(export[[:space:]]+)?[A-Za-z0-9_]+[[:space:]]*=[[:space:]]*[\"']?[A-Za-z][A-Za-z0-9+.-]*://" .env.executor* \
       | sed -E "s|^([^:]+):[[:space:]]*(export[[:space:]]+)?([A-Za-z0-9_]+)[[:space:]]*=[[:space:]]*[\"']?([A-Za-z][A-Za-z0-9+.-]*)://([^/?#@\"' ]*@)?([^/?#\"' ]*).*|\1  \3  \4://\6|" \
       | grep -iF "$HOST"
     # (b) every line that names the host in ANY shape (a URL list, a commented-out line, …).
     #     Prints "file:line  VAR" only — a line (b) lists that (a) did not is a consumer (a) missed.
     grep -HniF "$HOST" .env.executor* \
       | sed -E "s|^([^:]+:[0-9]+):[[:space:]]*(export[[:space:]]+)?([A-Za-z0-9_]*).*|\1  \3|"
     ```
   - Vercel, **Production + Preview + Development**: Project → Settings → Environment Variables, search
     for the hostname (or `vercel env pull` into a temp file OUTSIDE the repo, grep it the same way, then
     delete it).
   - Other secret stores holding an RPC URL (GitHub Actions secrets used by `daily-health-report`,
     Cloudflare Worker secrets): list them by name and record which provider/key each one uses.
   - Write the list down: one line per `consumer → variable → provider host`.
2. **Separate.** One key per consumer (web client, web server `RPC_URL_<chainId>`, keeper Base, keeper
   Arbitrum, CI). Never restrict a key that more than one consumer shares; create the new key first.
3. **Restrict to fit the consumer.** A *domain/origin allowlist* is for browser keys only. The keeper is
   a server process that sends no `Origin`, so a domain allowlist rejects it (`Unspecified origin not on
   whitelist`). Keeper keys get an IP allowlist (the host's egress IP) or no allowlist.
4. **Swap and verify the keeper host** — one process at a time:
   ```bash
   pm2 restart teraswap-keeper-arbitrum && pm2 logs teraswap-keeper-arbitrum --lines 50
   pm2 restart teraswap-executor && pm2 logs teraswap-executor --lines 50
   ```
   - Pass: the `[chain-verify] eth_chainId = …` line, no `rpc: AUTH REJECTED`, and a first cycle
     (`No active orders` / `Found N active order(s)`).
   - Fail fast: `rpc: AUTH REJECTED chain=<id> source=RPC_URL — check provider allowlist/key` means
     the boot refused. Go back to step 3.
   - After a few minutes: `/health` → `"paused": null`; `/metrics` →
     `teraswap_executor_paused{reason="rpc-auth"} 0`; Supabase → `keeper_runtime_config.paused IS NULL`.
5. **Verify Vercel.** Redeploy if a variable changed (env changes apply to new deployments only). Then
   watch the runtime logs for ~15 min for `403` / `401` / `whitelist` from RPC calls, and check that
   `/api/health` answers 200.
6. **Only then** restrict or revoke the old key. A key that ever appeared in a log, alert or chat is
   revoked, not merely restricted: an Origin allowlist is a header check that any non-browser client
   can satisfy.

---

## 8. What happens to orders during an outage (ADR-026)

**Rule:** a miss caused by OUR infrastructure never counts against a user's order. The keeper tags
every miss (`retry-policy.js classifyMissCause`) and only an `order` miss advances
`orders.consecutive_failures` toward `MAX_CYCLE_FAILURES` (8) → `failed`.

| Cause | Examples | What the keeper does |
|---|---|---|
| **infra** (ours) | RPC key rejected (`rpc-auth`), provider 5xx / 429 / timeout / socket anywhere in the error chain — a provider's error page included, whatever it says, and a provider-internal JSON-RPC error (−32603) that carries no revert data (`rpc-transport`; if its body carries the provider's auth words, e.g. “not on whitelist”, it is `rpc-auth` [A73d L-2]), keeper wallet out of gas (`keeper-gas`), the keeper's tx nonce rejected by the node — stale after a restart / a concurrent send; heals on the next cycle (`keeper-nonce`), a sent tx whose receipt could not be read (`receipt-unavailable`), `/api/swap` 5xx / 429 / unreachable / wrong-router calldata (`swap-api:*`), a keeper config gap (`keeper-config`), an unrecognised throw before any tx (`unclassified`) | Order stays **active**; `consecutive_failures` untouched; row gets `last_attempt_at` + `last_infra_miss_at` / `last_infra_miss_reason`; log line `infra miss (<reason>) — NOT counted (n/8)`; retried on the next healthy cycle (after the ladder's own backoff only if the order was already mid-ladder). |
| **order** (the order's) | mined revert, simulated revert (slippage / minOut / floor), allowance / balance / nonce, expiry, `/api/swap` answered with no route for the pair | Exactly as before: counted (or failed now for a permanent cause), `no_route_after_retries` / `min_output_unreachable` at the cap. |

**While `paused: rpc-auth`** (3 consecutive key rejections, § 4 / § 7) the cycle logs
`PAUSED (rpc-auth): N active order(s) NOT attempted — no lock, no tx, no retry count` and does nothing
else; the cycle-start balance read and the event watcher keep probing, so the pause clears by itself
once the key works (one `RPC auth recovered` alert) and the next cycle attempts again.

**DCA during an outage:** nothing is back-filled and nothing is executed twice. The contract's
`dcaLastExecution + dcaInterval` gate is the only thing that decides whether a chunk is due, so after
a 2.5-interval outage the first healthy cycle fills ONE chunk and the next one comes a full interval
after that fill. Limit / stop-loss orders simply fill on the first healthy cycle whose price condition
holds, within their expiry. An order that expires DURING the outage is recorded `expired` as before.

**Reading it afterwards:**
- Daily report row `Orders with infra misses (24 h)` — LIVE orders (active / executing) only — (⚠️ when
  > 0, with an attention bullet; ℹ️ `unknown` until migration `20261104120000_orders_infra_miss.sql` is
  applied; ⚠️ `error` when the read itself failed) — source `GET /api/monitor/keepers` →
  `chains[].infraMissOrders24h` + `infraMissStatus`.
- A Split DCA leg whose owner is short of balance or allowance (`last_infra_miss_reason` starting
  `unfunded:`) is NOT in that row: daily report row `Legs not bought (24 h)`, field
  `chains[].unfundedLegs24h`. A later fill does not clear the stored reason, so it stays counted for 24 h.
- Keeper `/health` → `stats.infraMisses` (misses not counted this process) and `stats.pausedCycles`.
- Supabase (read-only): `SELECT id, order_type, status, consecutive_failures, last_attempt_at,
  last_infra_miss_at, last_infra_miss_reason FROM orders WHERE chain_id = <id> AND status IN ('active', 'executing') AND last_infra_miss_at > now() - interval '24 hours';`
- pm2 log: `infra miss (<reason>)` lines, one per attempted cycle (attempts space out at the ladder's
  cadence — 30 s, 60 s, … ≤ 30 min — while the infra misses persist).
- Telegram `🛠️ Ops issue: infra-miss-streak` (critical tier): one order has missed ~10 min / 20 cycles
  in a row for an UNRECOGNISED infra reason (`unclassified`, `swap-api:misroute`, `keeper-config`) — that
  is the keeper or `/api/swap`, not the order; read that order's log lines. Repeats at most hourly.

**Nothing to do for the orders themselves** once the cause is fixed (§ 5 restart, § 7 key swap, gas
top-up): they resume on their own. What to check is that the cause IS fixed — a persistent infra
miss is never capped, so it keeps retrying (and logging) until the order fills or expires.

---

## 9. How the keeper finds executable orders (ADR-028)

Anyone can create orders for free, and an order names contracts (`tokenIn`, `priceFeed`) that the keeper's
check `canExecute` calls. Before ADR-028 the keeper read the 15 oldest active orders and asked them one by
one, so 15 orders that never become executable hid every newer one. Now each cycle:

1. **Reconcile first.** Fills whose record is still owed (a write failed after a transaction was sent, or its
   receipt could not be read) are recorded from the chain before anything else touches those orders.
2. **Read every active order** of the chain, in pages of 500 (10 s per page at most). A page that fails ends
   the read; the orders already read are examined and nothing is reset.
3. **Class.** `TRUSTED` = `tokenIn` has a feed in the chain's executor `tokenUsdFeeds` AND `priceFeed` is zero
   or that feed. Everything else is `UNTRUSTED`. The registry is asked per token (it is a mapping): on first
   sight and again every hour; while it cannot be read the last good answers stand, and a token with no
   answer yet is untrusted. A chain with no V3 executor has no registry: all its orders are untrusted.
4. **Trusted orders: all of them, every cycle**, 100 per Multicall3 call, without a lock. The API refuses a new
   trusted order once the chain holds 2,000 live ones, so honest growth stays under the keeper's 2,000 per cycle;
   above 2,000 (legacy rows) the ones that have waited longest go first.
5. **Untrusted orders: one `eth_call` each, gas limit 300,000, 25 per cycle**, in a line (an asked order goes
   to the back; a new order joins at the back). An order whose own call runs out of gas or reverts three
   times in a row, with the RPC healthy in the same cycle, is marked `failed` with reason
   `unexecutable_token`. An RPC error is never a strike.
6. **Only orders that answered "executable" reach the execution path**, which is unchanged: lock, ask again,
   every gate, at most 5 executions per cycle. Executable orders that did not fit wait in order. An order leaves
   that ready list only when it is executed, answers "not executable", or is missing from two complete reads in a
   row (a locked `executing` order counts as present). A ready untrusted order keeps its place in the untrusted
   line while it waits.

One cycle runs at a time; the next starts when the previous has ended.

### The `scan` line (one per cycle, in the pm2 log)

```
scan trusted=1234 asked=1234 untrusted=398 asked=25 pool=400/400 ready=7 executed=5 failed_unexecutable=0 read_errors=0
```

| Field | Meaning | Look closer when |
|---|---|---|
| `trusted` / `asked` | trusted orders read / asked this cycle | `asked` is lower than `trusted`: over 2,000 (alert `trusted-ceiling`), or a registry or page problem |
| `untrusted` / `asked` | untrusted orders that can be asked / asked alone this cycle (25 at most) | `asked` stays 0 with `untrusted` above 0 |
| `pool=N/400` | active untrusted orders of the chain against the ceiling `POST /api/orders` enforces | above 200 (alert `untrusted-pool`): new untrusted orders are refused at 400 |
| `ready` | orders that answered "executable" and are waiting to be executed | it grows cycle after cycle while `executed` stays 0 |
| `executed` | fills this cycle (5 at most) | |
| `failed_unexecutable` | orders marked `failed` / `unexecutable_token` this cycle | an honest token is being failed: check that token's `balanceOf` / feed on-chain |
| `read_errors` | reads that failed this cycle: a page of orders, the registry, a batch, a single call, a reconcile read, a Split DCA leg's count read before its send or the search of its missing fills (goal 167 A) | above 0 for many cycles in a row: Supabase or the RPC |

The same numbers are in `GET /health` under `stats.scan` (with `at`, the time of that cycle), plus:
`scanReadErrors` (since the process started), `failedUnexecutable`, `reconciled`, `reconcileUnresolved`,
`reconcileHeld` (orders held now, waiting for their fill to be recorded), `longCycles`, `cycleRunning`,
`cycleStartedAt`.

### Alerts (Telegram `🛠️ Ops issue: <kind>`, each at most once an hour while it lasts)

**Every ops alert kind of the keeper** (these and the path's: `pinned-route-unusable`, `submission-blocked`, `rpc`,
`dca-floor-breach`, …) goes out at most once per 10 minutes (`OPS_ALERT_COOLDOWN_MS`, default 600000; `0` = every
alert sends). The alerts held back meanwhile are counted, and the next one of that kind ends with
`(N more alert(s) of this kind were suppressed since HH:MM UTC: one per 10 min)`; `failed-exec` (an order failed at the
retry cap, one per order) is one of them. Never held back: `dca-frozen` (the DCA freeze), `pinned-route-revert` (a sent
transaction reverted), `dca-deviation` (a DCA fill sent at its window's end, still below the best quote), `long-cycle`,
`reconcile-pending`, `reconcile-unresolved`, `boot-reconcile-unresolved`, `order-cancelled-on-chain` (goal 184; never held
back by the cooldown, and kept on disk until Telegram takes it, goal 184b: see its row), `held-fill-dropped` and
`held-fills-unreadable` (goal 187: once per machine, kept on disk the same way).

| Kind | Means | Do |
|---|---|---|
| `untrusted-pool` | more than 200 active untrusted orders on the chain (half the ceiling) | Look at who created them (`SELECT wallet, token_in, count(*) FROM orders WHERE chain_id = <id> AND status = 'active' GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20;`). At 400 the API refuses new untrusted orders with a 409; trusted orders are never refused. Orders of a real token can be made trusted by registering its feed (ADR-013 timelock). |
| `trusted-pool` | more than 1,000 active trusted orders on the chain (half the ceiling) | Look at who created them (the same query as `untrusted-pool`). At 2,000 the API refuses new trusted orders with a 409; untrusted orders are not refused by it. Every trusted order is still asked every cycle. |
| `scan-read-failed` | the keeper could not read all its active orders this cycle | Supabase status; the service key. Orders it did read are still examined. |
| `trusted-read-failed` | no trusted order got an answer from the RPC this cycle | The RPC: § 7 if the key is rejected. Nothing was changed; they are asked again next cycle. |
| `trusted-ceiling` | more than 2,000 active trusted orders | Each is now asked every few cycles instead of every cycle. Find who created them. |
| `memory` | the keeper process holds more than 200 MB of resident memory | pm2 restarts it at 256 MB (`max_memory_restart`, never raised) and V8 stops at a 160 MB heap (`node_args`); between cycles the keeper keeps about 31 MB at 2,400 orders. `pm2 describe <app>` for the trend; the alert names the number of active orders read. A restart loses no fill: rows left `executing` are reconciled from the chain at boot (below). |
| `boot-reconcile-unresolved` | a new keeper process could not check, in 20 cycles, whether the orders the previous process left `executing` were filled on the chain | They are released to the normal flow. Run `list-missing-fills.mjs` from the time of the restart and `backfill-execution.mjs` for any fill it lists. The RPC (getLogs) or Supabase was failing: § 7. |
| `held-fill-dropped` | a fill an earlier keeper process held when it stopped (a transaction it sent whose receipt it could not read, or whose record did not land: Boot, below) is more than 7 days old when a new process loads it. It is dropped from the held-fills file and not looked up | If that transaction filled the order, record it: `backfill-execution.mjs` with its hash (the alert names the order and the transaction; the command is in § 11, `basket-leg-fill-unrecorded`). One alert per transaction per machine. |
| `held-fills-unreadable` | a new keeper process cannot use its held-fills file (`~/.teraswap-keeper/held-fills-<chain>.json`): `too-large` (over 2 MiB), `not-json`, `not-a-hold-file`, `unreadable`, or `not-the-keepers-own` (a link, another owner, a second name); or some of its entries are not holds | Nothing is loaded from it (those entries only, in the last case) and nothing is sent because of it; the keeper starts. A fill an earlier process held may be unrecorded: run `list-missing-fills.mjs` from the time of the restart and `backfill-execution.mjs` for any fill it lists. `not-the-keepers-own`: find who made the file, then move it out of that folder; until then no hold is stored. Otherwise the keeper writes a new file at its next hold. One alert per such file per machine. |
| `long-cycle` | one cycle has run for more than 5 minutes | It is NOT ended (it may be waiting for a transaction it sent). `pm2 logs` shows what it is waiting for. No other order is examined until it ends. Repeats hourly. |
| `reconcile-pending` | a fill's record is still owed after 20 cycles. The alert gives the reason in brackets: `(write-failed)`, a write does not land (the execution row or the order's patch); `(moved)`, the node does not serve the state at the fill's block, the executor counts two or more fills beyond the row, and a search of that order's missing fills is already running, so the entry waits for it (a Split DCA leg, § 11); or `(unreadable)`, the order row or the chain could not be read. | `write-failed`: Supabase (status, service key). `moved`: not the writes. Read the running search's lines for the same order (`the search for its missing fill(s) is not answered` / `not finished`, or `the search for the fill(s) after its last recorded one is ...`): `not answered` again and again is the RPC (§ 7). A search gives up 2 hours after it began, with a `gave up` line. `unreadable`: Supabase, then the RPC (§ 7). In each case the order stays held and is retried every cycle, with no limit. |
| `order-cancelled-on-chain` | the executor holds an order cancelled (its `cancelledOrders` mapping says so, read when canExecute refused it) while its row was `active` or `executing`: the owner cancelled it on the chain, the database never heard of it. The mapping is read about two minutes behind the chain's head (Ethereum 12 blocks, Base 60, Arbitrum One 480), so a cancel shows here about two minutes after it is mined, and one a reorg drops before then never does | Nothing to fix: the row is now `cancelled` (`error` = `cancelled`) and is never asked again. One alert per order, never held back by the cooldown, and never lost: it is written to the keeper's state folder (`pending-leg-alerts-<chain>.json`, as the leg alerts of § 11) before the row is moved, and leaves it only when Telegram answers OK; a failure or a 429 is tried again 10 minutes later, a send that hangs after 10, 20, 40, then every 60 minutes, by this process or the next one; a machine never sends two for one order. A Telegram that delivers but answers late (no answer in 10 s) is taken for a send that hung, so it gets the alert again: § 11's caveat on the leg alerts' pending file (`pending-leg-alerts-<chain>.json`) holds for this alert too. An order whose row someone else changed meanwhile gets none (the keeper's log says whose status the row has). Four or more due at once come as one message: the count, then one line per order (its id, the chain, the executor's address), at most 30 orders a message, more in further messages. If many arrive at once, the database missed many cancels: check who cancelled them (the executor's `OrderCancelled` events) before anything else. A Split DCA leg so cancelled is a stopped leg (§ 11). |
| `reconcile-unresolved` | a sent transaction still has no receipt after 20 cycles | Look the transaction up on the explorer. The order is released; if the transaction lands later, record it with `list-missing-fills.mjs` / `backfill-execution.mjs` (the commands, and what the backfill prints for a row someone has since cancelled, expired or failed: § 11, `basket-leg-fill-unrecorded`). |

### Orders that can never execute

- **`route_not_committed`** (orders.error): an order that is not DCA, v2 or v3, with no usable stored route: a zero
  `routerDataHash`, no stored `order_data.routerData`, or one that does not hash to the signed `routerDataHash` (the
  keeper replays the stored bytes of every non-DCA order and never builds a route for one). `POST /api/orders` refuses
  such an order (400, the v3 sentences); one already stored is marked `failed` by the scan the first time it meets it:
  never asked, never locked, one write and one log line (`… FAILED -- reason=route_not_committed`) per 100 orders, no
  alert. The site shows the owner-approved sentence. (Round 2 caught only the zero-hash case; goal 150c, all of them.)
- **`pinned route unusable`** in the path: no row the scan has seen reaches it any more (the line above); the branch
  is kept as it was (owner, 2026-12-03). **`routerData hash mismatch`** in the path (a DCA order that signed a
  non-zero hash: its built route never matches): an `order` miss through the retry ladder (`transient miss k/8
  cause=order:router-data-mismatch`), backed off, then `failed` / `no_route_after_retries` at the cap, with the
  ladder's `failed-exec` alert (at most one per 10 minutes; the next one counts those held back).

### Stops, restarts and the order in flight

- **Stop / restart** (`pm2 stop|restart`, a deploy, the 256M memory restart): pm2 sends SIGINT. The keeper starts no
  new order; the order in flight finishes its send, its receipt and its writes; the running cycle ends; the process
  exits 0 (`Shut down cleanly` in the log). pm2 waits `kill_timeout` = 200 s before it kills it (viem's receipt wait
  is 180 s). A second signal exits at once.
- **Boot.** Before anything can unlock them, a new process looks up on the chain every row of its chain left
  `executing`: the executor's `OrderExecuted` events for those orders since shortly before their lock. A fill found
  is recorded (`Boot reconcile: order … the chain holds its fill`), exactly once; a row with no fill is released to
  the normal flow (unlocked by the 60 s stale-lock rule); while a transaction of this keeper is still pending, or the
  chain cannot be read, the rows stay held and no stale lock is released. After 20 cycles: alert
  `boot-reconcile-unresolved`. In a lookup of their own (goal 184b), it also looks up the rows of its chain that carry
  another party's status (`cancelled`, `expired`, `failed`) after a receipt the keeper could not read in the last 48 hours
  (`last_infra_miss_reason` = `receipt-unavailable`, at most 100): a fill found is recorded with that status kept
  (`Boot reconcile: order … is cancelled (not the keeper's status) and the chain holds the fill …`). That lookup holds
  nothing: when its read fails, it is made again next cycle while everything else goes on; after 20 cycles, the same
  alert names it. The fill's record clears that mark (goal 187), so a fill recorded once is not looked up again, and
  recorded rows do not count against the 100.
- **Held fills (goal 187).** A transaction this keeper sent whose receipt it could not read, or whose record did not
  land, is held until the chain says what happened. The hold is also written to the keeper's state folder,
  `~/.teraswap-keeper/held-fills-<chain>.json` (0600, never through a link; one hold per order, at most 2,400). It is
  written before the hold's log line, and it leaves the file when its fill is recorded, the transaction reverted, or the
  hold was given up (`reconcile-unresolved`). At its first cycle, before any unlock or send, a new process loads it
  (`Held fills: N fill(s) an earlier keeper process held when it stopped -- each is settled from the chain before
  anything else touches its order`) and records each fill from the chain, once, with the row's status kept. Nothing
  is sent or signed for a hold. A hold older than 7 days is dropped instead (`held-fill-dropped`). A file the keeper
  cannot use loads nothing (`held-fills-unreadable`). Never remove or edit the file to silence either alert: a fill
  it holds would then go unrecorded.
- A stale-lock release that fails is a read error of the cycle (`WARNING: stale locks NOT released`); the cycle goes on.

### What changed for the freeze flag

The keeper's read of `circuit_breaker` now **fails closed**: any error, a timeout, a missing row or a
malformed value means DCA is frozen for that cycle (`DCA-FREEZE.md`). Before deploying this keeper, check the
row exists and is readable with the keeper's service key:
`SELECT id, frozen FROM circuit_breaker WHERE id = 'dca';` must return one row.

### The creation ceilings are one database function (apply it BEFORE the merge)

`POST /api/orders` counts and inserts in ONE call of `create_order_within_ceilings`
(`supabase/migrations/20261201180000_add_create_order_within_ceilings.sql`), under advisory locks per chain and
per wallet: requests that arrive together cannot pass a ceiling (36 per wallet per chain, 400 untrusted and 2,000
trusted per chain, live = `active` or `executing`). Without the function the route refuses EVERY new order with a
503 (`order_limits_unavailable`); it never inserts without the ceilings.

**Its time bound** (goal 150c R2-4), below the route's 3 s abort: each lock wait of a call gives up after 2 s
(`lock_timeout`, SQLSTATE 55P03), and a call that has run more than 2 s by the time it would insert gives up too
(57014); both insert nothing and the route answers 503. Many 503s at once mean creations queue behind each other on
one chain's lock: look for a long-running transaction holding advisory lock 28001 in `pg_locks`. There is no
`statement_timeout` in the function: set inside it, PostgreSQL would not apply it to the call already running.

1. **Before the PR is merged**, in the Supabase SQL editor of the live project: check that
   `20261011120000_orders_floor_tier_consent.sql` is applied (`floor_tier` exists), then run the new migration
   file as it is. It creates one function and nothing else; it is safe to run twice.
2. Check it: `SELECT proname FROM pg_proc WHERE proname = 'create_order_within_ceilings';` returns one row, and
   `SELECT has_function_privilege('anon', 'create_order_within_ceilings(jsonb, text, jsonb)', 'execute');` is `false`.
3. Merge and deploy. A first order creation on the site answers 201.

**Rollback.** Roll the site back to the previous deploy FIRST (it inserts directly, without the function), then, if
the function itself must go: `DROP FUNCTION IF EXISTS public.create_order_within_ceilings(jsonb, text, jsonb);`.
Dropping it while the new route is live stops all order creation (503). No table, column or row is touched by
the migration, so nothing else is undone.

### Limits, in one place

| Limit | Value | Where |
|---|---|---|
| Page of active orders | 500 rows, 10 s | `order-scan.js` |
| Trusted batch / ceiling | 100 per call / 2,000 per cycle | `order-scan.js` |
| Untrusted per cycle / gas limit / strikes | 25 / 300,000 / 3 | `untrusted-scan.js` |
| Untrusted orders per chain, at creation | 400 (alert above 200) | `src/lib/order-engine/order-ceilings.ts` |
| Trusted orders per chain, at creation | 2,000 (alert above 1,000) | `src/lib/order-engine/order-ceilings.ts` |
| Live orders per wallet per chain, at creation | 36 | `src/lib/order-engine/order-ceilings.ts` |
| Rows the path takes / executes per cycle | 15 / 5 | `executor.js` (`MAX_BATCH`) |
| Cycle watchdog | 5 min (alert only) | `cycle-loop.js` |
| Reconcile hold for a missing receipt | 20 cycles | `reconcile.js` |

---

## 10. Production column snapshot (`orders`)

`schema.sql` and the migrations say what the database SHOULD have; CI never reads or migrates production. On
2026-12-04 production's `orders` had no `error` column although `schema.sql` declares it, and every order read
from the server failed (Postgres 42703). `supabase/production-columns/orders.json` is the column list read FROM
PRODUCTION, and `scripts/orders/production-columns.test.ts` fails when the code names an `orders` column it lacks.

**Before any merge that adds a column name to a read or a write** (a route, the keeper, the creation function):

1. If the column is new, apply its migration to the live database first.
2. In the Supabase SQL editor of the live project, run (read-only, one row back):

   ```sql
   select string_agg(column_name, ', ' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = 'orders';
   ```

3. In `supabase/production-columns/orders.json`, replace `columns` with that result and set `readOn` to today.
   Never add a name by hand: the file is only worth what was read.
4. `npx vitest run scripts/orders/production-columns.test.ts`, and commit the file in the same PR.

A red test means the code names a column production does not have: apply the migration, then refresh.
`orders.basket_id` and the tables `baskets` and `basket_ticks` (`20261116120000_baskets_split_dca.sql`) are in
production (read on 2026-12-16; `baskets.json` and `basket_ticks.json` beside `orders.json` hold the two tables).

**Not covered:** column types, constraints, indexes, functions and every other table. `order_executions` has no
snapshot yet; the read that would start one:

```sql
select string_agg(column_name, ', ' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = 'order_executions';
```


---

## 11. Split DCA baskets in the keeper (ADR-027, goal 158)

A Split DCA basket is three ordinary signed DCA orders (its legs) that the keeper buys in an order it decides once per
tick (`docs/Prompts/SPEC-BASKET-DCA.md` §4 to §6, ADR-027). The decision is a row in `basket_ticks` (the journal); a leg
is executed only on a pick stored in that row for the CURRENT tick, and every failure is fail closed: the basket waits,
its legs never fall back to the ordinary DCA path. Ordinary orders are scanned and executed exactly as in § 9.

**Each cycle**, after the reconcile and before the scan: read the active baskets of the chain (pages of 500, 10 s each),
their journal rows (50 basket ids per request) and their leg rows (60 order hashes per request); decide each basket whose
tick has no row yet and store that row (one per basket and tick; a second process's insert of the same tick reads the
stored row back); take every leg out of the scan; give the scan only the legs picked in this tick's row, not yet run. Just
before the lock, a pick's row is read again: it must still be active, on the same tick, and not have run since the pick.
A pick shares the 5 executions per cycle with ordinary orders (`MAX_BATCH`).

### Deploy order (nothing to do until the API exists)

1. Apply migration `20261116120000_baskets_split_dca.sql` (the `baskets` and `basket_ticks` tables, `orders.basket_id`,
   `keeper_runtime_config.basket_capable` and `basket_capable_at`), then refresh the production column snapshots (§ 10).
2. Restart the keeper of the chain. At boot it reads both tables and publishes `basket_capable` with its stamp
   `basket_capable_at`, then keeps the stamp fresh (below).
3. Then the API (SPEC §6: `POST /api/baskets` refuses with 503 unless the chain is capable by the readers' rule below and
   `BASKET_DCA_ENABLED` is set), then the interface. Phase 1 is Base only (SPEC §1). The database steps the API needs
   come first: "Split DCA: before the flag" below.

Never the other way round: a keeper without this wiring would run the three legs as three independent DCA orders.

### Split DCA: before the flag (goal 188)

`POST /api/baskets` writes a basket and its three leg orders through ONE database function,
`create_basket_within_ceilings` (`supabase/migrations/20261220120000_add_create_basket_within_ceilings.sql`): one
transaction, all or none, under the same advisory locks and ceilings as `create_order_within_ceilings` (§ 9; the three
legs counted together), refusing a leg hash any order or basket already holds. Without the function the route answers
503 to every basket; it never writes a basket or a leg any other way. `GET /api/baskets` reads the legs by
`orders.basket_id`, which has no index until step 5. Every step below is the owner's, by hand, in the Supabase SQL
editor of the live project; `BASKET_DCA_ENABLED` stays unset until all of them are done.

1. **What must be there first.** Run, and expect one row `t | t | t`:

   ```sql
   SELECT to_regclass('public.baskets') IS NOT NULL AS baskets,
          to_regprocedure('public.create_order_within_ceilings(jsonb, text, jsonb)') IS NOT NULL AS orders_function,
          EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'basket_id') AS basket_id;
   ```

   An `f`: apply the missing migration first (`20261116120000_baskets_split_dca.sql` for the first and third,
   `20261201180000_add_create_order_within_ceilings.sql` for the second; § 9).
2. **The read BEFORE.** Run the read of step 4 now, before anything is created, and expect **no row**: the function is not
   there yet. A row: it is already there (applied earlier). Its `body_sha256` equal to the value in step 4: skip step 3.
   Another value: an older body, which step 3 replaces (`CREATE OR REPLACE`); go on.
3. **The function.** Paste the whole file `supabase/migrations/20261220120000_add_create_basket_within_ceilings.sql`, as
   it is on `main`, into the editor and run it once. Its first statement is `SET lock_timeout = '3s';`: the
   `CREATE OR REPLACE`, `REVOKE` and `GRANT` after it each take a lock and wait for it 3 s at most. An error 55P03
   (`canceling statement due to lock timeout`) changed nothing: run the file again later. It creates one function and
   nothing else (no table, column, index or row); it is safe to run twice.
4. **The read AFTER, that confirms it.** Run, and expect exactly one row `f | bcd29bf069550856020edc802d2d302abe4bef57c28044d6128bce486feca76d | f | f | t`:

   ```sql
   SELECT p.prosecdef AS security_definer,
          encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') AS body_sha256,
          has_function_privilege('anon', p.oid, 'execute') AS anon,
          has_function_privilege('authenticated', p.oid, 'execute') AS authenticated,
          has_function_privilege('service_role', p.oid, 'execute') AS service_role
     FROM pg_proc p
    WHERE p.oid = to_regprocedure('public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb)');
   ```

   `body_sha256` is the hash of the function body as the database stored it; the value above is the body of the file on
   `main` (a test keeps this line and the file in step: `src/lib/basket/create-basket-within-ceilings.pg.test.ts`).
   Another value: the pasted text is not that file (a copy cut short, an older version). Run step 3 again with the
   file from `main`. No row: step 3 did not run (or stopped at its lock timeout). `anon` or `authenticated` `t`: stop,
   and run `SET lock_timeout = '3s';` then
   `REVOKE ALL ON FUNCTION public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;`.
5. **The index on `orders.basket_id`, a separate step.** Run this statement ALONE (the only text in the editor):
   `CONCURRENTLY` builds the index without blocking order creation and the keeper's writes, and it cannot run inside a
   transaction (with other statements around it the editor answers error 25001 and builds nothing). That is also why it
   has no `SET lock_timeout` in front of it: it takes no lock that blocks the orders' writes, it waits for the
   transactions already running to end:

   ```sql
   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_basket_id ON public.orders (basket_id) WHERE basket_id IS NOT NULL;
   ```

   Then confirm, and expect one row `t`:

   ```sql
   SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass('public.idx_orders_basket_id');
   ```

   `f` (a concurrent build that failed leaves an invalid index behind): run
   `DROP INDEX CONCURRENTLY IF EXISTS public.idx_orders_basket_id;` alone, then the `CREATE` again.
6. Only then, with the cancel function in place too ("Split DCA: the cancel function" below), and only when the owner
   decides to open baskets: `BASKET_DCA_ENABLED=true` in the server environment (never `NEXT_PUBLIC_`). The route also
   needs the chain capable by the readers' rule below.

**Rollback.** Unset `BASKET_DCA_ENABLED` FIRST (`POST /api/baskets` answers 503 before it calls the function; existing
baskets stay readable and cancellable), then, if the function itself must go, in one run: `SET lock_timeout = '3s';` then
`DROP FUNCTION IF EXISTS public.create_basket_within_ceilings(jsonb, jsonb, jsonb, jsonb);` (55P03: nothing dropped, run
it again later), and the read of step 4: no row.
Baskets and legs already written stay: they are ordinary rows the keeper serves. Never delete them by hand. The index
can stay (it costs one small write per leg row).

### Split DCA: the cancel function (goal 193)

`POST /api/baskets/[id]/cancel` writes through ONE database function, `cancel_basket`
(`supabase/migrations/20261221120000_add_cancel_basket.sql`): in one transaction, all or none, it marks the basket and
each of its orders that is `active` or `executing` as `cancelled`, under the wallet lock the two creation functions take.
Without the function the route answers 503 to every cancel and nothing is cancelled; it never cancels a basket any other
way. The keeper stops at its next look (a cancelled basket is not decided, a cancelled leg is not sent). The steps are the
owner's, by hand, in the Supabase SQL editor of the live project, after steps 1 to 5 of "Split DCA: before the flag" and
**before** its step 6: a user must be able to cancel a basket from the first day one can be created.

1. **The read BEFORE.** Run the read of step 3 now, before anything is created, and expect **no row**: the function is not
   there yet. A row: it is already there (applied earlier). Its `body_sha256` equal to the value in step 3: skip step 2.
   Another value: an older body, which step 2 replaces (`CREATE OR REPLACE`); go on.
2. **The function.** Paste the whole file `supabase/migrations/20261221120000_add_cancel_basket.sql`, as it is on `main`,
   into the editor and run it once. Its first statement is `SET lock_timeout = '3s';`: the `CREATE OR REPLACE`, `REVOKE`
   and `GRANT` after it each take a lock and wait for it 3 s at most. An error 55P03 (`canceling statement due to lock
   timeout`) changed nothing: run the file again later. It creates one function and nothing else (no table, column, index
   or row); it is safe to run twice.
3. **The read AFTER, that confirms it.** Run, and expect exactly one row `f | f2e23d4d97302cd62ce7029a192d150c040c2af3dba6238455a1e7955ab1f412 | f | f | t`:

   ```sql
   SELECT p.prosecdef AS security_definer,
          encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') AS body_sha256,
          has_function_privilege('anon', p.oid, 'execute') AS anon,
          has_function_privilege('authenticated', p.oid, 'execute') AS authenticated,
          has_function_privilege('service_role', p.oid, 'execute') AS service_role
     FROM pg_proc p
    WHERE p.oid = to_regprocedure('public.cancel_basket(uuid, text, integer)');
   ```

   `body_sha256` is the hash of the function body as the database stored it; the value above is the body of the file on
   `main` (a test keeps this line and the file in step: `src/lib/basket/cancel-basket.pg.test.ts`). Another value: the
   pasted text is not that file. Run step 2 again with the file from `main`. No row: step 2 did not run (or stopped at its
   lock timeout). `anon` or `authenticated` `t`: stop, and run `SET lock_timeout = '3s';` then
   `REVOKE ALL ON FUNCTION public.cancel_basket(uuid, text, integer) FROM PUBLIC, anon, authenticated;`.

**The flag off stops NEW baskets; existing ones stay readable and cancellable.** `BASKET_DCA_ENABLED` gates
`POST /api/baskets` only: this route and `GET /api/baskets` never read it. Nor does a cancel need the chain capable, the
keeper running or the DCA freeze flag off: it is accepted while creation is refused. To stop the keeper acting on baskets
use its own switch, `BASKET_CHAINS` ("Stopping or rolling back a keeper while baskets are alive" below, rule 1).

**Rollback.** In one run: `SET lock_timeout = '3s';` then `DROP FUNCTION IF EXISTS public.cancel_basket(uuid, text, integer);`
(55P03: nothing dropped, run it again later), and the read of step 3: no row. Baskets already cancelled stay cancelled.
From then on every cancel through the API answers 503, whatever the flag: do not drop it while a basket is `active`.

### `basket_capable` is a live statement

The keeper writes `keeper_runtime_config.basket_capable` and `basket_capable_at` (its clock, now) together, through one
function (`basket-db.js` `publishBasketCapable`; when: `basket-capability.js`). **The readers' rule** (the API applies it;
it is also the columns' comment): a chain is capable when `basket_capable` is true AND `basket_capable_at` is less than
5 minutes old. NULL, false or an older stamp: not capable, no basket may be created there.

| Moment | What the keeper writes |
|---|---|
| Boot, tables present, a V3 executor configured, the coordinator's self-check passed, the chain in `BASKET_CHAINS` | true, now |
| Boot, tables present, any of those false | false, now (the reason in the boot line) |
| Boot, tables missing | nothing (the columns are the same migration's) |
| Boot, tables `unknown`; later a read answers and they are `present` | nothing at boot; evaluated and written then |
| Every tick while capable (the cycle, and the 30 s idle probe), at most once per 60 s, and only when the most recent basket read of this keeper answered and is at most 2 minutes old | true, now (a refresh); with no such read, nothing (the stamp ages out by itself) |
| The basket step at its 15 s deadline for 5 minutes by the clock with no due basket decided (alert `basket-step-slow`), although its reads answer | nothing: `true` is not refreshed until a due basket is decided or none is due (the stamp ages out by itself) |
| State `drift` | false, now, at once; true again after the next good read |
| Basket reads failing for 5 minutes in a row (the clock, from the first failed read, whatever the number of cycles; the same on a busy chain and on one with no active order) | false, now, at once; true again at the first good read |
| Shutdown (SIGTERM, SIGINT: every pm2 stop and restart), before the process exits | false, now; 2 s at most, beside the running cycle's end (never delays it) |
| The write itself fails | logged (kind and HTTP status only); the keeper goes on; tried again at most once a minute |

A stale stamp (`basket_capable` true, `basket_capable_at` 5 minutes old or more) means that keeper is not refreshing: it
stopped, crashed, cannot write to the database, cannot read the basket tables, decides no basket because its basket
step is too slow (`basket-step-slow`), or is a version without this wiring (a rollback). Nothing has to be done to the row: by the readers' rule the chain is already not capable. Look at that keeper
(pm2 status and log); do not set the column by hand. The refresh costs one small PATCH a minute per chain.

The cycle never waits for that PATCH: the keeper sends it and goes on (the scan is never held by it). One write is out
at a time (one that falls due while another is out is skipped; the next tick asks again), each with its own 10 s limit,
and its line (`NOT stored`, or the change) is logged when it answers. The boot's write and the shutdown's false are
waited for as before (the shutdown's at most 2 s).

The keeper says `true` only on evidence: a basket read of its own that answered at most 2 minutes before. A busy chain
reads the baskets every cycle; a chain with no active order runs a full cycle only every 300 s, so its 30 s probe tick
makes the same read once a minute (one GET of `baskets`, or the tables' probe while they are `unknown` or `drift`; no
journal, no leg row, no price, no decision). So once the basket reads fail, the stamp is not refreshed again, and 5 minutes
after the first failed read the keeper writes false: from the first failed read the chain stops being capable by the
readers' rule within 6 minutes on a busy chain and 7 on an idle one (measured: 5 and 4).

### Stopping or rolling back a keeper while baskets are alive

Three rules. A basket's three legs are ordinary-looking signed V3 DCA orders; only a keeper with this wiring (PR #766)
knows they are one basket.

1. **Before stopping a chain's keeper for more than 5 minutes, or rolling it back: turn the API's basket flag off first**,
   `BASKET_DCA_ENABLED` (SPEC §6, the server flag of `POST /api/baskets`), when the API ships; until then no basket
   can be created and there is nothing to turn off. A stop or restart shorter than that needs nothing: the keeper writes
   `basket_capable=false` as it stops, and a keeper that crashed stops refreshing, so the API refuses new baskets on that
   chain within 5 minutes by the readers' rule. **The flag off stops NEW baskets; existing ones stay readable and
   cancellable; to stop the keeper acting on baskets use its own switch**: there is no on/off variable, the switch is
   `BASKET_CHAINS` ("The chain list" below). Set to a list of chain ids WITHOUT this chain, then restart the keeper (it is
   read at boot): it decides no basket there and holds their legs, and ordinary orders go on. Never leave it empty: an
   empty value means the default, 8453. A keeper older than this wiring does not know the variable: rule 2 applies.
2. **NEVER run a keeper version older than this wiring (built before PR #766) on a chain that has a basket with status
   `active` or a leg whose signed expiry is in the future**: that version runs the three legs as three independent DCA
   orders. Run this count first (read-only; set the chain id); both numbers must be 0:

   ```sql
   SELECT
     (SELECT count(*) FROM baskets WHERE chain_id = 8453 AND status = 'active') AS active_baskets,
     (SELECT count(*) FROM orders WHERE chain_id = 8453 AND basket_id IS NOT NULL
        AND expiry > extract(epoch FROM now())::bigint) AS legs_not_expired;
   ```

   Either above 0: do not roll back. Fix forward with a keeper of this version or later, or wait until both are 0 (a
   leg's signed expiry is at most 90 days after its basket was created).
3. **`basket_capable_at` 5 minutes old or more (with `basket_capable` true): that chain's keeper is not refreshing.** It
   stopped, crashed, cannot write to the database, or is a version without this wiring. By the readers' rule the chain is
   already not capable; do not set the columns by hand. Look at, in this order: the keeper's process on the host (owner
   terminal: is it running, when did it restart), its log (`baskets: basket_capable=... NOT stored on chain N (...)`
   says the write fails and why; no `scan` line for minutes says the loop is stuck, § 9), and its `GET /health`
   (`stats.baskets.capable`, `capableAt`). If it is an older version, rule 2 applies at once.

### The chain list: `BASKET_CHAINS`

The keeper is capable only on the chains in `BASKET_CHAINS` (keeper env: comma-separated chain ids; default `8453`,
SPEC §1: phase 1 is Base, Arbitrum is not in it). On any other chain with the tables present it writes
`basket_capable=false` (`chain N is not in BASKET_CHAINS (...)`) and decides no basket: each active one is blocked
`chain_not_listed` every cycle (in `stats.baskets.lastBlocked`; the `basket-blocked` alert after 3 ticks), and its legs
are held as everywhere (a row with `basket_id` never runs on the ordinary path). A value that is not such a list (empty,
a word, 0, an empty item) means the default, and the boot says `baskets: WARNING BASKET_CHAINS is not a comma-separated
list of chain ids: the default (8453) applies` (the value itself is not logged). Adding a chain is a deploy step of its
own phase, never a rollback tool.

### Boot lines (pm2 log)

| Line | Means |
|---|---|
| `baskets: tables missing on chain N (...; migration 20261116120000 not applied) -- Split DCA is off: ...` | The tables are not there (production before step 1). Said at boot and once an hour, one line each time: at boot it is the only basket line (nothing is published, so nothing more is said). The keeper behaves as before this change, except that a row with `basket_id` is never executed. No alert. |
| `baskets: tables present on chain N (...)` | Both tables answered. |
| `baskets: tables NOT confirmed on chain N (...) -- no basket decision until a basket read answers; ...` | The boot probe failed (not a missing table, not a missing column): state `unknown`. Nothing is decided and no leg (a row with `basket_id`) runs until the probe answers; each cycle asks it again. Ordinary orders go on, DCA included. |
| `baskets: COLUMN DRIFT on chain N (...) -- no basket decision until the tables answer with every column the keeper reads; ...` | State `drift`: a column the keeper reads on `baskets` or `basket_ticks` is not there (PostgREST 42703 or PGRST204). Said at boot or by a cycle's read. Nothing is decided, no leg runs, `basket_capable` is false, the alert `basket-read-failing` comes at once; ordinary orders go on. The probe (both tables, the keeper's own column lists) is asked every cycle until it answers. |
| `baskets: basket_capable=true on chain N (...)` | Stored in `keeper_runtime_config` with its stamp: while the keeper refreshes it, the API may accept baskets on this chain. |
| `baskets: basket_capable=false on chain N (<reason>)` | Stored false. Reasons: `chain N is not in BASKET_CHAINS (...)`, `no V3 executor is configured`, `the coordinator's self-check failed: ...`, `a column the keeper reads on the basket tables is not there (drift)`. |
| `baskets: WARNING BASKET_CHAINS is not a comma-separated list of chain ids: the default (8453) applies` | The env value could not be read; the default list is used (see "The chain list"). |
| `... -- NOT stored: <kind>, HTTP <status>` (end of either line above) | The write failed: the stored value and stamp are the previous ones (a stamp that ages out by itself). The keeper tries again at most once a minute. |
| `baskets: basket_capable NOT published on chain N (the basket tables are unknown) -- it is written when a basket read answers` | Tables `unknown` at boot: nothing is written yet; the value is written once a read answers. With the tables missing there is no such line (the tables' line is the only one, and this process never writes the value). |

### Cycle lines

| Line | Means |
|---|---|
| `baskets: <id> tick T BLOCKED <reason>` | That basket is refused this cycle: none of its legs executes. |
| `baskets: <id> its timeline cannot be read -- no pick this cycle` | The basket row does not describe a valid schedule. |
| `baskets: <id> tick T leg L: the pick names a complete leg (...) -- not executable` | A stored pick on a leg already complete (a corrupted or forged row): not run. |
| `baskets: basket read FAILED (<kind>, HTTP <status>) -- no basket decision this cycle; ordinary orders go on` | This cycle's read of `baskets` failed: nothing is decided, no leg runs, ordinary orders go on (DCA included). Counted in `basket_read_errors`. `<kind>` is one of `missing-table`, `column-drift`, `http` (any other non-2xx), `bad-answer` (a 2xx that is not what was asked), `timeout` (10 s), `transport`, `error`; the HTTP status is `-` when there was none. Nothing else of the failure is logged. |
| `baskets: journal or leg read FAILED (<kind>, HTTP <status>) -- ...` | The same, for the journal (`basket_ticks`) or the leg rows. |
| `baskets: the tables' probe FAILED (<kind>, HTTP <status>) -- ...` | State `unknown` or `drift`: the probe asked at the start of the cycle failed. The same as a failed read. |
| `baskets: the basket read answers again on chain N after K cycle(s) in a row that failed` | The run of failed reads is over (no alert says so). |
| `baskets: basket_capable=false on chain N (no basket read has answered for 5 minute(s))` | Written when the basket reads have failed for 5 minutes in a row, by the clock (the alert `basket-read-failing` comes at the 10th failed cycle or at these 5 minutes, whichever is first). `basket_capable=true on chain N (...)` follows the first good read. |
| `baskets: idle basket read FAILED (<kind>, HTTP <status>) -- basket_capable is not refreshed on it` | A chain with no active order: the once-a-minute basket read of the probe tick failed (kinds as for `basket read FAILED`). It extends the run of failed reads (the 5 minutes) but is not a cycle (not in `basket_read_errors`, not one of the 10). |
| `baskets: the basket step failed (<kind>) -- nothing picked this cycle; counted as a failed basket read` | The basket step threw an error none of its own paths answered (`<kind>`: the error's name, e.g. `TypeError`; never its message). Counted exactly as a failed basket read: in `basket_read_errors`, one of the 10 cycles and the 5 minutes, so `basket_capable` turns false and `basket-read-failing` comes (its `last:` says `the basket step threw <kind>`). No pick this cycle; the legs stay held. Every cycle: a keeper bug, keep the logs and open an incident. |
| `baskets: basket_capable=<value> NOT stored on chain N (<kind>, HTTP <status>) -- the stamp expires by itself` | A change or a refresh could not be written. Nothing else stops; the next try is a minute later. The line comes when the write answers (up to 10 s later), not in its cycle's order. |
| `baskets: the basket step reached its 15 s deadline -- N basket(s) wait for the next cycle; the decisions stored stand; the scan starts` | The basket step has ONE deadline per cycle, 15 s from its start. At it: the picks of decisions already stored are used, the baskets not decided yet wait (`basket_step_deadline` in `lastBlocked`), the scan starts. `-- no basket read answered before it; ...`: the read itself was that slow. Not a failed read by itself. The scan line says `basket_deadline=1`. Every cycle: the database is slow (look at its latency), or the chain has more baskets than one cycle can decide. For 5 minutes with no due basket decided: the alert `basket-step-slow`. |
| `baskets: the basket step is no longer slow on chain N (it had hit its 15 s deadline for K minute(s) with no due basket decided)` | The end of a `basket-step-slow` run (no alert says so): a due basket was decided, or none is due. `basket_capable` is refreshed again. |
| `baskets: basket_capable=false on chain N (the keeper is shutting down)` | The last line of a stop or a restart before `Shut down cleanly` (`-- NOT stored: ...` when the write did not answer in 2 s: the stamp then expires by itself). |
| `Order <id>... Split DCA leg NOT run: <reason>` | The check before the lock refused a leg: not a pick of this cycle, its tick ended, `the pick has run already (dca_executed is X, the pick was made at Y)` (another process ran it), `the row is no longer active (...)`, `the row cannot be read again (...)`, or the tables are not there. The row is not locked. |
| `Order <id>... Split DCA leg NOT sent: the executor's count could not be read (<kind>) -- not counted, tried again next cycle` | Goal 167 A: just before a leg's send the keeper reads the V3 executor's own count for the order (`dcaExecutions`, 5 s limit). It did not answer: nothing is sent, nothing is counted on the 8-miss ladder, the pick stays due; the next attempt is spaced as an infrastructure miss (30 s doubling to 30 min). |
| `Order <id>... Split DCA leg NOT sent: the executor counts C fill(s), the pick P` | `C` below `P`: the database counts fills the executor does not. Nothing is sent, nothing counted; the alert `basket-leg-chain-behind` (once per order, a restart included). `-- the missing fill(s) are recorded from the chain` after it: `C` above `P`, the executor filled the pick already (`chain_ahead`): no transaction, the missing fills are recorded (`Reconciled order ...: the chain's fill #N is recorded`). |
| `Order <id>... the search for its missing fill(s) is not finished -- it goes on next cycle` | Goal 168e (audit A123d R4-6): the line says what comes next. `not finished`: the next part of the range next cycle. `not answered -- next try in <N s or min>`: a read failed and the search waits the back-off (30 s doubling to 30 min, the failed reads in a row); the send gate's own search (no back-off) says `asked again before its next send`; the boot search's lines say `the row stays held; ` before either. The log search for a `chain_ahead` leg reads at most 20 chunks of 10 000 blocks a cycle, to the latest block, from the BLOCK the order's last recorded fill was mined in (the row's `tx_hash`, whose receipt is read once when the search starts: goal 168; the next fill cannot be older). With no receipt for that transaction, or no `tx_hash` and no fill recorded, from the order's creation (`created_at`) less 600 s; with fills recorded and no `tx_hash` (a row this keeper did not write), from the time its last fill was recorded (`dca_last_exec`) less 600 s. `not answered`: the latest block or the receipt could not be read, or a chunk failed twice. The leg is not sent meanwhile. |
| `Order <id>... tx <hash>... -- fill #N is not recorded yet (<outcome>): the order is held and the next cycle records it` (`and the K found after it` at its end) | The search found the missing fills and the write of fill #N did not land. The fills before #N are recorded already. Fill #N is held for the reconcile WITH the K fills found after it (goal 168: none is dropped). The order's row stays `executing` (locked, its lock kept) until the last of them is recorded, so a restart's boot reconcile finds the row and searches for them again (goal 168c, audit A123b; a picked leg's row is locked before its found fills are recorded for the same reason). The next cycle records fill #N, then each of the K in order (`Reconciled order ...: the chain's fill #N is recorded`, one line each). One of those whose write does not land is held the same way with the ones after it. This happens only when the chain was two or more fills ahead (fills made outside this keeper). Nothing to do unless the alert `basket-leg-fill-unrecorded` comes. |
| `Order <id>... the chain's logs since its last recorded fill hold F fill(s), the database misses M -- nothing recorded` | The search reached the latest block with F of the M missing fills (its window: the line above). Nothing is recorded and the leg is not sent (`chain_ahead=1` at each attempt); the alert `basket-leg-fill-unrecorded`, once per order (a restart included). Do what that alert says. |
| `Order <id>... Split DCA leg picked, not ready: the executor counts C fill(s), the database D -- the missing fill(s) are recorded from the chain` | Goal 168: a leg picked this cycle that the scan did not find ready (the executor's `canExecute` says no). Its count is read (`dcaExecutions`, 5 s limit) once per pick and row count in each process, and `C` is above `D`: the leg was filled outside this keeper, possibly its whole remainder (then it is complete and never ready again). The missing fills are searched for and recorded, as for `chain_ahead` (`chain_ahead=1` in each cycle it is read). While that search is not finished, or after it failed, the count is read again and the search goes on every cycle the leg is picked; after a failed search read, not before the back-off has passed (30 s doubling to 30 min, the boot search's, goal 168b). Equal or below: nothing is said (the check before the send reads it again). Nothing to do. |
| `Order <id>... Split DCA leg picked, not ready: the executor's count could not be read (<kind>) -- asked again next cycle` | The same read did not answer. Counted in `read_errors`, never on the 8-miss ladder; asked again the next cycle the leg is picked. |
| `Boot reconcile: order <id>... was left executing and the chain counts C fill(s), the database D -- every missing fill is recorded from the chain (tx <hash>... is the latest)` | Goal 168: a new process found a leg left `executing` by the previous one, two or more fills behind the executor's count. Its missing fills are searched for in the logs (as for `chain_ahead`), every cycle, whatever the picks or the row's status, and recorded, each once; the row stays `executing` (held, never unlocked) meanwhile, so a restart finds it again (goal 168b). A failed read waits out the back-off (30 s doubling to 30 min). The search ends when every missing fill is recorded, or gives up (next line). Its bound (goal 168c, audit A123b): 2 hours by the wall clock from when the search BEGAN, the same across restarts: its start, its row's lock and the fill this boot reconcile found are stored in the keeper's state directory (`~/.teraswap-keeper/leg-boot-searches-<chain>.json`, the owned-file rules of the marks below), and a later process goes on from them. With no failed read, one step per 200 000 blocks of its window, plus one. A search that found every fill and has one held for a failed write is done: that fill is the reconcile's (no bound, as for any fill). One fill behind: the ordinary boot reconcile, the fill recorded under its own number. A leg left `executing` with no fill in the boot window has its count read first (the lines below). |
| `Boot reconcile: order <id>... its search for the missing fill(s) began N min ago (stored) -- it gives up at <time>` | Goal 168c: this process found the stored start of a boot search an earlier process began on the same row (same lock): the 2 hours run from that start, not from this boot. |
| `Boot reconcile: order <id>... was left executing with no fill in the boot window and the chain counts C fill(s), the database D -- every missing fill is recorded from the chain` | Goal 168c: a leg left `executing` whose fills were found before its lock (a picked leg's search held at a restart). Its count was read: `C` above `D`, its missing fills are searched for as above. `-- released to the normal flow` at its end: equal or behind, released as before. |
| `Boot reconcile: order <id>... the executor's count could not be read (<kind>) -- the row stays held, asked again after the back-off` | That count's read did not answer. The row stays held; the 2-hour bound applies. |
| `Boot reconcile: the boot searches' start times could not be stored (<kind>) -- a restart would start their 2-hour bound again` | The state directory's file could not be written (`could not be read (<kind>) -- every boot search starts now` when it could not be read). The bound still holds in this process. Check the directory's owner and mode (0700, the files 0600). |
| `Boot reconcile: order <id>... the search for its missing fill(s) gave up (<why>) -- its latest fill (tx <hash>...) goes to the reconcile list, the row held until it is recorded: under the executor's count at its block, or, when the node does not serve that block's state, the count read when it was found` | Goal 168b: the search above ended without every fill: `not finished 2 hours after it began` (goal 168c: the wall clock, from its stored start), `the logs hold X of the Y missing`, or `a found fill could not be recorded`. Recorded: the fill the FIRST boot reconcile found (what the keeper recorded before goal 168) and, when a later boot found another (a different transaction), that one too (`the fill its first boot reconcile found (tx <hash>...) is recorded too, before the latest, under its number on the chain`), in chain order; the fills between have no execution row. Each is numbered from the chain (goal 168d, audit A123c): the executor's count at the fill's own block (`dcaExecutions` read at its receipt's block), never a count read at a boot or when the write lands, so a fill made meanwhile never takes another's number. Goal 168e (audit A123d R4-4): an RPC that serves archive state is no longer required; that read is an improvement when the node serves it, never a requirement. A node without it (a pruned node keeps about its last 128 blocks) changes this: the give-up's fill takes the executor's count read when it was found (origin/main's number for it; a fill made elsewhere between that boot's log read and its count read gives it that fill's number, as on origin/main); a fill one behind takes the count now; with the chain two or more beyond the row, the row goes to the log search above (`the node cannot serve the state at its fill's block and the chain counts N fill(s), the database M -- every missing fill is recorded from the chain`); the recount below goes on in the logs. Each such fill's line ends `numbered by the executor's count now: the node cannot serve the state at its block`. Only when the count now cannot be read either: `Reconcile <id>... tx <hash>...: unreadable (try N) -- the order stays held`, and `reconcile-pending` after 20 cycles. The row leaves `executing` when the last lands; a restart before then gives up again at once with the same fill. When the boot window held no fill (the count read above): `-- nothing is recorded (the boot window held no fill of it): released to the normal flow`. The alert `basket-leg-fill-unrecorded`, once (pending on disk until Telegram takes it: below), when the executor's count was read; a search whose count was never read (its read refused until the bound) sends none. Do what that alert says. |
| `Boot reconcile: order <id>... the chain counts N fill(s), the database M after its fill #n -- the later fill(s) are recorded from the chain too (the row stays held)` | Goal 168d (audit A123c): the last fill a boot path recorded (the boot window's, the search's or the give-up's: #n) and the executor already counts more: a fill was made outside this keeper after the boot read the chain. The row stays `executing` and the later fills are searched for by the executor's count at a block (bisection, then that block's one log: no ranged log read, at most 32 reads a cycle), each recorded under its place on the chain; after one count at a past block that could not be read, for any reason (goal 168e), in the logs from the row's last recorded fill, each numbered by its position after it: `Order <id>... the node did not serve the executor's count at a past block -- the search for the fill(s) after its last recorded one goes on in the logs` when the node says it has no state at that block, else `Order <id>... the executor's count at a past block could not be read (<kind>) -- the search for the fill(s) after its last recorded one goes on in the logs` (`<kind>` is the error inside viem's wrappers, such as `TimeoutError`, `HttpRequestError, HTTP 429` or `LimitExceededRpcError`: the RPC, § 7; the search goes on the same way). Its own 2-hour bound, from this line (stored as the boot search's). `Reconciled order <id>... the chain's fill #N is recorded (the row counts it already: not patched)`: a fill numbered from the chain that the row's count already includes; its execution row is written, the row is not moved back. |
| `Order <id>... the search for the fill(s) after its last recorded one is not finished -- the row stays held; it goes on next cycle` | Goal 168d: the search of the line above used its 32 reads of this cycle. Goal 168e (audit A123d R4-6): `not answered -- the row stays held; next try in <N s or min>`: a read failed; it goes on from where it was after the back-off (30 s doubling to 30 min); on dc887eba it said `it goes on next cycle`. |
| `Boot reconcile: order <id>... the chain counts no fill after its last recorded one -- released to the normal flow` | Goal 168d: that search found the executor's count back at the row's: released as before. Nothing to do. |
| `Boot reconcile: order <id>... the search for the fill(s) after its last recorded one gave up (<why>) -- nothing more is recorded: released to the normal flow` | Goal 168d: 2 hours from its start, or the chain did not answer as one fill a block (`the row's fill is the chain's #X at its block, the row counts Y`, `block N holds M log(s) of the order, not one`, `the row's fill has no receipt`). The fills after the row's last recorded one are not recorded; the alert `basket-leg-fill-unrecorded` names the counts. Do what that alert says. |
| `Split DCA <kind> for <id>... was already sent by an earlier keeper process -- not sent again` | Goal 168: the alert `<kind>` (one of the four leg alerts below) for that basket or order was sent by an earlier process on this machine (a restart loop). It is not sent again. |
| `Order <id>... Split DCA leg: the executor counts C fill(s), the database D after a lost receipt -- the missing fill(s) are recorded from the chain` | A leg's last transaction was sent and its receipt not read, and its row is `active` (the hold for reconcile lived in the process that sent it). Read once per such miss and process, while the leg is picked (again each cycle while its search is not finished, and after a failed search read only once the back-off has passed: goal 168b); the leg's last chunk is never sent again, so this is how its fill gets recorded. |
| `Split DCA leg NOT sent: not a V3 order` | A leg whose executor is not the V3 one: never sent. |
| `Order <id>... Split DCA leg NOT bought: its owner's balance is short (unfunded:balance) -- not counted, the chunk stays due, tried again in ~Ns` | Goal 167 B: the leg's owner was short of balance (or `allowance`) when its transaction was built: the V3 executor's `InsufficientBalance()` / `InsufficientAllowance()` at the gas estimate, or a node's text naming the shortfall. No transaction was sent. The order stays `active` (its `last_infra_miss_reason` says `unfunded:balance` or `unfunded:allowance` until the leg's next fill), nothing is counted on the 8-miss ladder, the chunk stays due and is tried again after the infrastructure back-off (30 s doubling to 30 min). Nothing to do: the owner funds the wallet or approves again, and the chunk is bought. An ordinary order with the same miss is decided exactly as before (a text naming the shortfall fails it, the executor's own error counts 1 of 8). |
| `Order <id>... is no longer active or executing: its fill is recorded, its status is kept` | Goal 167 C, any order: a fill landed on an order the user cancelled, or the keeper expired or failed, while its transaction was in flight. The count, the transaction and the execution row are recorded; the status stays. For a leg: the basket was cancelled, nothing to do. |

### The `scan` line, with the tables there (or not confirmed)

```
scan trusted=1234 asked=1234 untrusted=398 asked=25 pool=400/400 ready=7 executed=5 failed_unexecutable=0 read_errors=0 baskets=12 decided=3 picks=4 blocked=0 held=32 stopped=1 chain_ahead=0 unfunded=0 basket_read_errors=0
scan trusted=1234 asked=1234 untrusted=398 asked=25 pool=400/400 ready=7 executed=5 failed_unexecutable=0 read_errors=0 baskets=12? decided=0 picks=0 blocked=0 held=36 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=1
scan trusted=1234 asked=1234 untrusted=398 asked=25 pool=400/400 ready=7 executed=5 failed_unexecutable=0 read_errors=0 baskets=20 decided=2 picks=3 blocked=18 held=57 stopped=0 chain_ahead=0 unfunded=0 basket_read_errors=0 basket_deadline=1
```

The second line is a cycle whose basket read failed: `baskets=12?` is the count of the last good read (`baskets=0?` before
any), never "no baskets". The third is a cycle whose basket step reached its 15 s deadline: 2 baskets decided before it,
18 waiting for the next cycle (counted in `blocked`).

| Field | Meaning | Look closer when |
|---|---|---|
| `baskets` | active baskets read this cycle; with a `?`, this cycle has no good read of its own (it failed, or the basket step did not run) and the number is the last good read's | a `?` for several cycles: the `baskets: ... FAILED (...)` lines say why |
| `decided` | journal rows this keeper stored this cycle (one per basket and tick at most) | |
| `picks` | leg picks given to the scan this cycle | picks stay above 0 while `executed` stays 0 |
| `blocked` | baskets refused this cycle (nothing of them executes) | above 0 for several cycles: `stats.baskets.lastBlocked` |
| `held` | rows kept out of the scan as legs this cycle (legs that are not a pick of this cycle) | |
| `stopped` | legs of the active baskets with chunks left whose order is `cancelled`, `expired` or `failed` (goal 162): never bought while so, out of the basket's calendar; the basket's other legs go on. 0 in a cycle that did not read the leg rows | it grows without a user having cancelled: the orders' `error` column says why a leg is `failed` |
| `chain_ahead` | Split DCA legs whose V3 executor counts more fills than the database, read just before a leg's send, after a lost receipt (goal 167 A) or once per pick for a picked leg the scan did not find ready (goal 168): nothing is sent for them; their missing fills are found in the executor's `OrderExecuted` logs and recorded, each once (reconcile.js). 0 in a cycle with no leg to send | above 0 for the same leg cycle after cycle: its `NOT sent` lines, and the alert `basket-leg-fill-unrecorded` |
| `unfunded` | Split DCA legs whose owner was short of balance or allowance when their transaction was built this cycle (goal 167 B): no transaction, not failed, not counted on the ladder, the chunk stays due. 0 in a cycle with no leg to send | nothing to do: the owner's wallet decides; the alert `basket-leg-unfunded` says it once per basket |
| `basket_read_errors` | failed basket or journal reads this cycle (the probe's included while the tables are `unknown` or `drift`) | above 0: the `FAILED` line names the kind; 10 cycles in a row, or 5 minutes of failed reads, is the alert `basket-read-failing` |
| `basket_deadline` | `1`: the basket step reached its 15 s deadline this cycle (absent otherwise) | every cycle: the `deadline` line above |

A chain with no active order (`No active orders`) still runs the basket step every cycle it runs (a full cycle every
300 s while idle, `IDLE_POLL_INTERVAL_MS` in `idle-backoff.js`): its read, its failed-read count and alert, and its status work, so a basket whose legs have all
finished becomes `completed` (or `expired`, past its end) on an idle chain too. It asks no price there, so it decides
nothing (no leg is active to buy), except that a basket whose every leg is complete or stopped has its ticks journaled
idle (`complete`), which needs no price; the reference prices of a basket whose three legs are all locked wait for a cycle with
an active order. Its only request more than the ordinary idle cycle is the basket read. Between those cycles the 30 s probe
tick makes the same basket read once a minute, only to keep `basket_capable` on evidence (above): one GET a minute, no
other basket work.

The line has these nine numbers while the tables are `present`, `unknown` or `drift` (and `basket_deadline=1` after them in a cycle whose basket step reached its deadline). With the tables missing the line ends at `read_errors` (exactly as in § 9).
A failed basket read counts in `basket_read_errors`, never in `read_errors` (that is § 9's count of the order reads).
Ordinary orders never wait for a basket read: before the first good read of a process only the rows with `basket_id` are
held; after one, also a row whose computed order hash is a leg's in that read (a copy of a leg stored again).

`GET /health` has the same numbers under `stats.baskets`: `tables` (`missing` / `present` / `unknown` / `drift` / `off`),
`capable` (what this process last stored: true, false, or null for nothing), `capableAt` (that write's stamp), `baskets`, `fresh` (false: `baskets` is the last good read's), `decided`, `picks`,
`blocked`, `held`, `stopped`, `chainAhead`, `unfunded`, `basketReadErrors`, `failingCycles` (cycles in a row whose basket read failed), `basketDeadline` (1: this
cycle's basket step reached its deadline, else 0), `blockedTotal` (baskets
blocked now), `lastBlocked` (the longest-blocked first, 50 at most: `basket`, `reason`, `since`, `ticks` in a row) and `at`.

### Alerts

| Kind | Means | Do |
|---|---|---|
| `basket-blocked` | one basket has been refused in 3 ticks in a row (the ops cooldown applies) | The reason code is in the alert and in `lastBlocked`: one of the coordinator's fail-closed codes (`FAIL_CLOSED_REASONS` in `basket-coordinator.js`, e.g. `price_error`, `journal_unreadable`, `orders_mismatch`) or the wiring's (`WIRING_REASONS` in `basket-wiring.js`: `leg_hash_mismatch`, `pick_leg_complete`, `db_trouble_this_cycle`, `no_v3_executor`, `chain_not_listed`, `basket_step_deadline`). None of its legs runs until it clears. |
| `basket-read-failing` | the basket read failed in 10 cycles in a row, or no basket read has answered for 5 minutes (the clock: on a chain with no active order this comes first, its full cycles being 300 s apart; the alert then says `no basket read has answered for 5 minute(s)`), or a column the keeper reads is gone (state `drift`: at once). Once per run of failures, whichever comes first; the ops cooldown applies | No basket is decided and no leg runs; ordinary orders go on. The alert names the last failure's kind and HTTP status. `column-drift`: the tables lack a column the keeper reads (compare migration `20261116120000` with production's columns, § 10). `timeout`, `transport`, `http` 5xx: the database. The run ends with the line `baskets: the basket read answers again ...`. |
| `basket-step-slow` | the basket step has hit its 15 s deadline for 5 minutes, by the clock (from the first such cycle to the latest, whatever their number), and decided no basket that was due. Once per run; the run ends with a cycle that decides a due basket or has none due; the ops cooldown applies | The basket reads or the price sources answer, but too slowly: no basket is decided. Look at the database's latency and at the `deadline` lines. Ordinary orders go on. `basket_capable` is not refreshed while it lasts (no `false` is written), so the stamp reads as false within 5 minutes of the alert. |
| `basket-leg-stopped` | `has a stopped leg: leg L (<status>)`: that leg has chunks left and its order is `cancelled` (its owner), `expired` or `failed` (the keeper: the order's `error` says why). The other legs go on; the basket ends `expired` after its last grace tick, never `completed`. The alert comes the first time a basket is seen with one: once per basket, never held back, and a restart on the same machine does not say it again (goal 168: see "The leg alerts and restarts" below). It names the basket, the leg and the status, nothing else | Nothing for `cancelled` and `expired`. For `failed`: read the order's `error`. A leg whose order is active again is bought again. Still a blocked basket, not a stopped leg: `executed` with chunks left, a status this keeper does not know, a signed expiry that has come while the row says active or executing (`leg_not_executable`). |
| `basket-leg-without-pick` | a leg's row counts more fills than the journal has picks for it, after the journal was read again | Never held back. A leg ran outside a decision: stop the keeper (`pm2 stop`), keep the logs, open an incident. |
| `basket-leg-chain-behind` | Just before a leg's send, the V3 executor counted fewer fills than the database (goal 167 A). The leg is not sent while so (nothing counted on the ladder). Once per order (a restart included), never held back. It names the basket, the order and the two counts | The database records a fill the chain does not have: compare the order's `order_executions` with its `OrderExecuted` logs; do not edit the row by hand. |
| `basket-leg-fill-unrecorded` | The executor counts more fills than the database, and the order's `OrderExecuted` logs the keeper searched hold a different number of the missing ones: nothing is recorded and the leg is not sent. The search starts at the block of the order's last recorded fill (the window: the line `the search for its missing fill(s) is not finished` above), so a missing fill it does not find is one the node did not serve (a pruned or lagging provider) or one mined before that fill. Once per order (a restart included), never held back | From the keeper's folder, with that chain's env file (the scripts read `.env.executor` from the folder they run in; from the repo root, where there is none, `list-missing-fills.mjs` stops at `FATAL: RPC_URL must be set in the environment.` and `backfill-execution.mjs` at `FATAL: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in the environment.`): `cd contracts/order-engine/executor`, then `EXECUTOR_ENV_FILE=<the chain's env file, e.g. .env.executor.arbitrum> node list-missing-fills.mjs --from-ts <the order's created_at, in unix seconds> --out missing.json` (from the order's creation; `--from-ts` takes a unix timestamp in seconds, never an ISO date), then `EXECUTOR_ENV_FILE=<the same file> node backfill-execution.mjs <txHash>` for each transaction it lists (one hash per line, in chain order): a dry run, it prints the row and the order patch it would write and writes nothing; then `BACKFILL_APPLY=1 EXECUTOR_ENV_FILE=<the same file> node backfill-execution.mjs <txHash>` for each, in the same order, to write them. A row that is `cancelled`, `expired` or `failed` (a stopped leg, or an order cancelled since) keeps that status (goal 187): the dry run adds `(the row is <status>: the patch is written without a status, only on a row still <status>)`, and the write prints `status kept: <status> (the count is written without the status, on the status read)`: the execution row and the order's count (`dca_executed`, and `dca_last_exec` when the row has none) are written, its status is not. `status kept: <another status> (read again; the count is written only on a row still <status>, as it was read; nothing else is written)`: the status changed between the script's read and its write, and the row was not written (the execution row was): run the same command again. Both scripts read the chain's `RPC_URL` and `CHAIN_ID` from that file and refuse to run without them, and the backfill refuses an RPC that answers another chain (there is no default RPC). The leg goes on by itself once the counts agree. |
| `basket-leg-unfunded` | A leg's owner was short of balance or allowance when the leg's transaction was built (goal 167 B): nothing was sent, the order stays active, nothing is counted, the chunk stays due. Once per basket, the first time, never held back; a restart on the same machine does not say it again. It names the basket, the leg index and which of the two, nothing else | Nothing: the operator does nothing. The owner funds the wallet or approves again and the chunk is bought (at most 2 chunks of a leg a tick); never funded, the basket ends `expired` after its last grace tick, as any basket short of its counts. |
| `🆕 New Split DCA basket` (Telegram, not an ops alert) | one message per new basket (its three legs are never announced as DCA orders) | |

### The leg alerts and restarts

The four leg alerts (`basket-leg-stopped`, `basket-leg-chain-behind`, `basket-leg-fill-unrecorded`, `basket-leg-unfunded`)
are sent once per basket (stopped, unfunded) or order (the other two), across restarts too (goal 168, audit A122 S-5): a
restart loop sends each once, not once per restart. The first process to send one leaves a mark, a small file in the
keeper's state directory (`~/.teraswap-keeper/leg-alert-<chain>-<hash>.json`, the same directory and the same owned-file
rules as the boot RPC-auth alert's, § 4). The marks never expire. A later process that finds the mark logs `was already
sent by an earlier keeper process -- not sent again` (above) and sends nothing. A mark that cannot be read means "not
sent": the alert is sent. To hear these alerts again (e.g. after the problem was fixed and came back), stop the keeper and
remove the `leg-alert-*` files. The file name is a hash, so remove all of them, never the other files of the directory.
A mark is written only once Telegram answered OK (goal 168b, audit A123 S-2). A send that failed (an HTTP error such as 429 or 502, or no answer) or a keeper with no Telegram configured writes no mark: the same process tries it again no more than once every 10 minutes (goal 168d, audit A123c: a send that TIMED OUT, no answer in 10 s, which is also what a Telegram that delivers but answers late looks like, is tried again 10, 20 and 40 minutes later, then every hour, while its sends keep timing out; a refusal or a 429 keeps the 10 minutes; a late Telegram gets the alert 26 times in its first 24 hours, 24 a day after, and a new process sends it at its first cycle and starts again from 10 minutes), and the alert is PENDING on disk (goal 168c, audit A123b): `~/.teraswap-keeper/pending-leg-alerts-<chain>.json`, written before its first send; the alert leaves it once Telegram answered OK and its mark is written. A new process sends the pending ones at its first cycle (`Split DCA: N leg alert(s) an earlier keeper process could not deliver -- sent now, ...`), then at most once every 10 minutes, until Telegram takes them: the boot search's give-up alert, said once, is no longer lost by a restart. The pending ones are sent together: a Telegram that does not answer holds a cycle for one send's 10 s limit, whatever their number. Removing that file drops the alerts not delivered yet: never remove it to silence one (remove the marks to hear one again, above). `Split DCA leg alerts not delivered yet could not be stored (<kind>)` or `the leg alerts an earlier process left pending could not be read (<kind>)`: the directory, as for the boot searches' file. The file holds printable ASCII and `§` only (what the keeper's leg alert texts are made of): any other character of a database value is stored as `?`. `Split DCA leg alert <kind>: its id has characters the pending file does not hold -- not stored, retried by this process only`: an order or basket id with such a character (ids are UUIDs: never in practice); that alert is lost by a restart before Telegram takes it. Every failed Telegram send of the keeper, for any alert, logs one line: `[ALERT] Telegram send failed: kind=<kind> id=<basket or order id, or none> (<HTTP status, the error, or Telegram not configured>)`.

---

## References

- ADR — order engine architecture (see `docs/ADR/`)
- `contracts/order-engine/executor/executor.js` — source of all tunables cited above
- `contracts/order-engine/executor/kms-signer.js` — KMS / Vault resolution logic
- `contracts/order-engine/executor/ecosystem.config.cjs` — PM2 deployment config
- [`executor-compromise.md`](./executor-compromise.md) — security incident runbook
- [`INC-2026-10-30-001`](../../Audits/Incidents/INC-2026-10-30-001.md) — RPC key allowlisted under the keeper (origin of § 7)
- [`KV-troubleshooting.md`](./KV-troubleshooting.md) — Upstash diagnostics (executor does not use KV directly, but shares the monitoring pipeline)
