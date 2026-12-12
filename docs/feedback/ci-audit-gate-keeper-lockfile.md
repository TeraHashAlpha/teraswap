# ci/audit-gate-keeper-lockfile: the dependency gate also reads the keeper's lockfile

Base: origin/main `08c697db` (the goal's facts were measured at `6869105`; re-checked, they hold).

## Checklist

- [x] 1. The gate audits the root and `contracts/order-engine/executor`; output names the lockfile; allowlist `lockfile` field (`e95c11c9`)
- [x] 2. `--package-lock-only` for the executor, shown equal to an installed audit (`e7b20219`)
- [x] 3. Tests beside the gate's tests (`026beb0e`)
- [x] 4. CLAUDE.md supply-chain line (`d5a64663`, with the AGENTS.md hash pin) and allowlist `$comment` (in `e95c11c9`)
- [x] Gate and its tests run: 0 blocking for both lockfiles, 61 tests
- [x] `scripts/agent-verify.sh --codeql` on `d5a64663`, the last commit that is not this file
- [x] Evidence 1-3. No PR action.

## 1. The gate's output, 2026-12-12 (exit 0)

```
[package-lock.json] audit-gate: 1 high/critical advisory present, 1 allowlisted, 0 blocking.
[package-lock.json]   ALLOWLISTED  HIGH     zod (GHSA-mrhx-c7xc-m3w5) — fix none for 3.x (4.6.6 only), expires 2027-01-21
[contracts/order-engine/executor/package-lock.json] audit-gate: 0 high/critical advisories present, 0 allowlisted, 0 blocking.
[package-lock.json] audit-gate PASSED — no un-allowlisted high/critical advisories.
[contracts/order-engine/executor/package-lock.json] audit-gate PASSED — no un-allowlisted high/critical advisories.
```

Negative control with real `npm` on a scratch tree (lockfiles written with `--package-lock-only`, `lodash@4.17.15` planted in one):
in the root and in the executor alike, exit 1 and 3 blocking HIGH advisories printed under that lockfile's name, 0 under the other.
Four planted bugs in the gate (entries cover every lockfile; unread lockfile accepted; no file check; executor verdict ignored)
each turn the tests red (12, 1, 2 and 9 failures).

## 2. `--package-lock-only` (used; no workflow change)

Node 22.23.5, npm 10.9.9, `npm audit --json`, `--package-lock-only` compared with an audit of an installed tree:

| Folder | The two runs | Result |
|--------|--------------|--------|
| executor | no node_modules; then after `npm ci --ignore-scripts` | byte-identical, 360 bytes: 0 advisories, 46 dependencies; both print `found 0 vulnerabilities` |
| root (control, non-empty) | both on the `npm ci` tree | byte-identical, 14245 bytes: the same 5 advisories (zod high; css-what x3, uuid moderate), 996 dependencies |
| no lockfile (control) | `--package-lock-only` | `ENOLOCK`, exit 1, which the gate reads as an audit that did not run |

## 3. Dependabot, verify runs, SHAs

**Adding an npm entry for `/contracts/order-engine/executor` (owner decides; file not changed):**
- Dependabot would open weekly version-update PRs against the keeper's `package.json` and lockfile. The root entry's `ignore`
  (majors) and groups do not carry over, so the new entry needs its own.
- They would not merge themselves: auto-merge rule R3 sends anything under `contracts/**` to review.
- That folder has no `.npmrc`, so the 7-day `min-release-age` is not set there. A `cooldown` of 7 days on the entry would cover it
  (not tried here).
- It only proposes updates. The gate is what blocks.

**Verify:** one run, `node -v` = `v22.23.5`, started 19:26:19 WET at load 6.83, exit 0 at 19:36:50.
suite 13145 passed, 0 failed, 628 files · lint-delta errors +0, warnings +0 · tsc 0 · build ok · v1-css OK · v1v2-parity 126 ·
rpc-budget 36 · codeql new 0 (head 4, base 4; pack 2.5.0, CLI 2.27.5) · keeper SKIP (keeper code untouched) · RESULT: PASS

**SHAs:** base `08c697db`; verified head `d5a64663`; this file's commit follows it (docs only).

**Compare:** https://github.com/TeraHashAlpha/teraswap/compare/main...ci/audit-gate-keeper-lockfile

**NOT verified:** the CI `audit` and Security Audit jobs on GitHub (not polled, per the goal); Dependabot's repository settings;
behaviour during a real registry outage (stubbed only).

## Feedback — gate (e95c11c9, e7b20219)

### Concern
- The required `audit` job can now turn red on a keeper advisory, on any PR.
- `security-audit.yml`'s moderate-advisory step and step summary still cover the root only.
- The Hardhat folder has two non-dev `dependencies` (`@openzeppelin/contracts`, `viem`), so it is not strictly "dev only". The
  `$comment` says what was measured: 5 high, all in devDependencies (`npm audit --omit=dev`: 0).

### Edge case
- Without the executor's own `package.json`, npm walks up and audits the root tree. The gate checks both files first.
- Root output changed in text only: every line has the lockfile prefix, blank lines are gone, and `RESOLVED` names the lockfile.
  The existing tests were adjusted for that. Verdicts are unchanged.

### Process
- Further reads: AGENTS.md (first lines), the Hardhat folder's `package.json` and audit, `dependabot-auto-merge.yml`,
  `auto-merge-eligibility.mjs`, `keeper-tests.yml` triggers, `.npmrc` presence, session notes, another session's install script
  (to confirm it was in a different worktree).
- `scripts/goal-lint.mjs` was not run; the work was done in this session rather than by an `implementer` agent.
- The command guard refused one heredoc because the source text contained array `.push(` calls; nothing ran, and the edit was
  made with the editor tools.
