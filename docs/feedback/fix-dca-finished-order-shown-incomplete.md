# Feedback: fix/dca-finished-order-shown-incomplete (goal 154)

Goal: a finished DCA (the owner's USDC to ETHFI on Base, 3 buys, 2026-11-16) shown as "1 of 3 buys" with Cancel in v2 DCA >
Positions; Cancel then wrote `cancelled` over a server row that is `executed`, 3 of 3. Binding details:
`~/Desktop/teraswap-architect-pack/goals/154-details.md`. Branch from origin/main 847af721.

## Checklist
- [x] Tests first, failing on origin/main: 1 stale active copy heals (hook + v1 + v2, row and receipt agree), 2 local cancelled
      heals, 3 really cancelled stays cancelled 1 of 3, 4 Cancel on a stale copy asks nothing and sends nothing, 5 server unreachable
- [x] Fix 1: server row is the truth (load + every poll; finished rows through the public read when no read signature)
- [x] Fix 2: existing wrong copies heal on load
- [x] Fix 3: Cancel (and Cancel All) refresh first; finished: nothing asked, row updated, the owner's sentence
- [x] Fix 4: row and receipt agree
- [x] Item 5: what the owner's Cancel did
- [x] Screenshots before/after, v1 and v2
- [x] agent-verify --codeql ONCE on the last code commit; result here; push; compare link

## Owner answers (asked once, 2026-12-04 10:27 WET; they supersede the goal text)
1. Premise: the Architect's reading is half right (see Evidence 1). "Proceed": reconcile every stored order the server has not yet
   confirmed as finished, through the existing signed read when the session holds the read signature, else the existing PUBLIC
   finished-only read (`GET /api/orders?hashes=...&status=executed,cancelled,expired,failed`, no signature); no route change, no new
   prompt; Cancel and Cancel All check through that public read first.
2. Cancel on a finished order, "Status specific": toast title "Nothing to cancel"; body "This order had already completed." /
   "This order was already cancelled." / "This order had already expired." / "This order had already failed.", then
   "Nothing was signed or sent."
3. A row the server could not confirm: "Last known: 1 of 3 buys. Could not be refreshed." Status pill unchanged.
4. Cancel when the pre-cancel check cannot reach the server: go on to the existing review, as today.

## Evidence (goal 154, items 1-5)
1. Cause, measured on origin/main 847af721 (failing first: 14 failed / 2 passed of 16, e.g. `expected 'active 1 of 3' to be 'filled 3 of 3'`, useOrderEngine.finished-dca.test.ts:154): a stored copy was corrected ONLY by signed reads. With no read signature in the session (new tab, prompt refused) the load read (useOrderEngine.ts:636-641 on main) and the poll (:705) got [] and the stale copy was shown as fact; the poll tracked only locally live copies (:686-690), so after the local Cancel nothing asked again. The receipt had 3 fills because the executions read of a finished order is public.
2. Fix, shared (v1 needs it too, so src/lib and src/hooks): finished-orders.ts:44 applyServerRows, :80 keepCancelledCopies; supabase.ts:228 fetchFinishedOrders (the public finished-only read, no headers), :189 fetchActiveOrders `onFail`; useOrderEngine.ts:603 check (signed read, else the public read when there is no signature, else the row is marked), :738 heal on load, :793 tracks local `cancelled` copies too, :1170 / :1253 Cancel / Cancel All refresh first, :1531 `notRefreshed`; finished-copy.ts:11-43 the owner's sentences. v1: DCAPanel.tsx:202, LimitOrderPanel.tsx:116, ConditionalOrderPanel.tsx:112, OrderDashboard.tsx:58 :333, dca/DCAOrderCard.tsx:104, dca/MissionControlCard.tsx:164. v2: dca/DcaCard.tsx:487, dca/DcaOrdersList.tsx:135 :238, orders/OrdersTab.tsx:134 :236.
3. Item 5: the owner's Cancel sent a TRANSACTION (cancelOrder on V3 Base 0x686b…60a0, useOrderEngine.ts:1277-1283 on main), asked for zero signatures and made no PATCH (supabase.ts:229-231 on main returns false on the 401 list read), then wrote `cancelled` locally (:1305-1309 on main).
4. Screenshots: e2e/live-order-fills/finished-dca.pw.ts (local only) on production builds of both trees, no read signature, the wallet refusing; 28 PNG + 8 JSON in `~/ts-worktrees/dca-finished-order-shown-incomplete.logs/shots/` (not committed). Before, v1 and v2: (a) stale copy "ACTIVE, 1 of 3 buys" with Cancel (the review opens) beside "Fills 3/3 (100%)"; (b) copy cancelled while the order ran: "CANCELLED, 1 of 3 buys, REMOVE", receipt "Cancelled" with 3 fills, the owner's screen. After, v1 and v2, a and b: "COMPLETED, 3 of 3 buys", no Cancel, receipt "Completed" with 3 fills, 0 transactions, the same one refused read prompt as before.
5. CHANGED EXPECTATIONS: NONE (orders.test.tsx and orders-a11y.test.tsx got toast-provider stubs only, no assertion changed). Verify on ef77907e: PASS 11:23-11:33Z: suite 12512 passed 0 failed (594 files), lint-delta errors +0 warnings +0, tsc 0, build ok, v1-css ok, v1v2-parity 123/0, rpc-budget 36/0, codeql security-extended head 11 base 11 new 0 (pack 2.5.0, CLI 2.27.5). SHAs: code ef77907e; docs = the commit adding this section. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/dca-finished-order-shown-incomplete. NOT verified: production, a real wallet, CI, Cancel All in a browser.

## Decisions (inside the owner's answers)
- The public read runs only when the session has NO read signature (withReadAuth `onNoSignature`); "Could not be refreshed" comes only from an explicit read failure (`onFail`), never from a missing callback.
- A local `cancelled` copy keeps `cancelled` against a LIVE row (takes its count): confirmCancel writes it when the transaction is sent and the keeper never writes `cancelled` back. Against a finished row the server wins (fix 2).
- Heals through the public read are silent: no "DCA complete!" toast, no replayed trade log. The "Nothing to cancel" toast is wired in every v1 and v2 surface that offers Cancel.
- e2e spec: scenario b's setup PATCH (the removal message, first tab) is unmapped by the read-only PostgREST stub (postgrest-stub.ts:7); the stub check covers the new tab and the report lists the setup one. Receipt fill times there are the stub chain's block time.

## Findings (not fixed, outside scope)
- A Cancel without the session read signature leaves the server row live: cancelOrderInSupabase gives up on the 401 list read (supabase.ts:260 here) and no one writes `cancelled` (the keeper does not). The on-chain cancel still lands.

## Further reads (beyond the goal's list)
src/lib/order-engine/read-auth.ts, src/lib/secure-storage.ts, src/components/DCAPanel.tsx, LimitOrderPanel.tsx, ConditionalOrderPanel.tsx, dca/MissionControlCard.tsx, OrderCancelReviewModal.tsx, dca/SettlementReceiptModal.tsx, src/ui/v2/dca/ReceiptSheet.tsx, DcaCancelSheet.tsx, src/ui/v2/orders/OrdersTab.tsx, src/lib/dca/settlement-receipt.ts, src/lib/dca-launch.ts, src/app/page.tsx, src/ui/v2/shell/tab-paths.ts, src/test-utils/{fake-postgrest,orders-db-fixture,stub-chain-rpc}.ts, e2e/live-order-fills/{playwright.config,postgrest-stub,orders.pw}.ts, e2e/third-party-hosts/{rig,cow-flow}.ts.

# Round 2 (goal 154b, audit A115 blocked 0C/4H at 5ff37127)

Binding: `~/Desktop/teraswap-architect-pack/goals/154b-details.md` (R1 to R6); 154-details.md where 154b does not change it. Merged
origin/main first (a87311b9, ordinary signed merge, no conflict), then `npm ci`.

## Checklist (round 2)
- [x] R1 the store never loses an order: read-modify-write by id inside enqueueWrite; two-instance test, with and without the signature
- [x] R2 "Cancelled" is the chain's fact (load, poll, before a cancel review, 60 s after this tab's own cancel)
- [x] R3 Cancel All hook tests (only finished, mixed, finished-read unreachable)
- [x] R4 the label tested on DCAOrderCard, OrderDashboard, DcaHistoryRow, OrdersTab
- [x] R5 4 s deadline, busy state, clicks ignored while a pre-cancel read is in flight
- [x] R6 S-6 address/chain changed after the await, S-7 asked hashes only, M16, M29 to M33
- [ ] Screenshots v1 and v2: cancel never mined; cancel mined with a live row
- [ ] agent-verify --codeql ONCE on the last code commit; result here; push; compare link

