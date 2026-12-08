# fix/api-errors-and-secrets (goal 143; **Auditor required**: auth gates and error bodies of the API routes)

Spec: `goals/143-details.md` (one section per commit), findings A110 P-3, P-4, P-6, P-7, P-11 and A85 SEC-7, SEC-16.
Base: origin/main `045f0e91` (PR #760). Node 22 first on PATH.

## Checklist
- [ ] 0. This file (first commit)
- [x] 1. Malformed input is a 400 or 413, never a 500 (P-3) + the req.json() sweep
- [ ] 2. No internal error text in a response (SEC-7, P-11) + the error-message sweep
- [ ] 3. An unset secret answers like a wrong one (P-4)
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
