# fix/cow-order-still-open-and-followups (goal 203)

**Auditor required** (swap path). Base: origin/main 06e6f52f (merged in; branched from c0a67fb5, the merge of PR #815). Node 22.23.5.

- [x] R1 an open CoW order is not sold a second time · [x] R2 the sheet after the CoW choice ends · [x] R3 the route's own shortage
- [x] R4 tests · [x] R4 code · [x] captures (24) · [x] 380 sequences per interface · [x] agent-verify --codeql: PASS on 150d3a3e (14737 tests, codeql new 0)

**R1 measured.** The order lives up to 30 min (`validTo`); the poll stopped at 120 s and called that "expired", also for a fill whose
transaction CoW had not listed yet. No cancel path is reachable, so: the order is followed to CoW's own answer, kept in localStorage
across a reload, and holds back only the tokens it covers. Chain-aware: per wallet, chain and sold token.

**Sequences** (CoW orders open past the poll, limited balances; seeds 2030000+200, 2040000+120, 2050000+60): v2 363 requests, v1 388;
0 break the rule. Smallest gap without a Review or question: -0.0057% (limit 0.01%); from a Review -0.097%, as on main: it shows the
amount before our 0.1% fee (a later goal), and what is sent is exactly what was reviewed. 462 orders left open, 0 tokens sold twice, 0 "expired" while open.
Controls: without the hold 11 sold twice in 40 sequences per interface. 1 flag per interface is base-unit rounding (12 of 1 150 units).

## Feedback

### Edge case
- The split path has R3's defect too (`useSplitSwap.ts`): fixed in the same commit. A split chosen while CoW was pending passed the hold,
  and an unanswered submit was forgotten after three 404s: both fixed in cd9771f4.
- `cow.test.ts` expected "expired" at the poll's own deadline: that was the defect, it now expects "unknown".
- React 18's `useSyncExternalStore` missed the change back when the same render sets state (v2's lifecycle): `useOpenCowOrders` uses an effect.

### Concern (not changed)
- DCA and limit panels do not know of an open CoW order. A review already open in one tab is not held by an order signed in another.
- v1 leaves "Signing CoW order..." on screen after the signature (main too). After a reload the order's `swaps` row stays pending.
- A second exact approval for the same token replaces the allowance an open order needs.

## Feedback — goal 203b (fix/cow-order-still-open-and-followups, PR #824, after audit A136: blocked 0C/3H)

**Auditor required** (re-check scoped to this round's diff). origin/main 97d2d800 (PR #822, PR #819) merged in. Node 22.23.5.

- [x] R8 cycle 63b31fb1 · [x] R1 storage f7c910fe · [x] R2 clock b75dcb2c · [x] R3 chain test f4fc49bd · [x] R4 every button 43f75ce7
- [x] R5 unread balance 0804e150 · [x] R6 toast and bounds b08fb0ad + 31319227 · [x] R7 tests 609fb516 (8 of 8 mutants killed)
- [x] red on bf17244c's code: 42 of the 143 tests in this round's four test files (R3 under its mutant only) · [x] captures (32)
- [x] sequences, 450 hold + 350 rule per interface with our server's clock, 300 hold with no clock reading: 0 requests beyond the
  balance beside an open order (balance read and unread), 0 without the notice, 0 under PR #815's rule, 0 stuck, 0 records left
- [x] clock table, device -25 to +25 min: the hold ends 15 s after `validTo` (CoW answers), 75 s (our server only), 375 to 3 375 s (nothing)
- [x] check:circular: no new, 4 baselined (2 new on cddc177d) · [x] agent-verify --codeql: PASS on 3c87f02f; after it only this file changed

### Edge case
- R6 has two commits: the sequence re-run found the toast wrong after the card went over to another wallet (2 of 150); not amended.
- R4 also guards v1's transaction preview, both split reviews and `confirmSwap`, before anything is written to `swaps`.
- R5 changed one goal 203 test that pinned the old answer. One R7 test goes through R5 and is red on bf17244c.

### Concern (not changed)
- `scripts/agent-verify.sh` does not run `npm run check:circular` (CI does): R8's cycle reached PR #824 that way.
- An open order of the same symbol on another chain is not named in the toast (4 of 289). `valid()` does not bound `symbol`'s length.
- The split review's confirm has no card-level test. Another wallet's order ending is toasted on the card of the wallet now connected.
- Accepted, still open: S-7 (storage refused: the hold is gone after a reload) and S-9 (each tab polls on its own).
