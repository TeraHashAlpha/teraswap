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

**Auditor required** (re-check scoped to this round's diff). origin/main 7fab27c7 (PR #823) merged in as cddc177d. Node 22.23.5.

- [ ] R8 import cycle · [ ] R1 ended records leave the storage · [ ] R2 the hold and the device clock · [ ] R3 chain filter test
- [ ] R4 hold checked at every button · [ ] R5 hold while the balance is unread · [ ] R6 toast and `valid()` bounds · [ ] R7 tests
- [ ] sequences (300+ per interface, balance read and unread) · [ ] clock table · [ ] captures · [ ] check:circular · [ ] agent-verify --codeql
