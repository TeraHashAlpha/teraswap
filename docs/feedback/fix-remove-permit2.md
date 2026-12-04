# fix/remove-permit2

Owner decision 2026-11-29: TeraSwap does not use Permit2. Base: origin/main `03308a89`.

**Auditor required** (the swap approval flow changed). Open the PR as Draft.

## Checklist
- [x] New tests, red on origin/main first
- [x] Remove the `permit2` approval method and what only served it (v1 + v2)
- [x] Archive Permit2EducationModal / Permit2Sheet (and their tests)
- [x] Remove visible text that says or implies TeraSwap uses Permit2
- [x] Remove Permit2-only constants and helpers; replace the caps guard
- [x] CLAUDE.md line, parity and state block
- [x] Differential: approval plans + swap lifecycle states, v1 and v2
- [x] Real browser, production build, v1 and v2
- [x] `scripts/agent-verify.sh --codeql` once on the last code commit

## Owner answers (asked once, 2026-11-29/30; they supersede the goal text)
1. Mixed sentences: delete the whole Help sentence and the whole Docs parenthetical.
2. `approving_permit2` is also the exact flow's in-flight status (premise correction): rename it to `approving`;
   remove the never-set `signing` approval status and its `Signing...` branches.
3. Dead EIP-2612 code goes too: `planApproval`, method `eip2612`, the `nonces()` read and its ABI.
4. Keep the approvals-list record method `permit2` and its `Permit2` label (reads an existing allowance record).

## Evidence

The 15-line block cannot hold one line per file, so item (1) points to "Files" below.

- **(1)** Files: 49 changed or moved in the code commit (19 non-test edits, 4 moves to `archive/`, 26 tests), plus this folder. One line each under "Files".
- **(2)** Hook differential (real `useApproval`, main vs branch): 16,200 cells byte-identical, sha256 `868ccf0b…c8056c`; 648 approve writes each side; only normalisation `approving_permit2`→`approving` (216). Non-spender reads: main 35,856, branch 0.
- **(2)** UI differential: 209,300 lines identical, sha256 `3681e5c2…013a6a1` (`ctaFor`, confirm button, SwapButton, ApprovalStep, quote panels, whole v1 SwapBox and v2 SwapCard). `signing` and `permit2` plans were not fed.
- **(2)** ONE MEASURED DIFFERENCE, outside the matrix: on main, a late answer from the Permit2-allowance or `nonces()` read mid-approval reset the status to `idle`; the branch stays `approving`.
- **(2)** Browser (production builds, CSP on, Chromium headless shell, stubbed chain/APIs, no-key wallet, CoW USDC→ETH, v1+v2): main 4/4, branch 4/4. Same prompts, labels and approve call. Needs approval: `approve` on USDC to the CoW VaultRelayer for exactly 300000000, then signature. Allowance set: signature only. No page errors.
- **(3)** Permit2 stays for: recognising spenders/routers, labelling a recorded allowance, the "check OTHER dApps" warnings, the true "not Permit2" Docs sentence, the nonce-bitmap pattern, 0x allowance-holder notes, comments, tests, `archive/`. Detail below.
- **(4)** CHANGED EXPECTATIONS: `approving_permit2` IS NOW `approving`; EVERY `signing` APPROVAL EXPECTATION IS REMOVED; EXPLAINER, SHEET AND CAPS TESTS ARE GONE OR REPLACED. Full list below.
- **(4)** Tests: 9 new (3 useApproval, 1 SwapButton, 5 guard). Before any source change: 17 new or changed tests failed, 171 passed, in 8 files (all 8 red).
- **(4)** Verify, one run, on `7a846a6b`: **RESULT PASS** (1-min load 4.20 at start). suite 12371/0 in 585 files; lint-delta +0 errors, −2 warnings; tsc 0; build, v1-css OK; v1v2-parity 123/0; rpc-budget 36/0; codeql new 0 (head 11, base 11); keeper SKIP.
- **(4)** SHAs: code `7a846a6bd7be7b527e3b93696bc5eaf8f741ec1a`; docs: the commit that adds this text (a file cannot name its own commit; the report does). First docs commit `129aef62`.
- **(4)** Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/remove-permit2
- **(4)** NOT verified: CI, Linux, production, a real wallet or mainnet; in the browser, only CoW on chain 1 (no FeeCollector or direct-router swap, no Base or Arbitrum); Arbitrum in the hook differential; Safari, Firefox, mobile; keeper; the merge with `docs/honest-claims-followups`.

