// [ADR-028 §4.8 / goal 150 details B.9] docs/Runbooks/EXECUTOR-OPERATIONS.md § 9 is the section every scan
// alert points at ("Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9."). It must exist and describe what the
// keeper really emits: the `scan` line as formatScanLine writes it, every alert kind the scan can send, every
// /health field this change added, and the limits as the code has them.
//
// Run: node --test contracts/order-engine/executor/runbook-scan-section.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { SCAN_PAGE_SIZE, SCAN_READ_TIMEOUT_MS, TRUSTED_CEILING, TRUSTED_CHUNK, TRUSTED_POOL_ALERT_ABOVE, TRUSTED_POOL_MAX } from "./order-scan.js"
import { STRIKES_TO_FAIL, UNTRUSTED_BUDGET, UNTRUSTED_GAS_LIMIT, UNTRUSTED_POOL_ALERT_ABOVE, UNTRUSTED_POOL_MAX } from "./untrusted-scan.js"
import { RECONCILE_MAX_CYCLES } from "./reconcile.js"
import { emptyScanStats, formatScanLine } from "./scan-housekeeping.js"

const RUNBOOK = readFileSync(new URL("../../../docs/Runbooks/EXECUTOR-OPERATIONS.md", import.meta.url), "utf-8")
const EXECUTOR = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")

/** § 9: from its heading to the next `## ` heading. */
function section9() {
  const start = RUNBOOK.indexOf("\n## 9. ")
  assert.ok(start >= 0, "the runbook has no section 9")
  const end = RUNBOOK.indexOf("\n## ", start + 4)
  return RUNBOOK.slice(start, end < 0 ? undefined : end)
}
const thousands = (n) => Number(n).toLocaleString("en-US")

