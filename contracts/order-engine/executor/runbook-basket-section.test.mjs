// [goal 158 commit 6] docs/Runbooks/EXECUTOR-OPERATIONS.md § 11 is the section every basket alert points at
// ("Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11."). It must exist and describe what the keeper really emits:
// the four numbers the basket step adds to the `scan` line (as formatScanLine writes them), every basket alert kind,
// every `stats.baskets` field of /health, the boot lines, and the limits as the code has them.
//
// Run: node --test contracts/order-engine/executor/runbook-basket-section.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { BASKET_IDS_PER_REQUEST, BASKET_PAGE_SIZE, BASKET_READ_TIMEOUT_MS, LEG_HASHES_PER_REQUEST } from "./basket-db.js"
import { BASKET_READ_EVERY_MS, BASKET_READ_FAILING_CYCLES, BASKET_READ_FAILING_MS, BASKET_STEP_DEADLINE_MS, BASKET_STEP_SLOW_MS, BLOCKED_REPORT_MAX, BLOCKED_TICKS_TO_ALERT, WIRING_REASONS } from "./basket-wiring.js"
import { BASKET_CHAINS_DEFAULT, CAPABLE_EVIDENCE_MS, CAPABLE_FRESH_MS, readBasketChains } from "./basket-capability.js"
import { OPS_ALERT_NEVER_SUPPRESSED } from "./alert.js"
import { backoffMs } from "./retry-policy.js"
import { STOPPED_LEG_STATUSES } from "./basket-coordinator.js"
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
  const written = formatScanLine({ ...emptyScanStats(UNTRUSTED_POOL_MAX), trusted: 7, trustedAsked: 7 }, { baskets: 3, fresh: true, decided: 1, picks: 2, blocked: 0, held: 4, stopped: 1, chainAhead: 0, unfunded: 0, basketReadErrors: 0 })
  assert.equal(shape(example), shape(written))
  // [goal 158b §2] CHANGED EXPECTATION: SIX BASKET FIELDS (`held`, `basket_read_errors` ADDED), AND § 11 SHOWS THE LINE OF A
  // FAILED READ (`baskets=N?`) AS formatScanLine WRITES IT
  // [goal 162 C] CHANGED EXPECTATION: SEVEN, `stopped` ADDED
  // [goal 167 A.6] CHANGED EXPECTATION: EIGHT, `chain_ahead` ADDED
  // [goal 167 B] CHANGED EXPECTATION: NINE, `unfunded` ADDED
  for (const field of ["baskets", "decided", "picks", "blocked", "held", "stopped", "chain_ahead", "unfunded", "basket_read_errors"]) assert.ok(section11().includes(`| \`${field}\` |`), `§ 11 has no row for ${field}`)
  const failing = section11().split("\n").filter((line) => line.startsWith("scan trusted="))[1]
  assert.ok(failing, "no example of a failed basket read in § 11")
  assert.equal(shape(failing), shape(formatScanLine({ ...emptyScanStats(UNTRUSTED_POOL_MAX), trusted: 7, trustedAsked: 7 }, { baskets: 12, fresh: false, held: 36, basketReadErrors: 1 })))
  assert.match(failing, / baskets=\d+\? /)
  // and the line without the tables is the § 9 line: § 11 says so
  assert.equal(formatScanLine(emptyScanStats(UNTRUSTED_POOL_MAX)).includes("baskets="), false)
  assert.ok(section11().includes("With the tables missing the line ends at `read_errors`"))
})