## Facts (confirmed)
- FeeCollector pulls with `safeTransferFrom` (`TeraSwapFeeCollector.sol:261`); the V3 executor at `:557` (v2 executor at `:483`).
- `useApproval` only ever planned `exact` or nothing. The `permit2` branch approved `uint160` max and had no signing step.
- `getPermit2Deadline` / `getPermit2Expiration` had no caller. The Help sentence "We use Permit2 for gasless approvals" was false.

## Where Permit2 stays, and why
- `PERMIT2_ADDRESS` / `contracts.permit2`, to recognise spenders and routers: `constants.ts`, `trusted-addresses.ts`, `api.ts` (`ROUTER_WHITELIST`), `chains/routers.ts`, `chains/registry.ts`, `chains/types.ts`. Changing these changes a gate. The guard pins who may use the address.
- Approvals-list record method `permit2` and its `Permit2` label: `useActiveApprovals.ts`, `ActiveApprovals.tsx`, `portfolio-model.ts` (owner answer 4).
- "Check Permit2 allowances granted to other dApps": `ActiveApprovals.tsx:106`, `ApprovalsPanel.tsx:101`.
- "never an infinite/max-uint approval, and not Permit2." (true): `DocsPage.tsx`, `DocsTabV2.tsx`.
- Permit2-style unordered nonce bitmap: `v3-nonce-bitmap.ts`, `order-engine/index.ts`, the V3 contract.
- The 0x allowance-holder path: comments in `adapters/zerox.ts`.
- Comments only: `useSwap.ts`, `useOrderEngine.ts`, `useOrderApproval.ts`, `OrderReviewModal.tsx`, `app/api/orders/route.ts`, `constants.ts`, `chains/activation.ts`, `trusted-addresses.ts`, `api.ts`, `NoFeedConsentModal.tsx`.
- Tests, claim guards and `archive/`.

## CHANGED EXPECTATIONS
- `useApproval.test.ts`: THE IN-FLIGHT STATUS IS `approving`, NOT `approving_permit2`. THE `needsPermit2Education` ASSERTION AND THE 2 `nonces()` CASES ARE REMOVED.
- `SwapButton.test.tsx`, `cta.test.ts`: `approving`. THE `Signing...` CTA ROW IS REMOVED.
- `confirm-path.lifecycle.test.tsx`: THE WALK IS `approving` → `error`; THE `Signing...` STEP IS REMOVED.
- `a11y-edge.lifecycle.test.tsx`: `approving`. THE `signing` FOCUS-WALK STEP AND THE "signing the approval" ESC ROW ARE REMOVED.
- `swap-card.test.tsx`: THE PERMIT2 SHEET TEST IS REMOVED. `review-guards.lifecycle.test.tsx`: THE L-3 PERMIT2 BLOCK IS REMOVED.
- `Permit2EducationModal.test.tsx` (13 `it`) AND `permit2-sheet.test.tsx` (6 `it`) NO LONGER RUN (archived). Both cover only the removed components.
- `browser-storage-list.test.ts`: THE 2 EXPLAINER WRITER ROWS ARE REMOVED.
- `privacy-copy.test.tsx`: THE PHRASE "the Permit2 explainer" IS REPLACED, AND §3.3 MUST NOW NOT NAME PERMIT2 OR AN EXPLAINER.
- `no-post-execution-claim.test.tsx`: THE PERMIT2-CAPS GUARD (caller test, config test, 4 rendered checks, its wording and caller-detector self-tests, the planner assertion) IS REPLACED BY A DENY-BY-DEFAULT GUARD: ANY STRING OR JSX TEXT NAMING PERMIT2 FAILS UNLESS ITS EXACT TEXT, FILE AND USE COUNT ARE ALLOW-LISTED. The "`useApproval` plans only `exact`" test and the `setPlan`-reader self-test stay.
- 15 other test files drop only the removed mock fields, mock imports and one comment phrase: DigitRoller, SwapBox.chain-switch-fallback, SwapBox.explorer-link, SwapBox.price-tiers, SwapBox, parity-sweep, shell-surfaces-sweep, content-parity.swap, retire-force-mev, executing-press, execution, frozen-amounts, gates, sounds-toasts-parity, swap-toast-chain. `rpc-budget/scenarios.tsx`: comment only.

