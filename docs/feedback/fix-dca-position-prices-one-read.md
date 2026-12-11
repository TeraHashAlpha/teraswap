# Feedback: fix/dca-position-prices-one-read (goal 2026-12-11, from audit A120)

Display only, no Auditor (goal text). Base: origin/main `79ed6657`. Node 22 first on PATH, `npm ci` run.

## Checklist
- [ ] Premise measured on origin/main in the browser rig (6, 20, 50 positions)
- [ ] Tests first, each seen failing on origin/main
- [ ] Shared client module, v1 and v2 cards on it, one cap constant shared with `usePortfolio.ts`
- [ ] Browser rig v1 + v2, one and two tabs: before / after table, values equal to origin/main
- [ ] 429 and 500; 60 s before asking again; wallet and chain switch; 150 tokens in two requests
- [ ] Scope: no price here reaches a gate, a floor, a minimum or a signature
- [ ] v1 untouched outside `DCAPositionStats.tsx`, the new module and its import
- [ ] One `scripts/agent-verify.sh --codeql` on the last code commit, quiet machine, Node 22
- [ ] Pushed, compare link, both SHAs, NOT verified
