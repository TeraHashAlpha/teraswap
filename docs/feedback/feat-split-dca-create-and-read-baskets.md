# Feedback: feat/split-dca-create-and-read-baskets (goal 188, Split DCA API first half)

Specification: `teraswap-architect-pack/goals/188-details.md` (BINDING), with `audits/177-split-dca-api-ground.md`.
Base: origin/main `3db4a653` (fetched 2026-12-19). Node v22.23.5 first on PATH (`/opt/homebrew/opt/node@22/bin`), `npm ci` exit 0.

## Task checklist

- [ ] Commit 1: the checks of `POST /api/orders` moved into shared functions; that route answers exactly as on origin/main
      (differential over at least 2 000 generated requests, 0 differences, kept as a test)
- [ ] Commit 2: one migration, a function inserting a basket and its three orders in one transaction under the existing
      ceilings; runbook section "Split DCA: before the flag"
- [ ] Commit 3: `POST /api/baskets`
- [ ] Commit 4: `GET /api/baskets`
- [ ] Commit 5: tests (one per C/D rule, all-or-none at each of the 4 inserts, property of 500 baskets read back by the
      keeper's coordinator)
- [ ] Commit 6: the production-column check stays green, no snapshot edited
- [ ] Commit 7: SPEC corrections; this file
- [ ] ONE `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit, load gate checked first
- [ ] Push with the literal branch name, compare link, no PR action

## Evidence (filled in as the work lands)

1. Differential counts
2. The function's SQL and the all-or-none test
3. Every 4xx/5xx of both routes, with the words
4. Property counts
5. `firstBuy: now`: where the first leg lives
6. What decides "canonical route"
7. The verify run, `node -v`, SHAs, compare link, NOT verified

## Command-guard refusals (goal rule: say so here)

- Worktree setup: a presence check for environment files in the setup command was refused by the guard's raw-text scan
  (the text named an environment file). Not a code edit: that step was dropped (STOP that step), the worktree was
  created without it.
- Reading a memory file: a shell `cd` into the harness memory folder was refused (only pure readers may name it). The
  file was read with the Read tool instead.
- Commit 1: a `python3` heredoc editing the differential test was refused by the raw-text scan because the CODE text
  contained `push(` followed by a colon (the push-refspec pattern). The same edit was made with the Edit tool.
