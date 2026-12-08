# fix/api-errors-and-secrets (goal 143; **Auditor required**: auth gates and error bodies of the API routes)

Spec: `goals/143-details.md` (one section per commit), findings A110 P-3, P-4, P-6, P-7, P-11 and A85 SEC-7, SEC-16.
Base: origin/main `045f0e91` (PR #760). Node 22 first on PATH.

## Checklist
- [x] 0. This file (first commit)
- [x] 1. Malformed input is a 400 or 413, never a 500 (P-3) + the req.json() sweep
- [x] 2. No internal error text in a response (SEC-7, P-11) + the error-message sweep
- [x] 3. An unset secret answers like a wrong one (P-4)
- [x] 4. A weak secret counts as unset (P-6)
- [x] 5. One constant-time comparison, header only (SEC-16, P-7)
- [x] Mutants: one route's raw message restored; 503 "not configured" restored; a 16-character secret accepted (all killed)
- [x] One `agent-verify.sh --codeql` on the last code commit, result here, docs-only commit, push: RUN 1 RED ON CODEQL
  ONLY (a relabel of main's `auth.ts` alert, evidence 4); first pushed with the red quoted (`e857c195`), then
  SUPERSEDED by owner answer 4: a code fix (C6) and run 2
- [x] Owner answer 4 (asked after run 1): 6. Compare secrets at one fixed width, no hash (the CodeQL red's code fix)
- [x] Mutants for 6: HMAC restored; length field dropped; 1020-byte ceiling dropped (all killed)
- [x] Verify run 2, the one new run, on the last code commit (`35061b5a`): RESULT PASS; result here, docs-only commit, push

## Owner answers (asked once, 2026-12-08; they supersede the goal text)
1. **`?token=` on /api/health:** Bearer only; the two curl examples in `docs/RUNBOOKS.md` (:108, :318) and the
   route's hint move to the `Authorization: Bearer` header in the same commit.
2. **Secret-gated error text:** the HTTP outputs get fixed text too (/api/health authed diagnostics, /api/monitor/tick
   500, /api/quote `debug=sources` `pipeline.error`); the Telegram admin replies are left (a chat message, not an HTTP
   body; SEC-9 owns the bot's exposure).
3. **/api/swap:** left as it is (it already redacts through `sanitizeUpstreamError`); the sweep test names it as the
   one allowed exception.
4. **The verify-run-1 CodeQL red** (asked after run 1, 2026-12-08): "Fixed-width, no hash". secretMatches compares
   two fixed 1024-byte buffers (4-byte length + the UTF-8 value, zero-padded) with timingSafeEqual, no HMAC; a
   configured secret over 1020 bytes counts as unset, like a weak one. One new code commit, one new verify run.

## Evidence
1. **Findings** (every new test run on origin/main `045f0e91` first). P-3: `src/lib/body-limit.ts:99` readJsonObject (+ readJsonBody, `bodyTooLargeFrom` :57) at `orders/route.ts:190`, `orders/[id]/route.ts:105` and 12 more routes (14 read through them): 34 of 60 fail on main. SEC-7/P-11: `src/lib/sanitize-error.ts:38` errorDetailForLog, `src/lib/quote-errors.ts:38`: 22 fail on main.
   P-4: `src/lib/auth.ts:102` configuredSecret: 15 of 73 + 1 of 6 (v2 flow) fail. P-6: `src/lib/auth.ts:33-36` isWeakSecret: 34 of 99 fail. SEC-16/P-7: `src/lib/auth.ts:81` secretMatches, `validation.ts:53`, `health/route.ts:24`, `workers/monitor-tick-cron/src/auth.ts:32` + `index.ts:35`: 9 fail.
   C6 (owner answer 4, run 1's CodeQL red): `src/lib/auth.ts:19-52` one 1024-byte width, no hash, 1020-byte ceiling; `auth.test.ts:218`: 9 of 11 fail on main (the 2 that pass there are guards the mutants prove).
   Mutants, all killed: spender's raw message (2 fail), kill-switch's 503 "not configured" (3), a 16-character secret accepted (19); C6: HMAC restored (7), length field dropped (1), 1020-byte ceiling dropped (2). Already fixed on main, not redone: log-swap and src/app/api/stats error text, v1/swap, the CoW relay; api-keys already 401 when unset; validate-execution closed (404).
2. **Routes:** all 46 `route.ts` swept (route-sweep.test.ts §1 req.json + §2 error text; secret-compare.sweep.test.ts §5); 24 changed, listed per commit in the notes. Named exceptions: /api/swap (owner 3), the Telegram webhook (owner 2; its own constant-time compare), oracle-coverage's `token` (an ERC-20 address).
3. **Owner, BEFORE merge: confirm each production value has 32 characters or more (and at most 1020 bytes)** (I read none): KILL_SWITCH_SECRET, DCA_FREEZE_SECRET, UI_V2_ADMIN_SECRET, ADMIN_API_KEYS_SECRET, MONITOR_CRON_SECRET (Vercel + the Worker's wrangler secret), MONITOR_SECRET (Vercel + the daily-health-report repo secret), DEBUG_QUOTE_TOKEN, HEALTH_TOKEN.
   `?token=` callers (repo, workers, workflows incl. the daily health report, runbooks, scripts, e2e): only `docs/RUNBOOKS.md` :108 and :318 and the route's own hint; all now send `Authorization: Bearer`.
4. **Verify runs** (`scripts/agent-verify.sh --codeql`, `node -v` v22.23.5 both times, each started by the load gate with no other verify/CodeQL running):
   Run 1 on `08366076` (signed merge of origin/main `284d28a5`, PR #740, no overlap), 13:45:32Z, load `{ 4.80 9.22 7.60 }`: RESULT FAIL. Suite 12800/0, lint-delta +0/+0, tsc, build, v1-css, v1v2-parity 126, rpc-budget 36 PASS; **codeql FAIL** head 5, base 11, 1 new: `js/insufficient-password-hash` `src/lib/auth.ts:73`, main's `auth.ts:47` HMAC alert relabelled ("from a call to configuredSecret"). Code fix: C6 (owner answer 4).
   Run 2 on `35061b5a` (C6, the last code commit), 15:28:35Z, load `{ 3.62 3.17 2.32 }`: **RESULT PASS**. Suite 12806/0 (610 files), lint-delta +0/+0, tsc, build, v1-css, v1v2-parity 126, rpc-budget 36, **codeql PASS head 4, base 11, 0 new**. Base was origin/main `e3a45a74` (PR #763, GitHub Actions bumps only, no overlap; not merged).
   On both runs 6 `js/user-controlled-bypass` in orders POST (main :240/:249/:331) are gone with the conditions unchanged: CodeQL stops tracing the body at readJsonObject. That's lost coverage, not a fix (concern below).
   SHAs: code `35061b5a`, docs this commit. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/api-errors-and-secrets. NOT verified: production secret lengths; the Worker under wrangler (its own `tsc -p` needs @cloudflare/workers-types, not installed); Vercel / Cloudflare behaviour; CI.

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
- **C3 mutant** (on the first C3 commit): kill-switch's `if (!process.env.KILL_SWITCH_SECRET) → 503 'kill-switch not
  configured'` restored → killed (3 failed: unset-secret §3 kill-switch and its log-once case, kill-switch route test).
- **C4 secrets these helpers guard, by NAME** (listed before the change from every `verifyBearerToken` / `safeCompare`
  caller): KILL_SWITCH_SECRET, DCA_FREEZE_SECRET, UI_V2_ADMIN_SECRET, ADMIN_API_KEYS_SECRET, MONITOR_CRON_SECRET,
  MONITOR_SECRET, DEBUG_QUOTE_TOKEN, HEALTH_TOKEN. Not guarded by them, unchanged: TELEGRAM_WEBHOOK_SECRET (raw header
  compare), UI_V2_COOKIE_SECRET (an HMAC key), EXECUTOR_VALIDATION_SECRET (read by nothing).
- **C4** `isWeakSecret` (lib/auth.ts, `MIN_SECRET_LENGTH = 32`): under 32 characters, "undefined" or "null".
  `configuredSecret` returns '' for it (one `console.error` per NAME per process: "is too weak … counts as unset", never
  the value or its length); `verifyBearerToken` and `safeCompare` (validation.ts, configured side `b`) refuse it too, as
  defence in depth. The five direct env reads moved to `configuredSecret`: api-keys, quote `debug=sources`, health,
  monitor, monitor/alerts (all 12 guarded handlers now read through it). "undefined" and "null" are under 32 anyway: the
  named check documents intent, no test can tell it from the length rule. Tests: auth.test.ts (1/16/31 refused for the
  MATCHING token, 32/64 accepted; configuredSecret log once, as too weak, no value), validation.test.ts (same for
  safeCompare), unset-secret.routes.test.ts §4 (all 12 handlers: a weak secret with the matching token = the pinned
  wrong-token answer and exactly the wrong-token work; `fetch` and `net.Socket#connect` stubbed, so nothing can leave the
  process). Failing first on `045f0e91`: 34 of 99 fail. CHANGED EXPECTATION (1): `safeCompare('', '')` TRUE → FALSE.
  Fixtures under 32 characters lengthened in 18 test files (same suffix everywhere in a file: token and secret stay
  equal, wrong stays wrong; no assertion changed); the api-keys test's `@/lib/auth` mock made partial. `.env.example`:
  the 32-character minimum on each of the 8; the three stale "returns 503" lines; MONITOR_SECRET's route list (it named
  /api/monitor/status, which is public, and heartbeat/admin, which reads MONITOR_CRON_SECRET). Full suite: 12780 passed.
  On main, the quote §4 case let the weak token into the diagnostic: every outbound call hit the `fetch` stub
  (`rpcReachable: false` in its log); the socket guard was added after that run.
- **C4 mutant** (on `c7c63ab9`): `MIN_SECRET_LENGTH = 16` (a 16-character secret accepted) → killed (19 failed: every
  §4 route case, the log-once case, 5 auth.test cases, 1 validation.test case); file restored from git.
- **C5** `secretMatches` (lib/auth.ts) is the one comparison: both sides HMAC'd under the per-process key, then
  `timingSafeEqual` on 32 vs 32 bytes; `verifyBearerToken` parses the header and calls it; `safeCompare` delegates to
  it (its `a.length !== b.length` return is gone; no route calls it now). health, monitor, monitor/alerts →
  `verifyBearerToken(header, configuredSecret(NAME))`; health is Bearer only (`?token=` gets the public answer even
  when right) and its hint names the header; `docs/RUNBOOKS.md` :108 and :318 curl with `-H "Authorization: Bearer
  $HEALTH_TOKEN"` (owner answer 1). `?token=` callers searched before the change (repo, workers, workflows incl. the
  daily health report, runbooks, scripts, e2e): only those two curl lines and the route's own hint. Cron Worker:
  `workers/monitor-tick-cron/src/auth.ts` `bearerMatches` (unset or empty secret → refused; else HMAC-SHA256 under a
  random per-isolate key via Web Crypto, full-length XOR compare); `/_cron/trigger` uses it. Tests:
  health/route.auth.test.ts, secret-compare.sweep.test.ts (every route.ts: no safeCompare, no own timingSafeEqual but
  the Telegram webhook, the 8 NAMES only through configuredSecret into verifyBearerToken, no credential from the query
  but oracle-coverage's ERC-20 `token`; planted breaches caught; exceptions must stay real), auth.test.ts (safeCompare
  MACs both sides for shorter/longer values), monitor-tick-cron-worker.test.ts (Worker loaded by a computed path; fetch
  stubbed). Failing first on `045f0e91`: 9 C5 tests fail (health ×3, sweep ×2, auth ×1, Worker ×3: "Bearer undefined"
  with the secret unset triggered a tick on main). CHANGED EXPECTATION (1): the health hint pinned in
  unset-secret.routes.test.ts. Typecheck: root `tsc` clean; the Worker's own `tsc -p` needs
  `@cloudflare/workers-types`, not installed (not installed by me); `auth.ts` alone checks clean under ES2022 + DOM;
  `index.ts` (import + one awaited call) runs in the Worker test. Lint: one warning, `import/no-anonymous-default-export`
  on the Worker's `export default {`, which is on main unchanged. Full suite: 12800 passed, 0 failed.
  Left: the Telegram webhook keeps its own SHA-256 constant-time compare (TELEGRAM_WEBHOOK_SECRET is not one of the 8; the
  32-character rule on it could lock out a shorter production value); the Worker's scheduled tick still sends `Bearer
  ${env.MONITOR_CRON_SECRET}` when the secret is unset (the app refuses it as before; §5 named the comparison only).
- **C6** (owner answer 4, after verify run 1's CodeQL red) `secretMatches` writes both sides at `COMPARE_WIDTH` = 1024
  bytes (4-byte big-endian length, UTF-8 bytes, zeros) and calls `timingSafeEqual` on them; no HMAC, no key, no
  `createHmac`/`randomBytes` import. `MAX_SECRET_BYTES` = 1020: an expected secret over it is refused, never cut to
  fit (Buffer.copy would cut it silently, and a cut secret would accept any token sharing its first 1020 bytes and
  length); `configuredSecret` logs it once by NAME ("is longer than 1020 bytes and counts as unset") and returns ''; a
  presented token over 1020 bytes is refused (it cannot match). Every accept/refuse for a secret of 32 characters to
  1020 bytes is the HMAC version's. Docs: auth.ts and validation.ts comments, .env.example (the 8 secrets' lines),
  TERASWAP-TECHNICAL-OVERVIEW.md Layer 15 (it still said SHA-256 pre-hash). The Worker keeps its own Web Crypto HMAC +
  XOR compare (not in owner answer 4, not flagged by CodeQL). Tests (auth.test.ts, the CodeQL #1 block rewritten; 6
  CHANGED EXPECTATIONS marked in CAPITALS there: no key drawn, no MAC, 1024 vs 1024 where it was 32 vs 32, both module
  instances keyless): failing first on `045f0e91`: 9 of the 11 new or changed tests fail. The 2 that pass on main
  (a value vs the same value plus NUL bytes; a presented token over 1020 bytes) passed there because the HMAC already
  told those apart; they guard the new construction (mutants below). Lint and root `tsc` clean.

## Feedback for the Architect (verify run 1)

### Concern
- CodeQL's remote-flow tracking does not follow a request body through `readJsonBody` / `readJsonObject`
  (`src/lib/body-limit.ts`): the 6 `js/user-controlled-bypass` alerts of orders POST vanished on head with their
  conditions unchanged. The 14 routes that now read their body through these helpers (admin/api-keys, admin/dca-freeze,
  admin/kill-switch, admin/ui-version, log-activity, log-quote, log-swap, orders, orders/[id], quote, rpc, swap,
  telegram/webhook, v1/swap) may have lost other CodeQL coverage the same way. Not measured per query.
- `js/insufficient-password-hash` on `src/lib/auth.ts` exists on main (`:47`) and on head (`:73`, the one comparison);
  the agent-verify comparator counts the relabel as new. The HMAC under a per-process random key is a comparator, not
  credential storage (documented in auth.ts since CodeQL #1). How to treat the alert (keep and accept, or change the
  construction) is the owner's decision; I changed nothing to make the check pass.

### Edge case
- With one helper reading every secret by NAME, CodeQL now sees all 8 secrets reach the HMAC sink (main saw only
  ADMIN_API_KEYS_SECRET): more flows into the same pre-existing alert, no new sink.

## Feedback for the Architect (verify run 2)

### Concern
- Run 1's `js/insufficient-password-hash` concern above is resolved by C6 (owner answer 4): no hash left in the
  comparison, CodeQL head 4 / 0 new on run 2. The readJsonBody / readJsonObject coverage concern stands: run 2 still
  shows the 6 orders-POST `js/user-controlled-bypass` alerts gone with their conditions unchanged.

### Edge case
- A configured secret over 1020 bytes now counts as unset (refused, logged once by NAME). `.env.example`'s generation
  hints make 44 or 64 characters; I never read a production value, so the owner's length check (evidence 3) covers the
  upper bound too.
- The cron Worker keeps its own Web Crypto HMAC + full-length XOR compare (C5): not in owner answer 4 and not reported
  by CodeQL; two comparison constructions remain (app: fixed width; Worker: HMAC).

## Feedback for the Architect (reads against the goal's list, after run 2)

### Assumption that turned out wrong
- The goal names `src/lib/adapters/shared.ts` for `sanitizeUpstreamError`: it is in `src/lib/sanitize-error.ts:9`, and
  shared.ts never held it (`git log -S sanitizeUpstreamError -- src/lib/adapters/shared.ts` is empty). Further read:
  `src/lib/sanitize-error.ts` (C2's `errorDetailForLog` is built on it; /api/swap keeps calling it, owner answer 3).

### Checked against `src/app/api/CLAUDE.md`
- "Body cap first": all 13 other routes that read through readJsonBody / readJsonObject still call `bodySizeGuard`
  before the read, as on main (one call each). "Errors and upstream hosts": the C2 bodies are fixed text, the detail
  only in logs through errorDetailForLog. "Closed routes": validate-execution untouched (already 404 on main). The
  `api-hardening-guard` CI job's files all ran inside run 2's suite (12806 passed).

### Concern (pre-existing, not changed)
- `/api/swap` has no `bodySizeGuard`, on main or here: its cap is the header-only `Content-Length` check
  (`swap/route.ts:53-60`), which a chunked body without that header skips, and readJsonObject does not cap by itself
  (the streaming cap is bodySizeGuard's wrapper, `body-limit.ts:123-172`). CLAUDE.md's "Body cap first" asks for
  bodySizeGuard. Left: the goal forbids changing any limit, and owner answer 3 left /api/swap as it is.
