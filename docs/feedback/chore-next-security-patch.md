# chore/next-security-patch: next 16.5.1 -> 16.5.2 (goal 195)

- [x] 1. Newest 16.5.x at least 7 days old on 2026-12-23: 16.5.2 (2026-12-15). 16.5.3 (2026-12-17) was 6 d 10 h old
- [x] 2. Lockfile: next, @next/env and eight @next/swc-* moved, nothing else (eslint-config-next was already 16.5.2 on main)
- [x] 3. No source change
- [x] a. 11 paths, main d2e6f2e4 vs a481f4e4: same status codes, v2 switch off and on
- [x] b. Headers of `/`: security headers identical; only the ETag differs
- [x] c. npm audit --omit=dev: same 23 before and after
- [x] d. agent-verify --codeql on a481f4e4: PASS (14293 tests, CodeQL 0 new)

## Feedback — goal 195 (a481f4e4)

### Concern
- `npm audit` listed none of the eight Next advisories, even on 16.5.1. They are published in the vercel/next.js
  repo, but GitHub's global advisory database answers 404 for them (2026-12-23). The audit gate stayed silent about
  a Next security release.
- The production 500 on encoded paths did not reproduce: `next start` answers 404 on 16.5.1 and on 16.5.2, with
  `UI_V2_ENABLED` unset and `true`. This change is not shown to fix it; it needs a Preview check or the Vercel logs.
- 16.5.3 passes the 7-day rule on 2026-12-24 at 05:48 UTC. Its changes were not read.

### Edge case
- npm 10 (Node 22) ignores `min-release-age`, so the lockfile was written with npm 11.20.0 and then installed
  with npm 10.9.9 `npm ci`.
