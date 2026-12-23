# Feedback: docs/agent-instructions-stale-facts (goal 196)

- [x] A1 workflow line pins → job names
- [x] A2 tx-analyzer: V3 decode line, fallback RPC, `cast sig` / `4byte`
- [x] A3 adapter: router check
- [x] A4 api-route + `src/app/api/CLAUDE.md`: route limits
- [x] A5 moved code pins and counts
- [x] A6 UI v2: where tests run
- [x] A7 keeper test count
- [x] A8 auditor / recon: read-only lines
- [x] A9 implementer description
- [x] A10 security-fix, supabase-migration
- [x] B git references, Do NOT 8, AGENTS.md path, ADR-028
- [x] C memory notes (outside the repo)
- [x] state + parity checks and tests. The one full verification runs on this file's commit; its result is in the report.

## Feedback — goal 196 (branch docs/agent-instructions-stale-facts @ 0b75dd94)

### Assumption that was wrong
- A8: `scripts/agent-hooks.test.mjs` requires `SSH-signed` and `noreply` in all three agent files, so auditor and recon keep one
  sentence about the commits they read (no signing instructions) after "No commits, no pushes."

### Concern
- `supabase-migration`: the `pg_dump` is now kept out of the repo (it holds real rows), not written into a committed file.
- Do NOT 5 still says "the latest sprint packet" (last one is SPRINT-48). Not changed: it is a security rule outside this goal.
- ADR-028 and ADR-029 are cited across the repo and have no file in `docs/ADR/`. ADR-030 is cited nowhere and has no file.
- `tx-analyzer/abis/TeraSwapOrderExecutor.json` has no V3 struct.
- `https://eth.llamarpc.com` (skill fallback and `registry.ts` mainnet primary) answered HTTP 525 once on 2026-12-22.

### Test gap
- No test checks that the facts in `.claude/skills/` match the code; the V3 decode line was checked by hand against the keeper ABI.
