# chore/audit-gate-cross-spawn-2: `audit-gate` red on every open PR (GHSA-m6qr-m48x-3xhh)

## Tasks
- [x] 1. Advisory facts, dependency paths, exposure re-measured on `847af721`
- [x] 2. Is a fixed version installable today? No (`ETARGET` for 7.1.0, 7.1.2 and `^7.1.0`, 2026-12-04T11:10Z)
- [x] 3. Asked once, then added what the owner chose (2 entries)
- [x] 4. Follow-up time and whether PR #751 is enough
- [x] Verify: `agent-verify.sh` PASS once on `4a09b655` + `audit-gate.mjs` exit 0

## Evidence
1. GHSA-m6qr-m48x-3xhh / CVE-2026-137198, HIGH (CVSS 4.0 8.3), Windows only; `>=7.0.4 <7.1.0` and `=6.0.6`; fix 7.1.0 (published 11-28T18:48Z) and 6.0.7; in GitHub's database 12-04T00:14Z. 7.1.2 (published 11-29T03:57Z) fixes both it and GHSA-ghv9-86vm-4v8m. Third: GHSA-w3gc-668g-rf8f / CVE-2026-137197, HIGH, Windows only, `>=7.0.0 <7.1.1`, in the cross-spawn repo's advisories since 11-28, NOT yet in GitHub's database or `npm audit`; so 7.1.0 is not a safe pin.
   Paths: one, devDependency eslint 9.39.5 → cross-spawn 7.0.6; 0 mentions in both keeper lockfiles; outside the tree `next/dist/compiled/cross-spawn`; 40 of 40 `runs-on` lines are ubuntu-24.04. On `npm run build`: neither copy's code in 255 client or 772 server JS files, or named in 68 trace files, 66 under `.next/server` (3 code marks matched 3/3 on both real copies first).
2. `package.json`, all 3 lockfiles: unchanged. `audit-allowlist.json` 6 → 8: +m6qr, +w3gc (both `fixedIn` 7.1.2, `ageInOn` 12-06, `expires` 12-08); the 6 old entries and `$comment` identical. Full audit unchanged by this (27: 1 critical, 11 high, 15 moderate).
   Gate before: `3 present, 2 allowlisted, 1 blocking` → FAILED, exit 1. After (11:31Z): `3 present, 3 allowlisted, 0 blocking` → PASSED, **exit 0**, plus a warn-only `RESOLVED` for w3gc. Date override: 12-06 and 12-08 pass; 12-09 exit 1, EXPIRED for ghv9 and m6qr. Gate tests 40/0.
3. Follow-up: `overrides` `"cross-spawn": "7.1.2"` and delete all THREE cross-spawn entries, from **2026-12-06T03:57:01Z**, before 2026-12-09T00:00Z (then the gate reds).
   PR #751 alone (lockfile only, 7.0.6 → 7.1.2): enough to keep the gate green, by the gate's code (an unlisted-in-audit entry never blocks, expired or not); not enough for the follow-up (no `overrides` pin, 3 dead entries left). Do not merge it before that time: it would put in a version younger than `min-release-age`.
4. `agent-verify.sh`, once, code SHA `4a09b655` (base `847af721`), started 11:28:09Z at load 4.83, Node 26.13.1: **RESULT PASS**. suite 12467/0 (591 files), lint +0/+0, tsc 0, build, v1-css, v1v2-parity 123/0, rpc-budget 36/0; codeql and keeper SKIP (not requested). Docs SHA = the commit adding this text. Compare: https://github.com/TeraHashAlpha/teraswap/compare/main...chore/audit-gate-cross-spawn-2
   NOT verified: CI and the daily Security Audit; the gate on Node 22 (CI's); installing or running any 7.1.x; whether `npm ci` would refuse #751's lockfile early; whether Next's vendored copy has any of the three flaws; any contributor's Windows machine; PR #746; CodeQL; keeper suite; production.

## Owner answers (asked once, 2026-12-04)
- m6qr: add the entry, `expires` 2026-12-08.
- w3gc: add its entry now with the same `expires`, provided the gate still exits 0 with an entry `npm audit` does not report. It does.
- The first entry's date is not moved: no installable date is later than 12-06.

## Further reads
GitHub advisory records (the 3 IDs, per-version query), the cross-spawn repo's advisory list and 7.x release notes, `npm view cross-spawn`, an
install probe in a scratch dir, PR #751's diff (read-only fetch), the two keeper lockfiles, `git grep` for allowlist readers and cross-spawn mentions,
workflow `runs-on` lines, eslint's three files that load cross-spawn, the `lint` script, both cross-spawn copies' sources, head of `agent-verify.sh`,
allowlist lines of `CLAUDE.md`/`AGENTS.md` (no count stated, so no edit).

## Feedback — (4a09b655)

### Concern
- For an entry listed ahead of `npm audit` the gate prints `RESOLVED ... delete this allowlist entry`, which is wrong. The entry's `reason` says not to
  act on it; the gate's wording is not changed here.
- GitHub's database trails the cross-spawn repo: three advisories published 11-28, listed 12-01, 12-04 and not yet. Check a package's own advisory list
  before choosing a pin target.