## Owner answers, round 2 (asked once, 2026-12-04 14:3x WET; they supersede the goal text)
1. Chain records that count as "cancelled": the hash flag AND the nonce. v2: `cancelledOrders[hash]` or `order.nonce <
   invalidatedNonces[owner]`; v3: `cancelledOrders[hash]`, and for non-DCA also `isNonceUsed(owner, nonce)` (also set by a fill).
   One eth_call per chain (Multicall3 through /api/rpc).
2. No read signature: a locally cancelled copy is checked on the chain too (once per load). Cancelled there: Cancelled. Not
   cancelled, or the read failed: shown live (`active`), count labelled "Last known: N of M buys. Could not be refreshed.", Cancel offered.
3. A cancel this tab just sent: trust the copy, then read the chain ONCE for it 60 s after the wallet returned the hash (not at the
   next 10 s poll). Cancelled on chain: stays Cancelled. Not cancelled, or the read failed: the row goes live again with Cancel
   offered, as in R2.1. No further read for it this session; the next load reads once as usual.
4. The load-time chain read has the same 4 s deadline as the pre-cancel reads.

## Notes as I go (round 2)
- R2 CHANGED EXPECTATIONS (in CAPITALS in the test files too): `finished-orders.test.ts` "a copy cancelled here keeps `cancelled`
  over a LIVE row ONLY WHEN THE CHAIN CONFIRMED IT" and "the signed list at load ... ONLY WHEN THE CHAIN CONFIRMED IT" (round 1 kept
  it on the copy's word); `useOrderEngine.finished-dca.test.ts` "a copy cancelled here while its row is still live": both cases now
  run with the chain's flag set and are titled "ONLY BECAUSE THE CHAIN SAYS CANCELLED". The other R2 cases are new.
