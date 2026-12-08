# fix/api-errors-and-secrets (goal 143; **Auditor required**: auth gates and error bodies of the API routes)

Spec: `goals/143-details.md` (one section per commit), findings A110 P-3, P-4, P-6, P-7, P-11 and A85 SEC-7, SEC-16.
Base: origin/main `045f0e91` (PR #760). Node 22 first on PATH.

## Checklist
- [ ] 0. This file (first commit)
- [x] 1. Malformed input is a 400 or 413, never a 500 (P-3) + the req.json() sweep
- [x] 2. No internal error text in a response (SEC-7, P-11) + the error-message sweep
- [x] 3. An unset secret answers like a wrong one (P-4)
- [ ] 4. A weak secret counts as unset (P-6)
- [ ] 5. One constant-time comparison, header only (SEC-16, P-7)
- [ ] Mutants: one route's raw message restored; 503 "not configured" restored; a 16-character secret accepted
- [ ] One `agent-verify.sh --codeql` on the last code commit, result here, docs-only commit, push

## Owner answers (asked once, 2026-12-08; they supersede the goal text)
1. **`?token=` on /api/health:** Bearer only; the two curl examples in `docs/RUNBOOKS.md` (:108, :318) and the
   route's hint move to the `Authorization: Bearer` header in the same commit.
2. **Secret-gated error text:** the HTTP outputs get fixed text too (/api/health authed diagnostics, /api/monitor/tick
   500, /api/quote `debug=sources` `pipeline.error`); the Telegram admin replies are left (a chat message, not an HTTP
   body; SEC-9 owns the bot's exposure).
3. **/api/swap:** left as it is (it already redacts through `sanitizeUpstreamError`); the sweep test names it as the
   one allowed exception.

## Evidence
(filled in as the work goes)

## Notes per commit (working record; the evidence above is the summary)
- **C1** failing first on `045f0e91`: 34 of 60 new tests fail (e.g. orders `null` → 500 "Cannot read properties of null
  (reading 'wallet')", kill-switch / dca-freeze / ui-version / api-keys / v1/swap / telegram `null` → thrown TypeError,
  quote and swap `{` → 502 parser text, rpc `{` → 500, orders PATCH over-cap → thrown BodyTooLargeError).
  CHANGED EXPECTATIONS (3, all stricter): rpc unparseable body 500 → 400 JSON-RPC -32700 (`route.rate-units.test.ts`);
  orders POST over-cap 500 → 413 and orders PATCH over-cap throw → 413 (`body-limit.routes.test.ts`); swap differential:
  the 16 not-JSON seeds 502 → 400 `Invalid JSON body`, every other seed still main's record (golden file untouched).
  Further read: `src/lib/cow-proxy.ts:278` `readRequestJson` is a second guarded reader (undefined on bad JSON, rethrows
  the cap error → 413); the CoW routes call it, not `req.json()`, so it stays.
- **C2** sites changed (fixed text per case, detail logged through `errorDetailForLog` = `sanitizeUpstreamError` + `forLog`):
  orders POST (signature catch, insert 23502, outer catch), orders GET (200 `error`), orders/[id] PATCH, executions (200),
  orders/stats, analytics (200), spender, quote (500 envelope, GET/POST 502 → `lib/quote-errors.ts`, sequencer 503 built
  from the chain id, `debug=sources` `pipeline.error`), health authed diagnostics, monitor/tick 500. Already fixed on main:
  log-swap (A110 listed it), `src/app/api/stats`, v1/swap, the CoW relay (`sanitizeCowError`), api-auth.
  Owner answer 2 applied to a site found after the question: `lib/api.ts` `rawDiagError`, the `debug=sources` per-source
  `error`, now a fixed case (`diagErrorCase`: auth / not configured / timeout / 429 / 5xx / no route / network / other).
  Left as they are: Telegram replies and /api/swap (owner), the tick's 200 body (monitor statuses; the owner scoped
  tick to its 500). Failing first on `045f0e91`: 22 tests fail (main's bodies carry the database text and the key, e.g.
  quote 502 `No valid quotes. 1inch: relation "public.swaps" does not exist (https://…?apikey=leak-…)`), plus
  `src/lib/error-text.test.ts` (its modules are new). CHANGED EXPECTATIONS (5, each pinned the leak; now the exact fixed
  text): orders-cancel (`db exploded`), orders-create.validation (`…failed: bad sig`), orders-ceilings (the 23502 column
  text), stats-read-signature (`Invalid supabaseUrl…`), api.diagnose (`toContain` raw → `toBe` the case).
  Clients: v1/v2 analytics and spender read `dashboard`/`spender` only; v1 timeline hides on any executions `error`, the
  v2 hook ignores it; `fetchUserOrders` still sees a truthy `error` (no "Sign to view" drop); createOrder shows the fixed
  text; useQuote shows the fixed text; `No valid quotes.` still starts both no-quote texts (check-route); the keeper
  fails open on any non-ok /api/quote and reads no text.
- **C2 mutant** (on `dd9f6dae`): spender's raw `err.message` restored → killed by the §2 sweep and by
  `error-text.routes.test.ts` (2 failed); file restored from git.
- **C3** `configuredSecret(NAME)` (lib/auth.ts): '' when unset, which verifyBearerToken refuses, so unset = the route's
  own wrong-token answer; one `console.error` per NAME per process. kill-switch, dca-freeze (POST, GET), ui-version,
  monitor/tick, monitor/heartbeat/admin: 401 `{"error":"unauthorized"}`; monitor/keepers: its own wrong-token answer,
  401 `{"error":"Unauthorized"}` + `no-store` (kept, not lowercased: same-as-wrong is the property). Proof of no work:
  unset-secret.routes.test.ts, no body read (`bodyUsed`), no KV call (recording proxy), none of dca-freeze / tick /
  heartbeat / keepers work functions, no cookie. Failing first on `045f0e91`: 15 of 73 fail, plus the v2 flow test (1
  of 6). CHANGED EXPECTATIONS (9, 503 → the wrong-token 401): kill-switch, dca-freeze ×2, ui-version, tick,
  heartbeat/admin, keepers route tests, body-limit.routes (tick), `src/app/v2/_enable/flow.test.ts` (found by the full
  suite after the first C3 commit, folded into C3 before any push; full suite on C3: 12755 passed, 0 failed).
  Client: the v2 `_enable` page now shows "Wrong secret." when UI_V2_ADMIN_SECRET is unset
  (its 503 text still covers the cookie secret's post-auth 503). The cron Worker and the daily report read no 503.
  Doc: `docs/TERASWAP-TECHNICAL-OVERVIEW.md` Layer 15 said "503 if secret not configured": updated.