test("every basket alert kind the keeper sends has a row in § 11, and the new-basket message is named", () => {
  // [goal 168b S-2] CHANGED EXPECTATION: THE KINDS ARE READ FROM alertOps({ kind: ... }) AND FROM sendLegAlert("...", ...) (THE TWO
  // PER-BASKET LEG ALERTS ARE SENT THROUGH IT NOW, ITS MARK WRITTEN ONLY AFTER TELEGRAM'S OK); THE LIST BELOW IS UNCHANGED
  const kinds = [...new Set([...EXECUTOR.matchAll(/(?:alertOps\(\{ kind: |sendLegAlert\()"(basket-[a-z-]+)"/g)].map((m) => m[1]))].sort()
  // [goal 158b §2] CHANGED EXPECTATION: ONE MORE KIND, `basket-read-failing`
  // [goal 162 C, D] CHANGED EXPECTATION: TWO MORE KINDS, `basket-leg-stopped` AND `basket-step-slow`
  // [goal 167 B] CHANGED EXPECTATION: ONE MORE KIND, `basket-leg-unfunded`
  assert.deepEqual(kinds, ["basket-blocked", "basket-leg-stopped", "basket-leg-unfunded", "basket-leg-without-pick", "basket-read-failing", "basket-step-slow"])
  for (const kind of kinds) assert.ok(section11().includes(`| \`${kind}\` |`), `§ 11 has no row for the alert ${kind}`)
  // [goal 167 A] the two alerts of a leg's send path are sent through one function (legChainAlert), by name: each has its row
  const legKinds = [...new Set([...EXECUTOR.matchAll(/legChainAlert\(dbOrder, "(basket-[a-z-]+)"/g)].map((m) => m[1]))].sort()
  assert.deepEqual(legKinds, ["basket-leg-chain-behind", "basket-leg-fill-unrecorded"])
  for (const kind of legKinds) assert.ok(section11().includes(`| \`${kind}\` |`), `§ 11 has no row for the alert ${kind}`)
  assert.ok(section11().includes(`refused in ${BLOCKED_TICKS_TO_ALERT} ticks in a row`))
  const alertSrc = readFileSync(new URL("./alert.js", import.meta.url), "utf-8")
  assert.ok(alertSrc.includes("New Split DCA basket") && section11().includes("New Split DCA basket"))
})

test("every stats.baskets field of /health is named in § 11", () => {
  const block = EXECUTOR.slice(EXECUTOR.indexOf("stats.baskets = {"), EXECUTOR.indexOf("at: new Date().toISOString(),", EXECUTOR.indexOf("stats.baskets = {")) + 40)
  const fields = [...block.matchAll(/(?:^\s+|\{ |, )([a-zA-Z]+):/gm)].map((m) => m[1])
  // [goal 158b §2] CHANGED EXPECTATION: `fresh`, `held`, `failingCycles` ADDED; `readErrors` IS NOW `basketReadErrors`
  // [goal 158b §3] CHANGED EXPECTATION: `capableAt` ADDED (the stamp of what this process last stored)
  // [goal 158c §2] CHANGED EXPECTATION: `basketDeadline` ADDED (1: the basket step reached its deadline this cycle)
  // [goal 162 C] CHANGED EXPECTATION: `stopped` ADDED (the legs of the line's `stopped=N`)
  // [goal 167 A.6] CHANGED EXPECTATION: `chainAhead` ADDED (the legs of the line's `chain_ahead=N`)
  // [goal 167 B] CHANGED EXPECTATION: `unfunded` ADDED (the legs of the line's `unfunded=N`)
  assert.deepEqual(fields, ["tables", "capable", "capableAt", "baskets", "fresh", "decided", "picks", "blocked", "held", "stopped", "chainAhead", "unfunded", "basketReadErrors", "failingCycles", "basketDeadline", "blockedTotal", "lastBlocked", "at"])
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
    // [158b §5 / A118 S-5] CHANGED EXPECTATION: THE `NOT published` LINE IS THE `unknown` STATE'S ONLY (CHECKED BELOW)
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

// [goal 162 C] A stopped leg, as § 11 says it: the rule's words are the coordinator's, the alert's text the keeper's.
test("[162 C] the stopped leg: § 11 names the three statuses, what still blocks, the alert's words and that it is never held back", () => {
  const s = section11()
  assert.deepEqual(STOPPED_LEG_STATUSES, ["cancelled", "expired", "failed"])
  assert.ok(s.includes("chunks left whose order is `cancelled`, `expired` or `failed`"))
  assert.ok(s.includes("has a stopped leg: leg L (<status>)"))
  assert.ok(EXECUTOR.includes('has ${e.legs.length === 1 ? "a stopped leg" : `${e.legs.length} stopped legs`}: ${which}. A stopped leg is not bought; the other legs go on.'))
  // [goal 168 S-5] CHANGED EXPECTATION: WAS "ONCE PER BASKET AND PROCESS, NEVER HELD BACK"; A RESTART ON THE SAME MACHINE NO
  // LONGER SAYS IT AGAIN (executor.js legAlertSentBefore).
  assert.ok(OPS_ALERT_NEVER_SUPPRESSED.includes("basket-leg-stopped") && s.includes("once per basket, never held back, and a restart on the same machine does not say it again"))
  assert.ok(s.includes("`executed` with chunks left"), "what still refuses the basket")
})

// [goal 168, audits A122 and A122b] § 11 says what goal 168's keeper does, in its own words: the operator's script by its
// real path and argument (R2-2), the search window and the held fills (S-2), the read of a picked leg not ready (commit 4),
// the boot line, and the leg alerts across restarts (S-5).
test("[168] § 11: the missing-fills script, the search window, the held fills, the picked leg's read, the restart marks", () => {
  const s = section11()
  // R2-2: the script is in the keeper's directory, and --from-ts takes unix seconds (the script's own usage)
  const SCRIPT = readFileSync(new URL("./list-missing-fills.mjs", import.meta.url), "utf-8")
  assert.ok(SCRIPT.includes("--from-ts <unix>"), "the script's usage")
  // [goal 168b S-4] CHANGED EXPECTATION: WAS `node contracts/order-engine/executor/list-missing-fills.mjs ...` FROM THE REPO ROOT,
  // WHICH STOPS AT "FATAL: RPC_URL must be set" (env.js reads the env file from the folder it runs in); NOW FROM THE
  // KEEPER'S FOLDER WITH EXECUTOR_ENV_FILE, AS THE SCRIPT'S OWN USAGE SAYS
  assert.ok(SCRIPT.includes("//   EXECUTOR_ENV_FILE=.env.executor node list-missing-fills.mjs --from-ts <unix> [--out <file>]"), "the script's usage")
  assert.ok(readFileSync(new URL("./env.js", import.meta.url), "utf-8").includes('resolve(process.cwd(), process.env.EXECUTOR_ENV_FILE || ".env.executor")'))
  assert.ok(SCRIPT.includes("sayErr(`FATAL: ${name} must be set in the environment.`)") && s.includes("`FATAL: RPC_URL must be set in the environment.`"))
  assert.ok(s.includes("`cd contracts/order-engine/executor`, then `EXECUTOR_ENV_FILE=<the chain's env file, e.g. .env.executor.arbitrum> node list-missing-fills.mjs --from-ts <the order's created_at, in unix seconds> --out missing.json`"))
  assert.ok(s.includes("`EXECUTOR_ENV_FILE=<the same file> node backfill-execution.mjs <txHash>` for each transaction it lists"))
  // [goal 168c R2-5] CHANGED EXPECTATION: THE SCRIPT'S USAGE NAMES THE CHAIN'S ENV FILE (ITS RPC_URL AND CHAIN_ID)
  assert.ok(readFileSync(new URL("./backfill-execution.mjs", import.meta.url), "utf-8").includes("//   EXECUTOR_ENV_FILE=<the chain's env file> node backfill-execution.mjs <txHash> [expectedOrderIdPrefix]"))
  assert.ok(!s.includes("`node contracts/order-engine/executor/list-missing-fills.mjs"), "no command that runs from the repo root")
  assert.ok(!s.includes("scripts/list-missing-fills.mjs"), "no path under scripts/: the script is not there")
  assert.ok(!s.includes("--from-ts <the order's created_at>`"), "no ISO date for --from-ts")
  // S-2: the window starts at the block of the last recorded fill; the fills found after a held one are kept with it
  assert.ok(EXECUTOR.includes("rowTxHash: typeof dbOrder.tx_hash === \"string\" ? dbOrder.tx_hash : null"))
  assert.ok(s.includes("from the BLOCK the order's last recorded fill was mined in (the row's `tx_hash`"))
  assert.ok(!s.includes("the OTHER fills found with it are dropped"), "no found fill is dropped")
  assert.ok(EXECUTOR.includes("(rest.length > 0 ? ` and the ${rest.length} found after it` : \"\")"))
  assert.ok(s.includes("(`and the K found after it` at its end)") && s.includes("Fill #N is held for the reconcile WITH the K fills found after it"))
  // commit 4: the read of a picked leg the scan did not find ready, and the boot line
  const lines = [
    ["Split DCA leg picked, not ready: the executor counts C fill(s), the database D -- the missing fill(s) are recorded from the chain", "Split DCA leg picked, not ready: the executor counts ${chainCount} fill(s), the database ${row.dca_executed} -- the missing fill(s) are recorded from the chain"],
    ["Split DCA leg picked, not ready: the executor's count could not be read (<kind>) -- asked again next cycle", "Split DCA leg picked, not ready: the executor's count could not be read (${kind}) -- asked again next cycle"],
    ["was left executing and the chain counts C fill(s), the database D -- every missing fill is recorded from the chain (tx <hash>... is the latest)", "was left executing and the chain counts ${chainCount} fill(s), the database ${rowCount} -- every missing fill is recorded from the chain (tx ${String(f.txHash).slice(0, 10)}... is the latest)"],
    ["Split DCA <kind> for <id>... was already sent by an earlier keeper process -- not sent again", "Split DCA ${kind} for ${String(id).slice(0, 8)}... was already sent by an earlier keeper process -- not sent again"],
  ]
  for (const [inRunbook, inSource] of lines) {
    assert.ok(EXECUTOR.includes(inSource), `executor.js lacks ${inSource}`)
    assert.ok(s.includes(inRunbook), `§ 11 lacks ${inRunbook}`)
  }
  // S-5: the four leg alerts, once per basket or order across restarts; the mark's file
  assert.ok(EXECUTOR.includes("`leg-alert-${CHAIN_ID}-${digest}.json`") && s.includes("`~/.teraswap-keeper/leg-alert-<chain>-<hash>.json`"))
  for (const kind of ["basket-leg-stopped", "basket-leg-chain-behind", "basket-leg-fill-unrecorded", "basket-leg-unfunded"]) {
    assert.ok(OPS_ALERT_NEVER_SUPPRESSED.includes(kind))
    assert.ok(s.includes(`\`${kind}\``), `§ 11 names ${kind}`)
  }
  // any case: a row's own sentence starts with a capital ("Once per basket and process", mutant J4)
  assert.ok(!/once per (basket|order) and process/i.test(s.slice(s.indexOf("### Alerts"))), "no leg alert is said to be once per process")
})

// [goal 168b S-5, audit A123] § 11 and SPEC §4 say what round 2's keeper does: the boot search goes on every cycle until it
// records every fill or gives up (its bound, the give-up line), a picked leg's read is not only once per pick while its
// search is unfinished, the back-off, and a leg alert's mark is written only after Telegram's OK.
test("[168b] § 11 and SPEC §4: the boot search and its bound, the give-up line, the back-off, the mark after Telegram's OK", () => {
  const s = section11()
  const SPEC = readFileSync(new URL("../../../docs/Prompts/SPEC-BASKET-DCA.md", import.meta.url), "utf-8")
  const ALERT = readFileSync(new URL("./alert.js", import.meta.url), "utf-8")
  // the bound: 10 failed reads in a row; 9 back-offs of 30 s doubling = 7 290 s; 200 000 blocks a step
  // [goal 168c R2-2] CHANGED EXPECTATION: THE BOUND IS THE WALL CLOCK, 2 HOURS FROM THE SEARCH'S STORED START (NOT A COUNT OF
  // FAILED READS IN ONE PROCESS); the back-off between failed reads is unchanged
  assert.ok(EXECUTOR.includes("const LEG_BOOT_SEARCH_GIVE_UP_MS = 2 * 3_600_000\n"))
  assert.ok(!EXECUTOR.includes("LEG_BOOT_SEARCH_MAX_ERRORS"))
  assert.equal([1, 2, 3, 4, 5, 6, 7, 8, 9].reduce((a, n) => a + backoffMs(n), 0), 7_290_000, "the 9 back-offs (retry-policy.js backoffMs)")
  // [goal 168c R2-2] CHANGED EXPECTATION: § 11 NO LONGER SAYS THE 10TH FAILED READ GIVES UP; IT SAYS THE 2 HOURS BY THE CLOCK
  assert.ok(!s.includes("at most 9 failed reads in a row between two that answer (7 290 s of back-off); the 10th failed read in a row gives up"))
  assert.ok(s.includes("2 hours by the wall clock from when the search BEGAN, the same across restarts"))
  assert.ok(s.includes("one step per 200 000 blocks of its window, plus one"))
  // the give-up line, the keeper's own text
  // [goal 168d R3-1] CHANGED EXPECTATION: THE GIVEN-UP FILL IS RECORDED UNDER ITS NUMBER ON THE CHAIN (THE EXECUTOR'S COUNT AT
  // ITS BLOCK), NOT "AS THE EXECUTOR'S COUNT" (read after the boot window, which a fill made meanwhile moved)
  // [goal 168e R4-6, audit A123d] CHANGED EXPECTATION: THE GIVE-UP LINE SAYS WHAT HAPPENS: THE FILL GOES TO THE RECONCILE LIST,
  // THE ROW HELD UNTIL IT IS RECORDED, AND BY WHICH COUNT (on dc887eba: "is recorded under its number on the chain (the
  // executor's count at its block)", while on a node without archive state it was held)
  assert.ok(EXECUTOR.includes("the search for its missing fill(s) gave up (${why}) -- its latest fill (tx ${String(s.fill.txHash).slice(0, 10)}...) goes to the reconcile list, the row held until it is recorded: under the executor's count at its block, or, when the node does not serve that block's state, the count read when it was found"))
  assert.ok(s.includes("| `Boot reconcile: order <id>... the search for its missing fill(s) gave up (<why>) -- its latest fill (tx <hash>...) goes to the reconcile list, the row held until it is recorded: under the executor's count at its block, or, when the node does not serve that block's state, the count read when it was found` |"))
  assert.ok(!EXECUTOR.includes("...) is recorded under its number on the chain (the executor's count at its block)`)"), "the old give-up line is gone")
  assert.ok(!EXECUTOR.includes("is recorded as the executor's count") && !s.includes("is recorded as the executor's count`"))
  // [goal 168c R2-2] CHANGED EXPECTATION: THE FIRST REASON IS THE WALL-CLOCK BOUND'S
  for (const why of ["`not finished ${LEG_BOOT_SEARCH_GIVE_UP_MS / 3_600_000} hours after it began`", "the logs hold ${r.found} of the ${r.need} missing", "a found fill could not be recorded"]) assert.ok(EXECUTOR.includes(why), why)
  // [goal 168c R2-2] CHANGED EXPECTATION: THE FIRST REASON § 11 NAMES IS `not finished 2 hours after it began`
  assert.ok(!s.includes("`10 failed reads in a row`"))
  assert.ok(s.includes("`not finished 2 hours after it began`") && s.includes("`the logs hold X of the Y missing`") && s.includes("`a found fill could not be recorded`"))
  // :630: not "every missing fill is recorded" as a promise; the search goes on every cycle, whatever the picks
  assert.ok(!s.includes("Every missing fill is found in the logs and recorded, each once (as for `chain_ahead`), not only the latest."))
  assert.ok(s.includes("every cycle, whatever the picks or the row's status"))
  // :628: not "once per pick and process"; again while the search is unfinished, with the back-off
  assert.ok(!s.includes("Its count is read once per pick and process"))
  assert.ok(s.includes("While that search is not finished, or after it failed, the count is read again and the search goes on every cycle the leg is picked"))
  assert.ok(EXECUTOR.includes("  if (legSearchWaits(row.id, Date.now())) return // [goal 168b S-3]") && EXECUTOR.includes("    if (legSearchWaits(row.id, Date.now())) continue // [goal 168b S-3]"))
  // the mark after Telegram's OK, the retry every 10 minutes, the failed send's line
  assert.ok(EXECUTOR.includes("const LEG_ALERT_RETRY_MS = 10 * 60_000\n"))
  assert.ok(!s.includes("A mark is left when the alert is attempted"))
  assert.ok(s.includes("A mark is written only once Telegram answered OK") && s.includes("the same process tries it again no more than once every 10 minutes"))
  assert.ok(ALERT.includes("`[ALERT] Telegram send failed: kind=${kind} id=${id ?? \"none\"} (${why})`"))
  assert.ok(s.includes("`[ALERT] Telegram send failed: kind=<kind> id=<basket or order id, or none> (<HTTP status, the error, or Telegram not configured>)`"))
  // SPEC §4 says the same
  assert.ok(!SPEC.includes("has every one of them found and recorded at boot, not only the latest"))
  // [goal 168c R2-2] CHANGED EXPECTATION: SPEC §4 SAYS THE WALL-CLOCK BOUND, NOT 10 FAILED READS
  assert.ok(!SPEC.includes("After 10 failed reads in a row (about 2 hours)"))
  assert.ok(SPEC.includes("until every one of them is recorded") && SPEC.includes("A search not finished 2 hours after it began, by the wall clock"))
  assert.ok(!SPEC.includes("has its count read once per pick and process,"))
  assert.ok(SPEC.includes("the first one Telegram accepts leaves a mark"))
})

// [goal 168c R2-5, audit A123b] § 11 and SPEC §4 say what round 3's keeper does: the row held until every found fill is
// recorded (:626), the boot search's wall-clock bound and its stored start (:630, :631, and their lines), the
// basket-leg-fill-unrecorded row's three columns and its recovery commands, BACKFILL_APPLY=1 named (:693), the pending
// leg alerts on disk (:707); each pinned to the code that does it.
test("[168c] § 11 and SPEC §4: the held row, the 2-hour bound and its stored start, the alert row, the pending alerts", () => {
  const s = section11()
  const SPEC = readFileSync(new URL("../../../docs/Prompts/SPEC-BASKET-DCA.md", import.meta.url), "utf-8")
  const BACKFILL = readFileSync(new URL("./backfill-execution.mjs", import.meta.url), "utf-8")
  const RECONCILE = readFileSync(new URL("./reconcile.js", import.meta.url), "utf-8")
  // :626 the row stays executing until the last found fill is recorded
  assert.ok(RECONCILE.includes(': entry.hold === true ? "executing" : "active"'))
  assert.ok(s.includes("The order's row stays `executing` (locked, its lock kept) until the last of them is recorded"))
  assert.ok(SPEC.includes("The order's row stays `executing` until the last of them is recorded, so a restart finds them again"))
  // :630 the bound and the stored file; :631 the give-up
  assert.ok(EXECUTOR.includes("const LEG_BOOT_SEARCH_GIVE_UP_MS = 2 * 3_600_000\n"))
  assert.ok(EXECUTOR.includes("`leg-boot-searches-${CHAIN_ID}.json`") && s.includes("`~/.teraswap-keeper/leg-boot-searches-<chain>.json`"))
  assert.ok(s.includes("`not finished 2 hours after it began` (goal 168c: the wall clock, from its stored start)"))
  const lines = [
    ["its search for the missing fill(s) began N min ago (stored) -- it gives up at <time>", "its search for the missing fill(s) began ${Math.round((nowMs - s.startedAt) / 60_000)} min ago (stored) -- it gives up at ${"],
    ["was left executing with no fill in the boot window and the chain counts C fill(s), the database D -- every missing fill is recorded from the chain", "was left executing with no fill in the boot window and the chain counts ${chainCount} fill(s), the database ${rowCount} -- every missing fill is recorded from the chain"],
    ["the executor's count could not be read (<kind>) -- the row stays held, asked again after the back-off", "the executor's count could not be read (${kind}) -- the row stays held, asked again after the back-off"],
    ["the boot searches' start times could not be stored (<kind>) -- a restart would start their 2-hour bound again", "the boot searches' start times could not be stored (${kind}) -- a restart would start their ${LEG_BOOT_SEARCH_GIVE_UP_MS / 3_600_000}-hour bound again"],
    ["could not be read (<kind>) -- every boot search starts now", "could not be read (${kind}) -- every boot search starts now"],
    // [goal 168d R3-1] CHANGED EXPECTATION: THE LINE NAMES NO NUMBER (the stored fill carries none; the reconcile reads it at its block)
    ["the fill its first boot reconcile found (tx <hash>...) is recorded too, before the latest, under its number on the chain", "the fill its first boot reconcile found (tx ${String(s.firstFill.txHash).slice(0, 10)}...) is recorded too, before the latest, under its number on the chain"],
    ["-- nothing is recorded (the boot window held no fill of it): released to the normal flow", "-- nothing is recorded (the boot window held no fill of it): released to the normal flow"],
    ["Split DCA: N leg alert(s) an earlier keeper process could not deliver -- sent now, ...", "Split DCA: ${n} leg alert(s) an earlier keeper process could not deliver -- sent now, "],
    ["Split DCA leg alerts not delivered yet could not be stored (<kind>)", "Split DCA leg alerts not delivered yet could not be stored (${kind})"],
    ["the leg alerts an earlier process left pending could not be read (<kind>)", "the leg alerts an earlier process left pending could not be read (${kind})"],
    // [goal 168c, the verify's CodeQL fix] the pending file's alphabet, and the line of an id it cannot hold
    ["Split DCA leg alert <kind>: its id has characters the pending file does not hold -- not stored, retried by this process only", "Split DCA leg alert ${r.kind}: its id has characters the pending file does not hold -- not stored, retried by this process only"],
    ["The file holds printable ASCII and `§` only (what the keeper's leg alert texts are made of): any other character of a database value is stored as `?`.", "const LEG_ALERT_STORABLE = new Set([...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), \"§\"])"],
  ]
  for (const [inRunbook, inSource] of lines) {
    assert.ok(EXECUTOR.includes(inSource), `executor.js lacks ${inSource}`)
    assert.ok(s.includes(inRunbook), `§ 11 lacks ${inRunbook}`)
  }
  // :693 every row of the Alerts table has its three columns (Kind | Means | Do)
  const alerts = s.slice(s.indexOf("### Alerts"), s.indexOf("\n### ", s.indexOf("### Alerts") + 5))
  const rows = alerts.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("|---"))
  assert.ok(rows.length >= 8, "control: the table's rows")
  for (const row of rows) assert.equal(row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").length, 3, `three columns: ${row.slice(0, 60)}`)
  // :693 the recovery commands: the dry run, then BACKFILL_APPLY=1, the chain's RPC from the env file, no default
  assert.ok(BACKFILL.includes('const APPLY = process.env.BACKFILL_APPLY === "1"'))
  assert.ok(s.includes("then `BACKFILL_APPLY=1 EXECUTOR_ENV_FILE=<the same file> node backfill-execution.mjs <txHash>` for each, in the same order, to write them"))
  assert.ok(BACKFILL.includes('const RPC_URL = process.env.BACKFILL_RPC_URL || process.env.RPC_URL || ""'))
  // no URL literal anywhere in the script: no default RPC of any chain (the old one was Base's public RPC)
  assert.ok(!/["'`]https?:\/\//.test(BACKFILL), "a URL literal in backfill-execution.mjs")
  assert.ok(s.includes("Both scripts read the chain's `RPC_URL` and `CHAIN_ID` from that file and refuse to run without them"))
  // :707 the pending alerts on disk; SPEC §4 the same
  assert.ok(EXECUTOR.includes("`pending-leg-alerts-${CHAIN_ID}.json`") && s.includes("`~/.teraswap-keeper/pending-leg-alerts-<chain>.json`"))
  assert.ok(s.includes("A new process sends the pending ones at its first cycle"))
  assert.ok(s.includes("a Telegram that does not answer holds a cycle for one send's 10 s limit, whatever their number"))
  assert.ok(EXECUTOR.includes("await Promise.allSettled(due.map((r) => tryLegAlert(r.kind, r.id, r.detail)))"))
  assert.ok(!SPEC.includes("is tried again by the same process no more than once every 10 minutes (goal 168b)."))
  assert.ok(SPEC.includes("the alert is pending in the keeper's state directory, tried again no more than once every 10 minutes and by any later process at its first cycle"))
})

// [goal 162 D, audit A118c R3-1] The slow step, as § 11 says it.
test("[162 D] the slow step: § 11 has the rule's two numbers, its line, what the capability does, and the alert the keeper sends", () => {
  const s = section11()
  assert.deepEqual([BASKET_STEP_SLOW_MS, BASKET_STEP_DEADLINE_MS], [5 * 60_000, 15_000])
  assert.ok(s.includes("the basket step has hit its 15 s deadline for 5 minutes, by the clock"))
  assert.ok(s.includes("The basket step at its 15 s deadline for 5 minutes by the clock with no due basket decided (alert `basket-step-slow`)"))
  assert.ok(s.includes("baskets: the basket step is no longer slow on chain N (it had hit its 15 s deadline for K minute(s) with no due basket decided)"))
  assert.ok(WIRING.includes("baskets: the basket step is no longer slow on chain ${chainId} (it had hit its ${deadlineMs / 1000} s deadline for "))
  assert.ok(EXECUTOR.includes("has hit its ${BASKET_STEP_DEADLINE_MS / 1000} s deadline for ${Math.floor(e.forMs / 60_000)} minute(s) with no due basket decided."))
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

// [goal 158b §4, audit A118 S-2] The rules for stopping and rolling back a keeper with baskets alive, and the chain list,
// as an operator can follow them: each pinned to the spec, the schema and the keeper.
describe("[158b §4] stopping or rolling back a keeper while baskets are alive; the chain list", () => {
  const rules = () => {
    const s = section11()
    const from = s.indexOf("### Stopping or rolling back a keeper while baskets are alive")
    assert.ok(from >= 0, "§ 11 has no rules for stopping and rolling back")
    return s.slice(from, s.indexOf("\n### ", from + 5))
  }

  test("rule 1: the API's basket flag off first, named as the spec names it, for a stop over 5 minutes or a rollback", () => {
    const r = rules()
    const spec = readFileSync(new URL("../../../docs/Prompts/SPEC-BASKET-DCA.md", import.meta.url), "utf-8")
    assert.ok(spec.includes("a server flag `BASKET_DCA_ENABLED` (503 otherwise)"), "the spec's flag")
    assert.ok(r.includes("1. **Before stopping a chain's keeper for more than 5 minutes, or rolling it back: turn the API's basket flag off first**,\n   `BASKET_DCA_ENABLED`"))
    assert.ok(r.includes("when the API ships"))
    assert.equal(CAPABLE_FRESH_MS, 5 * 60_000, "the 5 minutes of the rules are the readers' rule")
  })

  test("rule 2: NEVER an older keeper with an active basket or a live leg; the count is read-only and names real columns", () => {
    const r = rules()
    assert.ok(r.includes("2. **NEVER run a keeper version older than this wiring (built before PR #766) on a chain that has a basket with status\n   `active` or a leg whose signed expiry is in the future**"))
    const sql = r.slice(r.indexOf("```sql\n") + 7, r.indexOf("```", r.indexOf("```sql\n") + 7))
    assert.ok(sql.trim().startsWith("SELECT"), sql)
    assert.ok(!/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO)\b/i.test(sql), "read-only")
    assert.equal((sql.match(/;/g) ?? []).length, 1, "one statement")
    // the tables and columns it names exist (the migration for baskets and orders.basket_id, schema.sql for orders)
    const migration = readFileSync(new URL("../../../supabase/migrations/20261116120000_baskets_split_dca.sql", import.meta.url), "utf-8")
    const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf-8")
    const table = (text, name) => text.slice(text.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`), text.indexOf("\n);", text.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`)))
    const baskets = table(migration, "baskets")
    for (const column of ["chain_id", "status"]) assert.match(baskets, new RegExp(`^\\s+${column}\\s`, "m"), `baskets.${column}`)
    assert.ok(baskets.includes("CHECK (status IN ('active', 'completed', 'expired', 'cancelled'))"), "'active' is a basket status")
    const orders = table(schema, "orders")
    for (const column of ["chain_id", "expiry"]) assert.match(orders, new RegExp(`^\\s+${column}\\s`, "m"), `orders.${column}`)
    assert.match(orders, /^\s+expiry\s+BIGINT NOT NULL,\s+-- Unix timestamp/m, "expiry is unix seconds: compared with extract(epoch FROM now())")
    assert.ok(migration.includes("ALTER TABLE orders ADD COLUMN IF NOT EXISTS basket_id"))
    assert.ok(sql.includes("FROM baskets WHERE chain_id = 8453 AND status = 'active'"))
    assert.ok(sql.includes("FROM orders WHERE chain_id = 8453 AND basket_id IS NOT NULL\n        AND expiry > extract(epoch FROM now())::bigint"))
    // the 90 days are the owner's (basket-db.js: legs live at most 90 days after creation)
    const db = readFileSync(new URL("./basket-db.js", import.meta.url), "utf-8")
    assert.ok(db.includes("a basket's legs can be live until their signed expiry, at most 90 days after creation"))
    assert.ok(r.includes("at most 90 days after its basket was created"))
  })

  test("rule 3: a stamp 5 minutes old or more, what it means and what to look at (the lines named are the keeper's)", () => {
    const r = rules()
    assert.ok(r.includes("3. **`basket_capable_at` 5 minutes old or more (with `basket_capable` true): that chain's keeper is not refreshing.**"))
    assert.ok(r.includes("do not set the columns by hand"))
    assert.ok(r.includes("`baskets: basket_capable=... NOT stored on chain N (...)`"))
    assert.ok(CAPABILITY.includes("baskets: basket_capable=${capable} NOT stored on chain ${chainId} ("))
    assert.ok(r.includes("`stats.baskets.capable`, `capableAt`") && EXECUTOR.includes("capableAt: basketCapability.storedAt"))
  })

  test("the chain list: the variable, its default, the warning, the reason codes are the keeper's", () => {
    const s = section11()
    assert.deepEqual(BASKET_CHAINS_DEFAULT, [8453])
    assert.ok(s.includes("`BASKET_CHAINS` (keeper env: comma-separated chain ids; default `8453`,"))
    assert.ok(EXECUTOR.includes("readBasketChains(process.env.BASKET_CHAINS)"))
    const warning = readBasketChains("x").problem
    assert.ok(s.replace(/\n/g, " ").includes(`\`baskets: WARNING ${warning}\``), "the warning, as the keeper writes it")
    assert.ok(EXECUTOR.includes("log(`  baskets: WARNING ${BASKET_CHAINS.problem}`)"))
    assert.ok(s.includes("`chain N is not in BASKET_CHAINS (...)`") && EXECUTOR.includes("why.push(`chain ${CHAIN_ID} is not in BASKET_CHAINS ("))
    // every reason code of the wiring is named in § 11
    for (const code of Object.values(WIRING_REASONS)) assert.ok(s.includes(`\`${code}\``), `§ 11 does not name ${code}`)
  })
})

describe("[158b §5] the no-active-orders path and the one missing-tables boot line", () => {
  test("§ 11 says the basket step runs on an idle chain (read, status work, no price), at the keeper's idle cadence", () => {
    const s = section11()
    assert.ok(s.includes("A chain with no active order (`No active orders`) still runs the basket step every cycle it runs"))
    assert.ok(s.includes("becomes `completed` (or `expired`, past its end) on an idle chain too. It asks no price there"))
    assert.ok(s.includes("Its only request more than the ordinary idle cycle is the basket read."))
    assert.ok(s.includes("a full cycle every\n300 s while idle, `IDLE_POLL_INTERVAL_MS` in `idle-backoff.js`"))
    assert.match(readFileSync(new URL("./idle-backoff.js", import.meta.url), "utf8"), /export const IDLE_POLL_INTERVAL_MS = 300_000\n/)
    const from = EXECUTOR.indexOf('log("  No active orders")')
    const idle = EXECUTOR.slice(from, EXECUTOR.indexOf("reportScan(0)", from))
    assert.ok(idle.includes("runBasketStep(publicClient, scanRead.rows, { pricing: false })"), "the idle path runs the step without prices")
  })

  test("the NOT published line is the unknown state's only; with the tables missing the tables' line is the one", () => {
    const s = section11()
    assert.ok(s.includes("| `baskets: basket_capable NOT published on chain N (the basket tables are unknown) -- it is written when a basket read answers` |"))
    assert.ok(s.includes("With the tables missing there is no such line (the tables' line is the only one"))
    assert.ok(s.includes("at boot it is the only basket line (nothing is published, so nothing more is said)"))
    assert.ok(!s.includes("the basket tables are <state>"))
    assert.ok(CAPABILITY.includes('if (state === "missing" || state === "off") return\n'))
  })
})

// [goal 158c §1, audit A118b R2-1] basket_capable on evidence, by the clock: the rows, lines and numbers § 11 gives are
// the keeper's.
describe("[158c §1] the capability by the clock, as § 11 says it", () => {
  test("the table's rows and the numbers (2 minutes of evidence, 5 minutes of failed reads, a read a minute) are the code's", () => {
    const s = section11()
    assert.deepEqual([CAPABLE_EVIDENCE_MS, BASKET_READ_FAILING_MS, BASKET_READ_EVERY_MS], [2 * 60_000, 5 * 60_000, 60_000])
    assert.ok(s.includes("at most once per 60 s, and only when the most recent basket read of this keeper answered and is at most 2 minutes old |"))
    assert.ok(s.includes("| Basket reads failing for 5 minutes in a row (the clock, from the first failed read, whatever the number of cycles;"))
    assert.ok(!s.includes("| State `drift`, or 10 cycles in a row with a failed basket read |"), "the 10 cycles no longer make basket_capable false")
    assert.ok(s.includes("within 6 minutes on a busy chain and 7 on an idle one"))
    assert.ok(CAPABILITY.includes("if (capable && !evidence()) return false"))
    assert.ok(CAPABILITY.includes("if (failingMs >= BASKET_READ_FAILING_MS) return { capable: false"))
  })

  test("the lines named are the keeper's: the clock's false, the idle read's failure, the alert's 5 minutes", () => {
    const s = section11()
    assert.ok(s.includes("| `baskets: basket_capable=false on chain N (no basket read has answered for 5 minute(s))` |"))
    assert.ok(CAPABILITY.includes("because: `no basket read has answered for ${Math.floor(failingMs / 60_000)} minute(s)`"))
    assert.ok(s.includes("| `baskets: idle basket read FAILED (<kind>, HTTP <status>) -- basket_capable is not refreshed on it` |"))
    assert.ok(WIRING.includes("log(`  baskets: idle basket read FAILED (${why}) -- basket_capable is not refreshed on it`)"))
    assert.ok(s.includes("the alert then says `no basket read has answered for 5 minute(s)`"))
    assert.ok(EXECUTOR.includes("`; no basket read has answered for ${Math.floor(forMs / 60_000)} minute(s)`"))
  })

  test("the idle chain's once-a-minute read is said, and the probe tick makes it", () => {
    const s = section11()
    assert.ok(s.includes("Its only request more than the ordinary idle cycle is the basket read. Between those cycles the 30 s probe\ntick makes the same basket read once a minute"))
    const tick = EXECUTOR.slice(EXECUTOR.indexOf("async function runTick() {"), EXECUTOR.indexOf("const pausedCyclesBefore", EXECUTOR.indexOf("async function runTick() {")))
    assert.ok(tick.includes("await basketProbeTick(probe.length === 0)"))
    assert.ok(EXECUTOR.includes("basketStep.readDue(Date.now(), BASKET_READ_DUE_MS)"))
  })
})

// [goal 158c §2, audit A118b R2-3] the capability write not awaited and the basket step's deadline, as § 11 says them
describe("[158c §2] the step's deadline and the write that never holds the cycle, as § 11 says them", () => {
  test("the third example line is formatScanLine's with the deadline; the field, the /health field and the line are named", () => {
    const s = section11()
    assert.equal(BASKET_STEP_DEADLINE_MS, 15_000)
    const third = s.split("\n").filter((line) => line.startsWith("scan trusted="))[2]
    assert.ok(third, "no example of a cycle that reached the deadline in § 11")
    const shape = (line) => line.replace(/\d+/g, "N")
    assert.equal(shape(third), shape(formatScanLine({ ...emptyScanStats(UNTRUSTED_POOL_MAX), trusted: 7, trustedAsked: 7 }, { baskets: 20, fresh: true, decided: 2, picks: 3, blocked: 18, held: 57, basketReadErrors: 0, deadline: 1 })))
    assert.ok(third.endsWith(" basket_deadline=1"))
    assert.ok(s.includes("| `basket_deadline` | `1`: the basket step reached its 15 s deadline this cycle (absent otherwise) |"))
    assert.ok(s.includes("`basketDeadline` (1: this\ncycle's basket step reached its deadline, else 0)"))
    assert.ok(s.includes("| `baskets: the basket step reached its 15 s deadline -- N basket(s) wait for the next cycle; the decisions stored stand; the scan starts` |"))
    assert.ok(WIRING.includes("`  baskets: the basket step reached its ${deadlineMs / 1000} s deadline -- ${waiting === null ? \"no basket read answered before it\" : `${waiting} basket(s) wait for the next cycle`}; the decisions stored stand; the scan starts`"))
    assert.ok(s.includes("`-- no basket read answered before it; ...`"))
  })

  test("the write that never holds the cycle: § 11 says it, and no cycle call site awaits it", () => {
    const s = section11()
    assert.ok(s.includes("The cycle never waits for that PATCH: the keeper sends it and goes on"))
    assert.ok(s.includes("One write is out\nat a time"))
    assert.ok(!/await basketCapability\.update\(/.test(EXECUTOR), "a call site awaits the capability write")
    assert.equal(EXECUTOR.match(/basketCapability\.update\(\)/g).length, 4, "the four call sites (cycle start, idle path, after the step, probe tick)")
    assert.ok(CAPABILITY.includes("if (inflight !== null) return false"))
  })
})

// [goal 158c §3, audit A118b] an error out of the basket step is a failed read: the line § 11 names is the keeper's
test("[158c §3] the thrown step's line and its alert reason are the keeper's, and § 11 says it counts as a failed read", () => {
  const s = section11()
  assert.ok(s.includes("| `baskets: the basket step failed (<kind>) -- nothing picked this cycle; counted as a failed basket read` |"))
  assert.ok(EXECUTOR.includes("log(`  baskets: the basket step failed (${kind}) -- nothing picked this cycle; counted as a failed basket read`)"))
  assert.ok(EXECUTOR.includes("return basketStep.thrown({ nowMs: Date.now(), why: `the basket step threw ${kind}` })"))
  assert.ok(s.includes("its `last:` says `the basket step threw <kind>`"))
  assert.ok(!/the basket step failed \(\$\{redactError/.test(EXECUTOR), "the message is logged again")
})

// [goal 168d, audit A123c] § 11 and SPEC §4 say what round 4's keeper does: a boot-found fill numbered by the executor's
// count at its own block (R3-1), the recount and its lines, a give-up whose count was never read sends no alert (R3-5),
// each recovery script's line from the repo root (R3-4: its run is backfill-chain-rpc.test.mjs RR), the timed-out leg
// alert's ladder (R3-2) and the state files renamed over (R3-3).
test("[168d] § 11 and SPEC §4: numbered from the chain at the fill's block, the recount's lines, the timeout ladder", () => {
  const s = section11()
  const SPEC = readFileSync(new URL("../../../docs/Prompts/SPEC-BASKET-DCA.md", import.meta.url), "utf-8")
  // R3-1: the give-up row (:635) and the code it describes
  assert.ok(s.includes("Each is numbered from the chain (goal 168d, audit A123c): the executor's count at the fill's own block (`dcaExecutions` read at its receipt's block), never a count read at a boot or when the write lands"))
  assert.ok(s.includes("`Reconcile <id>... tx <hash>...: unreadable (try N) -- the order stays held`"))
  assert.ok(EXECUTOR.includes("log(`  Reconcile ${tag}: ${res.outcome} (try ${entry.tries}) -- the order stays held`)"))
  assert.ok(!s.includes("Recorded: the fill the FIRST boot reconcile found (what the keeper recorded before goal 168), under its own number,"), "the old text is gone")
  // the recount's lines, each as the keeper writes it
  for (const [line, code] of [
    ["`Boot reconcile: order <id>... the chain counts N fill(s), the database M after its fill #n -- the later fill(s) are recorded from the chain too (the row stays held)`", "after its fill #${res.executionNumber} -- the later fill(s) are recorded from the chain too (the row stays held)`)"],
    // [goal 168e R4-6, audit A123d] CHANGED EXPECTATION: THE LINE SAYS THE ROW IS HELD, AND A FAILED READ NAMES THE BACK-OFF'S
    // WAIT (on dc887eba every outcome said "it goes on next cycle", while the back-off waited up to 30 minutes)
    ["`Order <id>... the search for the fill(s) after its last recorded one is not finished -- the row stays held; it goes on next cycle`", "the search for the fill(s) after its last recorded one is ${r.outcome === \"error\" ? `not answered -- the row stays held; next try in ${legSearchNextTry(s.row.id)}` : \"not finished -- the row stays held; it goes on next cycle\"}`)"],
    ["`Boot reconcile: order <id>... the chain counts no fill after its last recorded one -- released to the normal flow`", "the chain counts no fill after its last recorded one -- released to the normal flow`)"],
    ["`Boot reconcile: order <id>... the search for the fill(s) after its last recorded one gave up (<why>) -- nothing more is recorded: released to the normal flow`", "the search for the fill(s) after its last recorded one gave up (${why}) -- nothing more is recorded: released to the normal flow`)"],
    ["`Reconciled order <id>... the chain's fill #N is recorded (the row counts it already: not patched)`", "\"the row counts it already: not patched\""],
  ]) {
    assert.ok(s.includes(line), `§ 11 has ${line}`)
    assert.ok(EXECUTOR.includes(code), `the keeper writes ${line}`)
  }
  // [goal 168e R4-6, R4-4, audit A123d] the log search's line, its wait; :635: archive state no longer required, what a node
  // without it changes
  assert.ok(EXECUTOR.includes("const next = r.outcome !== \"error\" ? \"it goes on next cycle\" : wait === null ? \"asked again before its next send\" : `next try in ${legSearchNextTry(dbOrder.id)}`"))
  assert.ok(EXECUTOR.includes("log(`  Order ${id8}... the search for its missing fill(s) is ${r.outcome === \"error\" ? \"not answered\" : \"not finished\"} -- ${wait === \"held\" ? \"the row stays held; \" : \"\"}${next}`)"))
  assert.ok(!EXECUTOR.includes("-- it goes on next cycle`)"), "no line says next cycle whatever the outcome")
  assert.ok(s.includes("`not answered -- next try in <N s or min>`: a read failed and the search waits the back-off (30 s doubling to 30 min, the failed reads in a row)"))
  assert.ok(s.includes("an RPC that serves archive state is no longer required; that read is an improvement when the node serves it, never a requirement"))
  assert.ok(!s.includes("give the keeper an RPC that serves archive state"), "the old requirement is gone")
  assert.ok(s.includes("`Order <id>... the node did not serve the executor's count at a past block -- the search for the fill(s) after its last recorded one goes on in the logs`"))
  assert.ok(EXECUTOR.includes("the node did not serve the executor's count at a past block -- the search for the fill(s) after its last recorded one goes on in the logs`)"))
  assert.ok(s.includes("`numbered by the executor's count now: the node cannot serve the state at its block`") && EXECUTOR.includes("\"; numbered by the executor's count now: the node cannot serve the state at its block\""))
  // R3-5: the alert only when the count was read
  assert.ok(s.includes("when the executor's count was read; a search whose count was never read (its read refused until the bound) sends none"))
  assert.ok(EXECUTOR.includes("  if (s.chainCount === null) return\n  await legChainAlert("))
  // R3-2: :711, the ladder, and the constant it names
  assert.ok(s.includes("is tried again 10, 20 and 40 minutes later, then every hour, while its sends keep timing out; a refusal or a 429 keeps the 10 minutes"))
  assert.ok(EXECUTOR.includes("const LEG_ALERT_TIMEOUT_LADDER_MS = Object.freeze([10 * 60_000, 20 * 60_000, 40 * 60_000, 60 * 60_000])"))
  // SPEC §4 says the same
  assert.ok(SPEC.includes("Every fill a boot path records is numbered from the chain: the executor's count at the fill's own block, never a count read at a boot or when the write lands"))
  assert.ok(!SPEC.includes("the fill the first boot reconcile found is recorded under its own number (as before goal 168)"), "the old text is gone")
  assert.ok(SPEC.includes("a send that timed out (no answer in 10 s) is tried again 10, 20 and 40 minutes later, then hourly (goal 168d)"))
  assert.ok(SPEC.includes("The keeper's state files are written to a temporary file and renamed over, never cut in place (goal 168d)."))
})
