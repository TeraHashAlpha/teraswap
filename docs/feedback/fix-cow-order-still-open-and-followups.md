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

- [x] R8 import cycle 63b31fb1 · [x] R1 ended records leave the storage f7c910fe · [x] R2 the hold and the device clock b75dcb2c
- [x] R3 chain filter test f4fc49bd · [x] R4 hold checked at every button 43f75ce7 · [x] R5 hold while the balance is unread 0804e150
- [x] R6 toast and `valid()` bounds b08fb0ad + 31319227 · [x] R7 tests 609fb516 (8 of 8 mutants killed)
- [x] sequences: hold 450 + rule 350 per interface with our server's clock, hold 300 per interface with no clock reading at all:
  0 requests beyond the balance beside an open order (balance read and unread), 0 without the notice, 0 under PR #815's rule,
  0 notices stuck, 0 records left, 0 "You can swap again." beside an open order of that chain and token
- [x] clock table (device -25 to +25 min): the hold ends 15 s after CoW's `validTo` when CoW answers, 75 s when only our server
  answers, and at `validTo` + 31 min on the device's clock when nothing answers (375 s to 3 375 s after the real `validTo`)
- [x] red on bf17244c's code (this round's tests, the nine changed source files put back): 42 of 143 red; R3 red under its mutant only
- [x] captures (32, `followup-r2/`) · [x] check:circular: no new (4 baselined); it found 2 on cddc177d
- [ ] agent-verify --codeql: runs on this commit, the head; its result is in the chat report, so that the verified commit stays the head

### Edge case
- R6 has two commits: the sequence re-run found "You can swap again." in 2 of 150 v1 toasts after the card had gone over to another
  wallet with an open order of that token. Fixed test first in 31319227; not amended, R7 sits on top and the branch is never rewritten.
- R4 also guards v1's transaction preview, both split reviews and `confirmSwap` (before anything is written to `swaps`).
  `confirm-path.lifecycle.test.tsx` compared the two interfaces' hook arguments by identity: a function now compares as "a function".
- R5 changed one test of goal 203 that pinned the old answer (unread balance: not held). R7's wrong-network test goes through R5:
  on bf17244c "Confirm & Sign" stayed pressable there.
- R2: a stored `validTo` is judged by our server's clock once one answer of `/api/cow/order-status` was read, by the device's before.

### Concern (not changed)
- `scripts/agent-verify.sh` does not run `npm run check:circular` (CI does): R8's cycle reached PR #824 that way. Script not edited.
- The end of another wallet's order is toasted on the card of the wallet now connected (as in goal 203).
- An open order of the same symbol on another chain is not named in the toast (chain rule, R3): 4 of 289 toasts in 900 sequences.
- `valid()` does not bound the length of `symbol`. The split review's confirm has no test at card level (the rig mocks the split hook).
- Accepted, still open: S-7 (storage refused: after a reload the hold is gone, as on main) and S-9 (each tab polls on its own).
- Done in this session, not by the `implementer` agent.
