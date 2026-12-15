# Feedback: fix/portfolio-limits-and-message (goal 171)

Specification: `goals/171-details.md` of the Architect's pack (read first, binding). Worktree `~/ts-worktrees/portfolio-limits` from origin/main afc025c0. Node 22 first on PATH.

## Task checklist

- [x] 1. Measure, change nothing (rig `e2e/portfolio-limits/`, table below)
- [x] 2. The page asks less: one shared read per wallet and chain, kept 60 s; a failed read never wipes values
- [x] 3. The two limits follow the measurement (margin stated, cost bounded)
- [x] 4. The message on a 429, one log line per refusal
- [x] 5. Tests (each failing first on origin/main)
- [x] Verify (run 2 PASS on d51742ba; run 1 was red on one stale pin, listed below): `caffeinate -i scripts/agent-verify.sh --codeql` on the last code commit
- [x] FEEDBACK final edit, push, compare link

## Reads beyond the list of the goal

- `e2e/third-party-hosts/rig.ts`, `e2e/third-party-hosts/cow-flow.ts` (head), `e2e/dca-position-prices/*` (the PR #770 rig, copied from): needed to drive v1 and v2 with a connected wallet and to answer `/api/*` in the browser.
- `src/app/api/route-limits.budget.test.ts` (head): the rule every limit declared in `route-limits.ts` must meet (limit at least 3 times the measured peak).
- `src/lib/portfolio-view.ts`, `src/lib/portfolio-chains.ts`: only where named below, when a message or an import is shared.
- `src/lib/log-sanitize.ts` (what a log line may carry), `src/lib/limiter-key.guard.test.ts` (head; the PR #768 privacy guard, still passes), `src/ui/v2/dca/position-prices.scope-guard.test.ts` (a guard of
  the prices client's importers: changed expectation below), `src/ui/v2/fiat/fiat.test.tsx` (the one test verify run 1 turned red, below), the existing route tests and the v1/v2 Portfolio component tests (to extend them).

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

Why prices exceed tokens: on a chain switch the prices effect fired for the NEW chain with the OLD chain's tokens (the clearing effect runs later), a wasted request
per switch, and the late native balance changed the held set once more (found with the rig's per-call log, after commit 2; an earlier draft of this paragraph guessed
"the held set changes as discovery lands" and was wrong about the first cause). `Try again` asks both routes once each. 150 tokens cost two price requests per read, never more tokens requests.

Not measured here: a real Alchemy / DefiLlama (the rig answers in the browser; nothing leaves the machine), and a real wallet's native-balance read
(`/api/rpc` is not served in this rig, so no ETH row).

## Evidence 1 (after). The same scenarios, AFTER (branch head, limits tokens 9 / prices 18 replayed, production build, Node 22)

`limits.pw.ts` plays the scenarios with the new limits; raw JSON in `~/ts-worktrees/portfolio-limits.rig/limits-final/`. `*` = origin/main measured with
the new `two-big-switch` scenario in the origin/main run of `limits.pw.ts` (`limits-main/`); the other "before" cells are the table above.

| scenario | UI | tokens before (limit 5) | tokens after (limit 9) | prices before (limit 10) | prices after (limit 18) | page at 60 s after |
|---|---|---|---|---|---|---|
| open | v1, v2 | 1 | 1 | 2 | 1 | ok |
| switch | v1, v2 | 4 | 3 | 11 (1 refused) | 3 | ok |
| try-again | v1, v2 | 4 | 1 | 5 | 2 | ok |
| two-open | v1, v2 | 2 | 2 | 4 | 2 | ok |
| two-switch | v1, v2 | 8 (3 refused) | 6 | 18 (8 refused) | 6 | ok |
| big-open | v1, v2 | 1 | 1 | 3 | 2 | ok |
| big-switch | v1, v2 | 4 | 3 | 15 (5 refused) | 6 | ok |
| two-big-switch | v1, v2 | 8 (3 refused) * | 6 | 23 / 21 (13 / 11 refused) * | 12 | ok |

Zero refusals after, in every scenario, v1 and v2 alike. The cause of the owner's failure was not only the limit: on a chain switch the prices effect fired for the
NEW chain with the OLD chain's tokens (the clearing effect runs later), a wasted request per switch (the first draft of this file said "the held set changes as
discovery lands"; that was a guess, the rig's call log showed the stale-chain request, and a second one from the native balance landing after discovery; both are gone).

## Evidence 2. The new limits, the margin, the provider-call numbers

| route | old | new | one-tab peak | two-tab peak | margin one tab | margin two tabs |
|---|---|---|---|---|---|---|
| `GET /api/portfolio/tokens` (the paid token-discovery provider) | 5 a minute | **9 a minute** | 3 | 6 | 3.0x | 1.5x |
| `GET /api/portfolio/prices` (DefiLlama, 2-minute cache) | 10 a minute | **18 a minute** | 6 (150 tokens) | 12 (150 tokens in each tab) | 3.0x | 1.5x |

- The limits live in `src/lib/portfolio-limits.ts:23` and `:26` (a route file may export only its handlers; both routes import them: `tokens/route.ts:253`, `prices/route.ts:37`).
  Bucket keys, the limiter, the 429 body and the `X-RateLimit-*` headers are unchanged. They are NOT in `ROUTE_LIMITS`: that table is read through `limitClient` (a different
  limiter call), and moving the two routes onto it would change the key and the call their tests pin (goal: do not change the limiter's key format or storage).
- Margin: at least 3 times the one-tab peak (the rule `route-limits.ts` applies to the official client) and 1.5 times the two-tab peak, no higher
  (`src/lib/portfolio-limits.test.ts` pins both bounds from the measurement).
- Provider calls for an honest visitor do not rise: every scenario above asks the same or fewer times than before (tokens 1/3/1/2/6/1/3/6 against 1/4/4/2/8/1/4/8), and
  the 60 s polling of a tab is unchanged (one tokens and one prices read a minute, the timer's read bypasses the 60 s keep on purpose). One tokens request is still
  at least one provider call (up to the 5 balance pages, the metadata and catalog checks of `tokens/route.ts`); the shared read only removes requests.
- A script sitting on the limit: tokens 9 x 60 = 540 requests an hour against 5 x 60 = 300 before (1.8x); prices 18 x 60 = 1080 against 600 (1.8x). The bound of the goal
  is "no more than the old limit times 2" (tokens <= 10, prices <= 20): both hold, so no trade-off to report. The binding one is tokens: 10 would be the ceiling, 9 leaves one under it.

## Evidence 3. Per commit: file:line, tests, failing-first proof

Failing-first: a detached worktree of origin/main afc025c0 (`~/ts-worktrees/portfolio-limits-base`, own `npm ci`, Node 22), the new test files copied in with two empty shims
(`_resetPortfolioReads` and the constants of `portfolio-limits.ts` at the OLD values, so only assertions can fail), run with vitest; the e2e against its production build.

| commit | what | file:line | tests | on origin/main |
|---|---|---|---|---|
| c041b181 (1) | measure, nothing else changed | `e2e/portfolio-limits/{rig,scenarios,measure.pw}.ts` | the table above | n/a |
| 0b08bbc1 (2) | one shared tokens read per wallet and chain, kept 60 s, in flight shared; a 429 sets a wait and sends nothing until then | `src/lib/portfolio-reads.ts:16,44,95`; prices book `src/lib/portfolio-prices-client.ts:154,180`; hook `src/hooks/usePortfolio.ts:164,423` | `portfolio-reads.test.ts`; 6 in `usePortfolio.test.ts` (goal 171) | 4 of the 6 hook tests FAIL (chain tour sends a stale-chain request, "Try again" inside the minute sends, 429 x2 falls to multicall, no `rateLimitedUntil`); 2 PASS on main: "kept list on return" and "a failed prices read never wipes values" (they are guards of behaviour main already had, kept so it stays) |
| 31aa423b (2b) | one prices read per chain load: wait for the holdings, always price the native token in the same read | `src/hooks/usePortfolio.ts:385` | same hook tests (chain tour: no duplicate) and rig: open prices 2 to 1, switch 6 to 3 | as above |
| fb29e686 (3) | the two limits | `src/lib/portfolio-limits.ts:23,26`, routes as above | `portfolio-limits.test.ts` (6), the route tests read the same constants | 3 of 6 limits tests FAIL against the old values (3x margin, two tabs, above old); e2e: switch, two-switch, big-switch, two-big-switch x v1, v2 = 8 FAIL |
| cdef9bea (4) | the message, its countdown and disabled button, one log line per refusal | `src/lib/portfolio-view.ts:15-18`; v1 `src/components/PortfolioTab.tsx:316,319`; v2 `src/ui/v2/portfolio/PortfolioTab.tsx:183,184`; `src/hooks/useSecondsLeft.ts`; logs `tokens/route.ts:258`, `prices/route.ts:42` | `portfolio-states.test.tsx` (4, v1 and v2 side by side), both route tests (limit constant, one line, nothing about the visitor) | 3 of the 4 states tests FAIL, 2 route-log tests FAIL; e2e "a refused visitor is told to wait" FAILS in v1 and v2 (page says "Failed to load portfolio."); "any other failure keeps ..." PASSES on main (guard) |
| 590ac090 (5) | tests | as listed | all above | as above |
| 4a7535ad | e2e waits for the failure line (condition), not an instant read | `e2e/portfolio-limits/limits.pw.ts:34,63` | | see "Rig notes" |

## Rig notes and honest gaps

- The first origin/main run of `limits.pw.ts` had the v2 "any other failure" flow read the page before v2 had drawn the failure line (the first spec read instantly): that is a
  wrong-condition wait in my own new test, fixed by waiting for the line to be visible (4a7535ad), then the two changed flows were rerun on origin/main (guard passes, wait flow fails)
  and the whole file ran on the branch (20 of 20). No test was rerun to turn it green; the spec was corrected and every result above is from the corrected spec.
- In the same origin/main run `measure.pw.ts` v1 two-switch hit a 15 s click timeout on the second tab (`rig.ts` openTab, Spotlight and a Brave tab were loading the machine);
  that result is not used anywhere above (the BEFORE table is the earlier clean run).
- `portfolio-limits.test.ts` pins the margin against the numbers measured here; if the page's demand changes, that test says so.

## CHANGED EXPECTATIONS (named, none loosened)

- `src/ui/v2/dca/position-prices.scope-guard.test.ts`: THE FILES ALLOWED TO USE THE PORTFOLIO PRICES CLIENT NOW EXPECT `'hooks/usePortfolio.ts': ['peekPrices','readPrices']` (WAS `['PORTFOLIO_PRICES_MAX_TOKENS']`) and its title says so. The guard still lists exactly what a file may import from the prices client; the hook now reads through the shared book instead of splitting batches itself, so the old export it used is no longer imported.
- `src/ui/v2/fiat/fiat.test.tsx` ("no rate-limit number is touched: the route still allows 10 per minute"): verify run 1's only red. IT PINNED THE TEXT `{ limit: 10, windowMs: 60_000 }` IN THE PRICES ROUTE (the fiat goal's "no rate-limit number is touched"); THIS GOAL MOVES THE LIMIT TO `src/lib/portfolio-limits.ts` AND SETS IT TO 18, SO THE TEST NOW EXPECTS THE ROUTE TO USE `PORTFOLIO_PRICES_LIMIT.limit` AND THE FILE TO CONTAIN `PORTFOLIO_PRICES_LIMIT = { limit: 18, windowMs: 60_000 }` (as exact a pin as before; the fiat goal's behaviour tests are untouched). The goal's list of reads did not include it; the suite found it.
- `src/hooks/usePortfolio.test.ts` and `src/ui/v2/portfolio/portfolio-chain.test.tsx`: SETUP ONLY, they call `_resetPortfolioReads()` / `_resetPortfolioPricesClient()` in `beforeEach` (the new shared caches would otherwise leak between tests: 25 failures before). No assertion changed.

## Deviations, edge cases, concerns

- Wording: the goal says "N seconds"; the page says "1 second" at N = 1 (`tooManyRequestsNote`, `src/lib/portfolio-view.ts:16`). Every other N is the goal's sentence verbatim. Say so if you want the literal plural.
- A 429 never counts toward the multicall fallback (`MAX_DISCOVERY_FAILURES = 2`), and a wallet on a chain that holds ITS OWN good answer never falls back to multicall because of later failures (CORRECTED in round 2; round 1 said "a wallet and chain that already holds a good answer", which was false after a wallet switch on the same chain: A124 S-1, a new wallet or chain is a first load, see Round 2):
  before, two refusals in a row swapped the whole page to the multicall path (extra `/api/rpc` reads) and wiped the list.
- `waitSecondsOf` (`src/lib/portfolio-reads.ts:44`) reads `X-RateLimit-Reset` (ms epoch; a value under 1e11 is taken as seconds) against the response's own `Date` header, clamps to 1..3600 and answers
  60 when the header is missing or unreadable, so a wrong visitor clock cannot lock the button.
- Concern (not done, outside the goal): the `ROUTE_LIMITS` table and `limitClient` are the declared home of per-client limits (PR #768); the two Portfolio routes still call `checkRateLimit` directly with
  their own bucket keys. Moving them is a limiter-key/limiter-call change the goal forbids, so it is left as it was.
- Concern: the tokens route still has no per-address cache on the server; a visitor on a new IP or a script rotating addresses costs one provider read each. Unchanged by design (no change to what the routes return or to the provider's use beyond fewer calls).
- Test gap: the rig stubs `/api/*`; a real Alchemy / DefiLlama, and a real wallet's native balance (`/api/rpc` is not served in the rig, so no ETH row) were not exercised.

## Evidence 4. Verify runs, node, SHAs, compare link, NOT verified

`node -v` printed into this file: **v22.23.5** (`/opt/homebrew/opt/node@22/bin` first on PATH, `npm ci` at the root). Load gate: `LC_ALL=C sysctl -n vm.loadavg | awk '{ exit !($2+0 < 10) }'`,
tested first on the field value 15.66 (blocks) and 9.5 (passes); the run started only when the second field was under 10.

| run | commit | load1 at start | result |
|---|---|---|---|
| 1 | 4a7535ad | 9 | RED: suite 1 failed in 13283 (`src/ui/v2/fiat/fiat.test.tsx`, the stale pin of the old limit text, above); lint-delta +0/+0 (87/87 warnings), tsc, build, v1-css, v1v2-parity (126), rpc-budget (36), codeql (head 4, base 4, new 0) PASS |
| 2 | d51742ba | 4.33 | PASS: suite 13283 passed, 0 failed, 634 files; lint-delta PASS +0 errors +0 warnings; tsc 0 errors; build ok; v1-css OK; v1v2-parity 126; rpc-budget 36; codeql security-extended head 4 / base 4 / new 0 |

One red, one new commit, one new run: the fix was the pin, not a retry. No test was rerun, skipped or given a wait to turn it green.

- Last code commit verified: **d51742ba** (all of `src/` and the rig are final there). Docs-only commit after it: this file. Base: origin/main **afc025c0**.
- Commits in order: c041b181 (1), 0b08bbc1 (2), 31aa423b (2b), fb29e686 (3), cdef9bea (4), 590ac090 (5), 4a7535ad (e2e wait), d51742ba (pin), then this file. All SSH-signed (`G`), no force-push, no rebase, no amend.
- Compare link: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/portfolio-limits-and-message (no PR opened, none polled).
- Branch rig notes: the base worktree `~/ts-worktrees/portfolio-limits-base` (origin/main afc025c0, own `npm ci`) was made only for the failing-first runs; I deleted tracked `e2e/` there once by mistake and restored it with `git checkout`; nothing of it is pushed.

**NOT verified:** CI (not run: the owner opens the PR; `limits.pw.ts` is local only, no workflow runs it); a real Alchemy, DefiLlama or Upstash (the rig answers in the browser and replays the limit from the route's constants, the route tests mock the limiter);
a real wallet's native balance (`/api/rpc` not served by the rig, no ETH row); a deployed Vercel preview; a real Upstash KV fallback path for these two routes under load; Safari / Firefox / mobile viewports;
`--keeper` (not touched); any other route's limit (untouched); the multicall fallback end to end beyond its unit tests; the "1 second" singular on a real 429 (unit-tested only).

## Round 2 (A124 blocked 0C/3H; goal 171b)

Rule: everything the page shows belongs to ONE wallet on ONE chain; when either changes nothing of the previous one stays. Start head b5fb7e66, origin/main afc025c0. Limits (9, 18), 60 s keep, routes, limiter, message text, first-load multicall rule, audit L and pre-existing items: untouched. Changed expectations: none in existing tests. ONE in my own new S-1 test, named here: THE ASSERTION ON B'S "LAST UPDATED" IN `usePortfolio.test.ts` ("A -> B -> A inside 60 s") WAS DRAFTED AS STRICTLY LATER THAN A'S TIME AND IS NOW `>=` (IT WAS CHANGED BEFORE THE COMMIT, AFTER SEEING IT FAIL ON MY OWN DRAFT: B's time is the oldest price it shows, and the native token's price is one read per chain shared by wallets, see 3.1). The strict case is kept where it is true: "a kept answer older than 60 s" asserts B's own fresh read is strictly later than A's. The component test's `Last updated` check after B loaded was likewise relaxed in the draft (B has its own time then).

**Reads beyond the list of the goal ("Read ONLY"):** `src/hooks/useTokenBalances.ts` (does the multicall hold state across a wallet change), `src/lib/visible-interval.ts` (the timers), `src/hooks/useSecondsLeft.ts` and `src/lib/portfolio-view.ts` (the wait line and its words), `src/ui/v2/portfolio/portfolio-harness.tsx`, `portfolio-states.test.tsx`, `portfolio-chain.test.tsx` and the top of `src/components/PortfolioTab.test.tsx` (the existing test patterns I extended), `src/hooks/useActiveApprovals.ts` and `src/ui/v2/portfolio/portfolio-model.ts` (evidence 3, items 2). Read only; none of them changed. `eslint.config.*` was grepped for the react-hooks rules.

**1. S-1 (243ee638).** `src/hooks/usePortfolio.ts:105` `pairOf` = `${address.toLowerCase()}:${chainId}`; `:141-154` discovery state reset in the render that sees a new pair (own kept answer if under 60 s, else empty loading state; error, availability, wait reset); `:248-255` failure count 0 and has-an-answer = the pair's own; `:400-409` prices, price error, price wait and "Last updated" reset (set again from the pair's own read); `:412` `discovery.answered`. In the render, not an effect: an effect paints one frame of A under B.
12 tests, all FAIL on b5fb7e66 (final test files against its `usePortfolio.ts`: 12 failed): hook `usePortfolio.test.ts:1039-1210` (6), v1 and v2 on the real hook `src/ui/v2/portfolio/portfolio-wallet-switch.test.tsx:104,129,156` (x2): A loaded then B 500, 429, never answers (no row, total or time of A at any moment); A -> B -> A inside 60 s (no third request, A back at once); kept answer over 60 s not shown; A's error not shown under B; B's first failure is a first load (error, then B's multicall); A's failure does not count toward B's. First-draft mistakes of mine, fixed before commit: "Last updated" strictly later (it is the oldest price B shows, see 3.1), a component check that forbade B's own time, a multicall regex that cannot match `1 000 000.0000`.

**2. S-2, S-3 (tests only: c8e8a570, 9c128c2c; the code was right).** S-2 `usePortfolio.test.ts:1212`: good read, two 502s: same rows, `isError`, multicall only parked. Kills **M04**. S-3 (only the prices route 429): hook `:1274,1285,1312,1331`, v1+v2 `portfolio-prices-refused.test.tsx:73,110`: "Too many requests. Try again in N seconds.", countdown, button disabled, rows stay, buttons send nothing to either route, no prices from the timer inside a longer wait or after a wallet switch inside it. Mutants: **M15a** (hook sets no wait) and **M15b** (client records none): 6/6 tests fail; **M16a** (client check off): 4 fail (timer and switch tests, hook and v1/v2), the button tests cannot see it; **M16b** (button guard off): hook "nothing sent" test only (the client check still blocks; visible only as the wait recomputed on a non-whole-second press); **M16c** (prices wait not counted by the button): 6/6. Reading decision for the Auditor: the page's tokens timer is not held by a PRICES wait (that route did not refuse).

**3. Outliving a wallet or chain change (reported, not changed).** (1) Module state shared on purpose: the tokens and prices `refusedUntil` (limit is per client and route) and the per-chain price book (a price is a market fact): after a switch the line can show a wait from that memory (B's own read said "wait"), and "Last updated" under B is the time of the OLDEST price B shows, possibly a native-token price read for A; never A's rows. Owner may rule otherwise. (2) v2 `PortfolioTab.tsx` `revokedIds` is never reset and approval ids are `token:spender` with no wallet or chain (`useActiveApprovals.ts:19,67`): a revoked row shows revoked under another wallet or chain. (3) v1 `importedAddrs` is keyed by address alone (v2 keys by chain). (4) Existing test "a refused discovery (429) twice..." asserts `.not.toMatch(/1,000,000|1M/)`, which can never fail (`1 000 000.0000`); its `valueUsd` line carries it. (2)-(4) pre-existing.

**4. Verify.** `node -v` **v22.23.5** (`/opt/homebrew/opt/node@22/bin` first, `npm ci` at the root). Gate `LC_ALL=C sysctl -n vm.loadavg | awk '{ exit !($2+0 < 10) }'` tested first on 15.66 (blocks, exit 1) and 9.5 (passes, exit 0); first real try 17.91 blocked, the run started after 280 s at load1 9.41. One run, no rerun:

| run | commit | result |
|---|---|---|
| 1 | 9c128c2c (HEAD; last source change 243ee638, then tests only) | PASS: suite 13306 passed, 0 failed, 636 files; lint-delta +0 errors +0 warnings (87/87); tsc 0; build ok; v1-css OK; v1v2-parity 126; rpc-budget 36; codeql head 4 / base 4 / new 0 |

Commits (SSH-signed, no force-push/rebase/amend): 243ee638, c8e8a570, 9c128c2c, then this file (docs only). Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/portfolio-limits-and-message (no PR action).
**NOT verified:** CI; a real wagmi (`useBalance` is faked: relies on no data for a new address until its read lands); real Alchemy, DefiLlama, Upstash; the browser rig (`e2e/portfolio-limits`) was not rerun this round; `--keeper`; a deployed preview.

