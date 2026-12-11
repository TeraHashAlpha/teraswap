# Feedback: chore/dependency-exceptions-2026-12

Goal: the zod exception in `audit-allowlist.json` expires 2026-12-22, so the dependency gate turns red on every PR on 2026-12-23.
Base: origin/main `6869105c` (the goal named `84c45e99`; main moved by PR #768, no file on the goal's read list changed).
Measured 2026-12-11, Node v22.23.5, npm 10.9.9, `npm ci` at the root (exit 0).

## Task checklist

- [x] Commit 1: measure, change nothing (table below)
- [ ] Commit 2: zod entry (no installable fix found, so renew to 2027-01-21)
- [ ] Commit 3: delete the uuid and elliptic entries, gate output quoted before and after
- [ ] Commit 4: housekeeping (unused `overrides` keys, CLAUDE.md supply-chain bullet, `$comment` lines)
- [ ] Gate and its tests, then ONE `scripts/agent-verify.sh` on the last code commit
- [ ] Final FEEDBACK edit (evidence 1-4), push, compare link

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
