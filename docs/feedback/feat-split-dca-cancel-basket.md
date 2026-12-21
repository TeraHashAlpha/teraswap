# Feedback: feat/split-dca-cancel-basket (goal 193, Split DCA API second half: cancel a basket)

Specification: `teraswap-architect-pack/goals/193-details.md` (BINDING). Base: origin/main `ce962804` (PR #799, fetched
2026-12-21). Node v22.23.5 first on PATH (`/opt/homebrew/opt/node@22/bin`), `npm ci` exit 0. Auditor required.

## Task checklist

- [x] Commit 1: one migration, `cancel_basket` (the basket and its live legs in one transaction); the owner's runbook steps
- [x] Commit 2: the `CancelBasket` typed data and `POST /api/baskets/[id]/cancel`
- [ ] Commit 3: tests: one per rule of A, all-or-none and the races on a scratch Postgres, the property of 500 baskets
      against the keeper's own reader
- [ ] Commit 4: SPEC section 7 (cancel) as built; the evidence below
- [ ] ONE `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit, load gate tested first
- [ ] Push with the literal branch name, compare link, no PR action
