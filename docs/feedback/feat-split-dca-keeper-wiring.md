# Feedback: feat/split-dca-keeper-wiring (goal 158: Split DCA, the coordinator wired into the keeper)

Branch cut from origin/main `e3a45a74` in its own worktree. Specification: the goal text and
`goals/158-details.md` (BINDING, A to G) of the architect pack; SPEC-BASKET-DCA §4, §4a, §5, §6, §10, §11;
ADR-027; ADR-028. Tables are in `feat-split-dca-keeper-wiring.evidence.md` beside this file.

## Checklist
- [x] 1. The duty list (details A): evidence §1, written before any code.
- [ ] 2. The database adapter and the missing-tables state (C).
- [ ] 3. The basket step of the cycle: read, in flight, clock, time limits, prices, order of work (B.3 to B.8).
- [ ] 4. Legs kept out of the scan and the pre-lock check (B.1, B.2).
- [ ] 5. Capability, scan line, /health, alerts (D); the audit carry-over R2-1 to R2-4 (E).
- [ ] 6. Tests and mutants (F); runbook section for the new line, fields, alerts and the deploy order.
- [ ] Mutation tool; keeper suite by hand on Node 20 and 22; gitleaks on the branch; load-gate self-test.
- [ ] ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit; result here; docs commit; push.

## Owner answers (asked once, 2026-12-08; they supersede the goal text)
1. `keeper_runtime_config.basket_capable` exists nowhere. Added to the unapplied migration
   `20261116120000_baskets_split_dca.sql` and its `schema.sql` copy, so the column exists exactly when the basket
   tables do. The keeper writes it only after both tables answered; the boot upsert of the cap is unchanged.
2. The stable leg's `bandAdd` (the feed's deviation threshold, SPEC §4a) has no config source. It goes in the
   keeper's own feed table (`price-sources.js` CHAINLINK_USD_FEED_BY_CHAIN): `deviationBps: 30` on Base USDT and
   DAI, pinned by a test to SPEC §4a. maxStaleness is read on-chain (`tokenUsdFeeds`). A stable with no
   `deviationBps` has no own-feed price: the quorum price with bandAdd 0 decides (the SPEC's else branch).
3. `orders.basket_id` is read only from rows the keeper already fetches with `select=*` (scan pages, path rows,
   the leg rows fetched by order hash). No orders request names it: the orders guard stays green and strict.
   The one orders column the guard cannot see is `basket_id`; a test pins that.
4. Leg hashes come from baskets with `status = active` OR `created_at` within the last 91 days (orders expire
   within 90): every basket whose legs can still be live. Only active baskets are decided. Still one read.

## Evidence (filled at the end; at most 25 lines, tables in the evidence file)
1. Duty table: evidence §1.
