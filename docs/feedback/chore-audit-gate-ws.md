# chore/audit-gate-ws: `audit-gate` red on every open PR (GHSA-37g9-w4hg-h9qr, ws)

## Tasks
- [x] 1. Advisory facts, every dependency path, where ws runs (keeper source read; bundle/trace proof after the verify build)
- [x] 2. Patched versions are installable under `min-release-age=7`: `overrides` pins in the root and the keeper (no allowlist entry, no question needed)
- [ ] 4. The gate fails closed when `npm audit` did not run (3 shapes), with tests and mutants
- [ ] 5. Keeper lockfile audit, report only
- [ ] Verify: `agent-verify.sh --keeper` once on the last code commit + `audit-gate.mjs` exit 0
