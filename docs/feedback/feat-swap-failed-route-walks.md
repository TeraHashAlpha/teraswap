# feat/swap-failed-route-walks (goal 199)

Auditor required (swap path). Base: origin/main 4ab2dd3c. Node 22.23.5.

## Checklist

- [x] R1. Diagnosis, tests only
- [ ] Owner's answer: R1 meets the goal's first stop condition (the walk works, the cause is elsewhere)
- [ ] R2. A source that just failed is not chosen again for 5 minutes
- [ ] R3. The server does not offer what it cannot build
- [ ] R4. The walk asks only when the person gets less
- [ ] R5. The stops say the next step
- [ ] R6. v1
- [ ] Captures, stop table, verify, push

## R1. Findings

**The four logged requests fit the keeper, not a visitor.** A DCA order was stored at 22:13:23. The keeper polls every 30 s, asks
`/api/swap` for the source of the router the order was signed for (Base: Velora, `swap-route.js`), never walks, and after a 502 waits
30, 60, 120, 240 s. Its real retry functions, first polled at 22:13:26, give 22:14:26, 22:15:56, 22:18:26 and 22:22:56: the four logged
times to the second (`velora-build-failure-cadence.test.mjs`). It also explains why each try has one request and why `swaps` has no row.

**The site walks today** (`useSwap.build-failure-on-base.test.ts`, real hook, route and adapters; vendor HTTP and chain reads mocked).
Velora's 400 reaches the browser as 502 `{"error":"Velora tx 400"}`; the hook builds the next source and stops at the review.

| Case | Code allows it | Fits the logs |
|---|---|---|
| (a) no other source quoted | yes: the person reads "Velora tx 400", no next step | one build per try, yes; the exact 90/150/270 s gaps, only by chance |
| (b) the others failed too | yes | no: there would be a second build per try |
| (c) the error text stops the walk | not for this error: "Velora tx 400" walks | no: a text that stops it is logged as UpstreamError, not HttpError 400 |
| (d) the next press starts on Velora again | yes | no: the walk would show a second build per try |

Not verified: production. Reads that settle it: `quote_build_attempts.wallet` for Velora on 8453 after 22:13 (the OrderExecutor = keeper,
the FeeCollector = the site); the order's `last_infra_miss_reason` (`swap-api:502`); a request at 22:31:26 in the runtime log.
Open: the third failure the breaker needed before 22:14:26 (22:10:42 is a candidate), and why Velora refuses this order's build.
