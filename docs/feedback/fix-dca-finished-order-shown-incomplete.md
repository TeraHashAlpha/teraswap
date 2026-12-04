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
- [x] Screenshots v1 and v2: cancel never mined; cancel mined with a live row
- [x] agent-verify --codeql ONCE on the last code commit; result here; push; compare link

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
- Harness changes with no assertion changed (R1): `useOrderEngine.save-ordering.test.ts`'s `secureGet` mock now returns the
  stored value (persistOrderChanges reads before it writes); `src/test-utils/finished-dca-fixture.ts` gained `advance` (additive).
- Commit 6 (4a893542) is outside the goal's five: the browser spec of evidence 4 (local only, e2e is outside tsc and CI). It is the
  last code commit, the one the verify ran on.
- Evidence 4, seen and left: d shows Cancelled WITH the owner's label "Last known: 1 of 3 buys. Could not be refreshed." (no read
  signature, so the count is the copy's; round 1's rule, no new text). d's "View receipt" says "Could not build the settlement
  receipt": the executions read of a LIVE row needs the read signature (src/app/api/orders/[id]/executions/route.ts:78, A87b), an
  API route this round may not touch (same family as "Sign to view", not in this round).
- Evidence 3 ran the audit's probe from `~/ts-worktrees/audit-a115.logs/probes/` (not in the repo) in ~/ts-worktrees/dca-finished-base,
  moved from 847af721 to origin/main 4bc9967e (lockfile unchanged between them), and in this worktree; both copies removed after.

## Further reads (round 2, beyond the goal's list)
src/lib/order-engine/config.ts (resolveSigningExecutor), src/components/DCAPanel.tsx, dca/DCADashboard.tsx, dca/MissionControlCard.tsx,
src/ui/v2/dca/DcaCard.tsx, DcaOrdersList.tsx, dca-engine-fake.tsx, positions-fixtures.ts, src/test-utils/finished-dca-fixture.ts,
src/app/api/orders/[id]/executions/route.ts (read only), e2e/live-order-fills/{finished-dca.pw.ts,playwright.config.ts},
e2e/third-party-hosts/cow-flow.ts, scripts/agent-verify.sh (lint-delta), src/ui/v2/isolation.test.ts, vitest.config.ts,
tsconfig.json, the A115 audit's probes and c4.js (~/ts-worktrees/audit-a115.logs/probes/).

