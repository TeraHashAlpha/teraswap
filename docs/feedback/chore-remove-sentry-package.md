# Feedback — chore/remove-sentry-package

Goal: remove `@sentry/nextjs` (never initialised, `docs/security/SENTRY-STATUS.md`). Dependabot's PR #753 raises it to
11.24.0, which breaks next.config.js: `withSentryConfig` stops being exported from the package root in v11. The
installed 10.78.0 already warns, measured on origin/main: `[@sentry/nextjs] Importing withSentryConfig from
@sentry/nextjs is deprecated and will stop working in v11`. Owner decision: remove it.

Base: origin/main `e3a45a74` (PR #763). Worktree `~/ts-worktrees/remove-sentry-package`. Node v22.23.5, npm 10.9.9
(`/opt/homebrew/opt/node@22/bin` first on PATH). `npm ci` exit 0.

## Checklist

- [ ] 1. Remove the package (package.json, next.config.js, the three `sentry.*.config.ts`, global-error.tsx) + headers proof test
- [ ] 2. Lockfile: only loses packages
- [ ] 3. Guard: "Sentry is not installed"
- [ ] 4. Visible text: the two docs lines + the global-error sentence; list every other mention, ask once
- [ ] 5. Docs: SENTRY-STATUS.md, .env.example, csp-policy.js comment
- [ ] 6. minimatch GHSA-g3hv-75wg-m249
- [ ] Verify (once), FEEDBACK, push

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
