# chore/audit-gate-cross-spawn-2: `audit-gate` red on every open PR (GHSA-m6qr-m48x-3xhh)

## Tasks
- [x] 1. Advisory facts, dependency paths, exposure re-measured on `847af721`
- [x] 2. Is a fixed version installable today? No (`ETARGET` for 7.1.0, 7.1.2 and `^7.1.0`, 2026-12-04T11:10Z)
- [ ] 3. Ask once, then add the entry the owner chooses
- [ ] 4. Follow-up time and whether PR #751 is enough
- [ ] Verify: `agent-verify.sh` once on the last code commit + `audit-gate.mjs` exit 0