## Evidence (goal 154b, round 2, items 1-5)
1. Findings (U = src/hooks/useOrderEngine.ts at 4a893542; T = useOrderEngine.finished-dca.test.ts; logs in `~/ts-worktrees/dca-finished-order-shown-incomplete.logs/r2/`). S-1 U:312 persistOrderChanges (read-modify-write by id inside enqueueWrite), T:370, failing first at ef77907e 4/4 (r1-at-ef.log). S-2 chain-cancelled.ts:77, U:701 askChain, :745 decideCancelled, :755 trustOwnCancel; T:432, chain-cancelled.test.ts, dca-finished-order.test.tsx R2 (v1, v2); at ef77907e 18 of 20 fail (r2-at-ef.log); R2-M1..M10 KILLED (mutants-r2.txt). S-3 T:576; M10, M11 (adapted to R2's Promise.all) and R2-M11 KILLED. S-4 src/components/finished-order-labels.test.tsx, src/ui/v2/orders/finished-order-labels.test.tsx; M22, M24, M26, M27 KILLED (mutants-r34.txt). S-5 U:845 withDeadline(fetchFinishedOrders, 4 s), U:828 beginCancelCheck; T:659 (server after 5 s, 30 s, never; chain never; Cancel All never), src/components/cancel-controls.test.tsx, src/ui/v2/orders/cancel-controls.test.tsx; failing first 7/7 (r5-at-ef.log); R5-M1..M16 KILLED (M16 survived the first run; the DCADashboard case was added, then KILLED). S-6 U:824 stillCurrent, checked U:1411 (Cancel), :1504 (Cancel All); T:763 (4 cases); failing first 4/4; S6a/b/c KILLED. S-7 supabase.ts:245; finished-orders.test.ts "[R6, A115 S-7]"; failing first 1/1; KILLED. S-8 M16 T:802; M29-M31 src/components/cancel-controls.test.tsx; M32 dca-finished-order.test.tsx case 4; M33 src/ui/v2/orders/cancel-controls.test.tsx: all KILLED with the audit's own mutant texts (mutants-r6.txt, r6-at-ef.log).
2. R2, where the chain records a cancelled order: v2 contracts/order-engine/TeraSwapOrderExecutor.sol `cancelledOrders[hash]` (set :579, checked :411) or `order.nonce < invalidatedNonces[owner]` (set :592, checked :431); v3 TeraSwapOrderExecutorV3.sol `cancelledOrders[hash]` (set :639, checked :453), non-DCA also `isNonceUsed` (:661; set :650 and by a fill :499, checked :377). ABI: abi.ts:81-87 `invalidatedNonces`, :95-101 `cancelledOrders` (v2); :265-281 `cancelledOrders`, `isNonceUsed` (v3, added). One Multicall3 eth_call per chain through /api/rpc. rpc-budget 36/36, +0 in every budgeted state; otherwise at most 1 eth_call per chain per load (only a copy cancelled here facing a live row, or with no finished row and no read signature), 1 per chain per Cancel / Cancel All click, 1 per chain 60 s after this tab's own cancel.
3. Cancel differential: the audit's own probe (A115 hook.probe.test.ts check 4, unchanged, run from src/zz-a115 and removed after) on origin/main 4bc9967e and on 3afe71dc (the app code of 4a893542): 14 live-order cases (Cancel of each of 5 live orders, v2 and v3, DCA and Limit, x2 read-auth states; Cancel All, 2 order sets x2) give the same plan and the same wallet calls (address, function, args, chainId, typed-data domain and message), once the fixture's wall-clock expiry is masked (fixture.ts:18 `Date.now() + 30 d`; the runs were 15 s apart; no other field differs). Degraded pre-cancel read: main opens the review at ~24 ms whatever the server does (it has no pre-read); the branch: 500, offline and 8 wrong bodies (an executed row of another hash included) ~25 ms, slow 5 s and 30 s at 4021 / 4023 ms, never at 4 s.
4. Screenshots: e2e/live-order-fills/finished-dca.pw.ts scenarios c and d (new, local only) on a production build of 3afe71dc's app code (the 4 DCA build vars; 4a893542 changes only the spec), 8/8 passed with a and b rerun as in round 1. The first tab confirms Cancel (the stub wallet returns the hash), the row stays live at 1 of 3, a new tab with no read signature and every prompt refused; the stub chain answers `cancelledOrders[hash]` in the app's Multicall3 eth_call. c, never mined (flag false), v1 and v2: "ACTIVE", "Last known: 1 of 3 buys. Could not be refreshed.", Cancel offered and pressed: the review opens, not confirmed; 2 chain reads (the load, the click). d, mined (flag true): "CANCELLED", Remove, no Cancel; 1 chain read. Both: the one refused read prompt as before, 0 transactions in the new tab. 30 PNG + 8 JSON in `~/ts-worktrees/dca-finished-order-shown-incomplete.logs/r2/shots/` (not committed), e.g. `after-v1-c-2-new-tab-row-still-live.png`, `after-v2-d-2-new-tab-row-still-live.png`.
5. CHANGED EXPECTATIONS (round 2): R2's only, in CAPITALS in the test files and in the notes above (finished-orders.test.ts x2; useOrderEngine.finished-dca.test.ts "a copy cancelled here while its row is still live" x2); every other changed test file has new cases or harness changes only (notes above). Verify: `scripts/agent-verify.sh --codeql` ONCE on 4a893542, 15:45:10Z to 15:53:47Z, started at load 1.88 (awk `$2+0 < 10`, tested first: 15.66 WAIT, 9.5 GO): PASS, suite 12690 passed 0 failed (601 files), lint-delta errors +0 warnings +0 (87/87), tsc 0, build ok, v1-css ok, v1v2-parity 123/0, rpc-budget 36/0, codeql security-extended head 11 base 11 new 0 (pack 2.5.0, CLI 2.27.5). SHAs: code 4a893542 (round 2: b774ea5a R1, 4bfd2d0c R2, dcfa03b6 R3+R4, 49135bc2 R5, 3afe71dc R6, 4a893542 evidence spec); docs = the commit adding this section. diff --stat ef77907e..4a893542: 195 files, +20723 -907, of which the origin/main merge a87311b9 brings 166 files, +18524 -812; the round's own a87311b9..4a893542: 30 files, +2199 -95. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/dca-finished-order-shown-incomplete. NOT verified: production, a real wallet, a real chain (the executor reads ran on stubs: vitest fakes, the e2e JSON-RPC stub), CI, Cancel All and the busy state in a browser, the 60 s own-cancel read in a browser.

# Round 3 (goal 154c, audit A115b blocked 0C/4H at a8ab81bc)

Binding: `~/Desktop/teraswap-architect-pack/goals/154c-details.md` (T1 to T5); 154b and 154 where 154c does not change them.
`git merge origin/main`: "Already up to date" (origin/main 4bc9967e was merged at a87311b9). `npm ci`: exit 0.

## Checklist (round 3)
- [x] Before code: the id list and the store-writer list (below; evidence 1)
- [x] T1 one order = one stored copy, by orderHash (lower case); duplicates healed on load; fixtures with different ids
- [x] T2 the cancelled mark is never lost (reopen is display only); reloads without re-planting
- [x] T3 nothing of wallet A under wallet B (owner filter; own-cancel timers do nothing after a wallet or chain change)
- [x] T4 the pre-cancel fresh read, tested with and without the read signature (kills B6)
- [x] T5 R2-6 reopen right after the 60 s check (kills B12); R2-7 rpc-budget with a cancelled copy against a live row
- [x] agent-verify --codeql ONCE on the last code commit; result here; push; compare link

## Round 3 lists, made before any code (U = src/hooks/useOrderEngine.ts at 4a893542; evidence 1)
Where the hook compares, finds, merges or removes orders by `id`, and whether it must become orderHash:
- U:321-327 persistOrderChanges `byId` / `removals.has(o.id)` / `byId.get(o.id)`: MUST (R2-1's cause: a local copy and its row are two ids).
- U:592 `storedByIdRef`, filled U:926, read and set U:977-978, deleted U:983 (the save record): MUST.
- U:593 `removedIdsRef`, U:981-983 removals handed to persist, U:1775 added by removeOrder: MUST (the store's removal). The dismissed
  list `teraswap_dismissed_orders` (U:352-361, U:1773) stays by id: it is REMOVE's own record, and REMOVE's behaviour is not this round's.
- U:933-934 load merge-guard (`seen` of prev ids, local copies whose id is not seen): MUST.
- U:946, U:1813 `remote.filter(o => !dismissed.includes(o.id))`: stays id (the dismissed list, as above; R2-5 is not in this round).
- U:1366-1370, U:1380-1384 confirmOrder `o.id === orderId`: stays id. The copy is made there with a fresh crypto.randomUUID, and no read
  tracks a `signing` copy (trackedHashesKey U:1021), so nothing can replace its id before these two maps.
- U:1398 cancelOrder `orders.find(o => o.id === orderId)`: stays id. The screens pass the clicked row's id, from this same list (no
  screen change is allowed); after T1 the list holds one copy per hash.
- U:1650-1654 confirmCancel (one order) `o.id === orderId`: MUST. Under T1 a read that sees the row gives the copy the row's id, which
  can happen between the review and Confirm.
- U:1742-1747 confirmCancel (Cancel All) `affectedIds.has(o.id)`: MUST, same reason.
- U:1763, U:1776 removeOrder find/filter of the clicked row: stay id (the screen's id; one copy per hash); its store removal: MUST (above).
- Not comparisons: U:661 the fill event's `orderId: f.id`, U:1407 / U:1499 `beginCancelCheck` (the key the screen compares with its own
  row's id), every `setLatestEvent({ orderId })`: stay.
- lib/order-engine/finished-orders.ts already matches by order_hash: applyServerRows :53-57, keepCancelledCopies :95-97,
  cancelledAgainstLive :101-103 (T1 adds: the row's id replaces the copy's id there).
Every place that writes the store (`teraswap_orders_v4`; no other module names the key):
- U:281-285 saveOrders (whole list): only the one-time v3 to v4 migration (U:239) and tests.
- U:312-333 persistOrderChanges (read-modify-write inside enqueueWrite and the Web Lock): called only by the save effect U:967-985.
- The save effect U:967-985 writes after any `orders` change once the load has run, so every setOrders is a store write: U:659
  applyRows (poll, public reads, pre-cancel read), U:728 reopen, U:742 markCancelled, U:907 no wallet (`[]`, before load: never
  written), U:931 load, U:951 signed load, U:1231 / U:1366 / U:1380 confirmOrder, U:1650 / U:1743 confirmCancel, U:1762 removeOrder,
  U:1815 requestOrdersReadAuth.

## Notes as I go (round 3)
- T1 decisions: the store key is `orderStoreKey` (hash, lower case; `id:<id>` only for a copy with no hash, none written today). A
  store already holding two copies of one hash keeps the FIRST stored (round 2 wrote the row's copy first), carries a `cancelled`
  mark either copy held (T2), and is written back as one; a read that sees the row then gives the copy the row's id
  (finished-orders.ts:70). The dismissed list stays by id (REMOVE's own record; R2-5 not in this round).
- T1 fixture: `localIdOf` gives every planted copy its own id (the row's id with its first 8 characters replaced); the hook tests
  name an order by hash (`pick`, `storedCopy`), and both throw on a second copy, so every case also checks one copy and one row.
  The v2 render test finds the row by either id and throws on two. useOrderEngine.v3-only-chain.test.ts: its Base and Arbitrum
  rows shared one order hash (impossible: the EIP-712 hash covers the chain id), so the Base row got its own; no assertion changed.
  e2e/live-order-fills/finished-dca.pw.ts plants no pair (its copy comes from the app's own signed load): unchanged.
- T2 is enforced where the store is written (persistOrderChanges), so it holds for every writer: a reopen, the signed load's live
  row, another tab's older copy. The mark gives way only to filled, expired, error (the server finished it) or a new cancel.
- T2 test trap: "a reload before mining" PASSED on the unfixed code at first. A reopen's save effect can run after the assertion
  read the store (a false pass); the T2 cases now let React's effects run (`act`) before flushing the write queue, and then fail
  on the unfixed code as they should (t2-failing-first-at-f89e9721.log). Seen and fixed in the test before any code change.
- T3 rule (`actsOn`): a flow acts on a copy only when the flow's wallet is the one connected now and the copy is not recorded as
  another wallet's (`order.owner`; production rows always carry it, the keeper builds the struct from order_data; older test
  mocks have `order_data: {}`, so a copy with no owner counts as the wallet's own). `check` also stops when the wallet changed
  while its reads were out. The own-cancel timer, after a wallet or chain change, does nothing, drops its trust and forgets the
  earlier answer: back on the wallet before the minute the trust still holds (the timer reads at the minute, on that wallet);
  after it, the wallet's own load or poll reads once.
- T5 R2-7: the rpc-budget harness gained `runOrdersScenario` (scenarios.tsx); the per-tab states and budgets are untouched. The
  wallet refuses every prompt (wagmi mock `signTypedDataError`); signed = a read signature already cached in the session.
- Probes and mutants were run from copies outside the repo (src/zz-a115b, moved back out after); both worktrees clean.

### Concern
- P-1 (not this round) now has one more consequence: A's leftover copies under B are never asked about on the chain, including
  the pre-cancel read, so a Cancel pressed under B on A's leftover LIVE copy opens its review as on main (B's transaction would
  revert NotOwner). Refusing a cancel of another wallet's order belongs with P-1.
- R2-7: "one chain read per load" is held by two things at once, the reopen (no cancelled copy left to ask about) and the
  once-per-load memory; removing either alone changes no count (the single mutant survives). The case catches both removed.

## Further reads (round 3, beyond the goal's list)
src/hooks/useOrderEngine.{save-ordering,v3-only-chain}.test.ts, src/lib/order-engine/finished-orders.test.ts, read-auth.ts,
src/app/api/orders/{route.ts,order-read-columns.ts} (read only), src/lib/chains/clients.ts, src/test-utils/rpc-harness.ts,
src/ui/v2/__tests__/rpc-budget/*, src/ui/v2/orders/OrdersTab.tsx, src/components/{OrderDashboard,ToastProvider}.tsx,
src/lib/order-engine/config.ts (ORDER_POLL_INTERVAL_MS), node_modules/@wagmi/core connectors/mock.js, scripts/agent-verify.sh,
the A115b mutant driver (mutants2.py) and probes (hook.r1, hook.r2, fixture), the A115 probe (hook.probe check 4).

## Evidence (goal 154c, round 3, items 1-5; U = src/hooks/useOrderEngine.ts at aefac72d, T = useOrderEngine.finished-dca.test.ts, logs `~/ts-worktrees/dca-finished-order-shown-incomplete.logs/r3/`)
1. Lists: "Round 3 lists, made before any code" above (2ec9ede2). Every MUST there is by `orderStoreKey` now (U:293); every "stays" is unchanged.
2. R2-1: U:293 key, U:355 persistOrderChanges, U:309 + U:1021 the heal at load, U:1753 / U:1847 / U:1881 cancel marks and REMOVE's store removal, finished-orders.ts:70 the row's id; T:965 (signed load then a new tab: 1 copy, 1 row, Cancel All 1 tx; the heal signed and unsigned; Confirm after the id changed), save-ordering.test.ts:180; failing-first 11 of 11 at 4a893542 (t1-at-4a89.log). At 4a893542's code 32 of 123 round-3 tests fail, round 2's own cases among them once a copy and its row have two ids (round3-tests-at-4a893542-code.log).
   R2-2: U:371 (U:301 the statuses that end a mark); T:640 (the 60 s check then mined then reload; a reload before mining; a failed read then reload; each reload signed and unsigned, nothing re-planted), save-ordering.test.ts:203-228; failing-first 10 of 10 at f89e9721 (T1 only; R2-2's code as at 4a893542).
   R2-3: U:748 `actsOn` in askChain U:782, reopen U:816, decideCancelled U:832, check U:887-898; the timer U:846-861; T:1050 (under B: 0 chain reads for A's order, no row of A offered, 0 transactions; back on A before and after the minute; a chain change); failing-first 3 of 4 at 6954e60c (the chain-change case passes on both: it pins one read).
   R2-4: T:537 (T4, with and without the signature), killed by B6 (U:1510 not fresh: mutant-B6.log, 2 of 2). R2-6: T:607, killed by B12 (U:864: mutant-B12.log). R2-7: rpc-budget/cancelled-copy.test.tsx (v1, v2, signed, unsigned): one eth_call on Base at load (4 vs 3), the minute equal to the control (6 polls, 0 on Base); single mutant "no once-per-load memory" survives (see Concern), the combined one (+ B1, B2, B11) is killed 4 of 4 (mutant-R27-read-every-tick.log).
3. Cancel differential: the Auditor's hook.r1.probe check 4 (A115b's run of the A115 differential, unchanged) on origin/main 4bc9967e (~/ts-worktrees/dca-finished-base) and on aefac72d: 14 of 14 identical (the plan, every signature, transaction and switch with its arguments; expiry masked, it comes from the clock), and 14 of 14 identical to A115b's round-2 records. The row's label after the cancel differs from main as in round 2 (the probe's /api/rpc answers 404: a failed read).
4. A115b hook.r2.probe check 1 on aefac72d: two and three tabs, cached and denied: X and Y both kept, one copy each (as round 2). Real ids, v3 DCA, v2 Limit, v3 Limit: ONE stored copy after the signed load (round 2: two) and ONE, cancelled, after Cancel All (round 2: a second copy left active). remove-vs-heal as round 2 (R2-5).
5. CHANGED EXPECTATIONS: T:471 (THE STORED COPY STAYS CANCELLED; its reload is no longer re-planted); finished-orders.test.ts:42 (A FILL IS REPORTED UNDER THE ROW'S ID). Verify on aefac72d: PASS 18:56Z-19:06Z (load1 7.69 at the start, gate tested with 15.66 and 9.5 first): suite 12724 passed 0 failed (602 files), lint-delta errors +0 warnings +0, tsc 0, build ok, v1-css ok, v1v2-parity 123/0, rpc-budget 40/0 (4 files), codeql security-extended head 11 base 11 new 0 (pack 2.5.0, CLI 2.27.5). Code aefac72d, docs: the commit that adds this line (its SHA is in the report). `git diff --stat 4a893542..aefac72d`: 11 files, +960 -165. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/dca-finished-order-shown-incomplete. NOT verified: a real browser, wallet or chain; Cancel under B of A's leftover live copy (P-1); the e2e spec (not rerun this round).
