# Feedback: fix/dca-position-prices-one-read (goal 2026-12-11, from audit A120)

Display only, no Auditor (goal text). Base: origin/main `79ed6657`. Node 22 first on PATH, `npm ci` run.

## Checklist
- [x] Premise measured on origin/main in the browser rig (6, 20, 50 positions)
- [x] Tests first, each seen failing on origin/main
- [x] Shared client module, v1 and v2 cards on it, one cap constant shared with `usePortfolio.ts`
- [x] Browser rig v1 + v2, one and two tabs: before / after table, values equal to origin/main
- [x] 429 and 500; 60 s before asking again; wallet and chain switch; 150 tokens in two requests
- [x] Scope: no price here reaches a gate, a floor, a minimum or a signature
- [x] v1 untouched outside `DCAPositionStats.tsx`, the new module and its import
- [x] One `scripts/agent-verify.sh --codeql` on the last code commit, quiet machine, Node 22
- [x] Pushed, compare link, both SHAs, NOT verified

## Feedback — goal dca-position-prices-one-read (61d7ddc3)

Code commit: `61d7ddc3`. The premise is true, so nothing was asked.

### What changed
`src/lib/portfolio-prices-client.ts` is the one shared read, used by the v1 card (`DCAPositionStats.tsx`) and the v2 card (`PositionSummary.tsx`):
- Per chain, the addresses wanted in one tick go out together, at most 100 per request. A caller that asks while a request is in flight waits for it.
- An answer (a price, "no price" or a failed read) is kept for 60 s. Nothing polls and nothing retries by itself, as before.
- Batching one tick is not enough. Each card loads its fills with its own request, so the cards of one page ask in many different ticks. A card
  therefore says which tokens it holds when it mounts (that sends nothing), and the first card whose fills land takes the others' tokens along,
  in the room left in its request. With this switched off, 33 of the tests below fail.
- The cap is one constant, `PORTFOLIO_PRICES_MAX_TOKENS`, read by `usePortfolio.ts` too (value unchanged: 100). A test pins it to the route's own.

Chain-aware: yes. Memory, requests in flight and watched tokens are held per chain. A test and the rig use the same address on Base and Arbitrum
with two different prices.

### Evidence 1: the premise, on origin/main `79ed6657`
Browser rig, production build, route limit replayed from the route's own numbers (10 per 60 s, sliding). Same result in v1 and v2.

| Positions | Tabs | Requests in the first minute | Cards with a value |
|---|---|---|---|
| 6 | 1 | 6 | 6 of 6 |
| 6 | 2 | 12 | 6 of 6, then 4 of 6 |
| 20 | 1 | 20 | 9 of 18 |
| 20 | 2 | 40 | 9 of 18, then 0 of 18 |
| 50 | 1 | 50 | 8 of 45 |
| 50 | 2 | 100 | 8 of 45, then 0 of 45 |

"of 18" and "of 45": the fixtures leave every ninth output token without a price, on purpose.

### Evidence 2: before and after
v1 and v2 gave the same numbers in every row. "Reopened" is the list closed and opened again in the first tab, in the third minute.

| Positions | Tabs | Before: 1st min | 2nd min | Reopened | After: 1st min | 2nd min | Reopened | Busiest 60 s after | Refused before / after | Every card has its value after |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 1 | 0 | 1 | 1 | 0 | 1 | 1 | 0 / 0 | yes |
| 1 | 2 | 2 | 0 | 1 | 2 | 0 | 1 | 2 | 0 / 0 | yes |
| 6 | 1 | 6 | 0 | 6 | 1 | 0 | 1 | 1 | 0 / 0 | yes |
| 6 | 2 | 12 | 0 | 6 | 2 | 0 | 1 | 2 | 2 / 0 | yes |
| 20 | 1 | 20 | 0 | 20 | 1 | 0 | 1 | 1 | 20 / 0 | yes |
| 20 | 2 | 40 | 0 | 20 | 2 | 0 | 1 | 2 | 40 / 0 | yes |
| 50 | 1 | 50 | 0 | 50 | 1 | 0 | 1 | 1 | 80 / 0 | yes |
| 50 | 2 | 100 | 0 | 50 | 2 | 0 | 1 | 2 | 130 / 0 | yes |
| 50 over 3 chains | 1 | 50 | 0 | 50 | 3 | 0 | 3 | 3 | 80 / 0 | yes |
| 50 over 3 chains | 2 | 100 | 0 | 50 | 6 | 0 | 3 | 6 | 130 / 0 | yes |

"Refused" counts the whole three-minute session, the reopening included. The highest count per client is 6 in any 60 s.

- 150 distinct tokens (75 positions): 75 requests before, 2 after, of 100 and 50 addresses.
- The route answers 429 or 500. Today a card shows its summary without the "P&L vs spot" line (or keeps the value it had), says nothing, and does
  not retry until the list is opened again or a new fill lands. That is unchanged. What changed is the repeat: list reopened after about 5 s,
  6 requests before, 0 after; reopened after 62 s, 6 before, 1 after.

### Evidence 3: no value on screen changed
- `e2e/dca-position-prices/position-prices.pw.ts`, "within the limit, and every card as on origin/main" (20 cases): the full text of every "Position
  summary" block equals the text origin/main shows for the same fixtures with its limit switched off, the only way all its cards get an answer.
