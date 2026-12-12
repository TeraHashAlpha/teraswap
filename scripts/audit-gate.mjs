#!/usr/bin/env node
/**
 * CI audit gate with a documented, temporary allowlist.
 *
 * Replaces a bare `npm audit --audit-level=high`. It audits TWO lockfiles, the root one and contracts/order-engine/executor's (the
 * production keeper), and every line it prints starts with the lockfile it is about. For each of them:
 *   - FAILS (exit 1) on ANY high/critical advisory that is NOT in audit-allowlist.json.
 *   - PASSES (exit 0) when every remaining high/critical is explicitly allowlisted.
 *   - ENFORCES allowlist expiry: an entry whose `expires` (ISO date) is in the past no longer
 *     allowlists — the advisory blocks with an `EXPIRED allowlist entry …` line. An entry with no
 *     `expires` is INVALID (blocks) unless it is explicitly `noPatch: true` with a `reviewDate`.
 *     The rules live in scripts/audit-gate-lib.mjs (unit-tested in audit-gate.test.mjs).
 *   - WARNS (does not fail) when an allowlist entry is stale (its fix has aged past
 *     min-release-age and should now be converted to an `overrides` pin), when an
 *     allowlisted advisory is no longer in that lockfile's audit (entry can be deleted), or
 *     when it is still there below high (the gate does not use the entry; it is NOT resolved).
 *
 * An entry covers only the lockfile it names (`lockfile`; the root one when absent). An entry naming a lockfile the gate does not read
 * fails the gate.
 *
 * It also FAILS (exit 1, "the audit did not run") when `npm audit` itself failed: no output, output that is not JSON, an `error`
 * report, or no `vulnerabilities` object. Such a run checked nothing, so it must never read as a pass.
 *
 * The allowlist exists ONLY for fixes that are published but temporarily un-installable
 * under .npmrc `min-release-age=7`. It never silences an un-triaged finding: anything not
 * listed still reds the gate. See audit-allowlist.json for the policy + per-entry TODOs.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EXECUTOR_LOCKFILE,
  ROOT_LOCKFILE,
  didNotRunLine,
  evaluateAllowlist,
  expiredLine,
  invalidLine,
  isIsoDate,
  readAuditReport,
  splitByLockfile,
} from "./audit-gate-lib.mjs";

const ROOT = new URL("../", import.meta.url);
const allowlist = JSON.parse(readFileSync(new URL("audit-allowlist.json", ROOT), "utf8"));
const allow = allowlist.allow || [];

// `needs`: the files that must be in the folder before npm is asked. npm looks UPWARD for a package.json, so in a folder without its
// own it would audit the root tree and report that as this one.
const TARGETS = [
  { lockfile: ROOT_LOCKFILE, folder: "", args: ["audit", "--json"], needs: [] },
  {
    lockfile: EXECUTOR_LOCKFILE,
    folder: "contracts/order-engine/executor/",
    // Nothing installs this folder in the audit jobs: the lockfile is audited as written (same report as after `npm ci`, measured
    // 2026-12-12, docs/feedback/ci-audit-gate-keeper-lockfile.md).
    args: ["audit", "--json", "--package-lock-only"],
    needs: ["package.json", "package-lock.json"],
  },
];

// [ci/audit-gate-keeper-lockfile] Every line names its lockfile, including each line of a multi-line message.
function say(print, name, text) {
  for (const line of text.split("\n")) print(`[${name}] ${line}`);
}

// npm audit exits non-zero when vulnerabilities exist — capture stdout regardless.
// Static argv + no shell (execFileSync): no command-injection surface.
// [chore/audit-gate-ws] What came back is judged by readAuditReport, not assumed: a failed audit leaves `raw` empty or an error
// report, and that used to read as "no advisories". `how` only describes the run in the failure message.
function audit({ folder, args }) {
  try {
    const raw = execFileSync("npm", args, {
      cwd: fileURLToPath(new URL(folder, ROOT)),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { raw, how: "" };
  } catch (err) {
    const raw = typeof err.stdout === "string" ? err.stdout : "";
    const how = typeof err.status === "number" ? `exit ${err.status}` : /^[A-Z0-9_]{1,40}$/.test(String(err.code)) ? String(err.code) : "did not finish";
    return { raw, how };
  }
}

const BLOCKING = new Set(["high", "critical"]);

/** Audits one lockfile against ITS allowlist entries, prints what it found, and returns true when nothing fails. */
function check(target, entries, today) {
  const { lockfile, folder, needs } = target;
  const out = (text) => say(console.log, lockfile, text);
  const err = (text) => say(console.error, lockfile, text);

  const missing = needs.find((file) => !existsSync(new URL(folder + file, ROOT)));
  if (missing) {
    err(didNotRunLine(`${folder}${missing} is missing`));
    return false;
  }
  const { raw, how } = audit(target);
  const report = readAuditReport(raw);
  if (!report.ok) {
    err(didNotRunLine(how ? `${report.reason} (${how})` : report.reason));
    return false;
  }
  const data = report.data;

  const found = new Map(); // GHSA id -> { pkg, severity, url, title }; high/critical only: this decides the verdict
  const reported = new Map(); // GHSA id -> severity, at ANY severity: only for the wording of the nudges below
  for (const vuln of Object.values(data.vulnerabilities || {})) {
    for (const via of vuln.via || []) {
      if (typeof via !== "object") continue;
      const id = (via.url || "").split("/").pop() || String(via.source);
      reported.set(id, via.severity);
      if (BLOCKING.has(via.severity) && !found.has(id)) {
        found.set(id, { pkg: via.name, severity: via.severity, url: via.url, title: via.title });
      }
    }
  }

  const { allowlisted: usedAllow, blocking, invalidEntries } = evaluateAllowlist(entries, found, today);

  out(
    `audit-gate: ${found.size} high/critical advisor${found.size === 1 ? "y" : "ies"} present, ` +
      `${usedAllow.length} allowlisted, ${blocking.length} blocking.`
  );
  for (const { id, info, entry, label } of usedAllow) {
    out(`  ALLOWLISTED  ${info.severity.toUpperCase().padEnd(8)} ${info.pkg} (${id}) — fix ${entry.fixedIn}, ${label}`);
  }

  // Staleness / cleanup nudges (warn-only — must never re-red the gate on a future date).
  for (const a of entries) {
    if (a.ageInOn && a.ageInOn <= today && found.has(a.id)) {
      out(
        `  ⚠ STALE     ${a.package} (${a.id}) aged in on ${a.ageInOn} — replace this allowlist entry with an \`overrides\` pin "${a.package}": "${a.fixedIn}".`
      );
    }
    if (found.has(a.id)) continue;
    if (reported.has(a.id)) {
      out(
        `  ⓘ NOT BLOCKING  ${a.package} (${a.id}) is still in npm audit as ${reported.get(a.id)} — the gate blocks only high/critical, so it does not use this entry. Not resolved.`
      );
    } else {
      out(`  ⓘ RESOLVED  ${a.package} (${a.id}) no longer appears in npm audit of ${lockfile} — delete this allowlist entry.`);
    }
  }

  // Fail closed on a malformed allowlist even when the bad entry is currently unused.
  const invalidUnused = invalidEntries.filter((e) => !blocking.some((b) => b.id === e.id));
  if (!blocking.length && !invalidUnused.length) return true;

  const total = blocking.length + invalidUnused.length;
  err(`audit-gate FAILED — ${total} problem${total === 1 ? "" : "s"}:`);
  for (const b of blocking) {
    if (b.reason === "expired") {
      err(`  ${expiredLine(b.id, b.date)}`);
    } else if (b.reason === "invalid") {
      err(`  ${invalidLine(b.id, b.detail)}`);
    } else {
      err(`  NOT allowlisted:`);
    }
    err(`  ${b.info.severity.toUpperCase()}  ${b.info.pkg} (${b.id}) — ${b.info.title}`);
    err(`      ${b.info.url}`);
  }
  for (const e of invalidUnused) err(`  ${invalidLine(e.id, e.detail)}`);
  if (lockfile !== ROOT_LOCKFILE) err(`An allowlist entry for this lockfile needs "lockfile": "${lockfile}".`);
  err(
    "Resolve via an npm `overrides` pin to a patched version. ONLY if the patch is blocked by\n" +
      ".npmrc min-release-age, add a justified, dated entry to audit-allowlist.json (Architect review)."
  );
  return false;
}

