/**
 * [fix/flaky-tests-allowlist-expiry] audit-gate allowlist EXPIRY enforcement.
 *
 * Two layers: (1) the pure rules in audit-gate-lib.mjs, (2) the real script end to end —
 * copied into a temp tree next to a temp audit-allowlist.json, with a stub `npm` on PATH
 * that prints canned `npm audit --json` output. No network, no repo files touched.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryStatus, evaluateAllowlist, isIsoDate, readAuditReport } from "./audit-gate-lib.mjs";

const TODAY = "2026-11-02";
const ROOT_LF = "package-lock.json";
const EXECUTOR_DIR = "contracts/order-engine/executor";
const ID = "GHSA-aaaa-bbbb-cccc";

describe("audit-gate-lib", () => {
  it("isIsoDate accepts real calendar dates only", () => {
    expect(isIsoDate("2026-11-22")).toBe(true);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-1-2")).toBe(false);
    expect(isIsoDate("tomorrow")).toBe(false);
    expect(isIsoDate(undefined)).toBe(false);
    expect(isIsoDate(20261122)).toBe(false);
  });

  it("valid: expires today or later", () => {
    expect(entryStatus({ expires: "2026-11-22" }, TODAY).state).toBe("valid");
    expect(entryStatus({ expires: TODAY }, TODAY).state).toBe("valid"); // last valid day
  });

  it("expired: expires strictly in the past", () => {
    expect(entryStatus({ expires: "2026-11-01" }, TODAY)).toMatchObject({ state: "expired", date: "2026-11-01" });
  });

  it("invalid: missing or malformed expires", () => {
    expect(entryStatus({}, TODAY).state).toBe("invalid");
    expect(entryStatus({ expires: "" }, TODAY).state).toBe("invalid");
    expect(entryStatus({ expires: "soon" }, TODAY).state).toBe("invalid");
    expect(entryStatus({ expires: "2026-13-01" }, TODAY).state).toBe("invalid");
  });

  it("noPatch: needs a valid reviewDate; a past reviewDate expires", () => {
    expect(entryStatus({ noPatch: true, reviewDate: "2026-12-01" }, TODAY).state).toBe("valid");
    expect(entryStatus({ noPatch: true }, TODAY).state).toBe("invalid");
    expect(entryStatus({ noPatch: true, reviewDate: "later" }, TODAY).state).toBe("invalid");
    expect(entryStatus({ noPatch: true, reviewDate: "2026-10-01" }, TODAY).state).toBe("expired");
    // noPatch must be exactly `true` — a truthy string is not an opt-in.
    expect(entryStatus({ noPatch: "yes", reviewDate: "2026-12-01" }, TODAY).state).toBe("invalid");
  });

  it("an expired entry moves its advisory from allowlisted to blocking", () => {
    const found = new Map([[ID, { pkg: "x", severity: "high", url: "u", title: "t" }]]);
    const live = evaluateAllowlist([{ id: ID, expires: "2026-11-22" }], found, TODAY);
    expect(live.allowlisted).toHaveLength(1);
    expect(live.blocking).toHaveLength(0);
    const dead = evaluateAllowlist([{ id: ID, expires: "2026-11-01" }], found, TODAY);
    expect(dead.allowlisted).toHaveLength(0);
    expect(dead.blocking).toEqual([expect.objectContaining({ id: ID, reason: "expired", date: "2026-11-01" })]);
  });
});

// ── end to end ────────────────────────────────────────────────────────────

let tree;
const here = new URL(".", import.meta.url).pathname;

beforeAll(() => {
  tree = mkdtempSync(join(tmpdir(), "audit-gate-"));
  mkdirSync(join(tree, "scripts"));
  mkdirSync(join(tree, "bin"));
  for (const f of ["audit-gate.mjs", "audit-gate-lib.mjs"]) copyFileSync(join(here, f), join(tree, "scripts", f));
  mkdirSync(join(tree, EXECUTOR_DIR), { recursive: true });
  for (const f of ["package.json", "package-lock.json"]) writeFileSync(join(tree, EXECUTOR_DIR, f), "{}");
  // Stub npm: print the canned audit JSON for the folder it runs in and exit non-zero like the real `npm audit`
  // (AUDIT_GATE_TEST_AUDIT_EXIT / _EXECUTOR_EXIT override the codes). Each call is logged with its folder and arguments.
  writeFileSync(
    join(tree, "bin", "npm"),
    [
      "#!/bin/sh",
      'case "$PWD" in',
      '  */contracts/order-engine/executor) who=executor; file="$AUDIT_GATE_TEST_EXECUTOR_JSON"; code="${AUDIT_GATE_TEST_EXECUTOR_EXIT:-0}" ;;',
      '  *) who=root; file="$AUDIT_GATE_TEST_AUDIT_JSON"; code="${AUDIT_GATE_TEST_AUDIT_EXIT:-1}" ;;',
      "esac",
      'echo "$who $*" >> "$AUDIT_GATE_TEST_CALLS"',
      'cat "$file"',
      'exit "$code"',
      "",
    ].join("\n"),
  );
  chmodSync(join(tree, "bin", "npm"), 0o755);
  writeFileSync(
    join(tree, "audit.json"),
    JSON.stringify({
      vulnerabilities: {
        pkgx: { via: [{ name: "pkgx", severity: "high", url: `https://github.com/advisories/${ID}`, title: "bad thing", source: 1 }] },
      },
    }),
  );
  writeFileSync(join(tree, "audit-none.json"), JSON.stringify({ vulnerabilities: {} }));
});

