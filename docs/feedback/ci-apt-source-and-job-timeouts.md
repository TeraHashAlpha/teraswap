# ci/apt-source-and-job-timeouts

CI only: no job should fail or hang on an apt source it does not need.

- [x] 1. Remove the unused apt source before every step that runs apt
- [x] 2. Bounded waits on apt
- [x] 3. `timeout-minutes` on every job
- [x] 4. Guard test (red on origin/main first)
- [x] agent-verify on the last code commit, Node 22

## 1. Commits (base: origin/main 79ed6657)

| Commit | What, file:line |
|---|---|
| `a2c9faf7` | Cleanup step: `e2e.yml:52-55` (anchor), aliases `:85`, `:123`; `ci.yml:500-502` before zsh |
| `1c6d50d2` | `/etc/apt/apt.conf.d/99-ci-bounded-waits`: `e2e.yml:56`, `ci.yml:503`; `-o` flags `ci.yml:510-511` |
| `e61e2b6f` | `timeout-minutes` after `runs-on` in 7 workflows (36 added lines, nothing else) |
| `fe9f2cb1` | `scripts/ci-apt-and-timeouts.test.mjs` (`:34` rules, `:63` negative controls, `:102` script run) |

- **Shared way:** one YAML anchor in `e2e.yml` (supported by Actions since 2025-09). Anchors do not cross files and a composite
  action would be outside `.github/workflows`, so `ci.yml` has its own copy; the guard fails if the two differ.
- **Playwright:** honours an apt config file. It spawns plain `apt-get update` / `apt-get install` (playwright-core 1.65.1,
  `lib/coreBundle.js:33789-33796`), so the file in `apt.conf.d` applies; `-o` cannot be passed to it.
- **Guard on origin/main** (test written before any workflow edit): 12 of 26 fail. 36 jobs with no timeout, the 4 apt steps
  unprepared, 2 unbounded `apt-get` calls. The 14 that pass are the controls and the 4 workflows that already had timeouts.

## 2. Jobs and timeouts (minutes)

- **30:** `ci.yml` catalog-address, fee-usd, stablecoin-constant, oracle-value, quote-source, dca-resilience, oracle-advisory,
  token-catalog-pipeline, minimum-output, quote-quorum, source-health, client-ip-trust, api-hardening, dca-visibility,
  signing-price-integrity, feed-resolution guards, full-suite, keeper-suite, test-contracts, build; `e2e.yml` category-scroll,
  v2-mobile-parity, third-party-hosts; keeper-tests; token-catalog `refresh`; dca-feed `candidates`.
- **10:** `ci.yml` lint, typecheck, audit, deployed-sources-guard, chainlink-heartbeats, lockfile-lint; security-audit `audit`;
  daily-health `report`; token-catalog `chains`; dca-feed `chains`.
- **Kept (already tighter):** codeql `analyze` 15, gitleaks `scan` 5, dependabot `gate` 5 and `act` 5, watchdog 2.
- No duration is recorded in the workflows or `CLAUDE.md`, so no job got "twice". `candidates` and `refresh` build data over
  the network, so they were counted as build jobs.

## 3. Proof

**Proven locally:** guard green (26/26); all 11 test files that read workflows, 254/254; YAML parses (`js-yaml`);
`actionlint` 1.7.12 reports the same 4 findings before and after; the cleanup run under `bash -e` on a temp directory with fake
`.list` / `.sources` files removes only the ones naming `packages.microsoft.com`, and succeeds when none or no files exist.

**NOT proven (needs the PR's own run):** that GitHub's runner accepts the anchors; the script on GNU `find` with real `sudo`
(here: BSD `find`, fake `sudo`); that no other file on the image brings the host back; that the Microsoft source was the only
one to break `--with-deps`; that every job finishes inside its limit.

**Verify** (one run, no reds): `node -v` = v22.23.5; load gate checked first (15.66 waits, 9.5 starts); started 16:32:42 at
load 8.47 on `fe9f2cb1`, clean tree; ended 16:37:37 **PASS**: suite 12862 passed / 0 failed (613 files), lint-delta +0/+0,
tsc 0, build, v1-css, v1v2-parity 126, rpc-budget 36; codeql and keeper not requested.

**SHAs:** base `79ed665767bfb2b4e2336b4b7e448bd4ad9f5377`; last code commit `fe9f2cb1a6ded2637c95358b2212950d6658ca21`.

**Compare:** https://github.com/TeraHashAlpha/teraswap/compare/main...ci/apt-source-and-job-timeouts
Auditor: not required by this change (no contract or fund-flow code). No PR opened.

## Concerns

- The guard reads `run:` steps only. An apt call inside a script or a third-party action is not seen.
- apt's `Timeout` limits a stalled connection, not total time; a very slow mirror is capped only by the job timeout.
- Other third-party apt sources on the runner image are left in place; only the one that failed is removed.
- **Reads beyond the brief:** `vitest.config.ts` (test include list), `playwright-core` (`package.json`, `lib/coreBundle.js`),
  a web search for Actions anchor support. `actionlint` was already installed.