## Verification runs
- `scripts/agent-verify.sh --codeql`: **one run**, on `7a846a6b`, PASS (codeql: security-extended, pack 2.5.0, CLI 2.27.5, new by rule+file+message 0). Load 4.20 at start, 3.60 at end.
- The tree was clean for that run: the evidence folder was held outside the repo and added with this docs commit.
- Not an agent-verify run: a full vitest suite before the code commit gave 12370 passed, 1 failed, a 5000 ms timeout in `src/hooks/useQuote.log-quote.callers.test.ts` (a file this branch does not touch; 1-minute load was 19.6 just after). I did not rerun it alone or change it. The verify suite on the commit had 0 failures.

## Differential and browser: how to read the harness
- The `*.txt` files in `fix-remove-permit2/` are the harness as run, kept as text so no tool picks them up. In the two runner scripts my home path is rewritten to `$HOME`. The runners expect the files without the `differential-` / `browser-` prefix and the `.txt` suffix.
- Hook matrix: chains {1, 8453} × tokens {none, ETH, USDC, WETH} × 5 amounts × spenders {none, trusted, untrusted} × spender allowance {unread, zero, below, equal, above} × 3 Permit2 allowances × 3 nonces × {confirm, reject, fail}. Compared: plan, status, `isReady`, error, writes, activity records, refetches, the spender read.
- UI line counts: `ctaFor` 202,752; SwapButton 5,600; whole v1 SwapBox 320 and v2 SwapCard 320 (review dialog open in 160); ApprovalStep 200; confirm button 100; quote panels 4 + 4.
- Browser steps, per UI: connect, flip to USDC→ETH, type 300 (v2: open the review sheet), read the swap button. With no allowance, press it and wait through "Approving..." until it shows the post-approval label. Then press it, confirm the CoW order review, sign, and wait for the stubbed order to settle. The branch run also asserts that prompts, approve call and labels equal main's report. Labels: v1 Approve & Swap → Approving... → Swap; v2 Approve & Swap → Approving... → Confirm & Sign. With the allowance set: v1 Swap, v2 Confirm & Sign.
- The branch read only the relayer allowance and `nonces()` 0 times. Main also read the Permit2 allowance, and `nonces()` 4 times per scenario. "Permit2" appeared 0 times on screen on both builds.

## Files

