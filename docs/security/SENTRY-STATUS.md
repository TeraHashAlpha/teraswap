# Sentry status — not installed (package removed 2026-12-08, `chore/remove-sentry-package`)

**Sentry sends nothing from production today: not from the browser, not from the server.** Since 2026-12-08 it is not
even installed: `@sentry/nextjs` left `package.json` and the lockfile (with the 78 packages only it pulled),
`next.config.js` exports its config without `withSentryConfig`, and the three `sentry.*.config.ts` files moved to
`archive/` (kept, never loaded).

## Why it was removed

It was never initialised (status verified 2026-11-06, `fix/user-ip-privacy`): there was no `instrumentation-client.ts`
(the only client hook Turbopack honours) and no `instrumentation.ts` (the server / edge hook), so the three config files
were never loaded and `src/app/global-error.tsx`'s `Sentry.captureException` was a no-op. A production build with a
dummy DSN had 0 copies of it under `.next/static` and `.next/server`. Dependabot's PR #753 then raised the package to
11.24.0, where `withSentryConfig` is no longer exported from the package root, which breaks `next.config.js`. The owner
decided to remove the package rather than carry a dependency that did nothing.

What changed for visitors: `global-error.tsx` logs the error to the browser console (`console.error`) and says "An
unexpected error occurred. Please try again." instead of "The team has been notified."; the docs roadmap no longer lists
"Sentry error monitoring". Evidence (marker-DSN builds before and after, the headers proof, the lockfile list):
`docs/feedback/chore-remove-sentry-package.md`.

## What keeps it that way

- `src/lib/sentry-not-installed.test.ts` fails if a `@sentry/*` package appears in `package.json` or in the root
  lockfile, if a file under `src/` or at the repo root imports `@sentry/`, if an `instrumentation*` file appears, if a
  `sentry.*.config.*` file appears at the root or under `src/`, or if `next.config.js` gains a `tunnelRoute`.
- The CSP (`csp-policy.js`) has no Sentry ingest host (pinned by `src/lib/security-headers.test.ts`), so a browser SDK
  could not send even if one were added and initialised.
- The CI capture (`e2e/third-party-hosts`) builds with a marker Sentry DSN and fails on any third-party host.

## If Sentry is wanted later

That is a product decision with a privacy cost (error events carry the visitor's IP, user agent and URL to a third
party unless they are tunnelled through our own origin). It needs: the package added back (`@sentry/nextjs` and
`withSentryConfig`, or its successor), `instrumentation-client.ts` + `instrumentation.ts`,
a same-origin `tunnelRoute`, IP scrubbing, an updated Privacy Policy §8, and an update to the three guards above.
**Do not enable it as a side effect of another change.**