test("the keeper points at § 9, and § 9 is the ADR-028 section", () => {
  assert.ok(EXECUTOR.includes("docs/Runbooks/EXECUTOR-OPERATIONS.md § 9"))
  assert.match(section9(), /^\n## 9\. How the keeper finds executable orders \(ADR-028\)\n/)
  assert.equal(RUNBOOK.split("\n## 9. ").length, 2, "exactly one section 9")
})

test("the example `scan` line has the shape formatScanLine writes: the same fields, in the same order", () => {
  const example = section9().split("\n").find((line) => line.startsWith("scan trusted="))
  assert.ok(example, "no example scan line in § 9")
  const shape = (line) => line.replace(/\d+/g, "N")
  assert.equal(shape(example), shape(formatScanLine({ ...emptyScanStats(UNTRUSTED_POOL_MAX), trusted: 7, trustedAsked: 7, untrusted: 3, untrustedAsked: 3, pool: 3, ready: 2, executed: 1 })))
  // and every field of the line has a row in the table under it
  for (const field of ["`trusted` / `asked`", "`untrusted` / `asked`", "`pool=N/400`", "`ready`", "`executed`", "`failed_unexecutable`", "`read_errors`"]) {
    assert.ok(section9().includes(`| ${field} |`), `§ 9 has no row for ${field}`)
  }
})

test("every alert kind the scan, the reconcile step and the watchdog can send has a row in § 9", () => {
  const kinds = new Set()
  for (const m of EXECUTOR.matchAll(/scanAlert\(\s*"([a-z-]+)"/g)) kinds.add(m[1])
  for (const m of EXECUTOR.matchAll(/kind: "((?:boot-reconcile|reconcile|long)-[a-z-]+)"/g)) kinds.add(m[1])
  assert.deepEqual([...kinds].sort(), ["boot-reconcile-unresolved", "long-cycle", "memory", "reconcile-pending", "reconcile-unresolved", "scan-read-failed", "trusted-ceiling", "trusted-pool", "trusted-read-failed", "untrusted-pool"])
  for (const kind of kinds) assert.ok(section9().includes(`| \`${kind}\` |`), `§ 9 has no row for the alert ${kind}`)
})

test("every /health field this change added is named in § 9", () => {
  const block = EXECUTOR.slice(EXECUTOR.indexOf("// [ADR-028 §4.6] additive: cycles that passed the 5-minute watchdog"), EXECUTOR.indexOf("reconcileHeld: scanState.reconcile.size,") + 40)
  const fields = [...block.matchAll(/^\s+([a-zA-Z]+):/gm)].map((m) => m[1])
  assert.deepEqual(fields, ["longCycles", "cycleRunning", "cycleStartedAt", "scan", "scanReadErrors", "failedUnexecutable", "reconciled", "reconcileUnresolved", "reconcileHeld"])
  for (const field of fields) assert.ok(section9().includes(field === "scan" ? "`stats.scan`" : `\`${field}\``), `§ 9 does not name the /health field ${field}`)
})

test("the limits in § 9 are the code's", () => {
  const s = section9()
  assert.ok(s.includes(`| Page of active orders | ${SCAN_PAGE_SIZE} rows, ${SCAN_READ_TIMEOUT_MS / 1000} s |`))
  assert.ok(s.includes(`| Trusted batch / ceiling | ${TRUSTED_CHUNK} per call / ${thousands(TRUSTED_CEILING)} per cycle |`))
  assert.ok(s.includes(`| Untrusted per cycle / gas limit / strikes | ${UNTRUSTED_BUDGET} / ${thousands(UNTRUSTED_GAS_LIMIT)} / ${STRIKES_TO_FAIL} |`))
  assert.ok(s.includes(`| Untrusted orders per chain, at creation | ${UNTRUSTED_POOL_MAX} (alert above ${UNTRUSTED_POOL_ALERT_ABOVE}) |`))
  assert.ok(s.includes(`| Trusted orders per chain, at creation | ${thousands(TRUSTED_POOL_MAX)} (alert above ${thousands(TRUSTED_POOL_ALERT_ABOVE)}) |`))
  assert.ok(s.includes(`| Reconcile hold for a missing receipt | ${RECONCILE_MAX_CYCLES} cycles |`))
  const maxBatch = Number(/^const MAX_BATCH = (\d+)/m.exec(EXECUTOR)?.[1])
  assert.ok(s.includes(`| Rows the path takes / executes per cycle | ${maxBatch * 3} / ${maxBatch} |`))
  assert.ok(EXECUTOR.includes("limit: MAX_BATCH * 3"))
  // the ceilings the API enforces are the same numbers (src/lib/order-engine/order-ceilings.ts)
  const ceilings = readFileSync(new URL("../../../src/lib/order-engine/order-ceilings.ts", import.meta.url), "utf-8")
  assert.match(ceilings, new RegExp(`export const MAX_LIVE_UNTRUSTED_ORDERS = ${UNTRUSTED_POOL_MAX}\\b`))
  assert.match(ceilings, new RegExp(`export const MAX_LIVE_TRUSTED_ORDERS = ${thousands(TRUSTED_POOL_MAX).replace(",", "_")}\\b`))
  const perWallet = Number(/export const MAX_LIVE_ORDERS_PER_WALLET = (\d+)/.exec(ceilings)?.[1])
  assert.ok(s.includes(`| Live orders per wallet per chain, at creation | ${perWallet} |`))
})

test("§ 9 states the freeze precondition and that an RPC error is never a strike", () => {
  const s = section9()
  assert.ok(s.includes("fails closed"))
  assert.ok(s.includes("SELECT id, frozen FROM circuit_breaker WHERE id = 'dca';"))
  assert.ok(s.includes("An RPC error is never a strike."))
})

// [goal 187 §6] The held-fill alerts' texts point at § 9 ("Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 9."): each has a
// row there, and § 9 names the file. § 9's cancel row points at § 11's caveat on a Telegram that delivers but answers late
// (audit A127b R2-2): such a Telegram gets the alert again, so "a machine never sends two for one order" needs that caveat.
test("[187 §6] the held-fill alerts have a row in § 9; the cancel alert's row points at § 11's caveat on a late Telegram", () => {
  const kinds = [...EXECUTOR.matchAll(/^const HELD_FILLS?_[A-Z_]+ = "([a-z-]+)"$/gm)].map((m) => m[1]).sort()
  assert.deepEqual(kinds, ["held-fill-dropped", "held-fills-unreadable"])
  const s = section9()
  for (const kind of kinds) assert.ok(s.includes(`| \`${kind}\` |`), `§ 9 has no row for the alert ${kind}`)
  assert.ok(s.includes("`~/.teraswap-keeper/held-fills-<chain>.json`"), "§ 9 does not name the held-fills file")
  const cancelRow = s.split("\n").find((l) => l.startsWith("| `order-cancelled-on-chain` |"))
  assert.ok(cancelRow, "§ 9 has no row for order-cancelled-on-chain")
  assert.match(cancelRow, /A Telegram that delivers but answers late .* gets the alert again: § 11's caveat/)
  const s11 = RUNBOOK.slice(RUNBOOK.indexOf("\n## 11. "))
  assert.ok(s11.includes("which is also what a Telegram that delivers but answers late looks like"), "§ 11 holds the caveat it points at")
})