- R2 test harness, no assertion changed: `useOrderEngine.test.ts` and `useOrderEngine.v3-only-chain.test.ts` stub every I/O call of
  `@/lib/order-engine`; the new chain read is one more, stubbed there as "live on chain" (so a cancel opens its review as before).
  Unstubbed, the first cancel case waited the 4 s deadline on a real `/api/rpc` call (fake timers in v3-only-chain: forever), timed
  out at 5 s, and the leaked `act()` failed the next 42 / 12 cases with `result.current` null.
- rpc-budget: 36/36 unchanged. No budgeted state holds a copy cancelled here or presses Cancel, so R2 adds 0 there. Otherwise: at
  most one eth_call per chain per load (only when a copy cancelled here faces a live row, or has no finished row and no read
  signature), one per chain per Cancel / Cancel All click, and one per chain 60 s after this tab's own cancel.
- R3: the audit's M10/M11 texts predate R2's `Promise.all` (server and chain read in parallel); the mutants run in their adapted
  form, same intent (no server read in Cancel All; finished copies kept in the plan). Cancel All's v3 DCA leg sends no `chainId`
  to writeContract (unchanged code, the single cancel does); the new test pins address and function only.
- R4: a v1 test file may not even NAME the v2 tree in a comment (isolation.test.ts is a text match on `ui/v2`).
- R5: the busy state is `disabled` + `aria-busy` on the clicked control only (no text, v2 Button's own disabled style, v1
  `disabled:opacity-50`, a class v1 already uses); 8 controls: v1 DCADashboard Cancel All + MissionControlCard, LimitOrderPanel
  Cancel All + card, ConditionalOrderPanel card, OrderDashboard Cancel All + card; v2 DcaOrdersList Cancel All + position card,
  OrdersTab Cancel All + row. Any Cancel / Cancel All click while a check is in flight is ignored by the hook (a ref, not the UI).
  The v2 test fake engine (`dca-engine-fake.tsx`) gained `cancelChecking` (null by default). A late server answer is dropped:
  the review already opened, and the poll reads the row again.
- R6: S-6 is checked after the pre-cancel reads in Cancel and Cancel All against refs of the wallet and chain as they are now
  (the closure holds the click's). S-7 filters in `fetchFinishedOrders` (supabase.ts, client side), so the poll's public read
  and the pre-cancel read both keep only rows of hashes they asked about (case ignored). The hook test's wagmi mock now reads
  `h.wallet` (address, chainId) so a case can switch them; the v2 fake engine gained `alreadyFinished` (Cancel answers as the
  real hook does for a finished order). M32 (v2 DcaCard toast) is killed by `dca-finished-order.test.tsx` case 4.
