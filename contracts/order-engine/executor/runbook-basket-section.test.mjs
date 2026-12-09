// [goal 158 commit 6] docs/Runbooks/EXECUTOR-OPERATIONS.md § 11 is the section every basket alert points at
// ("Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11."). It must exist and describe what the keeper really emits:
// the four numbers the basket step adds to the `scan` line (as formatScanLine writes them), every basket alert kind,
// every `stats.baskets` field of /health, the boot lines, and the limits as the code has them.
//
// Run: node --test contracts/order-engine/executor/runbook-basket-section.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { BASKET_IDS_PER_REQUEST, BASKET_PAGE_SIZE, BASKET_READ_TIMEOUT_MS, LEG_HASHES_PER_REQUEST } from "./basket-db.js"
import { BASKET_READ_FAILING_CYCLES, BLOCKED_REPORT_MAX, BLOCKED_TICKS_TO_ALERT } from "./basket-wiring.js"
import { emptyScanStats, formatScanLine } from "./scan-housekeeping.js"
import { UNTRUSTED_POOL_MAX } from "./untrusted-scan.js"

const RUNBOOK = readFileSync(new URL("../../../docs/Runbooks/EXECUTOR-OPERATIONS.md", import.meta.url), "utf-8")
const EXECUTOR = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")
const WIRING = readFileSync(new URL("./basket-wiring.js", import.meta.url), "utf-8")
// [goal 158b §3] the capability's lines live in basket-capability.js
const CAPABILITY = readFileSync(new URL("./basket-capability.js", import.meta.url), "utf-8")

/** § 11: from its heading to the next `## ` heading. */
function section11() {
  const start = RUNBOOK.indexOf("\n## 11. ")
  assert.ok(start >= 0, "the runbook has no section 11")
  const end = RUNBOOK.indexOf("\n## ", start + 4)
  return RUNBOOK.slice(start, end < 0 ? undefined : end)
}