Code commit `7a846a6b`:
- `AGENTS.md`: parity pin regenerated with the repo script (it had no Permit2 line).
- `CLAUDE.md`: "Permit2 approvals" phrase removed; the generated state block was already current.
- `src/components/Permit2EducationModal.tsx` → `archive/…` (moved, unchanged).
- `src/components/Permit2EducationModal.test.tsx` → `archive/…` (moved, unchanged).
- `src/ui/v2/modals/Permit2Sheet.tsx` → `archive/…` (moved, unchanged).
- `src/ui/v2/modals/permit2-sheet.test.tsx` → `archive/…` (moved, unchanged).
- `src/hooks/useApproval.ts`: only the exact approve remains; no Permit2 read, `nonces()` read, Permit2 write or explainer step.
- `src/lib/approvals.ts`: only `ApprovalMethod = 'exact'` and `ApprovalPlan` remain.
- `src/lib/constants.ts`: `PERMIT2_MAX_*` removed; one comment reworded.
- `src/lib/help-content.ts`: the Permit2 Q&A and the false "We use Permit2" sentence deleted.
- `src/config/product-claims.ts`: the explainer clause in the privacy storage list and the Permit2-caps comment text deleted.
- `src/components/DocsPage.tsx`: 0x card and "Exact-Amount Approvals" phrases deleted.
- `src/ui/v2/docs-legal/DocsTabV2.tsx`: the same two deletions.
- `src/components/QuoteBreakdown.tsx`: Permit2 cap block removed.
- `src/ui/v2/swap/QuotePanel.tsx`: Permit2 cap block removed.
- `src/components/SwapButton.tsx`: `approving`; `Signing...` removed.
- `src/components/SwapBox.tsx`: explainer modal and its hook fields removed.
- `src/ui/v2/swap/SwapCard.tsx`: Permit2 sheet, its hook fields and conditions removed.
- `src/ui/v2/swap/cta.ts`: `approving`; signing branch removed.
- `src/ui/v2/swap/lifecycle/lifecycle-view.ts`: `approving`; signing branch removed.
- `src/ui/v2/swap/lifecycle/ApprovalStep.tsx`: active only while `approving`.
- `src/ui/v2/swap/lifecycle/ExecutionPanel.tsx`: comment only.
- `src/components/NoFeedConsentModal.tsx`: comment now points to the archived explainer.
- `src/hooks/useApproval.test.ts`: 3 new tests; Permit2 mocks and cases removed.
- `src/components/SwapButton.test.tsx`: 1 new "Approving..." test; `approving`.
- `src/ui/v2/__tests__/no-post-execution-claim.test.tsx`: new Permit2 guard (5 tests) in place of the caps guard.
- `src/ui/v2/swap/cta.test.ts`: `approving`; signing row removed.
- `src/ui/v2/swap/lifecycle/confirm-path.lifecycle.test.tsx`: approval walk updated.
- `src/ui/v2/swap/lifecycle/a11y-edge.lifecycle.test.tsx`: signing steps removed.
- `src/ui/v2/swap/lifecycle/review-guards.lifecycle.test.tsx`: Permit2 block removed.
- `src/ui/v2/swap/swap-card.test.tsx`: sheet test removed; describe renamed.
- `src/ui/v2/docs-legal/browser-storage-list.test.ts`: 2 rows removed.
- `src/ui/v2/docs-legal/privacy-copy.test.tsx`: storage-list phrase updated; must not name Permit2.
- `src/ui/v2/__tests__/rpc-budget/scenarios.tsx`: comment only.
- `src/components/DigitRoller.test.tsx`: mock cleanup.
- `src/components/SwapBox.chain-switch-fallback.test.tsx`: mock cleanup.
- `src/components/SwapBox.explorer-link.test.tsx`: mock cleanup.
- `src/components/SwapBox.price-tiers.test.tsx`: mock cleanup.
- `src/components/SwapBox.test.tsx`: mock cleanup.
- `src/ui/v2/__tests__/parity-sweep.test.tsx`: mock cleanup.
- `src/ui/v2/__tests__/shell-surfaces-sweep.test.tsx`: mock cleanup.
- `src/ui/v2/swap/content-parity.swap.test.tsx`: mock cleanup; comment.
- `src/ui/v2/swap/retire-force-mev.swap.test.tsx`: mock cleanup.
- `src/ui/v2/swap/lifecycle/executing-press.lifecycle.test.tsx`: mock cleanup.
- `src/ui/v2/swap/lifecycle/execution.lifecycle.test.tsx`: mock cleanup.
- `src/ui/v2/swap/lifecycle/frozen-amounts.lifecycle.test.tsx`: mock cleanup.
- `src/ui/v2/swap/lifecycle/gates.lifecycle.test.tsx`: mock cleanup.
- `src/ui/v2/swap/lifecycle/sounds-toasts-parity.lifecycle.test.tsx`: mock cleanup.
- `src/ui/v2/swap/lifecycle/swap-toast-chain.lifecycle.test.tsx`: mock cleanup.

