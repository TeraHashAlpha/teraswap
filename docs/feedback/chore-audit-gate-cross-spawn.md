# chore/audit-gate-cross-spawn: `audit-gate` red on every open PR (GHSA-ghv9-86vm-4v8m)

## Tasks
- [ ] 1. Advisory facts, every dependency path, what ships
- [ ] 2/3. Patched pin, or ask once and add the entry the owner approves
- [ ] 4. Delete the allowlist entries confirmed gone; keep zod; CLAUDE.md line only if wrong
- [ ] 5. The gate's `RESOLVED` wording, with a test (policy unchanged)
- [ ] Verify: `agent-verify.sh` once on the last code commit (load < 10) + `audit-gate.mjs` exit 0
