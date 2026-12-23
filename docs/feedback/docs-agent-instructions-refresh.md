# Feedback: docs/agent-instructions-refresh (goal 194)

- [x] 1. T1 + T2 in the three agents, `run-goal`, `audit-pr`, the template
- [x] 2. CLAUDE.md: "Local runs on the owner's Mac" (T3), scope and independent judgement (T4)
- [x] 3. Template: goal format (T5), CONTROL without a model (T6)
- [x] 4. CLAUDE.md "Current state" measured 2026-12-22 at `ce962804` (T7)
- [x] 5. Cleanup by the proof rule
- [x] 6. AGENTS.md agrees, parity passes
- [x] 7. Tests of the parity, state and goal-lint scripts pass. `scripts/agent-verify.sh` runs on this file's commit, so that the
  verified commit is the pushed one: its result is in the goal's report, not here

## Feedback

### Concern
- A Grok spec without a `## Files affected` heading passes the dispatcher's `.env*` refusal and its forced interactive mode unseen
  (`scripts/grok-dispatch.sh`, "Files affected extraction"). The new skeleton keeps the heading and says why.
- ADR-028 and ADR-029 are cited across the repo and have no file in `docs/ADR/` (it ends at ADR-027).

### Contradictions in files this goal may not edit
- `security-fix` skill: "fix them together unless the prompt explicitly scopes you to one" against the new Scope line; "latest sprint
  packet"; "one atomic commit per prompt". `supabase-migration` skill: `pg_dump` "in the sprint packet".
- The three scoped CLAUDE.md files cite moved line numbers in `ci.yml`, `e2e.yml` and `keeper-tests.yml`;
  `contracts/order-engine/CLAUDE.md` still says 1240 tests in 52 files (186 test files today); `src/app/api/CLAUDE.md` says 14 / 18
  plain `checkRateLimit` call sites (its grep gives 10 / 14 today).
- `ARCHITECT-INDEX.md` section 8 still gives the old prompt format.

### Not done
- `implementer.md` front matter still says "one atomic SSH-signed commit per requirement": the edit tool refused a front matter change,
  so the new line is in the report for the owner.