afterAll(() => rmSync(tree, { recursive: true, force: true }));

function runGate(allow, { auditFile = "audit.json", executorFile = "audit-none.json", env = {} } = {}) {
  writeFileSync(join(tree, "audit-allowlist.json"), JSON.stringify({ allow }));
  writeFileSync(join(tree, "calls.log"), "");
  const base = { ...process.env };
  delete base.CI;
  delete base.AUDIT_GATE_TODAY;
  const r = spawnSync("node", [join(tree, "scripts", "audit-gate.mjs")], {
    encoding: "utf8",
    env: {
      ...base,
      PATH: `${join(tree, "bin")}:${process.env.PATH}`,
      AUDIT_GATE_TEST_AUDIT_JSON: join(tree, auditFile),
      AUDIT_GATE_TEST_EXECUTOR_JSON: join(tree, executorFile),
      AUDIT_GATE_TEST_CALLS: join(tree, "calls.log"),
      AUDIT_GATE_TODAY: TODAY,
      ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const entry = (over) => ({ id: ID, package: "pkgx", fixedIn: "9.9.9", reason: "r", ...over });

describe("audit-gate script — allowlist expiry", () => {
  it("valid entry passes and prints the real expiry (never 'undefined')", () => {
    const r = runGate([entry({ expires: "2026-11-22" })]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("ALLOWLISTED");
    expect(r.out).toContain("expires 2026-11-22");
    expect(r.out).not.toContain("undefined");
    expect(r.out).toContain("audit-gate PASSED");
  });

  it("an entry expiring today still passes (expiry is strictly 'in the past')", () => {
    expect(runGate([entry({ expires: TODAY })]).code).toBe(0);
  });

  it("expired entry blocks with the EXPIRED line", () => {
    const r = runGate([entry({ expires: "2026-11-01" })]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      `EXPIRED allowlist entry ${ID} (expired 2026-11-01) — pin the patch or renew with Architect review`,
    );
    expect(r.out).toContain("0 allowlisted, 1 blocking");
    expect(r.out).not.toContain("audit-gate PASSED");
  });

  it("missing `expires` is invalid and blocks", () => {
    const r = runGate([entry({})]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`INVALID allowlist entry ${ID}`);
    expect(r.err).toContain("missing `expires`");
  });

  it("noPatch + future reviewDate passes; noPatch without reviewDate blocks; past reviewDate is EXPIRED", () => {
    const ok = runGate([entry({ noPatch: true, reviewDate: "2026-12-01" })]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("review by 2026-12-01");
    expect(runGate([entry({ noPatch: true })]).code).toBe(1);
    const stale = runGate([entry({ noPatch: true, reviewDate: "2026-10-01" })]);
    expect(stale.code).toBe(1);
    expect(stale.err).toContain(`EXPIRED allowlist entry ${ID} (expired 2026-10-01)`);
  });

  it("an unlisted advisory still blocks", () => {
    const r = runGate([]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("NOT allowlisted");
  });

  it("a malformed entry fails the gate even when its advisory is absent", () => {
    const r = runGate([entry({})], { auditFile: "audit-none.json" });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`INVALID allowlist entry ${ID}`);
  });

  it("an expired entry whose advisory is gone only nudges deletion", () => {
    const r = runGate([entry({ expires: "2026-11-01" })], { auditFile: "audit-none.json" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("RESOLVED");
  });

  // [chore/audit-gate-cross-spawn] the gate collects only high/critical for its VERDICT, but "resolved" is a claim about the
  // whole `npm audit` report: an advisory still listed at a lower severity must never be offered for deletion as resolved.
  it.each(["moderate", "low", "info"])("an advisory still in npm audit as %s is not called resolved, and does not block", (severity) => {
    writeFileSync(
      join(tree, "audit-lower.json"),
      JSON.stringify({
        vulnerabilities: {
          pkgx: { via: [{ name: "pkgx", severity, url: `https://github.com/advisories/${ID}`, title: "t", source: 1 }] },
          parent: { via: ["pkgx"] },
        },
      }),
    );
    for (const expires of ["2026-11-22", "2026-11-01"]) {
      const r = runGate([entry({ expires })], { auditFile: "audit-lower.json" });
      expect(r.out).toContain(
        `NOT BLOCKING  pkgx (${ID}) is still in npm audit as ${severity} — the gate blocks only high/critical, so it does not use this entry. Not resolved.`,
      );
      expect(r.out).not.toContain("RESOLVED");
      expect(r.out).not.toContain("no longer appears");
      expect(r.out).not.toContain("delete this allowlist entry");
      // the policy is what it was: lower severities are neither counted nor blocking, listed or not.
      expect(r.out).toContain("0 high/critical advisories present, 0 allowlisted, 0 blocking.");
      expect(r.code).toBe(0);
    }
    expect(runGate([], { auditFile: "audit-lower.json" }).code).toBe(0);
  });

  it("RESOLVED says which lockfile was audited", () => {
    const r = runGate([entry({ expires: "2026-11-22" })], { auditFile: "audit-none.json" });
    expect(r.out).toContain(
      `[${ROOT_LF}]   ⓘ RESOLVED  pkgx (${ID}) no longer appears in npm audit of ${ROOT_LF} — delete this allowlist entry.`,
    );
    expect(r.out).not.toContain("NOT BLOCKING");
  });

  it("AUDIT_GATE_TODAY cannot un-expire an entry in CI", () => {
    const r = runGate([entry({ expires: "2026-11-01" })], { env: { CI: "true", AUDIT_GATE_TODAY: "2026-01-01" } });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`EXPIRED allowlist entry ${ID}`);
  });
});

// [chore/audit-gate-ws] 2026-12-01: a stub `npm audit` that printed a registry-error JSON and exited 1 gave `0 high/critical ... PASSED`.
// The gate's verdict is only worth something if the audit ran: any other shape of answer fails closed and says so.
const DID_NOT_RUN = "audit-gate FAILED — the audit did not run:";

describe("audit-gate-lib readAuditReport", () => {
  it("accepts the report npm prints with and without advisories", () => {
    expect(readAuditReport(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} })).ok).toBe(true);
    expect(readAuditReport(JSON.stringify({ vulnerabilities: { a: { via: [] } } })).ok).toBe(true);
  });

  it.each([
    ["empty output", ""],
    ["whitespace only", " \n"],
    ["text that is not JSON", "npm ERR! network"],
    ["JSON that is not an object", "[]"],
    ["JSON null", "null"],
    ["an error report", JSON.stringify({ error: { code: "ENOTFOUND", summary: "request failed" } })],
    ["an error report next to a vulnerabilities key", JSON.stringify({ error: { code: "E500" }, vulnerabilities: {} })],
    ["JSON without a vulnerabilities key", JSON.stringify({ message: "ok" })],
    ["vulnerabilities that is not an object", JSON.stringify({ vulnerabilities: [] })],
  ])("refuses %s", (_name, raw) => {
    const r = readAuditReport(raw);
    expect(r.ok).toBe(false);
    expect(r.reason).toEqual(expect.any(String));
  });

  it("names the npm error code, and only a code-shaped one", () => {
    expect(readAuditReport(JSON.stringify({ error: { code: "ENOTFOUND" } })).reason).toContain("ENOTFOUND");
    const odd = readAuditReport(JSON.stringify({ error: { code: "https://user:pw@host/x", summary: "s" } })).reason;
    expect(odd).not.toContain("pw@host");
  });
});

describe("audit-gate script — the audit did not run", () => {
  const cases = [
    // shape 1: npm audit exits non-zero and prints no JSON at all
    ["a non-zero exit with no JSON", "empty.json", "1"],
    // shape 2: npm audit prints nothing and exits 0
    ["empty output with exit 0", "empty.json", "0"],
    // shape 3: npm audit prints its error report
    ["a JSON error report", "error.json", "1"],
    ["a JSON error report with exit 0", "error.json", "0"],
    ["text that is not JSON", "garbage.txt", "1"],
    ["JSON with no vulnerabilities key", "nokey.json", "0"],
  ];

  beforeAll(() => {
    writeFileSync(join(tree, "empty.json"), "");
    writeFileSync(
      join(tree, "error.json"),
      JSON.stringify({ message: "x", error: { code: "ENOTFOUND", summary: "request to the registry failed", detail: "" } }),
    );
    writeFileSync(join(tree, "garbage.txt"), "npm ERR! network request failed\n");
    writeFileSync(join(tree, "nokey.json"), JSON.stringify({ message: "ok" }));
  });

  it.each(cases)("%s: exit 1, says the audit did not run, never PASSED", (_name, auditFile, exit) => {
    // an allowlist that would otherwise pass everything: only the missing audit can fail this run
    const r = runGate([entry({ expires: "2026-11-22" })], { auditFile, env: { AUDIT_GATE_TEST_AUDIT_EXIT: exit } });
    expect(r.code).toBe(1);
    expect(r.err).toContain(DID_NOT_RUN);
    expect(r.err).toContain("No advisory was checked.");
    expect(r.out).not.toContain("audit-gate PASSED");
    expect(r.out).not.toContain("RESOLVED");
  });

  it("names the npm error code from a JSON error report", () => {
    const r = runGate([], { auditFile: "error.json" });
    expect(r.err).toContain("ENOTFOUND");
  });

  it("the normal case is unchanged: advisories present and exit 1 still reach the verdict", () => {
    const r = runGate([entry({ expires: "2026-11-22" })], { env: { AUDIT_GATE_TEST_AUDIT_EXIT: "1" } });
    expect(r.code).toBe(0);
    expect(r.err).not.toContain(DID_NOT_RUN);
    const clean = runGate([], { auditFile: "audit-none.json", env: { AUDIT_GATE_TEST_AUDIT_EXIT: "0" } });
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("audit-gate PASSED");
  });

  it("npm itself missing is also an audit that did not run", () => {
    writeFileSync(join(tree, "audit-allowlist.json"), JSON.stringify({ allow: [] }));
    const r = spawnSync(process.execPath, [join(tree, "scripts", "audit-gate.mjs")], {
      encoding: "utf8",
      env: { PATH: join(tree, "no-such-bin"), AUDIT_GATE_TODAY: TODAY },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(DID_NOT_RUN);
    expect(r.stdout).not.toContain("audit-gate PASSED");
  });
});
