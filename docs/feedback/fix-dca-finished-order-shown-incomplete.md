# Feedback: fix/dca-finished-order-shown-incomplete (goal 154)

Goal: a finished DCA (the owner's USDC to ETHFI on Base, 3 buys, 2026-11-16) shown as "1 of 3 buys" with Cancel in v2 DCA >
Positions; Cancel then wrote `cancelled` over a server row that is `executed`, 3 of 3. Binding details:
`~/Desktop/teraswap-architect-pack/goals/154-details.md`. Branch from origin/main 847af721.

## Checklist
- [ ] Tests first, failing on origin/main: 1 stale active copy heals (hook + v1 + v2, row and receipt agree), 2 local cancelled
      heals, 3 really cancelled stays cancelled 1 of 3, 4 Cancel on a stale copy asks nothing and sends nothing, 5 server unreachable
- [ ] Fix 1: server row is the truth (load + every poll; finished rows through the public read when no read signature)
- [ ] Fix 2: existing wrong copies heal on load
- [ ] Fix 3: Cancel (and Cancel All) refresh first; finished: nothing asked, row updated, the owner's sentence
- [ ] Fix 4: row and receipt agree
- [ ] Item 5: what the owner's Cancel did
- [ ] Screenshots before/after, v1 and v2
- [ ] agent-verify --codeql ONCE on the last code commit; result here; push; compare link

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
