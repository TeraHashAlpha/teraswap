# fix/remove-post-execution-claim (owner decision 2026-11-28)

## Checklist
- [x] Guard test, red on the old copy
- [x] Claims module: check list 6 -> 5, stage wording out of the figure
- [x] v1 and v2 landing: stat, caption, card, paragraph
- [x] Pinned expectations updated
- [x] Screenshots, v1 and v2, desktop and phone
- [x] `scripts/agent-verify.sh` (two runs, below), evidence, push

## Evidence (before line = origin/main, after line = ac510f93)
1. Hero, v1 `LandingPage.tsx:328` `VERIFICATION CHECKS · 2 STAGES`, 6 -> `:326` `VERIFICATION CHECKS`, 5. v2 `slots.ts:26-30` -> `:25`, same.
2. v1 `LandingBelowFold.tsx:549` "Post-execution verified ✓ Verified" removed (grid `:664` 3 columns -> `:648` 2); `:645-658` POST-SWAP card and paragraph removed.
3. v2 `slots.ts:49` figure removed (bar 4 -> 3 cells, `Sections.tsx:168` -> `:162`); `Sections.tsx:126-130` card removed (list `:155` 2 columns -> `:149` 1).
4. `product-claims.ts` `:294-301` stages, `:325` 6th check, `:308-313` + `:338` 2% number, `:439` drift check: removed. Docs v1/v2 and `public/`: no such wording. Renames: none. Gone: `VERIFICATION_STAGES`, `VerificationStage`, `.stage`, `VERIFICATION_STAGE_COUNT`, `VERIFICATION_SUMMARY`, `POST_EXECUTION_SHORTFALL_WARN(_PCT)`.
5. Replacement sentence: none added.
6. CHANGED EXPECTATIONS: CHECKS 6 -> 5, NOW PINNED BY ID. HERO CAPTION `... · 2 STAGES` (MOCK `3 STAGES`) -> `VERIFICATION CHECKS`, NO "STAGE" ON v1. v2 BAR 4 CELLS -> 3 (`[11,13,5,null]` -> `[11,13,5]`). v2 REVEAL ORDER `[0,0,0,1,2]` -> `[0,0,0,1]`.
7. CHANGED EXPECTATIONS: "SHORTFALL ABOVE 2%" PRESENT -> ABSENT. ADDED: "✓ Verified" ABSENT. REMOVED: TWO-STAGE TESTS, "AUTO-DISABLED + P0 IS BACKED BY THE VALIDATOR" TEST, 2% DRIFT TEST, `VERIFICATION_STAGES` IN 2 MOCKS, NUMERAL SLOT `3` FOR STAGES (`3` STAYS ALLOWED FOR "3-way").
8. Guard `src/ui/v2/__tests__/no-post-execution-claim.test.tsx` (11 tests): pins zero callers; while zero, reads UI strings (not comments) and `public/`, renders both landings and Docs. Red on old copy; red with the old v2 card + claims module put back, and with a probe import.
9. Run 1, `770e42f2`, load 7.02: FAIL, one test, in suite (12314 pass, 1 fail) and v1v2-parity (122, 1): `isolation.test.ts`, because my guard sat in `src/config/` and referenced ui/v2. Fix `ac510f93` moves it; that test is unchanged.
10. Run 2, `ac510f93`, load 9.70, base `f0437026`: PASS. suite 12315/0 (583 files), lint-delta +0/+0, tsc, build, v1-css, v1v2-parity 123/0, rpc-budget 36/0.
11. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/remove-post-execution-claim
12. NOT verified: CI; CodeQL (not requested); production (never called, "secret unset" is the goal's statement); real devices, Safari, Firefox.
13. 8 screenshots in `fix-remove-post-execution-claim/`: local `next dev`, `/api` stubbed (quote reads "Unavailable"), fixed header and dev badge hidden, installed Chromium 1248 (lockfile wants 1255; nothing installed). Taken before the rebase, which touched no file I changed. Horizontal overflow 0 px.
14. Premise: held. Mid-goal, PR #736 merged and closed the route (404, no longer imports the validator). Branch rebased before any push; `770e42f2` made the guard count any import.
15. Left as is, owner's call: Docs "protect users at every stage of a trade" (`DocsPage.tsx:413`, `DocsTabV2.tsx:383`) names no after-swap check. Repo docs (not the site) still describe it: `docs/TERASWAP-TECHNICAL-OVERVIEW.md:250-268,492`, `ROADMAP.md:72`.

## Further reads and notes
- Beyond the goal's list: repo-wide wording searches; `LandingPage.test.tsx`, `content-parity.docs.test.tsx`, `vitest.config.ts`, the two repo docs in line 15,
  the `validate-execution` route and validator diff after #736, `agent-verify.sh` (header), `isolation.test.ts` output, search hits in `proxy.ts` and
  `wagmiConfig.ts`, the `AGENTS.md` block that `next dev` wrote (restored, not committed), the `run-goal` skill and two agent memory notes on the browser rig.
- `scripts/goal-lint.mjs` (a `run-goal` step) was not run: the goal was already active.
- Test gap in my own pre-verify pass: I ran the v2 subfolders but not `src/ui/v2/isolation.test.ts`; run 1 caught it.

## Round 2 (2026-11-29): red CI build, Permit2 check, A112 Lows

### Checklist
- [x] Merge origin/main (`de09eb75`, ordinary merge `0fdf7d5c`), `npm ci`; state block current
- [x] Item 1: differences vs the CI `build` job; 5 + 5 clean builds; cause; asked once
- [x] Item 1: `@config` in globals.css + one-instance order test; 10 clean green builds on the branch
- [x] Item 2: `permit2-caps` off (5 -> 4) and its two unused copy slots; screenshots v1/v2, desktop/phone
- [x] S-1: guard reads src/hooks, src/lib, src/config; broader after-swap wording; Permit2 guard
- [x] S-2: grid columns fit their cells, v1 and v2
- [x] S-3: "applied before a swap" pinned per remaining check (kept, reworded to "gates the swap screens before signing")
- [x] Mutant proof; `scripts/agent-verify.sh` once; evidence; push

### Owner answers (asked once, 2026-11-29; they supersede the goal text)
- Item 1, never red on the Mac in 10 builds, cause proven in-process: add `@config "../../tailwind.config.ts";` to globals.css, a
  one-instance order test, then 10 clean green builds.
- Item 2 + S-1: remove the check and the two unused copy slots (`PERMIT2_MAX_DEADLINE_MIN`, `PERMIT2_MAX_EXPIRATION_HOURS`); KEEP the
  four dead-path strings (`QuoteBreakdown.tsx:515`, `QuotePanel.tsx:269`, `Permit2EducationModal.tsx:123`, `Permit2Sheet.tsx:53`);
  the guard renders landings/Docs, scans the claims module, and pins that `useApproval` never plans `permit2` while
  `getPermit2Deadline` has no caller.

### Evidence, round 2 (code head `26b3db4f`, docs head = the commit after it; base origin/main `de09eb75`)
1. Item 1, differences CI vs Mac: ubuntu-24.04 x64, 4 CPUs, 3 Next workers vs macOS 26.6.2 arm64 M4, 10 CPUs, 9 workers; Node 22.23.5 / npm 10.9.9 both; `npm ci`, same lockfile and `.npmrc` (949 vs 944 packages: platform binaries); CI builds merge `404f880` (20f633c6 into f0437026); `CI=true`, no `NEXT_PUBLIC_*`, no `.env*` both (Mac `env -i`, telemetry off); `npm run build` both; no `.next`, no cache both (`rm -rf .next next-env.d.ts`). Linux in Docker not tried: it needs an image pull.
   Table A, Mac defaults (`~/ts-worktrees/css-race.logs/before.tsv`): branch `0fdf7d5c` 5/5 GREEN, origin/main `de09eb75` 5/5 GREEN, each v1 sheet `chunks/2_kknl2-38jp9.css` 65,960 B (= green CI runs 46146839498 / 46145579388 / 46141655678). A traced build put v2.css and globals.css in two Node processes (pid 35372 / 35373), so order never mattered; owner asked once, said fix it.
   Table B, REPRODUCED with `TURBO_TASKS_AVAILABLE_PARALLELISM=1` (one PostCSS process, like a small CI pool; `par.tsv`, tracer per build): branch `0fdf7d5c` 2/5 RED, origin/main `de09eb75` 1/5 RED. Every red build compiled v2.css first, every green one globals.css first (10/10). Branch red = CI's exact artifact, `chunks/39ox4ycq_f4yp.css` 34,034 B (sha256 `6c46f3b9`); main red `chunks/1t_44w1u2pwop.css` 34,097 B, so main has the race too.
   Cause: `node_modules/tailwindcss/lib/plugin.js:27` overwrites the plugin's config path with each file's `@config`; one process that compiles `src/ui/v2/v2.css:4` (`@config` v2) before `src/app/globals.css` (none) builds v1 with v2's config. Same result in-process, every time.
   Fix `303d6d28`: `globals.css:4` `@config "../../tailwind.config.ts";` + `src/ui/v2/__tests__/tailwind-pass-order.test.ts` (3 of 4 red without it). `26b3db4f`: 10/10 GREEN at Mac defaults (`after.tsv`) AND 10/10 GREEN at parallelism 1 with v2.css first in 5 of them; v1 sheet 65,960 B, sha256 `e4f119f16988d063` in all 20 = origin/main's green sheet byte for byte (name now `chunks/09gqdjehq3bi9.css`).
2. Item 2 (`363e3398`): `permit2-caps` and the unused slots `PERMIT2_MAX_DEADLINE_MIN` / `_HOURS` gone; functions, constants and the 4 dead-path strings stay (owner). Same rig both sides (`next start`, `/api` stubbed 503, off-origin aborted: 0 tried, overflow 0 px): before `0fdf7d5c` 5 on v1 hero + security stats and v2 hero + security bar, desktop and phone (round-1 shots show the same 5); after `26b3db4f` 4 on all eight: `fix-remove-post-execution-claim/r2-{v1,v2}-{desktop,phone}-{hero,security}.png`.
3. Item 4: S-1 `31204558`, S-2 `60c07159`, S-3 `26b3db4f` (S-3 kept the wording as "each one gates the v1 and v2 swap screens before the wallet is asked to sign", every link pinned). Mutants 17/17 killed, each by the intended test (`css-race.logs/mutants.tsv`): reworded claim in src/hooks, src/lib, src/config, v1 UI; a getPermit2Deadline caller; a `permit2` setPlan; a planApproval call; `permit2-caps` back (3 tests); cap wording on v1 Docs; v1 cols 2->3; an extra v1 stat; v2 list 2 cols; v2 stats cols-2/lg-4; broken deviation, unverified-gate and depeg links; `@config` removed.
4. CHANGED EXPECTATIONS: CHECKS 5 -> 4 (LIST WITHOUT `permit2-caps`, COUNT 4); `PERMIT2_MAX_DEADLINE_MIN` / `PERMIT2_MAX_EXPIRATION_HOURS` MUST NOT BE EXPORTED; GUARD SOURCE FLOOR 150 -> 400 (TIGHTER: FOUR MORE TREES). NONE LOOSENED.
5. Verify (one run): `26b3db4f`, load 4.65, 17:23-17:26: PASS. suite 12401/0 (587 files), lint-delta +0/+0, tsc, build, v1-css `chunks/09gqdjehq3bi9.css` 65,960 B, v1v2-parity 123/0, rpc-budget 36/0; codeql, keeper not requested. diff --stat `20f633c6..HEAD`: 23 code/doc files +1588/-97 before this docs commit, of which this round's own 8 files +549/-23 (rest = the merge of #735). Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...fix/remove-post-execution-claim. NOT verified: CI, a Linux build (the race was reproduced on the Mac at parallelism 1, not on Linux), CodeQL, production (never called), real devices, Safari, Firefox. Table B ran after the verify; it builds, it changes no code.

### Further reads (round 2, beyond the goal's list)
- CI: run 46145560620's build log (one read), the guard line of 3 green CI runs, the run list (no polling). Tailwind
  `lib/plugin.js` + `src/plugin.js`, Turbopack binary strings (no Node-pool-size setting), Next build logs.
- `isolation.test.ts`, `useApproval.ts`, `approvals.ts:1-114`, `QuoteBreakdown.tsx:512-516`, `QuotePanel.tsx:267-270`,
  `Permit2EducationModal.tsx:121-124`, `Permit2Sheet.tsx:51-55`, `slots.ts`, `Sections.tsx:113-178`, `LandingBelowFold.tsx:540-670`.
- S-3 trace: `chainlink.ts`, `chainlink-feeds.ts:228-244`, `useChainlinkPrice.ts`, `useDepegCheck.ts`, `depeg-gate.ts`,
  `quote-quorum.ts` / `api.ts`, `SwapBox.tsx`, `SwapCard.tsx`, `use-swap-gates.ts`, `gates.ts`; `agent-verify.sh` header.
- `scripts/goal-lint.mjs` on the goal text: OK 3933 bytes; the `run-goal` skill; agent memory notes on rigs and verify.

## Feedback, round 2 (26b3db4f)

### Concern
- Not changed ("any other figure"): the swap screens' staleness fallback for a feed with no published heartbeat is 25 h
  (`useChainlinkPrice.ts:336,407,429`, `globalStalenessSec: 90_000`), while `CHAINLINK_STALENESS_CLAIM` says 60 min; the
  60 min holds on the server reader (`chainlink.ts:465`: low-quorum reference, swap-price-tier route), not on the swap screens.

### Edge case
- Any future CSS entry with Tailwind directives must name its own `@config`; the order test covers globals.css and v2.css only.
- Scratch worktrees left for the owner to prune: `~/ts-worktrees/css-race-branch`, `css-race-main`, `rpe-mutants`.
