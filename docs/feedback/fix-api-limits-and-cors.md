# fix/api-limits-and-cors (goal 144: A85 SEC-6, SEC-13; A110 P-8, P-12; A117 swap body) **Auditor required** (rate limits, CORS, an auth gate on /api/v1)

Base: origin/main `6b48d036` (PR #764). Spec: `goals/144-details.md`, one section per commit.

## Checklist
- [x] §1 every public route has a per-client limit (SEC-6) + sweep test
- [x] §2 a wallet in the query is not the limiter key (SEC-6)
- [x] §3 admin and monitor routes limited before the secret (P-12)
- [ ] §4 limits from measured use (browser rig, v1 + v2), budget test
- [x] §5 CORS: exact origins (SEC-13, P-8)
- [x] §6 /api/swap: bodySizeGuard at the top of POST (A117)
- [ ] mutants: one route's limiter removed; the wallet key restored; a *.vercel.app origin echoed in production
- [ ] one verify (`agent-verify.sh --codeql`, Node 22, load < 10), push, compare link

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
