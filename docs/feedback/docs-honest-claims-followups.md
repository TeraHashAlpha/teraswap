# docs/honest-claims-followups

Docs and tests only: no change to `src/` code or to visible text. Follows A112 / A112b (`fix/remove-post-execution-claim`, PR #737).

## Checklist
- [ ] 1. Internal docs that say the post-execution validator runs
- [ ] 2a. R2-2: `verification-checks-applied.test.ts` ignores names inside type nodes
- [ ] 2b. R2-3 / R2-4: the after-swap claim guard reads all of `src` and covers the new wordings
- [ ] 3. Report only: the 60 min price-age claim and the 25 h fallback
- [ ] Verify run, both SHAs, compare link

## Owner answers (asked once, 2026-11-30, before building)
- R2-3 premise: the after-swap guard already read help, swap screens and hooks (it skipped only `src/contexts`,
  `src/proxy.ts` and the validator). In A112b, R2-3 is the Permit2 guard. Owner: **after-swap guard only**; the Permit2 guard
  stays with goal 141.
- Docs scope: owner: **also fix the two unlisted diagram lines** of the technical overview; `QUESTIONS.md` keeps its dated
  text and gets a **dated note**.
