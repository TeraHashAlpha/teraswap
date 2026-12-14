# Feedback: chore/dependency-exceptions-2026-12

Goal: the zod exception in `audit-allowlist.json` expires 2026-12-22, so the dependency gate turns red on every PR on 2026-12-23.
Base: origin/main `6869105c` (the goal named `84c45e99`; main moved by PR #768, no file on the goal's read list changed).
Measured 2026-12-11, Node v22.23.5, npm 10.9.9, `npm ci` at the root (exit 0).

## Task checklist

- [x] Commit 1: measure, change nothing (table below)
- [x] Commit 2: zod entry (no installable fix found, so renew to 2027-01-21)
- [x] Commit 3: delete the uuid and elliptic entries, gate output quoted before and after
- [x] Commit 4: housekeeping (unused `overrides` keys, CLAUDE.md supply-chain bullet, `$comment` lines)
- [x] Gate and its tests, then ONE `scripts/agent-verify.sh` on the last code commit
- [x] Final FEEDBACK edit (evidence 1-4), push, compare link

## Reads beyond the goal's list (noted as the goal requires)

- `docs/feedback/chore-dependabot-alerts-2026-11.evidence.md`, section C: the allowlist `reason` cites it as the November reachability method, which I repeated.
- `scripts/check-agents-parity.mjs`, `scripts/gen-claude-state.mjs`: read only to learn whether editing CLAUDE.md breaks a check (see commit 4).
- `.github/workflows/ci.yml:88-89` (grep only): the gate's CI call.
- `gh api /advisories/GHSA-mrhx-c7xc-m3w5` (public advisory text) and `npm view` for registry data. No `.env*` file read.

## 1. Commit 1: measurement table

Gate today, before any change: `1 high/critical advisory present, 1 allowlisted, 0 blocking`, PASSED (full output in section 2).
Gate tests (`CI=true npx vitest run scripts/audit-gate.test.mjs scripts/audit-gate.pipe.test.mjs`): 2 files, 40 tests, 0 failed. My first try ran them under `node --test`, which crashes on the vitest import; that was a wrong runner, not a test failure.
"Aged" means published 7 or more days before 2026-12-11 (cut-off 2026-12-04T18:11Z), checked per version with `npm view NAME time --json` because npm 10 ignores `min-release-age`.

| | Copy A: zod 3.25.76 | Copy B: zod 3.22.4 |
|---|---|---|
| Dependency path | root `wagmi` 2.19.5 (exact pin in package.json) > `@wagmi/connectors` 6.2.0 (exact) > `@base-org/account` 2.4.0 (exact) > `@coinbase/cdp-sdk` 1.48.2 (`^1.0.0`) > `zod ^3.25.76` | root `wagmi` 2.19.5 > `@wagmi/connectors` 6.2.0 > `@walletconnect/ethereum-provider` 2.21.1 (exact) > `@reown/appkit` 1.7.8 (exact) > `@reown/appkit-wallet` 1.7.8 (exact) > `zod 3.22.4` (exact) |
| Range the repo accepts for the zod-owning parent | `@coinbase/cdp-sdk ^1.0.0` (from `@base-org/account`) | none: every edge from wagmi down to `appkit-wallet` is an exact pin |
| Aged parent release that takes zod >= 4.6.6 | YES: `@coinbase/cdp-sdk` 1.64.0 (2026-12-02, 9 d old) takes `zod ^4.6.7`. 1.46.0 to 1.62.0 take `^3.25.76`; 1.63.0 is not in the registry; 1.64.1 (2026-12-09, 2 d) is too young | NO: every `@reown/appkit-wallet` release from 1.7.0 to 2.0.0 (2026-11-16) depends on `zod 3.22.4`. `@wagmi/connectors` 6.2.0 pins `@walletconnect/ethereum-provider` 2.21.1 exactly and wagmi pins connectors exactly; the only newer connectors (8.x) belong to wagmi 3, which this repo forbids. wagmi 2.x has no release after 2.19.5 (already installed) |
| Patched 3.x exists | NO: the advisory's only patched version is 4.6.6 (`< 4.6.6` vulnerable); the last zod 3.x is 3.25.76 (2025-07-08) | NO (same) |
| `npm audit` fix today | `@coinbase/cdp-sdk`: `fixAvailable: true` (non-major, 1.64.x) | `@reown/appkit-wallet`: `fixAvailable` = wagmi 3.7.12, `isSemVerMajor: true` (was 3.7.11 in November) |
| Reachability (build exit 0) | absent, see below | absent, see below |

What the cdp-sdk 1.64.0 fix would cost (dry run in a scratch copy of package.json and lockfile, nothing in this worktree touched): it needs an `overrides` pin `"@coinbase/cdp-sdk": "1.64.0"` (a plain update would take 1.64.1, 2 d old). The lockfile then changes 44 packages, adds 6 and removes 2, including `@solana/kit` 5.5.1 to 8.6.0 (a major, transitive), `@solana-program/system` 0.10 to 0.16, `@solana-program/token` 0.9 to 0.16, `abitype` 1.0.6 to 1.3.0, axios `1.13.6` to `^1.18.0`, a new `bs58`. After it, `npm audit` still reports zod HIGH on `node_modules/@wagmi/connectors/node_modules/zod` (copy B): high 11 to 10, and the same advisory id stays. So copy A can be fixed, copy B cannot, and the allowlist entry is one entry for the advisory, so it cannot be deleted.

Reachability, re-measured on `npm run build` of this branch (exit 0; 254 `.js` files in `.next/static`, 757 in `.next/server`, 68 `.nft.json`). Markers first confirmed in the installed sources (`invalid_union_discriminator` in cdp-sdk's `zod/v3/ZodError.js`, `ZodParsedType` in `@wagmi/connectors/node_modules/zod/lib/types.js`, `handleArrayResult` only in cdp-sdk's `zod/v4/core/schemas.*`, 0 in 3.22.4):

| Marker | Browser files | Server files |
|---|---|---|
| `invalid_union_discriminator`, `invalid_type_error`, `ZodParsedType` (zod 3.x) | 0 | 0 |
| `_zod`, `$ZodError`, `$ZodType`, `too_big` (zod 4.x) | 0 | 0 |
| `handleArrayResult` (the function the advisory names) | 0 | 0 |
| `.nft.json` files naming `@coinbase/cdp-sdk`, `@reown/appkit-wallet` or `node_modules/zod` | 0 of 68 (control: `node_modules/next/` 68, `/react/` 2) | |

The strings `cdp-sdk` or `appkit-wallet` appear in 4 files (1 browser, 3 SSR server chunks) only as the storage-key constant `"@appkit-wallet/SOCIAL_USERNAME"`, the same non-library hit November recorded (November saw it in the browser only). First-party imports of zod in `src/`, `scripts/`, `workers/`, `contracts/order-engine/executor`: 0.

Conclusion of commit 1: no installable fix removes the advisory. The 30-day renewal branch applies.

## 2. Commit 2: which branch and why

Branch taken: NO installable fix, so the zod entry is renewed `expires` 2026-12-22 to 2027-01-21 (owner decision of 2026-12-11), `reason` rewritten with the section 1 measurement, all other fields kept. Why: copy 3.22.4 (`@reown/appkit-wallet`) has no fix in any release and every edge above it is an exact pin down to wagmi 2.19.5, the last wagmi 2.x; the only remaining route is wagmi 3, forbidden. Copy 3.25.76 does have an aged in-range fix (`@coinbase/cdp-sdk` 1.64.0), but it would not delete the entry, because the advisory stays through the other copy (dry run: high 11 to 10, zod still HIGH on `@wagmi/connectors/node_modules/zod`), and it would change 52 lockfile entries including `@solana/kit` 5 to 8. The goal bans bumping dependencies commit 2 does not need, so it is NOT applied. Owner may still want it as a separate, deliberate change: it needs the `overrides` pin `@coinbase/cdp-sdk 1.64.0` (plain update would take the 2-day-old 1.64.1) and a check of the 52 new or changed transitive versions against the 7-day age. No `overrides` to zod 4 was made. The wallet e2e proof the goal asks for applies only to the fix branch, so it was not run.

Gate, before (HEAD of main, `npm audit` today):
```
audit-gate: 1 high/critical advisory present, 1 allowlisted, 0 blocking.
  ALLOWLISTED  HIGH     zod (GHSA-mrhx-c7xc-m3w5) — fix none for 3.x (4.6.6 only), expires 2026-12-22
audit-gate PASSED
```
Gate, after commits 2 and 3 (full output is the same 3 lines with `expires 2027-01-21`):
```
audit-gate: 1 high/critical advisory present, 1 allowlisted, 0 blocking.
  ALLOWLISTED  HIGH     zod (GHSA-mrhx-c7xc-m3w5) — fix none for 3.x (4.6.6 only), expires 2027-01-21
audit-gate PASSED — no un-allowlisted high/critical advisories.
```

## 3. Removals and their proof

| Removed | Proof |
|---|---|
| allowlist entry uuid `GHSA-w5hq-g745-h8pq` | gate before (zod already renewed): `0 blocking`, line `NOT BLOCKING uuid ... still in npm audit as moderate`; after: `0 blocking`, PASSED. Same verdict. `npm audit`: uuid moderate only |
| allowlist entry elliptic `GHSA-848j-6mx2-7j84` | gate before: line `RESOLVED elliptic ... no longer appears in npm audit of the root lockfile`; after: same verdict. `contracts/order-engine` lockfile (the one it named, not gated): elliptic is `low`, which the gate does not block |
| `overrides` key `glob` | `npm ls glob --all` prints `(empty)` before and after |
| `overrides` key `minimatch@10.2.5` | `npm ls minimatch brace-expansion --all` lists minimatch 3.1.5 and 11.0.10, brace-expansion 1.1.21 and 5.0.12 only; no minimatch 10.2.5. The `minimatch@3.1.5` key stays (3.1.5 installed) |
| every other key (23 left) | each matched an installed package (lockfile check with semver per key; nested parents `minimatch@3.1.5`, `next`, `@walletconnect/jsonrpc-ws-connection` installed) |

After removing the keys: `npm ci --dry-run` exit 0, `npm ls` exit 1 only on the pre-existing `invalid: zod@4.6.6` (same before; November note D4), lockfile unchanged. `npm install --package-lock-only` with npm 10.9.9 rewrote 12 lines (dropped `libc` arrays) that have nothing to do with overrides; I restored the committed lockfile, so the branch does not touch `package-lock.json`.

CLAUDE.md supply-chain bullet: it held no entry count, only "read the file"; it now states 1 entry, the zod id, `expires` 2027-01-21, the red date and the two deletions, and the `ci.yml:73-86` cite is corrected to `ci.yml:75-89` (the `audit` job). That moves the CLAUDE.md hash, so `AGENTS.md` line 1 was regenerated with `node scripts/check-agents-parity.mjs --write` (AGENTS.md has no supply-chain text to review). `$comment`: 5 dated 2026-12-11 lines, one per change (zod, uuid, elliptic, two override keys).

## 4. Dates, runs, SHAs

- The gate next turns red by itself on **2027-01-22** (last green day 2027-01-21). Proof with the gate's own date override, outside CI: `AUDIT_GATE_TODAY=2027-01-21` PASSED; `2027-01-22` FAILED with `EXPIRED allowlist entry GHSA-mrhx-c7xc-m3w5 (expired 2027-01-21)`.
- `node -v`: v22.23.5 (npm 10.9.9). Load gate: awk `$2+0 < 10` tested first: `{ 15.66 ... }` CLOSED, `{ 9.5 ... }` OPEN; load at start `{ 7.56 13.00 11.43 }`, 2026-12-11T18:19:40Z.
- Verify runs (1): `scripts/agent-verify.sh` on `dc7fad24` (the last code commit): RESULT PASS. suite 13124 passed / 0 failed / 628 files; lint-delta +0 errors +0 warnings (0 err / 87 warn both sides); tsc 0; build ok; v1-css ok; v1v2-parity 126 passed; rpc-budget 36 passed; codeql and keeper SKIP (not requested; no source change). Logs: `~/ts-worktrees/dependency-exceptions-2026-12.verify`.
- Gate tests (`vitest run` the two audit-gate test files, plus `check-agents-parity.test.mjs`): 56 passed, 0 failed.
- SHAs: last code commit `dc7fad24`; this FEEDBACK is the docs-only commit on top (pushed head named in the compare report). Branch base `6869105c`.
- Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...chore/dependency-exceptions-2026-12

## Findings for the owner

- **Concern.** `contracts/order-engine`'s lockfile has 5 high advisories (zod via `hardhat` and `@nomicfoundation/hardhat-zod-utils`, hardhat itself, two hardhat plugins). The gate audits only the root lockfile, so they are neither gated nor allowlisted. Dev tooling, not the keeper runtime (the executor lockfile is 0), but the same zod advisory and the same renewal date will matter if the gate ever covers that lockfile. Not investigated further.
- **Edge case.** `@coinbase/cdp-sdk` 1.64.0 is the only installable partial fix; it needs the owner's call (see section 2).
- **Test gap.** The gate has no check that an `overrides` key still matches an installed package; this branch found two stale ones by hand.

NOT verified: CI (not polled, runs when the owner opens the PR), CodeQL and the keeper suites (not requested, no source change), the wallet e2e (applies only to the fix branch), Firefox/Safari, production.