- `src/ui/v2/dca/position-prices-one-read.test.tsx`: the value of every card, v1 and v2, against a figure computed in the test.
- Existing `dca-positions.test.tsx` (v2 = v1 number equality) still passes.

### Tests, and which failed first
- `position-prices-one-read.test.tsx` on origin/main's code: 33 fail, 6 pass. Reasons: 6, 20, 50 or 75 requests where 1 or 2 are expected, and the
  previous chain's price still on screen after a chain change on a mounted card. On the branch: 39 of 39.
- The rig on origin/main: 22 fail, 6 pass. On the branch: 28 of 28.
- The cases that pass on both trees are guards, not proof of the fix: one position, nothing filled, a later read that fails keeps the value, and the
  browser's wallet and chain switch (cards are keyed per order there; the unit test is the one that fails first).
- `portfolio-prices-client.test.ts` tests the module itself; on origin/main it fails because the module does not exist.
- 25 deliberate faults put into the module and the v1 card, one at a time: all 25 caught.
- The first version of the unit file failed on origin/main for a wrong reason too (it moved the clock in one step, so React showed nothing until the
  end). It was corrected before the module was written. Its 50-card case then ran over 5 s because of the fixtures' countdowns; the fixtures'
  next buy is now already due. No time limit was raised.

### Existing tests adapted (nothing loosened)
- `DCAPositionStats.test.tsx`: the request now leaves at the end of the tick, so the test waits for the tick; same assertions. Memory cleared before each test.
- `dca-positions.test.tsx`: memory cleared before each test and before the "no price" half of the loss test, which reuses the same tokens at the same instant.

### Scope: display only, no Auditor
Confirmed. The prices go from the module to `computePositionPnl` to the "P&L vs spot" line. `position-prices.scope-guard.test.ts` fails if anyone but
the two cards reads them, if a card uses them for anything else, or if anyone else computes with that result. No gate, floor, minimum, consent or
signature reads them. `usePortfolio.ts` takes the constant and nothing else.

v1 sources touched: `DCAPositionStats.tsx`, the new module, and its import in `usePortfolio.ts`. No test is named "v1 module-identical"; this was checked
with the git diff and `src/ui/v2/isolation.test.ts` (passes).

### Edge case
- After a 429 or 500, all cards of that chain stay without a value until the list is opened again after 60 s. Before, each card failed alone, and
  reopening at once could bring values back. This follows from one shared request and the 60 s rule in the goal.
- One malformed token address makes the route refuse the whole request (400). Before, it cost that card its value; in a shared request it would cost
  every card, so the module never sends one. That card shows no value, as before.
- A mounted card whose chain changes used to show the previous chain's price until the new answer came, or for good if it failed. Now it shows none.
- A list reopened inside 60 s shows its values at once from memory.

### Concern
- Orders tab (v1 `OrderDashboard`, v2 `OrdersTab`): a card mounts only when its row is expanded, so each row with a new pair still costs a request.
  Expanding more than 10 rows with different pairs inside a minute can still reach the limit. Not changed here.
- When the rate limiter's store is down the route allows 5 a minute. Two tabs with positions on three chains need 6.
- The same 10 a minute also serve the Portfolio tab (`usePortfolio.ts`) and v2's approximate fiat lines (`ui/v2/fiat/approx-prices.ts`, which keeps
  its own `BATCH = 100`). The three do not share answers. Not in this goal.
- The first request of a page also names tokens of positions with no fills yet. It goes to our own route and never adds a request.

### Evidence 4: verification
One run of `scripts/agent-verify.sh --codeql`, on the code commit `61d7ddc3`, tree clean, `node -v` = v22.23.5. No rerun.
Load gate: self-test 15.66 gives WAIT and 9.5 gives GO; it waited from 16:19 to 16:32 (macOS was indexing files) and started at 7.87.

```
branch: fix/dca-position-prices-one-read @ 61d7ddc3 (base origin/main @ 79ed6657)
suite:       PASS 12907 tests passed, 0 failed, 615 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1309 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      PASS security-extended: head 4, base 4, new by rule+file+message 0 (pack 2.5.0, CLI 2.27.5)
keeper:      SKIP not requested (--keeper)
RESULT: PASS
```

Code commit: `61d7ddc3`. The docs-only commit that adds this text is the branch head; a file cannot hold its own commit's SHA, so it is in the final report.
Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/dca-position-prices-one-read

Rerun the rig: build both trees with the same public env, then
`BASELINE_APP_DIR=<origin/main tree> PW_CHROMIUM=<chromium> npx playwright test --config e2e/dca-position-prices/playwright.config.ts`. CI does not run it.

### NOT verified
- Production, the real route against DefiLlama, and the real rate limiter: the rig answers the route itself and replays the limit from its numbers.
- A real wallet or real orders: the wallet, the orders and their fills are fixtures.
- More than two tabs, or several people behind one address sharing the limit.
- The Orders tab in the browser rig (the concern above comes from reading the code).
- Firefox and Safari: the rig runs Chromium only.
- GitHub CI: it starts when the owner opens the PR.
