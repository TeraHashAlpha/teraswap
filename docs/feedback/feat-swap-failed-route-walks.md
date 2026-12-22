# feat/swap-failed-route-walks (goal 199)

Auditor required (swap path). Base: origin/main 4ab2dd3c. Node 22.23.5.

- [x] R1 diagnosis, tests only · [x] R2 5-minute memory · [x] R3 open breaker · [x] R4 question or straight on · [x] R5 stop texts · [x] R6 v1

**Owner's answers (2026-12-22), after R1 met the first stop condition.** (1) Build R2 to R6 here; the stuck DCA order is a separate goal;
R3's "walk now" goes only to requests that say they have another source, so the keeper does not change. (2) The accepted figure is
compared net of the 0.1% fee, so the question appears only when the new route really pays less.

## R1. Findings

**The four logged requests fit the keeper, not a visitor.** A DCA order was stored at 22:13:23. The keeper asks `/api/swap` for the
source the order was signed for (Base: Velora), never walks, and waits 30, 60, 120, 240 s after a 502. Its real retry functions give
22:14:26, 22:15:56, 22:18:26 and 22:22:56, the logged times (`velora-build-failure-cadence.test.mjs`). The site's walk works: with
another source quoted, the logs would show a second build per try.
To settle it: `quote_build_attempts.wallet` for Velora on 8453 after 22:13; the order's `last_infra_miss_reason`; a request at 22:31:26.

## Concerns

- R3: a good quote closes a breaker although the build may still fail, and the breaker is per server instance. Not changed (thresholds).
- An error text from a vendor containing "Insufficient allowance" stops the walk as if the visitor's approval were missing. As on main.
- CoW: an order still being built when the person closes the review opens the CoW review when it is ready. As on main; the CoW flow was
  out of bounds. Nothing is signed without a press.
- `/api/v1/quote` can still rank a source whose breaker is open. Not a path of this site.
- The automated review found that v1 did not re-check the depeg block before the automatic send. Fixed in d9fa13a4, with tests.
