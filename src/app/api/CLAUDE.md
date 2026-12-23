# src/app/api — API routes and proxies

Scoped to `src/app/api/`. Root rules in `/CLAUDE.md` still apply. The worked example for
everything below is `src/app/api/rpc/route.ts`; its header (`:13-56`) says why each guard exists.

## Rate limiting
- A new route limits with `limitClient(req, name)` or one of its variants (`src/lib/route-limits.ts`, below); v1 routes use
  `verifyApiKeyLimited()`. Call `checkRateLimitWithin(key, limit, windowMs, cost?)` (`src/lib/kv-rate-limiter.ts`) directly only where those
  helpers do not fit (a per-call cost, a route's own buckets). The helpers go through it or its reserving form: it waits at
  most `RATE_LIMIT_GATE_TIMEOUT_MS` = 1 s, then decides by the in-memory fallback: "degraded, never unlimited". Called directly by, for example,
  `/api/quote`, `/api/rpc`, `/api/fiat/eur-usd`, `src/lib/cow-proxy.ts` and the four log routes (`log-event`, `log-quote`, `log-swap`, `log-activity`; `log-routes.limiter.test.ts`, `log-routes.hung-kv.test.ts`, `log-swap/route.slow-kv.test.ts`).
- The fallback is per instance, not global. Every request that outlives the gate (Redis hung, slow or erroring) is charged to an in-memory counter that
  allows `ceil(limit / 2)` per key per window in that one process (`fallbackRateLimit`, `kv-rate-limiter.ts:144-182`); a late Redis answer or error is
  not charged again (`:266-268`). So the ceiling is `ceil(limit / 2)` × the warm instances serving the key, not half the limit overall: the log routes
  (limit 120, `:47`) pass 60 a minute per instance, and three instances pass 180, more than the 120 Redis would allow. Each such request also waits the full 1 s.
  Pinned for `log-swap` by `log-swap/route.slow-kv.test.ts`.
- Not yet universal: some call sites still call plain `checkRateLimit` (list them: `grep -rnE "\bcheckRateLimit\(" src`, ignoring tests and
  `kv-rate-limiter.ts`), which on a hung Redis waited ~4.3 s per request (measured by the A76 audit, noted above `RATE_LIMIT_GATE_TIMEOUT_MS`). Do not copy that pattern into a new route.
- Every KV/Redis wait in a request path has a deadline: `checkRateLimitWithin`, or `withTimeout` (`src/lib/adapters/shared`) as the quote
  route's kill-switch read does. Pinned for quote by `src/app/api/quote/route.hung-kv.test.ts` and `route.limiter.test.ts`.
- Cost per JSON-RPC call, not per HTTP request: `rpcRateLimitUnits` (`rpc/route.ts:103-108`, `rpc/route.rate-units.test.ts`).
- Every route handler has a per-client limit (goal 144): `limitClient(req, name)` (`src/lib/route-limits.ts`, numbers in `ROUTE_LIMITS`), first
  in the handler and keyed by `clientIpKey(req)`, never by a wallet or other value the caller names; admin and monitor routes `limitAdminClient`
  before the secret. `route-limits.sweep.test.ts` fails on a handler without one; a new limit needs its measured peak in
  `route-limits.budget.test.ts` (limit at least 3 times the official client's two-tab peak, rig `e2e/api-budget/`).
- Exception: `monitor/tick` and `telegram/webhook` check the secret FIRST and limit only failed secrets (`refuseFailedSecret`), because their
  legitimate callers arrive from addresses shared with strangers (owner decision 2026-12-09, goal 144). A later change back to limiter-first
  is a regression.
- `/api/v1/*` (`verifyApiKeyLimited`), owner's rule: a key that authenticated in the last 24 hours never sees a 429 from the failed-key gate,
  whatever other callers on its address do. For any other key the attempt is reserved before the lookup and given back unless the key fails.
- A route that reads the wallet in the query uses `limitClientAndWallet`: the client at 5 times the route's number, then the client and the
  wallet at that number, because people share addresses. The wallet alone is never a key: anyone can name a victim's. The client's slot is given back
  when the wallet's level refuses, so one person's refused requests never spend the address for the others.

## Keys and logs
- No limiter key holds a wallet, an address or an API key in clear, only a one-way hash (`clientIpKey`, `hashClientIp`, the API key's SHA-256): the
  privacy page says so. `src/lib/limiter-key.guard.test.ts` reads every limiter call in `src/` and fails on anything else.
- A per-client bucket name comes from `clientIpKey(req)` (`src/lib/client-ip-key.ts`) or `clientIp(req)` (`src/lib/body-limit.ts`), which
  returns the same hash. Never put `trustedClientIp(req)` or a raw address in a key, a stored row or a log line.
- The hash is HMAC-SHA256 under a daily key derived from `RATE_LIMIT_SALT` (32+ chars, server env — header of `client-ip-key.ts`); IPv6
  clients are keyed by their /64. Trust of the underlying IP: `src/lib/trusted-ip.ts`, pinned by CI job `client-ip-trust-guard`
  (`ci.yml`).
- An error from the KV is logged with `errorNameForLog` (`src/lib/sanitize-error.ts`), never by its message: the client ends the message with the
  command, so with the keys, another request's included. `kv-refusals.routes.test.ts` runs the real client against a server that refuses.

## Errors and upstream hosts
- An error body never contains an upstream URL: provider keys live in RPC URL paths. `/api/rpc` returns fixed messages
  (`rpc/route.ts:78-81`) and a refusal names the chain, not the caller's method (`:189-190`).
- A proxy's upstream is fixed server-side. `/api/rpc` resolves it only via `serverRpcUrl(chainId)` (`:199-200`), after the chain id was
  validated against the registry (`:150-161`) — the request never supplies a host. `src/lib/cow-proxy.ts` was not audited against this
  rule in this pass; read it before changing it.
- The browser must never see provider URLs or keys: CI job `third-party-hosts` builds with marker values and fails if one reaches a
  client chunk (`.github/workflows/e2e.yml`).

## Gates fail closed
- Body cap first: `bodySizeGuard(req, max)` → 413 (`rpc/route.ts:84-86`; CI job `api-hardening-guard`, `ci.yml`).
- Unknown chain → 400 (`rpc/route.ts:155-161`). Method not on the chain's read allow-list → 403 and nothing is forwarded (`:189-196`).
  A KV outage degrades the limiter, it never lifts it (`kv-rate-limiter.ts:257-270`).
- One documented exception: the chain-identity guard blocks only a proven `mismatch`; an unreachable upstream falls through, because an
  outage proves nothing about identity (`rpc/route.ts:206-208`). Do not change that direction without the owner.

## Closed routes
- `/api/monitor/validate-execution`: every method answers 404 with an empty body; the handlers read no body, header or secret and log
  nothing (`monitor/validate-execution/route.ts`, pinned by its `route.test.ts`). Nothing in the repo called it;
  `src/lib/post-execution-validator.ts` stays, uncalled. Reopening it is the owner's decision. Next answers a method a route cannot export
  (e.g. PROPFIND) itself, with an empty 400.