test("the keeper's basket alerts point at § 11, and § 11 is the Split DCA section", () => {
  assert.ok(EXECUTOR.includes('"Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11."'))
  assert.match(section11(), /^\n## 11\. Split DCA baskets in the keeper \(ADR-027, goal 158\)\n/)
  assert.equal(RUNBOOK.split("\n## 11. ").length, 2, "exactly one section 11")
})

test("the example `scan` line has the shape formatScanLine writes with the tables there, and each basket field has a row", () => {
  const example = section11().split("\n").find((line) => line.startsWith("scan trusted="))
  assert.ok(example, "no example scan line in § 11")
  const shape = (line) => line.replace(/\d+/g, "N")
  const written = formatScanLine({ ...emptyScanStats(UNTRUSTED_POOL_MAX), trusted: 7, trustedAsked: 7 }, { baskets: 3, fresh: true, decided: 1, picks: 2, blocked: 0, held: 4, basketReadErrors: 0 })
  assert.equal(shape(example), shape(written))
  // [goal 158b §2] CHANGED EXPECTATION: SIX BASKET FIELDS (`held`, `basket_read_errors` ADDED), AND § 11 SHOWS THE LINE OF A
  // FAILED READ (`baskets=N?`) AS formatScanLine WRITES IT
  for (const field of ["baskets", "decided", "picks", "blocked", "held", "basket_read_errors"]) assert.ok(section11().includes(`| \`${field}\` |`), `§ 11 has no row for ${field}`)
  const failing = section11().split("\n").filter((line) => line.startsWith("scan trusted="))[1]
  assert.ok(failing, "no example of a failed basket read in § 11")
  assert.equal(shape(failing), shape(formatScanLine({ ...emptyScanStats(UNTRUSTED_POOL_MAX), trusted: 7, trustedAsked: 7 }, { baskets: 12, fresh: false, held: 36, basketReadErrors: 1 })))
  assert.match(failing, / baskets=\d+\? /)
  // and the line without the tables is the § 9 line: § 11 says so
  assert.equal(formatScanLine(emptyScanStats(UNTRUSTED_POOL_MAX)).includes("baskets="), false)
  assert.ok(section11().includes("With the tables missing the line ends at `read_errors`"))
})

test("every basket alert kind the keeper sends has a row in § 11, and the new-basket message is named", () => {
  const kinds = [...new Set([...EXECUTOR.matchAll(/alertOps\(\{ kind: "(basket-[a-z-]+)"/g)].map((m) => m[1]))].sort()
  // [goal 158b §2] CHANGED EXPECTATION: ONE MORE KIND, `basket-read-failing`
  assert.deepEqual(kinds, ["basket-blocked", "basket-leg-without-pick", "basket-read-failing"])
  for (const kind of kinds) assert.ok(section11().includes(`| \`${kind}\` |`), `§ 11 has no row for the alert ${kind}`)
  assert.ok(section11().includes(`refused in ${BLOCKED_TICKS_TO_ALERT} ticks in a row`))
  const alertSrc = readFileSync(new URL("./alert.js", import.meta.url), "utf-8")
  assert.ok(alertSrc.includes("New Split DCA basket") && section11().includes("New Split DCA basket"))
})

test("every stats.baskets field of /health is named in § 11", () => {
  const block = EXECUTOR.slice(EXECUTOR.indexOf("stats.baskets = {"), EXECUTOR.indexOf("at: new Date().toISOString(),", EXECUTOR.indexOf("stats.baskets = {")) + 40)
  const fields = [...block.matchAll(/(?:^\s+|\{ |, )([a-zA-Z]+):/gm)].map((m) => m[1])
  // [goal 158b §2] CHANGED EXPECTATION: `fresh`, `held`, `failingCycles` ADDED; `readErrors` IS NOW `basketReadErrors`
  // [goal 158b §3] CHANGED EXPECTATION: `capableAt` ADDED (the stamp of what this process last stored)
  assert.deepEqual(fields, ["tables", "capable", "capableAt", "baskets", "fresh", "decided", "picks", "blocked", "held", "basketReadErrors", "failingCycles", "blockedTotal", "lastBlocked", "at"])
  for (const field of fields) assert.ok(section11().includes(`\`${field}\``), `§ 11 does not name the /health field ${field}`)
  // lastBlocked's entries and its size
  const report = WIRING.slice(WIRING.indexOf("blockedReport() {"), WIRING.indexOf("return { total: blocked.size, list }"))
  for (const key of ["basket", "reason", "since", "ticks"]) {
    assert.ok(report.includes(`${key}:`), `blockedReport has no ${key}`)
    assert.ok(section11().includes(`\`${key}\``), `§ 11 does not name lastBlocked's ${key}`)
  }
  assert.ok(section11().includes(`${BLOCKED_REPORT_MAX} at most`))
})

test("the boot lines in § 11 are the keeper's, and every table state is named", () => {
  const s = section11()
  for (const head of ["baskets: tables missing on chain N (", "baskets: tables present on chain N (", "baskets: tables NOT confirmed on chain N (", "baskets: basket_capable NOT published on chain N ("]) {
    assert.ok(s.includes(head), `§ 11 lacks the boot line ${head}`)
    assert.ok((EXECUTOR + WIRING + CAPABILITY).includes(head.replace("chain N (", "chain ${")), `the keeper has no line ${head}`)
  }
  assert.ok(WIRING.includes("migration 20261116120000 not applied) -- Split DCA is off: ") && s.includes("migration 20261116120000 not applied) -- Split DCA is off: "))
  for (const why of ["no V3 executor is configured", "the coordinator's self-check failed: "]) {
    assert.ok(EXECUTOR.includes(`why.push("${why}")`) || EXECUTOR.includes(`why.push(\`${why}`), `the keeper has no reason ${why}`)
    assert.ok(s.includes(why), `§ 11 does not name the reason ${why}`)
  }
  const states = [...WIRING.matchAll(/state = "([a-z]+)"/g)].map((m) => m[1])
  for (const st of new Set(states)) assert.ok(s.includes(`\`${st}\``), `§ 11 does not name the table state ${st}`)
})

test("the limits in § 11 are the code's", () => {
  const s = section11()
  assert.ok(s.includes(`pages of ${BASKET_PAGE_SIZE}, ${BASKET_READ_TIMEOUT_MS / 1000} s each`))
  assert.ok(s.includes(`(${BASKET_IDS_PER_REQUEST} basket ids per request)`))
  assert.ok(s.includes(`(${LEG_HASHES_PER_REQUEST} order hashes per request)`))
  const maxBatch = Number(/^const MAX_BATCH = (\d+)/m.exec(EXECUTOR)?.[1])
  assert.ok(s.includes(`the ${maxBatch} executions per cycle`))
})

// [goal 158b §2, audit A118 S-3] A failed basket read is visible: the lines the keeper writes for it, the drift state, the
// failure kinds and the alert's threshold are named in § 11 as the code has them.
test("[158b §2] the failure lines, the drift line, the failure kinds and the alert's threshold are the keeper's", () => {
  const s = section11()
  const lines = [
    ["baskets: COLUMN DRIFT on chain N (", "baskets: COLUMN DRIFT on chain ${chainId} ("],
    ["baskets: basket read FAILED (", 'failed("basket read", err)'],
    ["baskets: journal or leg read FAILED (", 'failed("journal or leg read", err)'],
    ["baskets: the tables' probe FAILED (", "baskets: the tables' probe FAILED ("],
    ["baskets: the basket read answers again on chain N after ", "baskets: the basket read answers again on chain ${chainId} after "],
  ]
  for (const [inRunbook, inCode] of lines) {
    assert.ok(s.includes(inRunbook), `§ 11 lacks the line ${inRunbook}`)
    assert.ok(WIRING.includes(inCode), `the keeper has no line ${inCode}`)
  }
  assert.ok(WIRING.includes("log(`  baskets: ${what} FAILED (${why}) -- no basket decision this cycle; ordinary orders go on`)"))
  assert.ok(s.includes("-- no basket decision this cycle; ordinary orders go on"))
  const db = readFileSync(new URL("./basket-db.js", import.meta.url), "utf-8")
  const doc = db.slice(db.indexOf("export function failureOf"), db.indexOf("export function failureText"))
  // every lowercase string failureOf can answer with is a kind (the error names it reads are capitalised)
  const kinds = [...new Set([...doc.matchAll(/"([a-z]+(?:-[a-z]+)*)"/g)].map((m) => m[1]))].sort()
  assert.deepEqual(kinds, ["bad-answer", "column-drift", "error", "http", "missing-table", "timeout", "transport"])
  for (const kind of kinds) assert.ok(s.includes(`\`${kind}\``), `§ 11 does not name the failure kind ${kind}`)
  assert.ok(s.includes(`failed in ${BASKET_READ_FAILING_CYCLES} cycles in a row`))
})
