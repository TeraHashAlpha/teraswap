# Feedback: fix/portfolio-limits-and-message (goal 171)

Specification: `goals/171-details.md` of the Architect's pack (read first, binding). Worktree `~/ts-worktrees/portfolio-limits` from origin/main afc025c0. Node 22 first on PATH.

## Task checklist

- [x] 1. Measure, change nothing (rig `e2e/portfolio-limits/`, table below)
- [ ] 2. The page asks less: one shared read per wallet and chain, kept 60 s; a failed read never wipes values
- [ ] 3. The two limits follow the measurement (margin stated, cost bounded)
- [ ] 4. The message on a 429, one log line per refusal
- [ ] 5. Tests (each failing first on origin/main)
- [ ] Verify: `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit
- [ ] FEEDBACK final edit, push, compare link

## Reads beyond the list of the goal

- `e2e/third-party-hosts/rig.ts`, `e2e/third-party-hosts/cow-flow.ts` (head), `e2e/dca-position-prices/*` (the PR #770 rig, copied from): needed to drive v1 and v2 with a connected wallet and to answer `/api/*` in the browser.
- `src/app/api/route-limits.budget.test.ts` (head): the rule every limit declared in `route-limits.ts` must meet (limit at least 3 times the measured peak).
- `src/lib/portfolio-view.ts`, `src/lib/portfolio-chains.ts`: only where named below, when a message or an import is shared.

## Evidence 1. Commit 1: requests a minute, BEFORE (origin/main afc025c0, production build, Node 22)

Rig: `e2e/portfolio-limits/` (real Chromium, wallet stub, one visitor = one browser context = one bucket, 60 s from the first tab, every `/api/*` answer
from the rig, the two routes' limits read from their source and replayed per visitor, sliding window, a refused attempt not counted). The count is what
the page SENT, refused or not. Wallet of 6 tokens unless the scenario says 150. `open` = Portfolio on Ethereum; `switch` = Ethereum, Arbitrum, Base, back to
Ethereum, 4 s apart; `try-again` = the prices route fails until the page shows "Failed to load portfolio.", then "Try again" three times 3 s apart;
`two-*` = two tabs, the second 4 s later; `big-*` = 150 tokens (two price requests per read). Raw JSON of every run: `~/ts-worktrees/portfolio-limits.rig/before/`.

| UI | scenario | tokens requests (limit 5) | prices requests (limit 10) | page at 60 s |
|---|---|---|---|---|
| v1 | open | 1 | 2 | ok, n/a x0 |
| v1 | switch | 4 | 11 (1 refused) | FAILED: Failed to load portfolio., n/a x0 |
| v1 | try-again | 4 | 5 | ok, n/a x0 |
| v1 | two-open | 2 | 4 | ok, n/a x0 |
| v1 | two-switch | 8 (3 refused) | 18 (8 refused) | FAILED: Failed to load portfolio., n/a x1 |
| v1 | big-open | 1 | 3 | ok, n/a x0 |
| v1 | big-switch | 4 | 15 (5 refused) | FAILED: Failed to load portfolio., n/a x1 |
| v2 | open | 1 | 2 | ok, n/a x0 |
| v2 | switch | 4 | 11 (1 refused) | FAILED: Failed to load portfolio., n/a x0 |
| v2 | try-again | 4 | 5 | ok, n/a x0 |
| v2 | two-open | 2 | 4 | ok, n/a x0 |
| v2 | two-switch | 8 (3 refused) | 18 (8 refused) | FAILED: Failed to load portfolio., n/a x1 |
| v2 | big-open | 1 | 3 | ok, n/a x0 |
| v2 | big-switch | 4 | 15 (5 refused) | FAILED: Failed to load portfolio., n/a x1 |

What the current limits refuse (tokens 5 a minute, prices 10 a minute): **`switch`** (prices 11: the owner's failure reproduced, v1 and v2: one person, one tab,
three chain switches), **`two-switch`** (tokens 3 refused, prices 8 refused), **`big-switch`** (prices 5 refused). Served: `open`, `try-again`, `two-open`,
`big-open`. Every refusal ends on the page as "Failed to load portfolio." (`n/a` where a chain's prices never landed); the 429 carries no hint to wait.

Why prices exceed tokens: each chain load asks prices several times (the held set changes as discovery, then the native balance, land; `Try again`
asks both routes once each). 150 tokens cost two price requests per read, never more tokens requests.

Not measured here: a real Alchemy / DefiLlama (the rig answers in the browser; nothing leaves the machine), and a real wallet's native-balance read
(`/api/rpc` is not served in this rig, so no ETH row).
