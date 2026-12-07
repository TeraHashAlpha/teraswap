# chore/cross-spawn-pin-allowlist-cleanup: pin cross-spawn 7.1.2 before the allowlist expires (gate red from 2026-12-09)

## Tasks
- [ ] 1. cross-spawn: `npm view` age of 7.1.2, no advisory names it; `overrides` pin, lockfile, delete the three entries
- [ ] 2. glob: pin 13.0.7 if it removes GHSA-3g3m-2fjr-6pw4 with no major bump; then delete its entry
- [ ] 3. contracts/order-engine: `overrides` ws 8.23.0, that lockfile only
- [ ] 4. elliptic: which lockfile still has it, is a fix installable, delete only if gone everywhere
- [ ] 5. Report: entries left, expiries, next date the gate reds by itself
- [ ] Verify: `agent-verify.sh` once on the last code commit (Node 22) + `audit-gate.mjs` exit 0, load gate `$2+0 < 10`
