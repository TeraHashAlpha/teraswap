# chore/audit-gate-cross-spawn: `audit-gate` red on every open PR (GHSA-ghv9-86vm-4v8m)

## Tasks
- [x] 1. Advisory facts, every dependency path, what ships
- [x] 2/3. No patched version installable under `min-release-age=7`: asked once, added the entry the owner chose
- [x] 4. Deleted the 2 entries confirmed gone (not 6, see below); zod kept; `CLAUDE.md` unchanged (nothing in it is wrong)
- [x] 5. The gate's `RESOLVED` wording, with tests (what blocks is unchanged)
- [x] Verify: `agent-verify.sh` PASS once on `26aab957` + `audit-gate.mjs` exit 0

## Evidence
1. GHSA-ghv9-86vm-4v8m / CVE-2026-137199, CRITICAL (CVSS 4.0 9.2), Windows-only command injection via batch files. `>=7.0.0 <7.1.0` (fix 7.1.0, published 11-28T18:48Z) and `<6.0.7`; advisory in GitHub's database 12-01T02:58Z. npm refused 7.1.0, 7.1.2, ^7.1.0 (`ETARGET … before 24/11`): 7.1.0 installable 12-05T18:48Z, 7.1.2 12-06T03:57Z. eslint 9.39.5 is the newest 9.x; 10.16.0 still needs `^7.0.6`.
   Paths: ONE in the tree, devDependency eslint 9.39.5 → cross-spawn 7.0.6 (lint tooling). None in either keeper lockfile. Outside the tree: `next/dist/compiled/cross-spawn` (CLI/build helpers; no version stated; npm audit and overrides cannot reach it).
   Ships: no. On `npm run build`, neither copy in 255 client or 772 server JS files, or named in any of 66 function traces (fingerprints matched 3/3 on both real copies first).
2. `package.json` and all 3 lockfiles: unchanged. Allowlist 7 → 6: +cross-spawn (`fixedIn` 7.1.2, `ageInOn` 12-05, `expires` 12-08); −deepmerge, −picomatch (both advisories WITHDRAWN, 11-16 and 11-18; packages unchanged). zod, minimatch, glob, uuid, elliptic byte-identical.
   Kept because still reported: minimatch, glob (real ID GHSA-3g3m-…), uuid = moderate in the root audit; elliptic = low in `contracts/order-engine`, which the gate never audits.
3. Full audit 27 (1 critical, 11 high, 15 moderate) and `--omit=dev` 20 (0, 11, 9): identical before and after, an allowlist entry does not change the tree.
   Gate before: `2 present, 1 allowlisted, 1 blocking` → FAILED, 6 × `RESOLVED`. After: `2 present, 2 allowlisted, 0 blocking` → PASSED, **exit 0** (Node 26/npm 11, and `CI=true` Node 22/npm 10); 3 × `NOT BLOCKING`, 1 × `RESOLVED` (elliptic, naming the root lockfile).
   Gate tests 20/0; 4 new ones failed before the fix; 2 mutants (every severity blocks; no lower-severity branch) each fail 3. No existing expectation changed. Date override: 12-05 STALE+pass, 12-08 pass, 12-09 EXPIRED, exit 1.
4. `agent-verify.sh`, run once on code SHA `26aab957` (base `6160a38b`), started 18:34:16Z at load 8.57, Node 26.13.1: **RESULT PASS**. suite 12408/0 (587 files), lint +0/+0, tsc 0, build, v1-css, v1v2-parity 123/0, rpc-budget 36/0; codeql and keeper SKIP (not requested). Docs SHA = the commit adding this text.
   Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...chore/audit-gate-cross-spawn
   NOT verified: CI and the daily Security Audit run; CodeQL; keeper suite; installing or running any 7.1.x; 7.1.1/7.1.2 release notes (both within 10 h of 7.1.0); whether Next's vendored copy has the flaw; any Windows machine used by a contributor; production.

## Owner answers (asked once, 2026-12-01)
- cross-spawn: add the entry, `expires` 2026-12-08 (chosen over the recommended 12-06).
- Six entries: delete only deepmerge and picomatch.

## Follow-ups
- From 2026-12-06T03:57Z: `overrides` pin `"cross-spawn": "7.1.2"`, delete the entry. The gate blocks again from 2026-12-09T00:00Z. The STALE line starts 12-05, when 7.1.2 is not yet installable.
- minimatch, glob, uuid, elliptic expire 2026-12-06. An expired entry for a moderate or low does not block.
- glob's advisory now lists 13.0.7 (published 11-06, inside `^13.0.3`). Not bumped: not part of this goal.

## Premises that did not hold
- Only 2 of the 6 "RESOLVED" advisories were gone. The goal's glob ID `GHSA-2g3m-2fjr-6pw4` returns 404.
- "A `reviewDate` on that date": the gate reads `reviewDate` only with `noPatch: true`, which would be false here. Used `expires` + `ageInOn`.
- `CLAUDE.md` on `origin/main` states no count or date for the allowlist, so no edit and no new parity pin (parity check OK).
- No file names "goal 123". Used `chore-audit-gate-green-2026-11.md`, which holds the 2026-11-17 wording note.

## Further reads
`audit-gate.test.mjs`, `audit-gate.pipe.test.mjs`, `check-agents-parity.mjs`, `AGENTS.md` (head, grep), `vitest.config.ts`, head of `agent-verify.sh`,
workflow `runs-on` and gate-caller lines, the two `contracts/` lockfiles and their audits, eslint's `cross-spawn` call sites, Next's vendored folder,
`npm view` (cross-spawn, eslint, glob, picomatch, deepmerge), GitHub advisory records for the IDs above, one agent memory note (audit-gate 2026-11-17).

## Feedback — (26aab957)

### Concern
- **The gate passes when `npm audit` itself fails.** A stub `npm` printing a registry-error JSON and exiting 1 gives `0 high/critical … PASSED`, exit 0: only unparsable output fails closed (`audit-gate.mjs`, no check that `vulnerabilities` exists). In that state the nudges also read `RESOLVED`. Older than this branch; not changed (policy). Worth its own fix.
- The gate audits the root lockfile only. `contracts/order-engine` has 5 high rows, traced in its audit to the same zod advisory (GHSA-mrhx-c7xc-m3w5).

### Edge case
- The verify wait was longer than needed by an unknown amount: my first load gate compared numbers as text under `pt_PT` and could never open (17:02-18:33 WET). `agent-verify` had not started; it was replaced by a C-locale gate tested on 8 known lines.
