# Feedback — chore/remove-sentry-package

Goal: remove `@sentry/nextjs` (never initialised, `docs/security/SENTRY-STATUS.md`). Dependabot's PR #753 raises it to
11.24.0, which breaks next.config.js: `withSentryConfig` stops being exported from the package root in v11. The
installed 10.78.0 already warns, measured on origin/main: `[@sentry/nextjs] Importing withSentryConfig from
@sentry/nextjs is deprecated and will stop working in v11`. Owner decision: remove it.

Base: origin/main `e3a45a74` (PR #763). Worktree `~/ts-worktrees/remove-sentry-package`. Node v22.23.5, npm 10.9.9
(`/opt/homebrew/opt/node@22/bin` first on PATH). `npm ci` exit 0.

## Checklist

- [x] 1. Remove the package (package.json, next.config.js, the three `sentry.*.config.ts`, global-error.tsx) + headers proof test
- [x] 2. Lockfile: only loses packages
- [x] 3. Guard: "Sentry is not installed"
- [x] 4. Visible text: the two docs lines + the global-error sentence; list every other mention, ask once
- [x] 5. Docs: SENTRY-STATUS.md, .env.example, csp-policy.js comment
- [x] 6. minimatch GHSA-g3hv-75wg-m249
- [x] 7. `turbopack: {}` (found by the evidence-1 build, see below)
- [x] Verify (once), FEEDBACK, push

## Reads beyond the goal's list

- `src/lib/security-headers.test.ts` (how it loads next.config.js; the Sentry CSP row at :99)
- `tsconfig.json` (`exclude` has `archive`), `eslint.config.mjs`, `vitest.config.ts` (include globs: no `archive/`)
- `git grep -i sentry` over the tree (list in commit 4 below)

## Deviations

- **The three `sentry.*.config.ts` are moved to `archive/` (`git mv`), not deleted.** CLAUDE.md "Do NOT" 4 says
  never delete a file. `archive/` is excluded from tsc (`tsconfig.json` `exclude`) and from vitest's include globs.
  eslint lints the moved files cleanly, measured: `npx eslint archive/sentry.*.config.ts` prints nothing.
- **Commit 1 leaves the old guard red on purpose until commit 3.** `sentry-not-initialised.test.ts` asserted
  "the three sentry.*.config.ts files still exist". Commit 3 rewrites that guard.

## Commit 1 — remove the package

What `withSentryConfig` added to the exported config on origin/main, measured with `require('./next.config.js')`
under `NODE_ENV=production`:

- keys: `env`, `experimental`, `headers`, `reactStrictMode`, `redirects`, `serverExternalPackages`, `webpack`
- `env`: `_sentryRewriteFramesDistDir`, `_sentryRewriteFramesAssetPrefixPath`, `_sentryRelease` (the git SHA,
  `e3a45a74347c809fa0a7186c0c2247c63bac2441`, so it was baked into the build), `_sentryHasPagesRouter`
- `experimental.clientTraceMetadata: ['baggage', 'sentry-trace']`
- `serverExternalPackages`: 22 entries (`amqplib`, `connect`, `dataloader`, `express`, `generic-pool` and 17 more)

All of those go with the wrapper. `headers()`, `redirects()` and `rewrites()` do not change (evidence 2).

## Commit 2 — lockfile

Regenerated with `npm install --package-lock-only` (npm 10.9.9, Node v22.23.5); node_modules untouched by that step.
Classified entry by entry against `origin/main:package-lock.json` (`packages` map):

- **79 entries removed, 0 added, 0 with a changed `version`, `resolved` or `integrity`.**
- Root entry: `dependencies` loses `@sentry/nextjs`.
- npm 10 also dropped the `libc` field from the four `@next/swc-linux-*` entries (the known Node 22 npm artifact). It was
  grafted back from origin/main, so those four entries are byte-identical to origin/main.
- 48 entries gained only `"dev": true`, with the same version: with Sentry gone, only dev tooling still pulls them (Babel
  via vitest/eslint tooling, browserslist, picomatch and others). No new code comes in. They are still listed with publish
  dates (`npm view NAME time`, at the locked version), as the goal asks. All are older than 7 days; the newest is
  brace-expansion 5.0.12, published 2026-09-14:

| Package@version (locked, unchanged) | Field changed | Published |
|---|---|---|
| `@babel/code-frame@7.29.0` | `dev` | 2026-01-31 |
| `@babel/compat-data@7.29.0` | `dev` | 2026-01-31 |
| `@babel/core@7.29.6` | `dev` | 2026-05-25 |
| `semver@6.3.1` | `dev` | 2023-07-10 |
| `@babel/generator@7.29.7` | `dev` | 2026-05-25 |
| `@babel/helper-compilation-targets@7.28.6` | `dev` | 2026-01-12 |
| `semver@6.3.1` | `dev` | 2023-07-10 |
| `@babel/helper-globals@7.28.0` | `dev` | 2025-07-02 |
| `@babel/helper-module-imports@7.28.6` | `dev` | 2026-01-12 |
| `@babel/helper-module-transforms@7.28.6` | `dev` | 2026-01-12 |
| `@babel/helper-string-parser@7.29.7` | `dev` | 2026-05-25 |
| `@babel/helper-validator-identifier@7.29.7` | `dev` | 2026-05-25 |
| `@babel/helper-validator-option@7.27.1` | `dev` | 2025-04-30 |
| `@babel/helpers@7.29.2` | `dev` | 2026-03-16 |
| `@babel/parser@7.29.7` | `dev` | 2026-05-25 |
| `@babel/template@7.28.6` | `dev` | 2026-01-12 |
| `@babel/traverse@7.29.0` | `dev` | 2026-01-31 |
| `@babel/types@7.29.7` | `dev` | 2026-05-25 |
| `@jridgewell/gen-mapping@0.3.13` | `dev` | 2025-08-12 |
| `@jridgewell/remapping@2.3.5` | `dev` | 2025-08-12 |
| `@jridgewell/resolve-uri@3.1.2` | `dev` | 2024-02-14 |
| `@jridgewell/sourcemap-codec@1.5.5` | `dev` | 2025-08-12 |
| `@jridgewell/trace-mapping@0.3.31` | `dev` | 2025-09-10 |
| `@types/estree@1.0.8` | `dev` | 2025-06-06 |
| `balanced-match@4.0.4` | `dev` | 2026-02-22 |
| `brace-expansion@5.0.12` | `dev` | 2026-09-14 |
| `browserslist@4.28.7` | `dev` | 2026-07-21 |
| `convert-source-map@2.0.0` | `dev` | 2022-10-17 |
| `electron-to-chromium@1.5.414` | `dev` | 2026-08-25 |
| `escalade@3.2.0` | `dev` | 2024-08-29 |
| `fdir@6.5.0` | `dev` | 2025-08-14 |
| `find-up@5.0.0` | `dev` | 2020-08-11 |
| `fsevents@2.3.3` | `dev` | 2023-08-21 |
| `gensync@1.0.0-beta.2` | `dev` | 2020-10-27 |
| `isexe@2.0.0` | `dev` | 2017-03-23 |
| `jsesc@3.1.0` | `dev` | 2024-12-11 |
| `json5@2.2.3` | `dev` | 2022-12-31 |
| `locate-path@6.0.0` | `dev` | 2020-08-10 |
| `lru-cache@5.1.1` | `dev` | 2018-11-21 |
| `magic-string@0.30.21` | `dev` | 2025-10-24 |
| `node-releases@2.0.51` | `dev` | 2026-07-09 |
| `p-limit@3.1.0` | `dev` | 2020-11-25 |
| `p-locate@5.0.0` | `dev` | 2020-08-10 |
| `picomatch@4.0.7` | `dev` | 2026-08-24 |
| `update-browserslist-db@1.2.3` | `dev` | 2025-12-16 |
| `which@2.0.2` | `dev` | 2019-11-18 |
| `yallist@3.1.1` | `dev` | 2019-09-30 |
| `yocto-queue@0.1.0` | `dev` | 2020-11-24 |

`semver@6.3.1` appears twice (`@babel/core/node_modules/semver` and `@babel/helper-compilation-targets/node_modules/semver`).

Removed (79): 25 `@sentry/*` (9 of them `@sentry/cli*`), 8 `@opentelemetry/*`, `rollup` + 25 `@rollup/rollup-*`
platform binaries + `@rollup/plugin-commonjs` + `@rollup/pluginutils`, `glob@13.0.7` (its nested
`minimatch@10.2.5`), `path-scurry` (+ nested lru-cache 11.3.5), `minipass`, `import-in-the-middle` (+ nested
es-module-lexer), `require-in-the-middle`, `cjs-module-lexer`, `module-details-from-path`, `dotenv`, `progress`,
`proxy-from-env`, `stacktrace-parser`, `type-fest@0.7.1`, `commondir`, `estree-walker@2.0.2`, `is-reference`.

`npm ci` on the new lockfile: exit 0, 896 packages added (origin/main's lockfile: 944; most of the 79 are optional platform binaries
never installed on macOS); `node_modules/@sentry` absent.

Note for the Architect: `package.json` `overrides.glob: "13.0.7"` now pins a package nothing in the tree uses (glob was
only pulled by `@sentry/bundler-plugins`). Left as is: the goal forbids touching any other dependency.


## Commit 3 — the guard

`src/lib/sentry-not-initialised.test.ts` → `src/lib/sentry-not-installed.test.ts` (`git mv`; describe "Sentry is not
installed"). Renamed because its name would otherwise state the old fact. It checks: no `@sentry/*` in any dependency
field or `overrides` of package.json; no `node_modules/@sentry/` path and no `@sentry/*` root dependency in the root
package-lock.json (the keeper's `contracts/order-engine/package-lock.json` holds `@sentry/core` 9.47.1, a transitive
dep of the keeper, and is not read); no import / require / dynamic import / re-export of `@sentry/` in any code file under
`src/` or at the repo root (pattern pinned by 6 table rows); no `instrumentation(-client).*` at the root or in `src/`;
no `sentry.*.config.*` at the root or under `src/`; no `tunnelRoute` in next.config.js. Unchanged as the goal says: the
Sentry row of `security-headers.test.ts` (:99) and the marker DSN in `e2e.yml` (:129).

- On the branch: 13 passed.
- Fail-first, origin/main's `package.json`, `package-lock.json`, `next.config.js`, `global-error.tsx` and the three root
  configs put back in place: 4 failed (package.json, lockfile, imports, config files), 9 passed. Restored after.
- Mutant `src/instrumentation-client.ts`: 1 failed (the instrumentation check). Removed after.
- The two still-red-between-commits facts of commit 1 are gone: this guard no longer asks for the three config files.

## Commit 4 — visible text (owner decided)

- `src/components/DocsPage.tsx` (v1 roadmap, Phase 1) and `src/ui/v2/docs-legal/DocsTabV2.tsx` (v2, same list): the item
  `'Sentry error monitoring'` is removed.
- `src/app/global-error.tsx`: "An unexpected error occurred. The team has been notified." → "An unexpected error
  occurred. Please try again."
- New `src/app/global-error.test.tsx` (3 tests): the sentence, no "notified", `console.error` called exactly once with the
  error object, "Try Again" calls `reset`. Mutant (origin/main's text and no logging): 2 of 3 fail.
- The 9 test files that read DocsPage / DocsTabV2 (`git grep -l -E "DocsPage|DocsTabV2"`): 262 passed; parity sweep 39 passed.

Every other visible mention of Sentry or of error reporting (v1, v2, legal pages), from `git grep -i` over `src` for
sentry, error-report, error monitor/track, crash report, session replay, notified, telemetry, "something went wrong",
"encountered an error", "unexpected error". Changed: none (the goal says ask once):

| # | Where | Text | Still true without Sentry? |
|---|---|---|---|
| 1 | Privacy Policy §8, v1 `src/components/LegalPage.tsx:128` | "No third-party error-reporting or session-replay service runs in your browser." | Yes (more so: none is installed). Privacy text is out of scope (Do NOT). |
| 2 | Privacy Policy §8, v2 `src/ui/v2/docs-legal/LegalPageV2.tsx:240` | same sentence | Yes, same |
| 3 | v1 swap error boundary `src/components/SwapErrorBoundary.tsx:40-42` | "Something went wrong" / "The swap interface encountered an error. Your funds are safe." (+ the error message, contact link) | Yes: it claims no report; it logs with `console.error` (:32) |
| 4 | v1 order notification `src/hooks/useOrderNotifications.ts:138` | "An order encountered an error." | Yes: no report claim |

No other visible "Sentry" anywhere in `src/` (the rest are code comments: `telemetry` in WalletConnect / keeper / log-route
comments, none rendered).

Owner answer (asked once, 2026-12-08): keep all four as they are. Second question in the same ask: CLAUDE.md's Stack line
"Monitoring: ... Sentry (`@sentry/nextjs`)" was false after this branch; owner: fix it in commit 5, and if AGENTS.md
mirrors it or carries a parity pin, update it with `node scripts/check-agents-parity.mjs --write`.

## Commit 5 — docs

- `docs/security/SENTRY-STATUS.md`: title and first section say the package was removed on 2026-12-08 (the guard's phrase
  "Sentry sends nothing from production today" kept); "Why it was removed" keeps the 2026-11-06 measurement; "What keeps
  it that way" names the new guard; "If Sentry is wanted later" is kept, and now also lists adding the package back.
- `.env.example`: the `NEXT_PUBLIC_SENTRY_DSN` block (3 lines + blank) is gone. `.github/workflows/e2e.yml:129` still sets
  the marker DSN for the capture build, as the goal says.
- `csp-policy.js`: the comment now says Sentry is not installed. No CSP value changed: `security-headers.test.ts` and
  `next-config-routes.test.ts` pass (38 tests across the three files with the guard).
- `CLAUDE.md` Stack "Monitoring": "Sentry (`@sentry/nextjs`)" → "no Sentry (removed 2026-12-08,
  `docs/security/SENTRY-STATUS.md`)". AGENTS.md has no Sentry line, but its line-1 `claude-md-sha256` pin hashes
  CLAUDE.md: `check-agents-parity.mjs` exit 1 before, `--write` moved the pin `17c0795acff0c2b5` → `d1fdc01206392308` (first 16 hex), recheck exit 0.
  `gen-claude-state.mjs --check`: "state block is current".
- `scripts/e2e-third-party-hosts-ci.test.mjs` (reads e2e.yml's marker env): 17 passed under vitest.

## Commit 6 — minimatch GHSA-g3hv-75wg-m249

The allowlist entry had already expired (2026-12-06); the gate did not block on it only because the advisory is moderate.
After commits 1-2, one `minimatch@10.2.5` path remained:
`eslint-config-next@16.4.6 → typescript-eslint@8.59.1 → @typescript-eslint/typescript-estree@8.59.1 → minimatch@10.2.5`.

typescript-eslint is not a direct dependency: eslint-config-next 16.4.6 requires `typescript-eslint ^8.56.0`. Per
`npm view`: typescript-estree 8.72.2 still takes `minimatch ^10.2.2`; **8.73.0 (2026-11-16) and 8.74.0 (2026-11-23)
take `^11.0.1`**; 8.75.0 (2026-12-07) is 1 day old and was excluded. 8.74.0 is a minor inside the parent's range: no
major bump, no override, no package.json change.

How: `npm update typescript-eslint --package-lock-only --before=2026-12-01T00:00:00Z`. `--before` stands in for
min-release-age, which npm 10 ignores. npm also moved `brace-expansion` 5.0.12 → 5.1.2 and the nested `ignore` 7.0.5 →
7.0.17, and dropped the 4 `libc` fields again. All six entries were grafted back from the pre-commit lockfile: 5.0.12
satisfies minimatch 11's `^5.0.12`, 7.0.5 satisfies eslint-plugin's `^7.0.5`. `npm ci` on the result: exit 0, 897
packages; installed `typescript-eslint` 8.74.0, nested `minimatch` 11.0.10, `brace-expansion` 5.0.12, `ignore` 7.0.5.

Lockfile diff of this commit: 1 added, 14 changed, 0 removed. Publish dates (`npm view NAME time`), all at least 7 days
before 2026-12-08T18:03Z:

| Package@version | Change | Published |
|---|---|---|
| `@isaacs/nonrecursive-glob-match@1.1.0` | added (new dep of minimatch 11) | 2026-11-05T21:38Z |
| `typescript-eslint@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:06Z |
| `@typescript-eslint/eslint-plugin@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:06Z |
| `@typescript-eslint/parser@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:10Z |
| `@typescript-eslint/project-service@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:06Z |
| `@typescript-eslint/scope-manager@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:06Z |
| `@typescript-eslint/tsconfig-utils@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:07Z |
| `@typescript-eslint/type-utils@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:07Z |
| `@typescript-eslint/types@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:06Z |
| `@typescript-eslint/typescript-estree@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:06Z |
| `@typescript-eslint/utils@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:06Z |
| `@typescript-eslint/visitor-keys@8.74.0` | 8.59.1 → 8.74.0 | 2026-11-23T17:06Z |
| `minimatch@11.0.10` | 10.2.5 → 11.0.10 (nested under typescript-estree) | 2026-11-30T19:39Z |
| `eslint-visitor-keys@5.0.1` | same version; `resolved` + `integrity` filled in (were absent) | 2026-02-20T14:40Z |
| `ts-api-utils@2.5.0` | same version; `resolved` + `integrity` filled in (were absent) | 2026-03-19T02:50Z |

Lint (`npm run lint`), before (HEAD `b6850a63`) and after this lockfile: **0 errors / 87 warnings both**, and the two
outputs are identical line by line (`diff` exit 0). So +0/+0. The verify's lint-delta re-measures this against the merge-base.

Evidence 4, minimatch:

- **Before (origin/main):** two paths to `minimatch@10.2.5`: `@sentry/nextjs@10.78.0 → @sentry/bundler-plugins → glob@13.0.7`
  and `typescript-eslint@8.59.1 → typescript-estree@8.59.1`. Audit gate: PASSED, minimatch "NOT BLOCKING minimatch (GHSA-g3hv-75wg-m249) is still in npm
  audit as moderate — the gate blocks only high/critical, so it does not use this entry. Not resolved."
- **After commits 1-2:** only the typescript-estree path is left (raw `npm ls minimatch --all` below). Gate: same "NOT BLOCKING".
- **After commit 6:** `npm ls minimatch --all` has `minimatch@3.1.5` (eslint, @eslint/eslintrc, eslint-plugin-import,
  jsx-a11y, react; overridden as before) and `minimatch@11.0.10` under typescript-estree 8.74.0. No 10.x left. `npm audit`
  no longer lists minimatch (it also dropped GHSA-c859-jr93-m5j4, range <=11.0.7). Gate first said
  `ⓘ RESOLVED minimatch (GHSA-g3hv-75wg-m249) no longer appears in npm audit of the root lockfile — delete this allowlist entry`; entry deleted, with a dated line in the
  `$comment` like the earlier removals. Gate after: PASSED, 1 high (zod, allowlisted to 2026-12-22), 0 blocking.
  `scripts/audit-gate.test.mjs`: 39 passed.
- **What remains** (not touched, goal scope): the gate still says `ⓘ RESOLVED elliptic (GHSA-848j-6mx2-7j84) no longer appears in npm audit of the root lockfile — delete
  this allowlist entry` (also on origin/main). `uuid` moderate is still allowlisted. `package.json` `overrides`
  `"minimatch@10.2.5": {"brace-expansion": "5.0.12"}` and `"glob": "13.0.7"` now match nothing in the tree (dormant).
  CLAUDE.md's "audit-allowlist.json holds 6 entries" line is stale (3 now; it was 4 on origin/main).


Raw output after commits 1-2 (HEAD `bb6f0794`), `npm ls minimatch --all`:

```
teraswap@0.1.0 /Users/tiagocruz/ts-worktrees/remove-sentry-package
├─┬ @eslint/eslintrc@3.3.7
│ └── minimatch@3.1.5 overridden
├─┬ eslint-config-next@16.4.6
│ ├─┬ eslint-plugin-import@2.32.0
│ │ └── minimatch@3.1.5 deduped
│ ├─┬ eslint-plugin-jsx-a11y@6.10.2
│ │ └── minimatch@3.1.5 deduped
│ ├─┬ eslint-plugin-react@7.37.5
│ │ └── minimatch@3.1.5 deduped
│ └─┬ typescript-eslint@8.59.1
│   └─┬ @typescript-eslint/typescript-estree@8.59.1
│     └── minimatch@10.2.5 overridden
└─┬ eslint@9.39.5
  ├─┬ @eslint/config-array@0.21.2
  │ └── minimatch@3.1.5 deduped
  └── minimatch@3.1.5 deduped

```

and `node scripts/audit-gate.mjs` (exit 0):

```
audit-gate: 1 high/critical advisory present, 1 allowlisted, 0 blocking.
  ALLOWLISTED  HIGH     zod (GHSA-mrhx-c7xc-m3w5) — fix none for 3.x (4.6.6 only), expires 2026-12-22
  ⓘ NOT BLOCKING  minimatch (GHSA-g3hv-75wg-m249) is still in npm audit as moderate — the gate blocks only high/critical, so it does not use this entry. Not resolved.
  ⓘ NOT BLOCKING  uuid (GHSA-w5hq-g745-h8pq) is still in npm audit as moderate — the gate blocks only high/critical, so it does not use this entry. Not resolved.
  ⓘ RESOLVED  elliptic (GHSA-848j-6mx2-7j84) no longer appears in npm audit of the root lockfile — delete this allowlist entry. The gate audits no other lockfile: if the entry names one, check it first.
audit-gate PASSED — no un-allowlisted high/critical advisories.
```

After commit 6, `npm ls minimatch --all`:

```
teraswap@0.1.0 /Users/tiagocruz/ts-worktrees/remove-sentry-package
├─┬ @eslint/eslintrc@3.3.7
│ └── minimatch@3.1.5 overridden
├─┬ eslint-config-next@16.4.6
│ ├─┬ eslint-plugin-import@2.32.0
│ │ └── minimatch@3.1.5 deduped
│ ├─┬ eslint-plugin-jsx-a11y@6.10.2
│ │ └── minimatch@3.1.5 deduped
│ ├─┬ eslint-plugin-react@7.37.5
│ │ └── minimatch@3.1.5 deduped
│ └─┬ typescript-eslint@8.74.0
│   └─┬ @typescript-eslint/typescript-estree@8.74.0
│     └── minimatch@11.0.10
└─┬ eslint@9.39.5
  ├─┬ @eslint/config-array@0.21.2
  │ └── minimatch@3.1.5 deduped
  └── minimatch@3.1.5 deduped

```

## Commit 7 — `turbopack: {}` (found by the evidence-1 build; not in the goal's list)

The first AFTER build (HEAD `91dba756`) **failed**, exit 1: "⨯ ERROR: This build is using Turbopack, with a `webpack`
config and no `turbopack` config." Cause, read in `node_modules/next/dist/lib/turbopack-warning.js:157`: the build stops when
`process.env.TURBOPACK === 'auto' && hasWebpackConfig && !hasTurboConfig`. My commit 1 capture had run without
`TURBOPACK` set and missed this. Under `TURBOPACK=auto`, origin/main's `withSentryConfig` (measured on the main checkout,
`@sentry/nextjs` 10.78.0, same next.config.js as origin/main) also added:

- `turbopack: { debugIds: true, rules: { '**/instrumentation-client.*': Sentry valueInjectionLoader, '**/instrumentation.*': same } }`.
  The rules only apply to files that do not exist here. They would have injected `_sentryRouteManifest` and
  `__SENTRY_SERVER_MODULES__` (a list of every dependency and its version).
- `productionBrowserSourceMaps: true` and `compiler.runAfterProductionCompile` (Sentry's post-build source-map step).
  Whether `.map` files survived in the deployed `.next/static` before was **not measured** (the BEFORE build's `.next`
  was deleted before I learned this). Inference only: none of the 4 BEFORE static files that contain "sentry" was a `.map`.
  AFTER: Next's default (off); 0 `.map` files under `.next/static`.
- `headers()`, `redirects()`, `rewrites()` under `TURBOPACK=auto` on origin/main: equal to the fixture (all three `True`).

Fix: `turbopack: {}` in nextConfig with the reason in a comment. That is the remedy the Next error itself names; the
`webpack()` callback stays (its comment documents it as inactive under Turbopack). New test in `next-config-routes.test.ts`:
webpack is a function, so turbopack must be `{}`. Without the fix (`git stash` of next.config.js): that test fails
(1 failed, 5 passed); with it, 6 passed. The build then passed (below).

Not asked: I had used the one question already, and the goal's commit 1 ("exports nextConfig directly") still holds.
The alternative, `next build --turbopack` in package.json's `build` script, would change the command CI and the verify run.

## Evidence 1 — build with `NEXT_PUBLIC_SENTRY_DSN` set to a marker

Marker DSN `https://tsmarker5e1d2c@o4500000000000000.ingest.sentry.io/4500000000000001`, `npm run build` (Node v22.23.5),
counted with `grep -rlF` / `grep -roF` (marker) and `grep -rli` / `grep -roi` (`sentry`, case-insensitive):

| Build | `.next/static` marker (files / hits) | `.next/static` "sentry" (files / hits) | `.next/server` marker | `.next/server` "sentry" (files / hits) |
|---|---|---|---|---|
| BEFORE, origin/main `e3a45a74` | 0 / 0 | 4 / 15 | 0 / 0 | 27 / 9729 |
| AFTER, HEAD with commit 7 | 0 / 0 | 1 / 3 | 0 / 0 | 4 / 20 |

- BEFORE static: `Sentry error monitoring` (docs roadmap, 2 chunks), the Sentry SDK's `__SENTRY__` / `__SENTRY_DEBUG__`
  globals (1 chunk, 10 hits; bundled although never initialised), and supabase-js's tracing message (1 chunk).
  BEFORE server: mostly `*.nft.json` traces listing `@sentry/*` files, plus bundled SDK code.
- AFTER, every remaining hit is supabase-js's own text: its tracing-interop message ("Sentry detected: set
  `propagateTraceparent`", keyed on a `sentry-trace` carrier) in the static chunk and two server chunks, and two source
  comments in the matching `.js.map` (server only). No Sentry code, no DSN.

## Evidence 2 — the headers proof

`src/lib/next-config-routes.test.ts` + fixture `src/lib/__fixtures__/next-config/routes-before-sentry-removal.json`
(captured from origin/main `e3a45a74` with `withSentryConfig` in place, `NODE_ENV=production`: `headers()` = one rule
`/(.*)` with 9 headers (CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, HSTS,
X-DNS-Prefetch-Control, COOP, CORP), `redirects()` = the apex → www 308, `rewrites` not defined (null)).

- The test on origin/main's tree (before any change): 5 passed.
- After commit 1, and after commit 7 (with `turbopack: {}`): headers, redirects, rewrites deep-equal; 6 passed.
- Mutant (`nosniff` → `nosniff-mutant`, `permanent: true` → `false`): headers() and redirects() fail (2 failed, 3 passed).
- The same three under `TURBOPACK=auto` on origin/main equal the fixture too (commit 7 section).

## Evidence 5 — the verify run

One run of `scripts/agent-verify.sh` (no flags, as the goal says) on the last code commit
**`1cabc4928df3e403caa296224953e0c35118f5dc`**, `node -v` = **v22.23.5** (`/opt/homebrew/opt/node@22/bin` first on PATH),
started 2026-12-08T18:22:40Z.

Load gate: the second field of `LC_ALL=C sysctl -n vm.loadavg`, compared as a number (`tr ',' '.'`, `LC_ALL=C awk '($2 + 0) < 10'`).
Self-test first: `{ 15.66 3.00 3.00 }` → WAIT 15.66, `{ 9.5 20.00 20.00 }` → GO 9.5, `{ 15,66 3,00 3,00 }` → WAIT 15.66.
The waiter needed two GO readings 30 s apart with no `agent-verify.sh` shell and no `codeql` process running: READY at
2026-12-08T18:22:34Z (GO 5.12); load at start `{ 4.79 10.58 13.31 }`. Before it: `git worktree list --porcelain | wc -c`
= 3771 (well under 16,384), no `e2e/category-chips/.harness`, clean tree.

```
=== EVIDENCE ===
branch: chore/remove-sentry-package @ 1cabc492 (base origin/main @ 58762324)
suite:       PASS 12642 tests passed, 0 failed, 603 files
lint-delta:  PASS errors +0, warnings +0 (npm run lint: 1291 files; head 0 err/87 warn, base 0 err/87 warn)
tsc:         PASS 0 errors
build:       PASS next build ok
v1-css:      PASS check-v1-css OK: chunks/0trsd7l20eda1.css (65903 bytes) has .bg-cream-15 .bg-surface-secondary/60 and none of .text-v2-text .font-v2-mono
v1v2-parity: PASS 126 tests passed, 0 failed, 12 files
rpc-budget:  PASS 36 tests passed, 0 failed, 3 files
codeql:      SKIP not requested (--codeql)
keeper:      SKIP not requested (--keeper)
compare: https://github.com/TeraHashAlpha/teraswap/compare/main...chore/remove-sentry-package
RESULT: PASS
=== END EVIDENCE ===
```

(`diff --stat origin/main...HEAD`: 21 files, +900 / -1384.) No red anywhere, so nothing to quote from `scripts/grok-dispatch.test.mjs`.

**origin/main moved during the goal**: `e3a45a74` → `58762324` (PR #741, viem 2.57.17 → 2.58.8), changing `package.json`
and `package-lock.json`, the same two files this branch changes. Not merged: the files overlap. `git merge-tree
--write-tree HEAD origin/main` exit 0, no conflicts, so a merge would be textually clean. The merged lockfile was not run
through `npm ci`, and the lockfile evidence above is against `e3a45a74`. The verify's base was `58762324`; lint-delta
uses the merge-base `e3a45a74`.

- Last code commit: `1cabc4928df3e403caa296224953e0c35118f5dc`. Docs commit: this file's last edit; its SHA is in the push report.
- Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...chore/remove-sentry-package
- **NOT verified:** CI (not polled; the owner reads it); CodeQL and keeper (not requested, the goal runs the plain verify);
  the e2e `third-party-hosts` capture and its bundle-marker check (CI only; locally the marker build shows 0 marker hits);
  a Vercel deployment build; the merged state with origin/main `58762324`; that the Sentry project receives no events (it
  never could: the DSN was never in the bundle); whether `.map` files reached `.next/static` BEFORE (see commit 7).

Not changed, for the Architect:
- `package.json` `overrides` `"glob": "13.0.7"` and `"minimatch@10.2.5": {...}` now match nothing (dormant).
- The audit gate still asks to delete the `elliptic` GHSA-848j-6mx2-7j84 entry (also on origin/main).
- CLAUDE.md "audit-allowlist.json holds 6 entries": 3 now.
- Old docs still describe Sentry as part of the stack: `TERASWAP-EXECUTION-PLAN.md:57,909,929,932` and
  `SPRINT4-AUDIT-BRIEF.md:92` (history), plus `docs/feedback/fix-privacy-no-usage-tracking.md:103`, which names the
  old guard file.
