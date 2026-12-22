---
name: run-goal
description: Use when starting or resuming a /goal for a TeraSwap task — lints the goal text, picks the agent, and fixes the exit and evidence steps.
---

# Run a goal

1. **Lint the goal text first:** save it to a file and run `node scripts/goal-lint.mjs FILE`. Fix every `FAIL` line before starting
   (≤ 4000 chars, first non-empty line `CONTROL:`, an `Exit =` clause, no banned phrases, risky commands only on Do-NOT lines, audits say `ANY verdict`).
2. **Pick the agent** (model tiers: `docs/Prompts/_PROMPT-TEMPLATE.md` §0):
   - implementation / chore → `implementer`
   - read-only investigation → `recon`
   - audit of a PR or branch head → `auditor` (see the `audit-pr` skill)
3. **Setup:** dedicated worktree outside the repo (`${TS_WORKTREE_BASE:-$HOME/ts-worktrees}/<slug>`), branch off `origin/main`, real `npm ci`.
   Node version, load gate, flaky tests, processes and the command guard: CLAUDE.md "Local runs on the owner's Mac". The goal's file list is where to start reading, not a limit.
   `docs/feedback/<branch>.md` is always created, in the branch's first commit, with the goal's task checklist; "no empty sections" applies only to its per-prompt sections.
4. **Verify:** `scripts/agent-verify.sh` (`--codeql` for security-relevant changes, `--keeper` when keeper code is touched). Paste the EVIDENCE block.
5. **Exit:** push the branch and report the compare link. Do not open the PR, do not poll CI, do not force-push.
   Exit is reached when the deliverable exists and the report is printed. Anything that departed from the goal (an extra read, a step that could not run, a check skipped and why) goes in the report under "Deviations"; files read beyond the goal's start list go under "Also read". A disclosed deviation is a finished report, never a reason to keep working or to hold the goal open.
   If a premise in the goal is false, ask; the owner's answer supersedes the goal text — record it in the feedback file.
