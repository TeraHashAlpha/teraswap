# chore/audit-gate-parse5 — GHSA-wp8c-jm64-5g84 (parse5, HIGH)

## Checklist

- [x] 1. `npm ci`, the gate on origin/main, advisory range and publish dates read
- [x] 2. `overrides.parse5` 8.1.1 and the lockfile, one dated `$comment` line (no allowlist entry)
- [x] 3. jsdom tests and audit-gate tests
- [x] 4. Verify, FEEDBACK, push

## Deviation, approved by the owner on 2026-12-22

The goal said the lockfile moves parse5 and nothing else. It cannot: parse5 8.1.1 requires `entities ^9.0.0` (8.0.1: `^8.0.0`).
Asked before the change; answer: pin, and entities moves with it.

| package | from -> to | published | used by |
|---|---|---|---|
| `parse5` | 8.0.1 -> 8.1.1 | 2026-11-07 | jsdom 29.1.1 (`^8.0.1`), dev |
| `entities` | 8.0.0 -> 9.0.0 | 2026-10-29 | parse5 only, dev |

Every lockfile entry was compared by script: only these two differ. Written with npm 11.20.0, which enforces `min-release-age=7`.

## Advisory

https://github.com/advisories/GHSA-wp8c-jm64-5g84 : vulnerable `>= 7.0.0, < 8.1.1`, first patched `8.1.1`. Two consecutive low
surrogates (U+DC00 U+DC00) throw a RangeError. Measured with `parse`: 8.0.1 throws `Invalid code point 1114112`, 8.1.1 does not.

## Gate (`node scripts/audit-gate.mjs`)

```
before (ce962804, exit 1)  [package-lock.json] 2 high/critical, 1 allowlisted (zod), 1 blocking (parse5)
after  (71ef70b0, exit 0)  [package-lock.json] 1 high/critical, 1 allowlisted (zod GHSA-mrhx-c7xc-m3w5), 0 blocking
both                       [contracts/order-engine/executor/package-lock.json] 0 high/critical, 0 allowlisted, 0 blocking
```

## Exposure

`npm ls parse5 --all`: one path, `jsdom -> parse5`, dev. With `--omit=dev`: empty. No production path.

parse5 runs only inside vitest's jsdom environment (226 test files). By grep, the HTML it gets is vitest's blank page, literals in
the tests (`content-parity.landing`, `docs-legal-a11y`, `theme-toggle`), our own `renderToString` output (`LandingPage.test.tsx`), and
whatever React or a UI library writes through `innerHTML`. No test or script was found feeding it HTML from the network, and no
script imports jsdom or parse5. This is a search of the source, not a recording of every parse call.

## Verify

- jsdom tests: `CI=true npx vitest run <every test file with @vitest-environment jsdom>`: 226 files, 3047 passed, 0 failed.
- `CI=true npx vitest run scripts/audit-gate.test.mjs scripts/audit-gate.pipe.test.mjs`: 61 passed.
- `caffeinate -i scripts/agent-verify.sh`, one run, on `71ef70b0`, Node v22.23.5, start load 8.71: PASS. Suite 14130/0 (671 files),
  lint +0/+0, tsc, build, v1-css, parity 126, rpc-budget 36. The commit after it changes only this file.
- **NOT verified:** CI (not polled), CodeQL and keeper suites (not requested), `npm ci` on Linux.
