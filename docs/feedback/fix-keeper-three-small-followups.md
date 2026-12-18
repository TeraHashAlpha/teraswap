# fix/keeper-three-small-followups (A123e R5-1, R5-2, R5-3)

Three L findings left by the last audit of PR #775. No keeper behaviour changes.

## Checklist
- [x] R5-1: two tests through the shipped keeper (mutants N6 and N7): `df420281`
- [x] R5-2: the past-block count line names the error kind: `70a245d4`, fixed in `903355cb`
- [x] R5-3: runbook `reconcile-pending` row and § 11: `931faabb`; SPEC §4 needed no change
- [x] verify on the last code commit (`903355cb`): run 3, PASS

## Evidence

**1. Tests** (`basket-leg-boot-search-bound.test.mjs`; `executor.js` unchanged by them, restored byte for byte):
- B9 kills N6 (`latestNumber = s.chainCount`): the found fill is recorded as #4, not #3, and the real #4 never.
  It needs a later process that cannot read its boot window (adopts the stored fill) and no past state.
- B10 kills N7 (`keepFirstFill` dropped in `legSearchFromReconcile`): the first boot's fill #3 is never recorded.
- Under each mutant the other 12 tests of the file passed.

**2. The line**, `Order <id>... <X> -- the search for the fill(s) after its last recorded one goes on in the logs`.
Before, for every cause, X = `the node did not serve the executor's count at a past block`. After:
- pruned (missing trie node / historical state): unchanged
- timeout: `the executor's count at a past block could not be read (TimeoutError)`
- 429: `... could not be read (HttpRequestError, HTTP 429)`; with a JSON-RPC body: `(LimitExceededRpcError)`

`git diff --stat origin/main -- executor.js`: 34 insertions, 1 deletion: the helper `pastReadKind`, one import, one
assignment in the existing `catch` (read by that line only) and the line. No branch, fill or number changes.

**3. Verify** (`caffeinate -i scripts/agent-verify.sh --codeql --keeper`, `node -v` v22.23.5):

| Run | SHA | Load at start | Result |
|---|---|---|---|
| 1 (19:18-19:47) | `931faabb` | 7.06 | PASS: suite 13525/0, CodeQL 0 new, keeper 3591/0 on Node 20 and 22 |
| 2 (from 19:54) | `903355cb` | 7.79 | no result: Claude Code stopped it, system critically low on memory |
| 3 (20:50-21:12) | `bb4efeaa` | 6.72 | PASS: suite 13525/0, CodeQL 0 new, keeper 3592/0 on Node 20 and 22 |

`bb4efeaa` is `903355cb` plus this file. Run 3 is the one for the pushed code (run 1 predates the fix). The owner chose
to restart after run 2; run 3 waited for another session's verify (`split-dca-site-foundations`) to end. Load rose to
26 during run 1 (Spotlight).
Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/keeper-three-small-followups

**NOT verified:** CI; Linux; real providers' error bodies and a real non-archive node (the errors are the shipped
viem's against the local stub); no test drives a `moved` entry held by a running search (the § 9 row is read from the
code).

## Feedback — P1-P3 (`903355cb`)

### Edge case
- viem's innermost cause under a JSON-RPC error is the raw body, with no name: `70a245d4` printed `(Error)` for a
  429 answered with a JSON-RPC body. A probe found it after run 1; fixed in a fourth commit.

### Concern
- Not changed (pre-existing): `SPEC-BASKET-DCA.md` §4 still says a node without the block's state "holds the fill";
  since goal 168e the fill is numbered by the count now.
- Same class, not changed (one log text): the lines "the node cannot serve the state at its block / its fill's block"
  print for any failed past-block read in `reconcile.js`, a timeout or a 429 included.
- Not tested: the reconcile list keeps one entry per order, so an entry added by the running search would replace a
  waiting `moved` one.

### Process
- The command guard refused one probe (`push +` in its text, from `links.push(`). The step was stopped and reported;
  the owner ruled it a false positive and said to write the file with the file tool (done, in the scratchpad).
- Read beyond the goal's list: `boot-reconcile.js`, `reconcile.js`, `basket-db.js`, `retry-policy.js`, `redact.js`,
  other `executor.js` ranges, the leg/viem test fixtures, `wrapped-viem-errors.test.mjs`,
  `runbook-basket-section.test.mjs`, SPEC §4, one memory note; `ps`/`lsof` to check for another session.
- Run 2 left a worktree registered (`agent-verify.DHvd4H/base-wt` under `$TMPDIR`); after run 3 none was. I did not
  remove it.
