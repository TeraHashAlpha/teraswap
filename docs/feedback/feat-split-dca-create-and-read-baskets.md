# Feedback: feat/split-dca-create-and-read-baskets (goal 188, Split DCA API first half)

Specification: `teraswap-architect-pack/goals/188-details.md` (BINDING), with `audits/177-split-dca-api-ground.md`.
Base: origin/main `3db4a653` (fetched 2026-12-19). Node v22.23.5 first on PATH (`/opt/homebrew/opt/node@22/bin`), `npm ci` exit 0.

## Task checklist

- [x] Commit 1: the checks of `POST /api/orders` moved into shared functions; that route answers exactly as on origin/main
      (differential over at least 2 000 generated requests, 0 differences, kept as a test). Three commits: 1a records
      the golden on the unchanged route (twice: the second also records database calls and log lines), 1b moves the
      checks.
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

1. Differential counts. `src/app/api/orders/route.create-differential.test.ts` posts **2 332** generated requests to
   the real `POST /api/orders`, each signed by its own key under the real EIP-712 domain, with every dependency
   answering from the case (rate limit, database configured or not, active-orders RPC, signature lookup, the creation
   function's 11 answers, freeze flag, token-on-chain, floor tier, on-chain decimals, both price sources, trust class).
   Kinds: 280 valid (8 templates: v3 DCA Base and Arbitrum, v3 Limit, v3 TP, v3 SL, v2 Limit Mainnet, v2 DCA Base, v3 DCA
   on a chain with no v3 executor, each under 35 dependency states), 896 single-field corruptions (29 fields x 16
   corruptions, each signed after and before the change), 352 limits (22 bounds on both sides, signed and unsigned),
   432 floor acknowledgements (tier x age x acked tier), 72 body cases (exactly 10 000 bytes, 10 001 declared and
   streamed, 6 raw texts), 300 seeded mixes. Statuses on origin/main: 201 x603, 400 x1446, 403 x9, 409 x100, 413 x16,
   422 x34, 429 x23, 500 x50, 503 x51. Each record: status, sha-256 of status+body, and sha-256 of every database call
   with its arguments (the row sent to `create_order_within_ceilings` included) plus every logged line.
   The golden was recorded by `ORDERS_DIFFERENTIAL_WRITE=1` on a tree whose `route.ts` was origin/main 3db4a653 byte for
   byte (commits 1a: `git diff --quiet origin/main -- src/app/api/orders/route.ts` true, the shared module absent), and
   compared twice there (0 differences, so the record is deterministic). **After the move: 0 differences of 2 332.**
   Negative controls, one at a time in the shared module, each turned the differential red: a body text
   (`Signature mismatch!`, 9 of 12 tests red), the active-orders argument (`p_max_orders` 19, 10 red), a log line's event
   name (10 red), a row column's default (`token_out_decimals ?? 6`, 2 red); the file was restored (same sha-256 prefix
   `3d922213cf190acf` before and after) and the differential green again.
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