// [fix/script-stdout-truncated-on-exit] The gate returns its exit code instead of calling process.exit: a failing run prints one
// block per blocking advisory on stderr, and process.exit drops what a slow pipe has not taken yet.
function run() {
  // [fix/flaky-tests-allowlist-expiry] `today` decides expiry, so AUDIT_GATE_TODAY (a test/debug
  // override) is honoured only outside CI — otherwise setting it to a past date would un-expire entries.
  const override = process.env.AUDIT_GATE_TODAY;
  const useOverride = isIsoDate(override) && !process.env.CI;
  const today = useOverride ? override : new Date().toISOString().slice(0, 10);

  const { byLockfile, refused } = splitByLockfile(allow);
  for (const e of refused) say(console.error, "audit-allowlist.json", invalidLine(e.id, e.detail));
  let passed = refused.length === 0;
  for (const target of TARGETS) {
    if (override && !useOverride) say(console.log, target.lockfile, "audit-gate: ignoring AUDIT_GATE_TODAY (CI, or not an ISO date).");
    // every lockfile is checked, whatever the one before it said
    passed = check(target, byLockfile.get(target.lockfile), today) && passed;
  }
  if (!passed) return 1;

  for (const { lockfile } of TARGETS) say(console.log, lockfile, "audit-gate PASSED — no un-allowlisted high/critical advisories.");
  return 0;
}
process.exitCode = run();
