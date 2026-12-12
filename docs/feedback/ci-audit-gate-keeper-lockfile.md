# ci/audit-gate-keeper-lockfile: the dependency gate also reads the keeper's lockfile

Base: origin/main `08c697db` (the goal's facts were measured at `6869105`; re-checked, they hold).

## Checklist

- [ ] 1. The gate audits the root and `contracts/order-engine/executor`; output names the lockfile; allowlist `lockfile` field
- [ ] 2. `--package-lock-only` for the executor, only if shown equal to an installed audit
- [ ] 3. Tests beside the gate's tests
- [ ] 4. CLAUDE.md supply-chain line and allowlist `$comment`, one dated line each
- [ ] Gate and its tests run: 0 blocking for both lockfiles
- [ ] `scripts/agent-verify.sh` on the last code commit (Node 22)
- [ ] Evidence 1-3, push, compare link. No PR action.