Docs commits:
- `docs/feedback/fix-remove-permit2.md`: this file.
- `fix-remove-permit2/differential-hook.test.tsx.txt`: hook differential.
- `fix-remove-permit2/differential-ui.test.tsx.txt`: UI differential.
- `fix-remove-permit2/differential-late.test.tsx.txt`: the late-answer case.
- `fix-remove-permit2/differential-run.sh.txt`: its runner.
- `fix-remove-permit2/browser-approval-swap.pw.ts.txt`: browser scenarios.
- `fix-remove-permit2/browser-playwright.config.ts.txt`: its config.
- `fix-remove-permit2/browser-run.sh.txt`: its runner.
- `fix-remove-permit2/v1-needs-approval-1-ready.png`: v1, before approving.
- `fix-remove-permit2/v1-needs-approval-2-approving.png`: v1, approval in flight.
- `fix-remove-permit2/v1-needs-approval-3-approved.png`: v1, approved.
- `fix-remove-permit2/v1-needs-approval-5-done.png`: v1, swap done.
- `fix-remove-permit2/v1-allowance-set-1-ready.png`: v1, allowance already set.
- `fix-remove-permit2/v1-allowance-set-5-done.png`: v1, swap done.
- `fix-remove-permit2/v2-needs-approval-1-ready.png`: v2, before approving.
- `fix-remove-permit2/v2-needs-approval-2-approving.png`: v2, approval in flight.
- `fix-remove-permit2/v2-needs-approval-3-approved.png`: v2, approved.
- `fix-remove-permit2/v2-needs-approval-5-done.png`: v2, swap done.
- `fix-remove-permit2/v2-allowance-set-1-ready.png`: v2, allowance already set.
- `fix-remove-permit2/v2-allowance-set-5-done.png`: v2, swap done.

## Reading
- Read before the change: every non-test file under `src/` that mentions Permit2, `src/config/product-claims.ts`, the guard, and the Permit2 lines of CLAUDE.md and AGENTS.md.
- Tests: every test file under `src/` that mentions Permit2, on main or on this branch, is now read in full. Part of that full reading happened **after** the verify run (before it, some were read only around their Permit2 lines and edited sections). It led to no code change. Other tests of those source files, which never mention Permit2, were not all read; they ran in the suite.
- Further reads: grep of the 3 contracts; `use-swap-lifecycle.ts` (matching lines); `rpc-budget/guards.test.tsx` and the two legal pages' "Last updated" (grep); `scripts/agent-verify.sh` (parts), `check-agents-parity.mjs`, `gen-claude-state.mjs` (head); `package.json`, `.nvmrc`, `vitest.config.ts`, `tsconfig.json`, `eslint.config.mjs`; `e2e/swap-log/swap-to-history.pw.ts` and `playwright.config.ts`, `e2e/third-party-hosts/cow-flow.ts` (part) and `rig.ts` (exports); `git log -S`; `docs/honest-claims-followups` (file names and `git merge-tree`); session notes.

## Feedback — remove-permit2 (7a846a6b)

### Edge case
- Premise correction: `approving_permit2` was also the exact flow's in-flight status (owner answer 2).
- The late-answer reset in Evidence (2) is the one way the exact flow is not "as today". It was caused by reads that no longer exist.
- Pre-existing, unchanged: `approve()` with no spender sets `ready`.

### Concern
- **For the Auditor:** Permit2 is still a trusted spender and is in the mainnet router whitelist, although nothing in TeraSwap approves or targets it. If `/api/spender` returned it, the exact flow would approve it for the exact amount. Removing it is a gate change, so it was not made.
- Comments left in place that are now false or misleading (not visible text): `constants.ts:188`, `chains/activation.ts:41`, `adapters/zerox.ts:28` ("0x … Permit2 pull model"), `trusted-addresses.ts:16-17` ("the 0x source approves Permit2"), `app/api/orders/route.ts:213` and `useOrderEngine.test.ts:1017` (imply the executor pulls through Permit2; it uses a plain ERC-20 allowance), `api.test.ts:31` ("the mainnet Permit2 spender").
- **Owner decision:** the Privacy Policy lost a clause, but "Last updated: November 16, 2026" was not changed (that would be another visible-text change).
- `origin/docs/honest-claims-followups` (`953af418`) also edits the guard file. `git merge-tree` was clean; the merged result was not tested.
- `fiat-scope-guard.test.ts:98` lists `lib/permit2.ts`, which does not exist (harmless).

### Test gap
- The new guard scans `src/components`, `src/ui`, `src/app` except `src/app/api`, `src/hooks`, `src/lib` (except the post-execution validator), `src/config` and `public/`. A visitor-facing message written in an API route would not be caught.

