---
name: audit-pr
description: Use when asked to audit a PR or branch head for TeraSwap — runs the read-only auditor agent in a detached worktree and ends with a fixed VERDICT line.
---

# Audit a PR

Delegate to the **`auditor`** subagent (it has no Edit/Write and a hook that refuses `git commit|push`, `gh` writes and any git that moves a ref). Give it:

- the PR number or branch, and the **full head sha** (`gh pr view N --json headRefOid`);
- the scope (files/areas) as the place to start, not a limit on reading, and any open findings to re-check (`docs/security/AUDIT-TOTAL.md`);
- "Exit = the report is delivered on ANY verdict."

Anything that departed from the goal (an extra read, a step that could not run, a check skipped and why) goes in the report under "Deviations". A disclosed deviation is a finished report, never a reason to keep working or to hold the goal open.

The auditor builds only in a detached worktree (`git fetch origin pull/<N>/head`, then `git worktree add --detach "${TS_WORKTREE_BASE:-$HOME/ts-worktrees}/audit-<slug>" <full-sha>`; `gh pr checkout` is refused for it), real `npm ci`, `scripts/agent-verify.sh`, `--codeql` when the
change is security-relevant). Findings are `[C|H|M|L] path:line — title — failure scenario`; the parent re-verifies every C and H before relaying.
The report's **last line** is exactly `VERDICT: 0C/0H → approved` or `VERDICT: blocked — nC/nH`. Medium/Low never change the verdict.
