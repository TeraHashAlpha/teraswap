# Feedback: feat/split-dca-keeper-owner-decisions (goal 162: three owner decisions and one audit low)

Branch cut from origin/main `79ed6657` in its own worktree. Specification: the goal text and `goals/162-details.md`
(BINDING, A to D) of the architect pack; R3-1 of `audits/A118c-pr766-round3-summary.md`; SPEC-BASKET-DCA. Tables are in
`feat-split-dca-keeper-owner-decisions.evidence.md` beside this file.

## Checklist
- [x] 1. A: pegged tokens (USDS `deviationBps`; EURC with its EUR / USD peg feed; the band test against the peg).
- [x] 2. B: a basket decision accepts a source quote up to 3 600 s old (`BASKET_DECISION_MAX_AGE_SEC`).
- [ ] 3. C: a leg whose order is cancelled, expired or failed is STOPPED; it no longer refuses the basket.
- [ ] 4. D: R3-1, 5 minutes of deadline hits with no due basket decided: one alert, no capability refresh.
- [ ] 5. Docs: the spec, ADR-027 note, runbook.
- [ ] Measured: C.1 (can an order leave 'failed'), C.8 (the pace with a reverting leg), A.7 (the weekend report).
- [ ] Properties P1 to P5, at least 300 seeds; the seven mutants, each killed by a named test.
- [ ] Keeper suite by hand; ONE `scripts/agent-verify.sh --codeql --keeper` on the last code commit; result here; push.
