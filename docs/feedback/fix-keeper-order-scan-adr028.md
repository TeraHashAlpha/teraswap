# fix/keeper-order-scan-adr028 (goal 150, ADR-028)

Spec: `adr/ADR-028-keeper-order-scan.md` (Accepted 2026-11-30) and `goals/150-details.md` (binding, A to E) in the architect pack.
Base: origin/main `03308a89` (PR #737). Tables: `fix-keeper-order-scan-adr028.tables.md`.

## Checklist
- [ ] 1. Trust class, keeper and app, shared fixture (A)
- [ ] 2. Cycle loop and watchdog (B.1)
- [ ] 3. Trusted scan (B.2, B.3)
- [ ] 4. Untrusted scan, strikes, `unexecutable_token` (B.4)
- [ ] 5. Ready list, unchanged execution path, writes and reconcile (B.5, B.6)
- [ ] 6. Freeze read, read limits, streak pruning, cycle line, /health, alerts (B.7 to B.9)
- [ ] 7. API ceilings (C)
- [ ] 8. Tests and mutation proof (D); runbook section
- [ ] One `scripts/agent-verify.sh --codeql --keeper` run on the last code commit, result here, push

## Owner answers (asked once, 2026-11-30, before any code; they supersede the goal text)
1. **The registry cannot be listed.** `tokenUsdFeeds` is a mapping (`TeraSwapOrderExecutorV3.sol:229`); the chain answers only for a
   token you name. Answer: ask per token. Keeper: `tokenUsdFeeds(token)` for every distinct tokenIn of the active rows it read (through
   Multicall3, target only our executor), again every hour, once for a token not seen before; no answer yet = UNTRUSTED. API: asks the
   chain for the new order's own tokenIn; for the pool count it nominates the tokens of `src/config/dca-feed-registrations.json` and
   confirms each on-chain (1 h cache). The file never makes a token trusted; a token registered on-chain but missing from the file is
   counted as untrusted.
2. **Bounds under RPC errors.** D.1's "within 16 cycles" and "ceil(trusted/100) + 25 + execution" cannot hold with 2% failed calls
   (400 rows at 25 per cycle is exactly 16 cycles; B.3's retry of a failed chunk is up to 100 single calls). Answer: assert the literal
   numbers, but only over windows and cycles in which no RPC call failed; cycles with an error are measured and reported, not asserted.
3. **Visible text.** Adding `unexecutable_token` forces a sentence in `failed-reason.ts` (two tests require the UI map and the keeper
   list to have the same keys). Answer: all three texts as proposed.
   - 409 wallet: `This wallet already has 36 active orders on this network. Cancel one, or wait for one to finish, then try again.`
   - 409 pool: `Orders for tokens without a registered price feed are full on this network right now. Try later or pick a listed token.`
   - Failed reason: `The token or price feed of this order failed our on-chain check three times in a row, so the order was stopped. No funds moved.`
4. **Three additions, all accepted.** (a) Reconcile also covers a sent transaction whose receipt could not be read: the row is held and
   its receipt and events are checked first each cycle for up to 20 cycles, then an ops alert. (b) Rows whose expiry has passed are
   marked `expired` by one bulk write per cycle. (c) The 36 and 400 ceilings count rows in status `active` or `executing`.

## Evidence
(filled as the commits land)

## Further reads (beyond the goal's list)
- Architect pack: `audits/A88-pr714-findings.md`, `audits/A91-pr714-round2-findings.md`, `goals/150-keeper-order-scan-adr028.txt` (linted OK, 3865 bytes).
- Agent memory notes on PR #714's three rounds, on the quiet-machine verify and on asking once.
- PR #714's branch (`fix/keeper-active-orders-window`, read only for ideas): the commit list, the diff stat and the head of
  `executor-cycle.fixture.mjs` (the idea of loading the shipped `executor.js` from a temp copy).
- Repo: `contracts/order-engine/CLAUDE.md`, `schema.sql` (orders table, rate-limit function), `retry-policy.js`, `record-execution.js`,
  `backfill-execution.mjs` (head), `price-sources.js` (registry ABI), `alert.js` (`alertOps`), `idle-backoff.js`, `redact.test.mjs`
  (source guard), `viem-wrapped-errors.fixture.mjs`, `executor-paused-cycle.test.mjs`, `src/lib/order-engine/executor-feed-registry.ts`,
  `dca-floor-tier.ts`, `failed-reason.ts` and its test, `config.ts` (V3 chain list), `src/lib/chains/clients.ts` and `chainlink-feeds.ts`,
  `src/config/dca-feed-registrations.json`, `scripts/agent-verify.sh` (header and keeper check), `ci.yml` (keeper and Foundry jobs),
  `keeper-tests.yml`, `docs/DEPLOYMENTS.md` (V3 rows).
- A read-only sub-agent mapped how v1 and v2 show order errors and failed reasons (`supabase.ts:139-141`, `useOrderEngine.ts:1071-1083`,
  `dca-model.ts:215-231`, the callers of `failedOrderReason`).
