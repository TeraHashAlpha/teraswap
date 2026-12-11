# fix/api-limits-and-cors (goal 144: A85 SEC-6, SEC-13; A110 P-8, P-12; A117 swap body) **Auditor required** (rate limits, CORS, an auth gate on /api/v1)

Base: origin/main `6b48d036` (PR #764); origin/main `79ed6657` (PR #766, no overlapping files) merged before the verify.
Spec: `goals/144-details.md`, one section per commit (§6 committed before §4, which waited on the measurement).

## Checklist
- [x] §1 every public route has a per-client limit (SEC-6) + sweep test
- [x] §2 a wallet in the query is not the limiter key (SEC-6)
- [x] §3 admin and monitor routes limited before the secret (P-12)
- [x] §4 limits from measured use (browser rig, v1 + v2), budget test
- [x] §5 CORS: exact origins (SEC-13, P-8)
- [x] §6 /api/swap: bodySizeGuard at the top of POST (A117)
- [x] mutants: one route's limiter removed; the wallet key restored; a *.vercel.app origin echoed in production
- [x] one verify (`agent-verify.sh --codeql`, Node 22, load < 10), push, compare link

## Findings confirmed on origin/main 6b48d036 (before any change)
- SEC-6, never limited: orders/stats, stats, analytics, orders GET, orders/[id] GET and PATCH, orders/[id]/executions, monitor/status,
  monitor/heartbeat, /api/v1/* before the key lookup (`api-auth.ts` verifyApiKey: lookup first, per-key limit after). Also unlimited and
  not named by A85: health, spender, telegram/webhook.
- SEC-6, wallet-keyed: `history:${wallet}` (not even lower-cased), `analytics-personal:${walletLc}`, `analytics-export:${walletLc}`.
- P-12: api-keys, dca-freeze, ui-version, monitor, monitor/alerts, monitor/tick, monitor/heartbeat/admin unlimited. **validate-execution:
  already fixed**, not redone: closed by goal 139 (every method a static 404 that reads nothing). kill-switch: own in-memory per-IP limit
  (10/min) before its secret, pre-existing.
- SEC-13 / P-8: `cors.ts:19-22` echoes any `*.vercel.app` and `http://localhost:*`; `validation.ts:35-42` (used by /api/monitor) echoes
  `http://localhost:*` and `http://127.0.0.1:*` in production. No route sends `Access-Control-Allow-Credentials` (grep: none in src).
- A117: `/api/swap` checked only the Content-Length header, then `readJsonObject`: a chunked body without the header was read whole.

## Owner answers (asked once, 2026-12-09; they supersede the goal text)
1. **monitor/tick and telegram/webhook: "Secret first, failures limited".** Their callers are platforms whose address strangers share: a
   Cloudflare Worker subrequest from any other zone arrives with CF-Connecting-IP `2a06:98c0:3600::103` (Cloudflare's HTTP-headers
   page), and Telegram delivers from its own servers. So the secret is checked first; a request that fails it is charged to
   `admin:<client>` (30/min) and gets 429 past that; a correct secret is never refused. Every other admin/monitor route: limiter before
   the secret, as §3 says.
2. **/api/v1/*: "Failed lookups only".** Checked before the lookup, but only a request whose key fails (401) is charged, 30/min per client;
   a valid key, a per-key 429 and a 503 are never charged.

## §1 notes
- One helper, `src/lib/route-limits.ts`: `limitClient(req, name)` = `checkRateLimitWithin(\`<name>:${clientIpKey(req)}\`, …)`, first in the
  handler; its 429 carries `Cache-Control: no-store` (the orders reads keep their `private, no-store`), `Retry-After`, `X-RateLimit-*`.
  `peekRateLimitWithin` (kv-rate-limiter.ts) reads a window without charging it, for the v1 failed-lookup gate (`verifyApiKeyLimited`).
- Sweep: `src/app/api/route-limits.sweep.test.ts` (TypeScript AST, follows same-file helpers). A key built from anything but
  clientIpKey/clientIp does not count. Exempt, each with its property checked: OPTIONS (no await), validate-execution (static 404, no
  argument), kill-switch (own `isRateLimited` before the secret). A PENDING list names the §2/§3 handlers and may only shrink.
- Existing tests (no assertion changed): 16 files that test what stats/analytics/orders/monitor routes ANSWER now pass the limiter through
  (`src/test-utils/route-limits-off.ts`; the limit is tested in `route-limits.routes.test.ts`). 11 of them called a handler with no request
  (`GET()`), which the handler now reads: they pass a `new Request(...)`.

## §2 notes
- history (30/min), analytics/personal (10/min), analytics/export (5/h): same numbers, key `<name>:${clientIpKey(req)}`, through
  `checkRateLimitWithin`. No per-wallet limit kept: any per-wallet bucket is one a stranger can spend.
- CHANGED EXPECTATION: `history/route.test.ts` "is rate-limited PER CLIENT, NOT PER WALLET" now expects `history:<clientIpKey>`, no longer
  `history:<wallet>`. Two orders tests whose limiter mock allowed `checkRateLimit` allow `checkRateLimitWithin` the same way.

## §3 notes
- `limitAdminClient` (`admin:<clientIpKey>`, 30/min, one bucket for all) first in api-keys POST/GET/DELETE, dca-freeze POST/GET,
  ui-version POST, monitor GET, monitor/alerts GET/POST, monitor/heartbeat/admin GET. `refuseFailedSecret` after a failed secret in
  monitor/tick and telegram/webhook (an unset TELEGRAM_WEBHOOK_SECRET counts as failed). The sweep's pending list is gone: every handler
  is limited or exempt.
- monitor/tick: caller = Cloudflare cron Worker `workers/monitor-tick-cron` (`* * * * *`, 1/min) plus its manual `/_cron/trigger`.
  Margin: unbounded; the correct secret is never charged (test: 90 correct calls from a client whose bucket is spent, all 200).
  heartbeat/admin and monitor: read by `daily-health-report.yml` once a day; monitor/heartbeat (public) by `monitoring-watchdog.yml`
  every 5 min: 1/5 of a minute against 30/min.
- The admin limiter adds one pipelined KV call per request to /api/monitor; route.sec3.test.ts bounds the route's own commands and
  passes the limiter through, like the other tests of what a route answers (3 more files).

## §5 notes
- One function, `allowedOrigin(origin, env)` (cors.ts), behind `getAllowedOrigin` (log-event, log-activity) and `isAllowedOrigin`
  (validation.ts, /api/monitor). production (VERCEL_ENV=production, or NODE_ENV=production with no VERCEL_ENV): the two teraswap.app
  origins only. preview: `https://$VERCEL_URL`, `https://$VERCEL_BRANCH_URL` (read by NAME; a value that is not a bare host allows
  nothing). development (incl. test): those two plus `http://localhost:<port>`, `http://127.0.0.1:<port>`, parsed, exact.
- Credentials: none. `grep -rni "Access-Control-Allow-Credentials" src next.config.* vercel.json workers` finds nothing; the new route
  test asserts the header is absent on all three preflights.
- Not changed: /api/v1/quote and /api/v1/swap send `Access-Control-Allow-Origin: *` (a public API keyed by header, no cookies).

## §6 notes
- `bodySizeGuard(req, MAX_BODY_SIZE)` is the first statement of POST /api/swap (before the halt check and `readJsonObject`), replacing
  the header-only check: same cap (10,000 bytes), same 413 text. Committed before §4, which waits on the orders measurement.

## §4 notes
- Rig `e2e/api-budget/` (local only): real Chromium, production build of origin/main 79ed6657, wallet stub, real orders/history
  handlers on the PostgREST shim. 10 scenarios for each of v1 and v2, two tabs, one minute; dca, orders and positions also
  with 108 live orders.
  No run saw a 429 from a route that reached the server.
- Two-tab peaks a minute (new limits): stats 2, analytics 4, spender 2, monitor/status 2, orders GET 19, executions 200 (50
  DCA positions on screen, the list's 50-row cap), orders/stats, orders/[id] GET and PATCH, health, heartbeat 0 (no caller in
  the app). Code bounds the rig cannot reach: Cancel All, one PATCH and one list read per live order (36 per chain, 108 on three
  chains); executions 432 (108 positions created in the same session). Pinned in `route-limits.budget.test.ts`.
- The measurement moved three provisional numbers of commit 1: orders-read 120 -> 240, order-cancel 30 -> 120, executions
  120 -> 600 (the budget test fails 6 cases on the provisional numbers).
- Existing routes (not changed, Do NOT): history 30 vs peak 2, analytics/personal 10 vs 2, analytics/export 5/h (a click).
  quote 30 vs a two-tab swap peak of 12: 2.5 times.
- **Finding, pre-existing, outside the diff:** `/api/portfolio/prices` allows 10 a minute per client (`portfolio/prices/route.ts:25`);
  with 50 live DCA positions on screen the client asks it 50 times a minute per tab (rig `v1-positions-live108`, 100 for two tabs).
  The rig answered that route in the browser, so the 429s were not observed; a wallet with more than 5 positions on screen
  is refused today. Not changed here (existing limit); for the owner.

## Further reads (beyond the goal's list)
useOrderEngine.ts, order-engine/{supabase,order-ceilings,read-auth,config,executions-client}.ts, useOrderExecutions.ts, DCAPanel/DCADashboard,
v2 dca/orders lists, status/page.tsx, body-limit.ts, auth.ts, kill-switch, monitor/keepers, workers/monitor-tick-cron, monitoring-watchdog.yml,
daily-health-report.yml, the e2e rigs reused (live-order-fills, third-party-hosts), Cloudflare's HTTP-headers page (Worker subrequest IP).

## Evidence (goal 144)
1. Each new test fails on origin/main (its files put back, run, restored); mutants all killed.
   - SEC-6 unlimited: `stats/route.ts:14`, `orders/route.ts:1042`, `orders/[id]/route.ts:38,100`, `v1/quote/route.ts:103`, 8 more (table).
     `route-limits.routes.test.ts` 14 of 14 fail on main; `route-limits.sweep.test.ts` fails on main. Mutant (stats limiter removed): 2 fail.
   - SEC-6 wallet key: `history/route.ts:68`, `analytics/personal/route.ts:64`, `analytics/export/route.ts:183`. `wallet-bucket.routes.test.ts`
     6 of 6 fail on main (the victim's own request is a 429). Mutant (history keyed by the wallet again): 4 fail.
   - P-12: `admin/api-keys/route.ts:82` and 9 more handlers; `monitor/tick/route.ts:42`, `telegram/webhook/route.ts:757` (secret first).
     `admin-limits.routes.test.ts` 16 of 16 fail on main.
   - SEC-13 / P-8: `cors.ts:53`, `validation.ts:40`. `cors.test.ts` 7 of 7 fail on main (production echoes `https://evil-project.vercel.app`
     and `http://localhost:3000`). Mutant (`*.vercel.app` echoed in production): 4 fail.
   - A117: `swap/route.ts:45`. `swap/route.test.ts`: a 1 MB chunked body with no Content-Length is a 502 on main, a 413 here.
2. Route table below; peaks and bounds in §4 notes, pinned by `route-limits.budget.test.ts` (6 fail on commit 1's provisional numbers).
3. monitor/tick: the Cloudflare cron Worker, 1 a minute (plus its manual trigger); a correct secret is never charged (margin unbounded);
   failed secrets 30 a minute per client on `admin:`.
4. One verify: `scripts/agent-verify.sh --codeql` on `bdf19773`, `node -v` v22.23.5, load field 2.81: RESULT PASS (suite 12919/0, lint-delta
   +0/+0, tsc 0, build, v1-css, v1v2-parity 126/0, rpc-budget 36/0, codeql new 0, head 4 = base 4). Compare:
   https://github.com/TeraHashAlpha/teraswap/compare/main...fix/api-limits-and-cors
   NOT verified: the platform's VERCEL_ENV / VERCEL_URL / VERCEL_BRANCH_URL values (read by name); the real Worker and Telegram callers
   against the deployed limits; the rig on a real wallet (its stub signs at once); the portfolio/prices refusal against the server.

## Route table (generated: `ROUTE_LIMITS_TABLE=<file> npx vitest run src/app/api/route-limits.sweep.test.ts`)
| route | method | limiter (key) | limit |
|---|---|---|---|
| /api/admin/api-keys | DELETE | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/admin/api-keys | GET | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/admin/api-keys | POST | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/admin/dca-freeze | GET | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/admin/dca-freeze | POST | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/admin/kill-switch | POST | exempt: own per-client limit (isRateLimited, 10 a minute per instance) before the secret, pre-existing | |
| /api/admin/ui-version | POST | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/analytics | GET | limitClient(req, 'analytics') | 60 / 60000 ms (analytics) |
| /api/analytics/export | GET | checkRateLimitWithin(`analytics-export:${clientIpKey(req)}`, …) | 5 / 60 * 60 * 1000 ms |
| /api/analytics/personal | GET | checkRateLimitWithin(`analytics-personal:${clientIpKey(req)}`, …) | 10 / 60_000 ms |
| /api/cow/order-status | GET | cowRateLimitGate(req, 'order-status') | cow-proxy.ts, per path |
| /api/cow/orders | DELETE | cowRateLimitGate(req, 'orders') | cow-proxy.ts, per path |
| /api/cow/orders | POST | cowRateLimitGate(req, 'orders') | cow-proxy.ts, per path |
| /api/cow/quote | POST | cowRateLimitGate(req, 'quote') | cow-proxy.ts, per path |
| /api/cow/trades | GET | cowRateLimitGate(req, 'trades') | cow-proxy.ts, per path |
| /api/dca-floor-cap | GET | checkRateLimit(`dca-floor-cap:${clientIp(req)}`, …) | 30 / 60_000 ms |
| /api/fiat/eur-usd | GET | checkRateLimitWithin(`fiat-eur-usd:${clientIpKey(req)}`, …) | 30 / 60_000 ms |
| /api/health | GET | limitClient(request, 'health') | 30 / 60000 ms (health) |
| /api/history | GET | checkRateLimitWithin(`history:${clientIpKey(req)}`, …) | 30 / 60_000 ms |
| /api/log-activity | OPTIONS | exempt: CORS preflight: static headers, no I/O | |
| /api/log-activity | POST | checkRateLimitWithin(`log:${clientIp(req)}`, …) | 120 / 60_000 ms |
| /api/log-event | OPTIONS | exempt: CORS preflight: static headers, no I/O | |
| /api/log-event | POST | checkRateLimitWithin(`log:${clientIp(req)}`, …) | 120 / 60_000 ms |
| /api/log-quote | POST | checkRateLimitWithin(`log:${clientIp(req)}`, …) | 120 / 60_000 ms |
| /api/log-swap | PATCH | checkRateLimitWithin(`log:${clientIp(req)}`, …); checkRateLimitWithin(`log-chainless:${clientIp(req)}`, …); checkRateLimitWithin(key, …) | 120 / 60_000 ms; 6 / 60_000 ms; 60 / 60_000 ms |
| /api/log-swap | POST | checkRateLimitWithin(`log:${clientIp(req)}`, …); checkRateLimitWithin(key, …) | 120 / 60_000 ms; 60 / 60_000 ms |
| /api/monitor | GET | limitAdminClient(req, corsHeaders(req)) | 30 / 60000 ms (admin) |
| /api/monitor | OPTIONS | exempt: CORS preflight: static headers, no I/O | |
| /api/monitor/alerts | GET | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/monitor/alerts | POST | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/monitor/heartbeat | GET | limitClient(req, 'heartbeat') | 30 / 60000 ms (heartbeat) |
| /api/monitor/heartbeat/admin | GET | limitAdminClient(req) | 30 / 60000 ms (admin) |
| /api/monitor/keepers | GET | checkRateLimit(`monitor:${clientIpKey(req)}`, …) | 30 / 60_000 ms |
| /api/monitor/status | GET | limitClient(req, 'monitor-status') | 30 / 60000 ms (monitor-status) |
| /api/monitor/tick | POST | refuseFailedSecret(req) | 30 / 60000 ms (admin) |
| /api/monitor/validate-execution | DELETE | exempt: closed (goal 139): every method a static 404 that takes no argument | |
| /api/monitor/validate-execution | GET | exempt: closed (goal 139): every method a static 404 that takes no argument | |
| /api/monitor/validate-execution | HEAD | exempt: closed (goal 139): every method a static 404 that takes no argument | |
| /api/monitor/validate-execution | OPTIONS | exempt: CORS preflight: static headers, no I/O | |
| /api/monitor/validate-execution | PATCH | exempt: closed (goal 139): every method a static 404 that takes no argument | |
| /api/monitor/validate-execution | POST | exempt: closed (goal 139): every method a static 404 that takes no argument | |
| /api/monitor/validate-execution | PUT | exempt: closed (goal 139): every method a static 404 that takes no argument | |
| /api/oracle-coverage | GET | checkRateLimit(`oracle:${ip}`, …) | 30 / 60_000 ms |
| /api/orders | GET | limitClient(req, 'orders-read') | 240 / 60000 ms (orders-read) |
| /api/orders | POST | checkRateLimitWithin(`orders:${clientIp(req)}`, …) | 10 / 60_000 ms |
| /api/orders/[id] | GET | limitClient(req, 'order-read') | 60 / 60000 ms (order-read) |
| /api/orders/[id] | PATCH | limitClient(req, 'order-cancel') | 120 / 60000 ms (order-cancel) |
| /api/orders/[id]/executions | GET | limitClient(req, 'order-executions') | 600 / 60000 ms (order-executions) |
| /api/orders/stats | GET | limitClient(req, 'orders-stats') | 60 / 60000 ms (orders-stats) |
| /api/portfolio/prices | GET | checkRateLimit(`portfolio-prices:${ip}`, …) | 10 / 60_000 ms |
| /api/portfolio/tokens | GET | checkRateLimit(`portfolio-tokens:${ip}`, …) | 5 / 60_000 ms |
| /api/price/defillama | GET | checkRateLimit(`defillama-price:${clientIpKey(req)}`, …) | 30 / 60_000 ms |
| /api/proxy/logo | GET | checkRateLimit(`logo:${clientIpKey(req)}`, …) | 30 / 60_000 ms |
| /api/quote | GET | checkRateLimitWithin(`quote:${ip}`, …); checkRateLimitWithin(`quote-split:${ip}`, …) | 30 / 60_000 ms; 66 / 60_000 ms |
| /api/quote | POST | checkRateLimitWithin(`quote:${postIp}`, …) | 30 / 60_000 ms |
| /api/rpc | POST | checkRateLimitWithin(`rpc:${ip}`, …) | 300 / 60_000 ms |
| /api/spender | GET | limitClient(req, 'spender') | 60 / 60000 ms (spender) |
| /api/stats | GET | limitClient(req, 'stats') | 60 / 60000 ms (stats) |
| /api/swap | POST | checkRateLimit(`swap:${ip}`, …) | 20 / 60_000 ms |
| /api/swap-price-tier | GET | checkRateLimit(`swap-price-tier:${clientIpKey(req)}`, …) | 30 / 60_000 ms |
| /api/telegram/webhook | POST | refuseFailedSecret(req); refuseFailedSecret(req) | 30 / 60000 ms (admin) |
| /api/token-logo | GET | checkRateLimit(`token-logo:${clientIpKey(req)}`, …) | 300 / 60_000 ms |
| /api/v1/quote | GET | verifyApiKeyLimited(req) | 30 / 60000 ms (v1-failed-key) |
| /api/v1/quote | OPTIONS | exempt: CORS preflight: static headers, no I/O | |
| /api/v1/swap | OPTIONS | exempt: CORS preflight: static headers, no I/O | |
| /api/v1/swap | POST | verifyApiKeyLimited(req) | 30 / 60000 ms (v1-failed-key) |

# Round 2 (goal 144b, after audit A120: blocked 0C/1H) **Auditor required**

Base: `e76731e3`. origin/main has not moved since round 1's merge (`79ed6657`), so there is no merge commit in this round.
Spec: `goals/144b-details.md` (binding).

## Checklist (round 2)
- [x] S-1: a key that authenticated in the last 24 hours never meets the failed-key gate
- [x] S-2: the attempt is reserved before the lookup, released when the key is valid
- [x] S-3: the three wallet routes get two levels (client, client and wallet)
- [x] S-4, S-5: every exemption has a reason and matches a handler; src/app/api/CLAUDE.md names the owner's exception
- [x] mutants; verify (`agent-verify.sh --codeql`, Node 22, load < 10: run 1 red on CodeQL, run 2 green); push; compare link

## Feedback: S-1 notes
- `src/lib/known-valid-keys.ts`: `apikey-ok:<SHA-256 of the key>` in the KV, its value the record's expiry and nothing else, and a
  1,000-entry in-process cache in front. `verifyApiKeyLimited` skips the gate for such a key; the api_keys lookup still runs.
- **How long a record lasts: 48 hours, renewed when less than 24 are left**, not 24. A 24-hour record written at most once a day breaks
  the rule it serves: a key used at hour 0 and hour 23 has no record at hour 25, and from a client whose allowance a stranger keeps spent
  it gets S-1's 429 again, once a day. With 48/24 every authentication leaves at least 24 hours of record and the cost stays at one write
  a day. Side effect: a key last used 24 to 48 hours ago also skips the gate (it is looked up as always). Pinned by "the 24 hours count
  from the last time the key authenticated" and "a key used every hour for ten days is written at most once a day".
- A known key the lookup refuses (revoked, expired) is charged one failed lookup, as every failed key is, and its record is deleted.
- A per-key 429 (the key's own tier limit) is a valid key: it is recorded, and never charged to the gate.
- DELETE /api/admin/api-keys now selects `key_hash` too, to delete the record; the answer is unchanged (pinned).
- Accepted by the Architect (goal 144b §1): a key not seen in that time, from a client whose allowance is spent, gets the 429 until
  the window passes. Pinned by "a key never seen in the last days meets the gate".
- Existing tests: the `@/lib/api-auth` mock of v1/quote and v1/swap `route.test.ts` is partial now (the gate also reads and hashes the
  key). No assertion changed. `fake-kv.ts` gains `del`, `multi`, `stored()` and an opt-in `interleavePipelines`.

## Feedback: S-2 notes
- `reserveRateLimitWithin` (kv-rate-limiter.ts) replaces round 1's `peekRateLimitWithin`, which nothing else used. It is a Redis transaction
  (`multi()`), not the limiter's `pipeline()`: Upstash documents that other clients' commands run between those of a pipeline, so a
  pipelined check-and-record lets attempts sent together read the same count. The tests run with pipelines interleaved that way.
- The slot is released for a valid key, a per-key 429, a 503 and a throw (a bad SUPABASE_URL throws in `getSupabase`); in the in-memory
  fallback too. In the fallback the limit is 15 per instance, as before.
- **Consequence of the binding decision, for the owner:** a valid key not seen for a day, whose first requests are more than 30 at
  once, has those past 30 refused with the gate's 429 (Retry-After up to a minute) until the first lookup answers; round 1 served them. Nothing stays
  recorded, and the same burst sent again is served whole. Same class as the case accepted in goal 144b §1. Pinned by "the very first burst of
  a valid key is bounded like any unknown key".
- The other limiters still check and record in a pipeline (`checkRateLimit`), so simultaneous requests can pass a little over their
  limit. Pre-existing, every route; not changed here.

## Feedback: S-3 notes
- `limitClientAndWallet` (route-limits.ts) for history, analytics/personal and analytics/export: first `<route>:<client>` at 5 times the route's
  number, then `<route>:<client>:<wallet>` at the route's number; the second is not consulted when the first refuses. Each route keeps
  its own 429 text and headers (personal's `X-RateLimit-Limit` names the level that refused).
- CHANGED EXPECTATION, forced by the binding number: `wallet-bucket.routes.test.ts`, "naming 1,000 different wallets from one client" was
  `> 900` refused. History's client level is 150 now, so 850 is all it can refuse; the test asserts the exact count per route
  (850, 950, 975). "1,000 requests naming a victim's wallet" is unchanged.
- CHANGED EXPECTATION: `history/route.test.ts` expects the two keys and numbers (150, then 30) instead of the one at 30.
- `/api/history` accepts a wallet in capitals and without the 0x: one bucket for all spellings, pinned.
- **Concern, built as the details say:** a request the wallet's level refuses still counts for the client's level (the details exempt only the
  other direction). One person asking for the same export 25 times in an hour (5 served, 20 refused) spends the address for
  that hour. The slot could be given back with `reserveRateLimitWithin`; not done, the rule does not say so.
- Two limiter calls per request instead of one, one after the other: one more KV round trip, and up to 2 s instead of 1 with a hung KV.

| route | method | limiter | limit (key) |
|---|---|---|---|
| /api/history | GET | limitClientAndWallet | 150 a minute (`history:<client>`); 30 a minute (`history:<client>:<wallet>`) |
| /api/analytics/personal | GET | limitClientAndWallet | 50 a minute (`analytics-personal:<client>`); 10 a minute (`analytics-personal:<client>:<wallet>`) |
| /api/analytics/export | GET | limitClientAndWallet | 25 an hour (`analytics-export:<client>`); 5 an hour (`analytics-export:<client>:<wallet>`) |

## Feedback: S-4 and S-5 notes
- S-4: `exemptionProblems` in `route-limits.sweep.test.ts` runs on the real list and on planted ones. A reason needs at least three words
  (empty, blank, "legacy" and "TODO: later" fail); an entry must match a handler that has no limit of its own, so it fails both when its
  route is gone and when its route has since been limited.
- S-5: `src/app/api/CLAUDE.md` names `monitor/tick` and `telegram/webhook` as the exception, the 24-hour rule of `/api/v1` and the two
  levels of the wallet routes. The sweep pins the first two: the handlers that call `refuseFailedSecret` are exactly those two routes.
- The guide's line references to `kv-rate-limiter.ts` were already 12 lines out on origin/main; refreshed, no text changed.

## Feedback: the wallet in the limiter's keys (after S-3)
- **Security concern found while implementing, fixed for the logs.** With Redis down, `fallbackRateLimit` prints the key of every request. The
  second level's key holds the client's token and the wallet, so the function logs would have listed the wallets one client asks
  about. The line now prints `<wallet>` (`kv-rate-limiter.ts`, `fallbackRateLimit`); test "Redis down: the limit still counts per
  wallet, and no log line carries one" (`wallet-bucket.routes.test.ts`), red before the fix.
- **For the owner, not changed:** in Redis the key is the one the details file gives, `<route>:<client>:<wallet>`, for one window (a minute; an
  hour for export) after the last request. Whoever can read Redis sees the pair for that long; the client part is the daily HMAC, never an
  address. A keyed hash of the wallet in that place would limit identically.

## Feedback: verify run 1 and the key's digest
- Run 1 (on `ea4aed35`) passed everything but CodeQL: head 4, base 4, "new by rule+file+message 1". It is main's own alert, not a new one:
  `js/insufficient-password-hash` at `api-auth.ts:94` (`hashApiKey`), whose message on this branch also listed `presentedApiKey`, the helper S-1 added, at
  its two callers. The comparison matches by message, so a changed message counts as new.
- Fixed at its cause: the plaintext key had no reason to leave `api-auth.ts`. `presentedKeyHash(req)` replaces the helper and returns the digest only;
  `verifyApiKey` and the gate both use it. The alert is still reported, with main's message (checked with that one query before the
  second run). Nothing was dismissed, and `hashApiKey` is untouched.

## Evidence (round 2)

Failing-first runs: round 2's tests (and `fake-kv.ts`) copied onto a detached worktree of `e76731e3`: 44 failed, 33 passed, 1 skipped.

### 1. Per finding
| finding | where | tests | on e76731e3 |
|---|---|---|---|
| S-1 (H) | `src/lib/route-limits.ts:150-177`, `src/lib/known-valid-keys.ts`, `src/app/api/admin/api-keys/route.ts:293` | `v1-key-gate.routes.test.ts`: "30 invented keys from a client, then a known valid key from the same client: served" (quote, swap); "the same key from a second client on the same shared address, served by a cold instance" (quote, swap); "the 24 hours count from the last time"; the revoked and expired tests | `expected 429 to be 400` (400 is the route's answer past the gate); no record stored |
| S-2 | `src/lib/route-limits.ts:155-175`, `src/lib/kv-rate-limiter.ts:338` (`reserveRateLimitWithin`) | same file: "200 invented keys sent together from one client make 30 database lookups, not 200" (quote, swap); "200 sent together across four instances"; `kv-rate-limiter.reserve.test.ts` | `expected 200 to be less than or equal to 30` |
| S-3 | `src/lib/route-limits.ts:111-119`; `history/route.ts:67`, `analytics/personal/route.ts:63`, `analytics/export/route.ts:181` | `wallet-bucket.routes.test.ts`: "the first wallet spends its own N; the second, from the same address, still gets its N"; "the address as a whole is limited to five times that" (each on the three routes) | the second wallet gets `[429, 429, ...]` on all three routes |
| S-4 | `route-limits.sweep.test.ts:146` (`exemptionProblems`) | "an exemption with no real reason, or that no handler needs, is a problem"; "every exemption says why, and a handler still needs it" | round 1's sweep with one reason emptied and an entry for a route that does not exist: 5 passed. Round 2's sweep with the same two edits names both |
| S-5 | `src/app/api/CLAUDE.md:24-28` | "the routes that check the secret first are the owner's two, and src/app/api/CLAUDE.md names them"; "src/app/api/CLAUDE.md states the owner's rule for /api/v1" | `expected '' to contain 'monitor/tick'` |

Also asked for by the goal, and green in both rounds because round 1 already did them: a valid key sent 90 times leaves nothing recorded (now also 90 sent
together), and 1,000 requests naming a victim's wallet do not refuse the victim (unchanged).

### 2. The /api/v1 gate (measured through GET /api/v1/quote, a cold instance per row)
"Spent" is a client that has already failed 30 lookups this minute.

| key | client | database lookup | charged to the client | answer |
|---|---|---|---|---|
| valid, known (authenticated in the last 24 hours) | clean | yes | no | served |
| valid, known | **spent** | yes | no | **served** (round 1: 429) |
| valid, never seen | clean | yes | no (slot taken, given back) | served, and known from then on |
| valid, never seen | spent | no | no | 429 (accepted, goal 144b §1) |
| invented | clean | yes | yes | 401 |
| invented | spent | no | no | 429 |
| revoked, its record still there | clean | yes | yes | 401, record deleted |
| revoked, its record still there | spent | yes | no (the allowance is already full) | 401, record deleted |
| revoked, no record | clean | yes | yes | 401 |
| revoked, no record | spent | no | no | 429 |

No row accepts a key without its lookup. Requests of a just-revoked key already in flight together are each looked up until the first 401 deletes the
record: whoever holds that key had a valid one, and each is charged.

KV cost per /api/v1 request, beside the per-key limits that were already there (pinned by "KV round trips a request adds"): known key on a warm
instance 0; known key on a cold instance 1 read; valid key never seen 1 read, 1 transaction, 1 removal, 1 write; invented key 1 read and 1 transaction.
Measured on `e76731e3`: 1 pipeline for every valid key, 2 for an invented one. So a key in regular use now costs the gate less than in round 1.

### 3. Database lookups for 200 invented keys sent together from one client
| | lookups | answers |
|---|---|---|
| before (`e76731e3`) | 200 | 200 x 401 |
| after | 30 | 30 x 401, 170 x 429 |

The same 30 when the 200 are spread over four instances. With Redis down it is 15 per instance, as every limit is.

### 4. Mutants
Each applied alone to the last code commit, `4b6416e2`; control 152 passed, 1 skipped. 13 of 13 killed.

| mutant | killed by |
|---|---|
| **the known-valid skip removed** | "30 invented keys from a client, then a known valid key from the same client: served" (14 tests) |
| **the reservation moved after the lookup** | "200 invented keys sent together from one client make 30 database lookups, not 200" (12) |
| **the per-wallet level keyed by the wallet only** | "1,000 requests naming a victim's wallet from one client never refuse the victim's own request" (5) |
| **an empty exemption reason accepted** (the check removed) | "an exemption with no real reason, or that no handler needs, is a problem" |
| an emptied reason in the real list | "every exemption says why, and a handler still needs it" |
| the stale-entry check removed | "an exemption with no real reason, or that no handler needs, is a problem" |
| the reservation in a pipeline instead of a transaction | "200 invented keys sent together" (10) |
| a valid key does not give its slot back | "a valid key sent 90 times" (19) |
| a known key accepted without its lookup | "another instance that still has the revoked key in its cache refuses it at once" (10) |
| the client's level removed from the wallet routes | "naming 1,000 different wallets from one client does not buy 1,000 buckets" (7) |
| the wallet's level charged when the client's refuses | "a request it refuses takes nothing from the wallet" (4) |
| the log line names the wallet | "Redis down: the limit still counts per wallet, and no log line carries one" |
| monitor/tick stops calling `refuseFailedSecret` | "the routes that check the secret first are the owner's two" |

The last mutant only renames the call; the limiter really running before the secret is round 1's behaviour test (`admin-limits.routes.test.ts`), unchanged.

### Verify runs (`scripts/agent-verify.sh --codeql`, `node -v` = v22.23.5)
Load gate, tested first in field 2 of a `{ a b c }` line: 15.66 refused, 9.5 accepted. Each run started with no other verify or CodeQL run active.

| run | commit | load at launch | result |
|---|---|---|---|
| 1 | `ea4aed35` | 9.16 | **FAIL, codeql only**: head 4, base 4, new by message 1 (see "verify run 1 and the key's digest"). suite 12974 passed, 0 failed; every other check PASS |
| 2 | `4b6416e2` | 9.97 | **PASS** |

```
branch: fix/api-limits-and-cors @ 4b6416e2 (base origin/main @ 79ed6657)
suite:       PASS 12975 tests passed, 0 failed, 621 files
lint-delta:  PASS errors +0, warnings +0
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      SKIP not requested (--keeper)
RESULT: PASS
```

### Commits
| commit | what |
|---|---|
| `e077506e` | S-1 |
| `d5aadf46` | S-2 |
| `16df0688` | S-3 |
| `99541501` | S-4, S-5 |
| `ea4aed35` | the limiter's log line does not name the wallet (beyond the four asked for: S-3 caused it) |
| `4b6416e2` | the key leaves `api-auth.ts` only as its digest. **Last code commit, the one verified** |

The docs-only commit with this section is the branch head; its SHA is in the report. Compare:
https://github.com/TeraHashAlpha/teraswap/compare/main...fix/api-limits-and-cors

### For the owner
1. A valid key not seen for a day whose first requests are more than 30 at once gets the gate's 429 for those past 30 (S-2 notes). Round 1 served them.
2. A request the wallet's level refuses still counts for the whole address (S-3 notes): 25 tries at one export in an hour spend it for everyone behind it.
3. Redis holds the client's daily token beside the wallet for one window, because that is the key the details file gives.

### NOT verified
- Nothing ran against production, the real Redis or the real database. That Upstash runs `multi()` as one transaction is its documentation, simulated in
  `fake-kv.ts`, not observed.
- That another zone's Worker arrives from `2a06:98c0:3600::103` is Cloudflare's documentation; the tests set that address in the header.
- The new KV cost is counted in commands, not measured in time or in the Upstash bill.
- CI on this branch (the owner reads it), and the keeper suite (no keeper file changed).

# Round 3 (goal 144c, after re-check A120b: blocked 0C/2H) **Auditor required**

Base: `f9ed8853`. origin/main has not moved (`79ed6657`), so there is no merge commit in this round either.
Spec: `goals/144c-details.md` (binding).

## Checklist (round 3)
- [x] R2-1, R2-2: the per-wallet level's key holds the wallet's keyed one-way hash, never the wallet
- [x] R2-1: no limiter log line prints an error's message or a key
- [x] R2-3: the client's slot is given back when the wallet's level refuses
- [x] R2-5: a 503 or a throw never marks a key known-valid (the missing test)
- [x] GitHub's CodeQL check: origin/main's header read and hash inside `verifyApiKey`, `presentedKeyHash` gone
- [x] mutants; verify (`agent-verify.sh --codeql`, Node 22, load < 10); push; compare link

## Feedback: R2-1 and R2-2, the key
- The key is `<route>:<client token>:<wallet's tag>`; the tag is `hashClientIp` of the lower-case wallet: same secret, same daily salt.
- `src/lib/limiter-key.guard.test.ts` reads every limiter call under `src/` (TypeScript AST) and follows each part of its key to where it
  comes from: text of the code or a one-way hash, else it fails. On `f9ed8853` it names one key, the per-wallet level's, and no other route's.
- CHANGED EXPECTATIONS, the two the details name: `history/route.test.ts` (second key) and `wallet-bucket.routes.test.ts` (the Redis-down line).
- **Midnight UTC (accepted):** the tag changes with the salt, as the client's token already did, so every allowance starts again at 00:00 UTC.
  On export someone can download 5 times just before midnight and 5 just after: at most one extra hour's window a day, for the address (25) as
  for the wallet (5). The client's token alone already did this in round 2. Pinned by "the salt changes at midnight UTC, and so does the tag".

## Feedback: R2-1, the log lines
- The KV UNAVAILABLE line now ends `error=<name>`, plus `(HTTP <status>)` when the error has one. `@upstash/redis` 1.41.0 puts no status on its
  errors, so production will read `error=UpstashError`: an operator sees that Upstash refused, not why. The reason (quota, auth) is in the
  Upstash console.
- The two fallback lines name the bucket (`history`, `api`, `quote`) and print nothing else of the key. This closes the older line that
  printed an API key's full hash with Redis down.
- **A third changed expectation, beyond the two the details name:** `client-ip-key.routes.test.ts` expected the fallback line to hold
  `token-logo:<client's hash>`. The details say "never a key", so it now expects the name and asserts the hash is absent. In capitals there.
- The helper is `errorNameForLog` in `sanitize-error.ts`. It is not a second redactor: `errorDetailForLog` keeps the message and takes
  credentials out of it, and a limiter key is not a credential, so it would pass through; here the message is not read at all.
- **Two lines outside the limiter, needed for 0:** `analytics/personal` printed the whole error of its cache read and write (the wallet, from its
  cache key), and the circuit breaker's halt check on /api/v1 printed the message. The client sends the commands of one tick in one
  request, so that message can hold another request's `apikey-ok:<hash>`. Both print the name now.
- **Not changed, same root:** about 50 log lines in other modules (source state machine, quorum check, on-chain monitor, monitoring loop, telegram
  webhook) print a KV error's message. Off these routes, but through the same batching one can carry a limiter key of a request in the same
  tick. One place would fix all of them: `src/lib/kv.ts`, by rewording the client's errors. A decision for the Architect.
- `analytics:personal:<wallet>`, that route's five-minute cache entry, still names the wallet in Redis. It is a cache key, not a limiter's, and holds no
  client token; older than this branch.

## Feedback: R2-3, the slot given back
- The client's level uses round 2's `reserveRateLimitWithin`: same key, same limit, same 1 s deadline and same in-memory fallback, plus `release()`,
  which `limitClientAndWallet` awaits before it answers 429. Round 2's second note for the owner (25 tries at one export spend the hour) is closed, as is its third (the wallet in Redis) by R2-1.
- **Accepted (details §3):** someone who asks for many different wallets from one address is served each time, and those served requests still add up
  at the client's level. That is what the level is for.
- Cost: a request the wallet's level refuses makes one more Redis command (`ZREM`). A served one makes as many as before; the client's level is now one
  `multi()` transaction where it was a pipeline, so it is counted exactly under simultaneous requests.
- Requests sent together hold their client slots until the wallet's level answers. During that instant another person behind the address could meet a full
  level; the slots come back within the same round trip. The test "when the first person's requests come all at once" asks just after it.

## Feedback: R2-5, the missing test
- The code on `f9ed8853` was right, so the new tests pass there: they cannot fail first. What shows they can fail is the mutant. A 503 marking the key
  known-valid, and a throw marking it, each turn red only tests added in this commit (33 and 34 others stay green): nothing caught them before.
- Three ways for the lookup to fail (the client answers an error, the query rejects, the client cannot be built) and both directions: an outage marks no
  key, and it unmarks none.

## Feedback: the CodeQL check on GitHub
- **Why the local comparison missed it.** It matches alerts by rule, file and message. GitHub matches by `primaryLocationLineHash`, a hash of the code from
  the alert's line on. Round 2 put `presentedKeyHash` straight after `hashApiKey`, so the text after line 94 changed, and with it the hash: the saved
  SARIF files of round 2 show `c1fe38ce8b67394b` for main and `4a8cb4bfb2162b3f` for `4b6416e2`.
- `api-auth.ts` is origin/main's file again, byte for byte, from its first line to the line before `verifyApiKey`'s section: `git diff origin/main` adds the
  hooks' interface, the second parameter, and the two calls. The header read and the hash are main's statements in main's order.
  `api-auth.test.ts` is main's file unchanged; the describe round 2 had added for `presentedKeyHash` went with the function.
- The gate is now handed the digest by `verifyApiKey` (`beforeLookup`) and marks the key and gives its slot back when the database accepts it
  (`onAccepted`). The key does not leave `api-auth.ts`.
- **No behaviour change, shown three ways:** main's `api-auth.test.ts` untouched; the branch's `/api/v1` and gate tests with no assertion changed; and a
  replay of 12,000 steps (three seeds: 6 issued keys, 50 invented ones and none, 3 addresses, cold instances, revocations, database and Redis failures, bursts of 20) through both
  versions, `f9ed8853` and this one, with every answer, header, lookup count, charged unit and known-valid record identical.
- **Test gap closed on the way:** nothing covered a request with no key at the gate, the one case the hook is not called for. "A request with no key is a
  failed attempt like any other" passes on both versions.
- Local check, that one query on this commit's files (pack 2.5.0, CLI 2.27.5): one alert, `api-auth.ts:94`, main's message, and `primaryLocationLineHash` is
  `c1fe38ce8b67394b` again, main's.
- **GitHub's own result cannot be seen from here: the owner reports it.** If the alert is still reported as new, the Architect and the owner decide; this goal
  makes no further attempt. Nothing was dismissed, annotated or renamed.

## Evidence (round 3)

Failing-first runs: every test file this round changed or added, with the two test helpers, on a detached worktree of `f9ed8853` (no source file changed
there): 27 failed, 179 passed, 1 skipped. The six for R2-5 are among the passed: see "the missing test".

### 1. Per finding
| finding | where | tests | on f9ed8853 |
|---|---|---|---|
| R2-1 (H), the key | `src/lib/route-limits.ts:125-126` | `wallet-bucket.routes.test.ts`: "every key the wallet routes leave in Redis is the route, the client's token and the wallet's tag"; `kv-refusals.routes.test.ts`: "and every limiter key Redis was sent is one of these shapes"; `history/route.test.ts`: "the second level is the client AND the wallet" | the key ends in the wallet; the shapes list names it |
| R2-1 (H), the logs | `src/lib/kv-rate-limiter.ts:135,170,261`; `src/lib/sanitize-error.ts:56`; `analytics/personal/route.ts:97,104`; `src/lib/circuit-breaker.ts:262` | `kv-refusals.routes.test.ts`: "600 requests on the wallet routes and /api/v1: no log line holds a wallet, a client token, a key hash or a limiter key"; "a read of the gate sent in one tick with another module's read is not in that module's log line"; `kv-rate-limiter.test.ts`: "no line holds the error's message or the key"; `error-text.test.ts`: `errorNameForLog` | 31 lines with a wallet, 75 with a client's token, 38 with an API key's hash |
| R2-2 (H) | same key; the sentence in `src/config/product-claims.ts:142` is unchanged | `src/lib/limiter-key.guard.test.ts`: "no limiter key holds a wallet, an address, an API key or anything else a request says, in clear"; the `wallet-bucket` test above quotes the sentence | the guard names `lib/route-limits.ts`, the wallet, and nothing else |
| R2-3 (M) | `src/lib/route-limits.ts:122,128` | `wallet-bucket.routes.test.ts`: "one person sends 25 requests for one wallet; another, behind the same address, still gets their 5" (150 / 30 on history, 50 / 10 on personal); "and the same when the first person's requests come all at once"; "and the same with Redis down" | `expected 429 to be 200`; 180 units counted where 60 were served |
| R2-5 (L) | no source change | `v1-key-gate.routes.test.ts`: "a lookup that fails (error, reject, throw) leaves the key unmarked"; "nor does it unmark a key known valid" | pass: the code was right, the mutant shows they can fail |
| CodeQL on GitHub | `src/lib/api-auth.ts:140-149,166-184,239`; `src/lib/route-limits.ts:163-206` | `api-auth.hooks.test.ts` (12), "the presented key is read and hashed in one place: verifyApiKey"; `api-auth.test.ts` is main's file | 5 of the 12 fail: there are no hooks, and the header is read in a second function |

Also asked for by the goal and already true in round 2, still green with no assertion changed: two wallets behind one address each keep their own allowance ("the first wallet
spends its own N; the second, from the same address, still gets its N"); a stranger naming a victim's wallet 1,000 times from another client never refuses the victim.

Existing tests whose expectation changed, each in capitals where it stands: `history/route.test.ts` (second key) and `wallet-bucket.routes.test.ts` ("Redis down"), the two the
details name; and `client-ip-key.routes.test.ts` (the fallback line no longer holds the client's hash), which "never a key" forces.

### 2. Every limiter key of this branch
Examples made up, with a made-up salt, for client 203.0.113.7 and wallet 0xabab…ab on 2026-12-11. Found by reading every limiter call in `src/` (the guard test does the same on
every run) and checked against what Redis was really sent in the 600 requests.

| shape | example | buckets | what in it identifies a person |
|---|---|---|---|
| `ratelimit:<name>:<client token>` | `ratelimit:history:e70fae3f011248df1c6cfd8e41c5976b` | `history`, `analytics-personal`, `analytics-export` (the client's level); `stats`, `analytics`, `orders`, `orders-stats`, `orders-read`, `order-read`, `order-cancel`, `order-executions`, `monitor`, `monitor-status`, `heartbeat`, `health`, `spender`, `admin`, `v1-failed-key`, `log`, `log-chainless`, `log-reads`, `quote`, `quote-split`, `swap`, `oracle`, `rpc`, `token-logo`, `logo`, `portfolio-tokens`, `portfolio-prices`, `defillama-price`, `swap-price-tier`, `dca-floor-cap`, `fiat-eur-usd`, `cow-quote`, `cow-orders`, `cow-order-status`, `cow-trades` | nothing in clear. The token is the same for one address (one /64 on IPv6) during one UTC day. Turning it back into an address needs `RATE_LIMIT_SALT` |
| `ratelimit:zerox-quote-build:<min or hour>:<client token>` | `ratelimit:zerox-quote-build:min:e70fae3f011248df1c6cfd8e41c5976b` | the 0x build cap | as above |
| `ratelimit:<route>:<client token>:<wallet's tag>` | `ratelimit:history:e70fae3f011248df1c6cfd8e41c5976b:aa9f1413b1afa496b13792f1018bb367` | `history`, `analytics-personal`, `analytics-export` (the wallet's level) | nothing in clear. It says that one unnamed client asked about one unnamed wallet that day. Whoever held both Redis and the salt could test known wallets against the tag, as they could addresses against the token |
| `ratelimit:api:<SHA-256 of the API key>:<min or day>` | `ratelimit:api:20746b99…965ab6:min` | an API key's own tier limits (unchanged) | the integrator the key was issued to, for someone who can also read `api_keys`. The key is 32 random bytes: its hash cannot be turned back |
| `apikey-ok:<SHA-256 of the API key>` | `apikey-ok:20746b99…965ab6` | the gate's record of a key known valid: not a counter (round 2) | as above |

Not a limiter key, so not in the table: `analytics:personal:<wallet>` (see "the log lines").

### 3. The 600 requests, real client, one KV request in twenty refused with its command in the error
Lines of the function log that hold each thing; a line can hold several.

| | before (`f9ed8853`) | after (`d72e676b`) | for reference, origin/main |
|---|---|---|---|
| KV requests / refused | 1472 / 73 | 1471 / 73 | 1130 / 56 |
| log lines | 271 | 231 | 206 |
| a wallet | 31 | **0** | 50 |
| a client's token | 75 | **0** | 0 |
| an API key's hash | 38 | **0** | 22 |
| a limiter key or other KV key | 68 | **0** | 38 |
| a token and a wallet together | 18 | **0** | 0 |

The auditor counted 35 lines with a wallet in their own run; the difference is the request mix. Fewer lines after, with the same refusals: the client's level is now a reservation,
which writes the fallback's line but not the KV UNAVAILABLE line.

### 4. Mutants
Each applied alone to the last commit that changed code, `03945b3a` (`d72e676b` after it changes a comment); control 379 passed, 1 skipped. 12 of 12 killed.

| mutant | killed by |
|---|---|
| **the wallet back in clear in the key** | "no limiter key holds a wallet, an address, an API key or anything else a request says, in clear" (4 tests) |
| the wallet as a hash without the salt | "every key the wallet routes leave in Redis is the route, the client's token and the wallet's tag" (3) |
| **the raw KV error text logged** | "600 requests on the wallet routes and /api/v1: no log line holds a wallet, a client token, a key hash or a limiter key" (2) |
| the fallback line prints the key | "no line holds the error's message or the key: only the error's name and the bucket's" (5) |
| analytics/personal prints its cache error whole | "600 requests" (1) |
| the halt check prints the error's message | "a read of the gate sent in one tick with another module's read is not in that module's log line" (1) |
| **the slot not given back** | "one person sends 25 requests for one wallet; another, behind the same address, still gets their 5" (9) |
| **a 503 marks the key known-valid** | "a lookup that fails (error) leaves the key unmarked: it still meets the gate once the database is back" (4) |
| the key marked before its lookup | same, "(throw)" (32) |
| the hook is given the key, not its digest | "receives the digest of the key as the header gives it, without its spaces, and nothing else, before the lookup" (22) |
| a request with no key is not charged | "a request with no key is a failed attempt like any other" (1) |
| a 503 keeps the slot | "a lookup the database fails (error) is our failure: the slot is given back" (3) |

### Verify runs (`scripts/agent-verify.sh --codeql`, `node -v` = v22.23.5)
Load gate, tested first in field 2 of a `{ a b c }` line: 15.66 refused, 9.5 accepted. It also waited for another session's verify and CodeQL run to end.

| run | commit | load at launch | result |
|---|---|---|---|
| 1 | `d72e676b` | 3.97 | **PASS** |

```
branch: fix/api-limits-and-cors @ d72e676b (base origin/main @ 79ed6657)
suite:       PASS 13027 tests passed, 0 failed, 624 files
lint-delta:  PASS errors +0, warnings +0
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      SKIP not requested (--keeper)
RESULT: PASS
```

The same run's two SARIF files compared the way GitHub does, by rule, file and `primaryLocationLineHash`: the 4 alerts of the branch are main's 4, none new.

### Commits
| commit | what |
|---|---|
| `cf12552b` | R2-1, R2-2: the wallet's keyed hash in the key |
| `ce955c2e` | R2-1: the log lines |
| `73d280aa` | R2-3 |
| `d6fdeca4` | R2-5 |
| `03945b3a` | CodeQL on GitHub: main's header read and hash, the gate through hooks |
| `d72e676b` | a comment in `route-limits.ts`. **Last code commit, the one verified** |

The docs-only commit with this section is the branch head; its SHA is in the report. Compare:
https://github.com/TeraHashAlpha/teraswap/compare/main...fix/api-limits-and-cors

### For the owner and the Architect
1. **GitHub's CodeQL result on this commit is the owner's to read.** Locally the alert has main's fingerprint again.
2. With Redis refusing requests, the log will say `error=UpstashError` and no more. The reason is in the Upstash console.
3. About 50 log lines outside the limiter still print a KV error's message, and through batching one can hold another request's key. One change in
   `src/lib/kv.ts` would cover them all. Not in this goal.
4. Recorded and not changed, as the details say: R2-4 (the in-memory fallback keeps refused attempts counted while Redis is down), R2-6 (a lost known-valid
   record is not rewritten by an instance that still caches it), the 48 hours of that record, the client's token changing at midnight UTC,
   `checkRateLimit`'s pipeline not being atomic (still the wallet's level on the three routes), and no deadline on /api/v1's halt check and per-key limits.

### NOT verified
- GitHub's CodeQL check (above), and CI on this branch: the owner reads both.
- Nothing ran against production, the real Upstash or the real database. The refusals are a local server's, answering HTTP 400 with a text modelled on a spent quota; what
  the client does with it is the real client's behaviour (`@upstash/redis` 1.41.0).
- That no other module's log line can carry a limiter key: item 3 says some can.
- The keeper suite (no keeper file changed).

## Merge of origin/main (goal 144d)
- Merge `c86ac15a9cb6528f5eb8d4a5eab60cc6c6e522d3` (signed, ordinary merge of origin/main `cb0b8638`, PR #769; no conflict, no state block touched). Node `v22.23.5`. Audited-code diff since `d72e676b` (`src contracts scripts e2e`): only `scripts/ci-apt-and-timeouts.test.mjs` (PR #769).
- `scripts/agent-verify.sh` once on `c86ac15a9cb6528f5eb8d4a5eab60cc6c6e522d3` (load gate passed at 9.18): suite 13053/0 (625 files), lint-delta +0/+0, tsc 0, build ok, v1-css ok, v1v2-parity 126/0, rpc-budget 36/0; RESULT PASS.