## Evidence — A113 S-1 (Last updated date), code 0ed3bac3
- Before: `Last updated: November 16, 2026` · After: `Last updated: December 4, 2026` (LegalPage.tsx:27, LegalPageV2.tsx:26; the constant is shared by Privacy and Terms, v1 and v2; nothing else on either page changed).
- Tests: no test pins the literal date; the v1/v2 parity test compares both rendered pages, both constants moved together, no assertion changed.
- Merge origin/main 847af721 into the branch: ordinary merge (c5c63368), no conflicts; CLAUDE.md/AGENTS.md changed without conflict, no state-block regeneration needed.
- Verify: `scripts/agent-verify.sh` once on 0ed3bac3, load 9.48 at start, clean tree: suite 12437/0 (589 files), lint-delta +0 errors, tsc 0, build ok, v1-css OK, v1v2-parity 123/0, rpc-budget 36/0; RESULT: PASS.
- SHAs: code 0ed3bac3 (signed), merge c5c63368 (signed); compare https://github.com/TeraHashAlpha/teraswap/compare/main...fix/remove-permit2

## Evidence — merge origin/main f34f8632 (PR #746, PR #755), AGENTS.md conflict, merge f65f4752
- **(1)** `git merge --no-ff origin/main` conflicted in AGENTS.md only, line 1 (the `claude-md-sha256` pin: branch `d1353454…`, main `f5387764…`; lines 2 to end byte-identical on base, branch and main, sha256 `1299ae2f…`). CLAUDE.md auto-merged: main's `retry-policy.js:50-67` plus this branch's removed Permit2 phrase.
- **(1)** Resolved with the repo's scripts only: `check-agents-parity.mjs` refuses the conflicted file (exit 1, `First line was: "<<<<<<< HEAD"`), so AGENTS.md was taken whole from origin/main (`git checkout --theirs AGENTS.md`), then `node scripts/check-agents-parity.mjs --write` → `AGENTS.md sha256 pin written: 17c0795a… (len=64)`. `node scripts/gen-claude-state.mjs --check` → `CLAUDE.md state block is current`, so no `--write`. No other file conflicted.
- **(2)** After `npm ci` (exit 0, Node 26.13.1): `node scripts/check-agents-parity.mjs` → `AGENTS.md parity OK: 17c0795a… (len=64)`; `gen-claude-state.mjs --check` → current.
- **(2)** `git diff origin/main...HEAD --stat`: 71 files, the same 71 as pre-merge `847af721..e8e0185f`, per-file stat byte-identical (`diff` exit 0), no file added. Changes from neither parent (`git diff-tree --cc`, `git show --remerge-diff --stat`): AGENTS.md line 1 only (pin → `17c0795a…`).
- **(3)** Verify: `scripts/agent-verify.sh` once on the merge, 12:41:28–12:44:38, clean tree, 1-min load 5.35 at start (gate `LC_ALL=C sysctl -n vm.loadavg`, awk `$2+0 < 10`, self-test `{ 15.66 3 3 }` WAIT, `{ 9.5 3 3 }` GO; two passing checks 30 s apart, no other verify or CodeQL run), 23.29 at end: suite 12552/0 (592 files), lint-delta +0 errors −2 warnings, tsc 0, build ok, v1-css OK, v1v2-parity 123/0, rpc-budget 36/0, codeql and keeper SKIP (not requested). **RESULT: PASS.**
- **(3)** SHAs: merge `f65f475232c62af2199c0e75399cb7d3294de5d4` (signed); docs: the commit that adds this text (the report names it). Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/remove-permit2
- **(3)** NOT verified: CI, Linux, production, a real wallet or mainnet; CodeQL and the keeper suites (the merge brings PR #746's keeper code; this verify did not run `--keeper`); no browser run after the merge.
- Reads beyond the goal's list: `scripts/agent-verify.sh:1-60` (usage, `AGENT_VERIFY_OUT`); AGENTS.md index stages 1-3 and MERGE_MSG; subjects of main's 41 new commits; 6 agent memory notes (load gate, quiet-machine verify, `npm ci`, worktree listing, fetch main, live peer). Verify logs: `~/ts-worktrees/remove-permit2-merge-f65f4752.verify/`.
