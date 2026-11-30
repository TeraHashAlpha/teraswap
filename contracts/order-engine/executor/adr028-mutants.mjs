// adr028-mutants.mjs — mutation proof for ADR-028 / goal 150 details D.5 (a tool, not a test: `node --test`
// does not pick it up).
//
// Each mutant is ONE planted fault: an exact piece of shipped text replaced by another. The script applies it,
// runs the tests named for it and expects them to FAIL (the mutant is "killed"). A mutant whose tests still
// pass "survived": the fault it plants would ship unnoticed. The five faults the details name come first
// (batch an untrusted row; strike on an unhealthy RPC; reset the rotation on a read error; drop the reconcile
// step; freeze error read as not frozen), then at least one per commit of the change.
//
//   node contracts/order-engine/executor/adr028-mutants.mjs            every mutant; exit 1 if one survived
//   node contracts/order-engine/executor/adr028-mutants.mjs M3a A2     only those
//
// Keeper mutants run in a scratch COPY of this directory (the rest of the repo is linked beside it, so the
// tests that read ../../../ files still find them); nothing in the working tree is touched. App mutants (ids
// starting with A) need the project's vitest, so the file is changed in place and restored right after, also
// when the run is interrupted by an error.

import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, "../../..")
const KEEPER = "contracts/order-engine/executor"

/** @type {{ id: string, what: string, file: string, edits: [string, string][], tests: string[] }[]} */
const MUTANTS = [
  // ── the five the details name ──
  { id: "M1a", what: "D.5 batch an untrusted row: every row is classed trusted", file: "executor.js",
    edits: [["for (const o of live) (registry.classify(o.order_data) === TRUSTED ? trusted : untrusted).push(o)", "for (const o of live) (true ? trusted : untrusted).push(o)"]],
    tests: ["scan-untrusted-cycle.test.mjs", "scan-trusted-cycle.test.mjs"] },
  { id: "M1b", what: "D.5 batch an untrusted row: ONE untrusted row is put in the trusted batch", file: "executor.js",
    edits: [["  for (const o of trusted) if (!scanState.firstSeen.has(o.id)) scanState.firstSeen.set(o.id, scanState.cycle)", "  if (untrusted.length > 0) trusted.push(untrusted[0])\n  for (const o of trusted) if (!scanState.firstSeen.has(o.id)) scanState.firstSeen.set(o.id, scanState.cycle)"]],
    tests: ["scan-untrusted-cycle.test.mjs", "scan-property.test.mjs"] },
  { id: "M2a", what: "D.5 strike on an unhealthy RPC: a failed call always counts", file: "untrusted-scan.js",
    edits: [["const healthy = trustedAnswered || [...answeredTokens].some((t) => t !== token)", "const healthy = true"]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  { id: "M2b", what: "D.5 strike on an unhealthy RPC: a read error is read as the contract failing", file: "order-scan.js",
    edits: [["  return reverted || outOfGas ? ASK_EXECUTION : ASK_READ", "  return ASK_EXECUTION"]],
    tests: ["order-scan.test.mjs", "scan-untrusted-cycle.test.mjs", "scan-property.test.mjs"] },
  { id: "M3a", what: "D.5 reset the rotation on a read error: the row loses its place", file: "untrusted-scan.js",
    edits: [["            keptTurns.set(id, n) // its place in the line is unchanged: asked first next cycle", "            toBack(id)"]],
    tests: ["untrusted-scan.test.mjs"] },
  { id: "M3b", what: "D.5 reset the rotation on a read error: an outage moves the line", file: "untrusted-scan.js",
    edits: [["      if (!nodeResponded && !trustedAnswered && rpcDown) return { toFail: [], struck: 0, readErrors, moved: false }", ""]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  { id: "M3c", what: "D.5 a read error clears the ready list: an incomplete read removes absent rows", file: "executor.js",
    edits: [["    present: complete ? new Set(orders.map((o) => o.id)) : null,", "    present: new Set(orders.map((o) => o.id)),"]],
    tests: ["ready-queue-cycle.test.mjs"] },
  { id: "M3d", what: "D.5 a scan call with no answer is read as `not executable` (drops the row from the ready list)", file: "executor.js",
    edits: [["    if (!answer) continue // no answer this cycle: unknown, never hostile; asked again next cycle", "    if (!answer) { notReady.push(it.id); continue }"]],
    tests: ["ready-queue-cycle.test.mjs", "scan-trusted-cycle.test.mjs"] },
  { id: "M3e", what: "D.5 an untrusted row's read error is read as `not executable` (drops the row from the ready list)", file: "executor.js",
    edits: [["    else if (outcome?.kind === ASK_ANSWERED || outcome?.kind === ASK_EXECUTION) notReady.push(row.id)", "    else notReady.push(row.id)"]],
    tests: ["ready-queue-cycle.test.mjs"] },
  { id: "M4a", what: "D.5 drop the reconcile step", file: "executor.js",
    edits: [["  if (scanState.reconcile.size > 0) await reconcilePending(publicClient)", ""]],
    tests: ["reconcile-cycle.test.mjs"] },
  { id: "M4b", what: "D.5 a failed write after a fill is not handed to reconcile", file: "executor.js",
    edits: [["        if (!fill.ok()) holdForReconcile(", "        if (false) holdForReconcile("]],
    tests: ["reconcile-cycle.test.mjs"] },
  { id: "M4c", what: "a sent transaction with an unread receipt is not held (owner answer 4a)", file: "executor.js",
    edits: [["      if (sentTxHash !== null) holdForReconcile(", "      if (false) holdForReconcile("]],
    tests: ["reconcile-cycle.test.mjs"] },
  { id: "M5a", what: "D.5 freeze error read as not frozen (the read)", file: "freeze-read.js",
    edits: [["const closed = (why) => ({ frozen: true,", "const closed = (why) => ({ frozen: false,"]],
    tests: ["freeze-read.test.mjs", "scan-visibility-cycle.test.mjs"] },
  { id: "M5b", what: "D.5 freeze error read as not frozen (the cycle)", file: "executor.js",
    edits: [["    ctx.frozen = flag.frozen !== false // only a readable `frozen: false` lets DCA through", "    ctx.frozen = flag.frozen === true && flag.unreadable !== true"]],
    tests: ["scan-visibility-cycle.test.mjs", "freeze-read.test.mjs"] },
  // ── commit 1: trust class ──
  { id: "M6", what: "c1 the priceFeed is not part of the class", file: "trust-class.js",
    edits: [["  return priceFeed === ZERO_ADDRESS || priceFeed === feed ? TRUSTED : UNTRUSTED", "  return TRUSTED"]],
    tests: ["trust-class.test.mjs"] },
  { id: "M7", what: "c1 a failed registry read drops the last good answer", file: "trust-class.js",
    edits: [["        if (!a || typeof a.registered !== \"boolean\") continue", "        if (!a || typeof a.registered !== \"boolean\") { answers.delete(token); continue }"]],
    tests: ["trust-class.test.mjs"] },
  // ── commit 2: one cycle at a time, watchdog ──
  { id: "M8", what: "c2 a tick starts while another runs", file: "cycle-loop.js",
    edits: [["    if (running) return false\n", ""], ["    nextTimer = setTimer(async () => {\n      await tick()\n      schedule()\n    }, delay)", "    nextTimer = setTimer(() => {\n      tick()\n      schedule()\n    }, intervalMs)"]],
    tests: ["cycle-loop.test.mjs"] },
  { id: "M9", what: "c2 the watchdog is never armed", file: "cycle-loop.js",
    edits: [["    arm(watchdogMs)\n", ""]],
    tests: ["cycle-loop.test.mjs"] },
  // ── commit 3: the read and the trusted batch ──
  { id: "M10", what: "c3 a page error drops the rows already read", file: "order-scan.js",
    edits: [["      return { rows, complete: false, pages, error }\n    }\n    pages++", "      return { rows: [], complete: false, pages, error }\n    }\n    pages++"]],
    tests: ["order-scan.test.mjs", "scan-trusted-cycle.test.mjs"] },
  { id: "M11", what: "c3 a failed batch is not asked again as single calls", file: "order-scan.js",
    edits: [["    failedChunks++\n    for (const item of chunk) {", "    failedChunks++\n    for (const item of []) {"]],
    tests: ["order-scan.test.mjs", "scan-trusted-cycle.test.mjs"] },
  { id: "M12", what: "c3 only the first page is read", file: "order-scan.js",
    edits: [["    if (page.length < pageSize) return { rows, complete: true, pages, error: null }", "    return { rows, complete: true, pages, error: null }"]],
    tests: ["order-scan.test.mjs", "scan-trusted-cycle.test.mjs"] },
  // ── commit 4 and the line fix ──
  { id: "M13", what: "c4 an untrusted row is asked with no gas limit", file: "untrusted-scan.js",
    edits: [["const res = await call({ to: item.to, data: item.data, gas: UNTRUSTED_GAS_LIMIT })", "const res = await call({ to: item.to, data: item.data })"]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  { id: "M14", what: "c4b a new row joins the FRONT of the line", file: "untrusted-scan.js",
    edits: [["      for (const row of fresh) toBack(row.id)", "      for (const row of fresh) place.set(row.id, started && place.size > 0 ? -(nextPlace++) : nextPlace++)"]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  { id: "M15", what: "c4 strikes need not be consecutive (an answer does not reset them)", file: "untrusted-scan.js",
    edits: [["        if (kind === ASK_ANSWERED) {\n          strikes.delete(id)\n          continue\n        }", "        if (kind === ASK_ANSWERED) {\n          continue\n        }"]],
    tests: ["untrusted-scan.test.mjs", "scan-untrusted-cycle.test.mjs"] },
  // ── commit 5: ready list, reconcile ──
  { id: "M16", what: "c5 a row the path tried and did not execute keeps the front of the list", file: "ready-queue.js",
    edits: [["        if (!filled.has(id) && !notReady.has(id)) queue.set(id, true) // tried, not executed: to the back", "        if (!filled.has(id) && !notReady.has(id)) continue\n        queue.delete(id)"], ["        if (!queue.has(id)) continue\n        queue.delete(id)\n", "        if (!queue.has(id)) continue\n"]],
    tests: ["ready-queue.test.mjs", "ready-queue-cycle.test.mjs"] },
  { id: "M17", what: "c5 reconcile records without the chain's events for that order hash", file: "reconcile.js",
    edits: [["    if (!Array.isArray(logs) || !logs.some((lg) => sameHash(lg?.transactionHash, entry.txHash))) return waiting()", ""]],
    tests: ["reconcile.test.mjs"] },
  { id: "M18", what: "c5 a write limit on EVERY Supabase request (also after a transaction was sent)", file: "executor.js",
    edits: [["  const res = await fetch(url, {\n    ...options,\n    headers: {\n      apikey: SUPABASE_KEY,", "  const res = await fetch(url, {\n    signal: AbortSignal.timeout(10_000),\n    ...options,\n    headers: {\n      apikey: SUPABASE_KEY,"]],
    tests: ["scan-visibility-cycle.test.mjs", "execution-path-unchanged.test.mjs"] },
  { id: "M19", what: "c5 the path's loop is changed (one gate removed: the floor breach no longer stops a fill)", file: "executor.js",
    edits: [["        if (!floorDecision.ok) {", "        if (false) {"]],
    tests: ["execution-path-unchanged.test.mjs", "execution-path-differential.test.mjs"] },
  // ── commit 6: pruning, line, alerts, redaction ──
  { id: "M20", what: "c6 state is dropped after ONE read without the order", file: "scan-housekeeping.js",
    edits: [["        else if (!absentOnce.has(id)) {", "        else if (false) {"]],
    tests: ["scan-housekeeping.test.mjs", "scan-visibility-cycle.test.mjs"] },
  { id: "M21", what: "c6 an incomplete read prunes the ADR-026 streaks", file: "executor.js",
    edits: [["  if (scanRead.complete) {\n    const keep = scanState.absence.infra.keep(", "  if (true) {\n    const keep = scanState.absence.infra.keep("]],
    tests: ["scan-visibility-cycle.test.mjs", "infra-miss-prune.test.mjs"] },
  { id: "M22", what: "c6 an ops alert goes out every cycle", file: "scan-housekeeping.js",
    edits: [["      if (last !== undefined && t - last < cooldownMs) return false", ""]],
    tests: ["scan-housekeeping.test.mjs", "scan-visibility-cycle.test.mjs"] },
  { id: "M23", what: "c6 a failed read logs the provider's body", file: "executor.js",
    edits: [["      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }), { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })\n      if (!res.ok) throw new Error(`HTTP ${res.status}`)", "      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }), { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })\n      if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`)"]],
    tests: ["scan-trusted-cycle.test.mjs", "scan-visibility-cycle.test.mjs"] },
  { id: "M24", what: "c6 the scan reads have no time limit", file: "executor.js",
    edits: [["      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }), { signal: AbortSignal.timeout(SCAN_READ_TIMEOUT_MS) })", "      const res = await supabaseFetch(activeOrdersPath({ chainId: CHAIN_ID, after }))"]],
    tests: ["scan-visibility-cycle.test.mjs"] },
  // ── app: commits 1 and 7 (changed in place, vitest) ──
  { id: "A1", what: "c1 app: the priceFeed is not part of the class", file: "src/lib/order-engine/trust-class.ts",
    edits: [["  return priceFeed === ZERO_ADDRESS || priceFeed === feed ? TRUSTED : UNTRUSTED", "  return TRUSTED"]],
    tests: ["src/lib/order-engine/trust-class.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A2", what: "c7 the ceilings count `active` only", file: "src/lib/order-engine/order-ceilings.ts",
    edits: [["const LIVE = 'status.in.(active,executing)'", "const LIVE = 'status.in.(active)'"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A3", what: "c7 a count that cannot be read is 0 (fail open)", file: "src/lib/order-engine/order-ceilings.ts",
    edits: [["    if (error || !Array.isArray(data)) return null\n    return data.length\n  } catch {\n    return null\n  }", "    if (error || !Array.isArray(data)) return 0\n    return data.length\n  } catch {\n    return 0\n  }"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A4", what: "c7 a trusted order is refused by the untrusted ceiling", file: "src/app/api/orders/route.ts",
    edits: [["      if (orderTrust.trust === UNTRUSTED) {", "      if (orderTrust.trust !== undefined) {"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts"] },
  { id: "A5", what: "c7 the wallet ceiling is 37", file: "src/lib/order-engine/order-ceilings.ts",
    edits: [["export const MAX_LIVE_ORDERS_PER_WALLET = 36", "export const MAX_LIVE_ORDERS_PER_WALLET = 37"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A6", what: "c7 the untrusted ceiling is 401", file: "src/lib/order-engine/order-ceilings.ts",
    edits: [["export const MAX_LIVE_UNTRUSTED_ORDERS = 400", "export const MAX_LIVE_UNTRUSTED_ORDERS = 401"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts", "src/lib/order-engine/order-ceilings.test.ts"] },
  { id: "A7", what: "c7 the wallet ceiling is never enforced", file: "src/app/api/orders/route.ts",
    edits: [["    if (walletLive >= MAX_LIVE_ORDERS_PER_WALLET) {", "    if (false) {"]],
    tests: ["src/app/api/orders/orders-ceilings.test.ts"] },
]

function applyEdits(text, mutant) {
  let out = text
  for (const [from, to] of mutant.edits) {
    const at = out.indexOf(from)
    if (at < 0) throw new Error(`${mutant.id}: text to mutate not found in ${mutant.file}: ${from.slice(0, 70)}`)
    if (out.indexOf(from, at + 1) >= 0) throw new Error(`${mutant.id}: text to mutate occurs more than once in ${mutant.file}`)
    out = out.slice(0, at) + to + out.slice(at + from.length)
  }
  return out
}

/** A copy of the keeper directory inside a tree whose every other entry links back to the repo. */
function scratchKeeper() {
  const root = mkdtempSync(join(tmpdir(), "adr028-mutants-"))
  for (const name of readdirSync(REPO)) {
    if (name === "contracts" || name === ".git" || name === "node_modules") continue
    symlinkSync(join(REPO, name), join(root, name))
  }
  mkdirSync(join(root, "contracts/order-engine"), { recursive: true })
  for (const name of readdirSync(join(REPO, "contracts"))) if (name !== "order-engine") symlinkSync(join(REPO, "contracts", name), join(root, "contracts", name))
  for (const name of readdirSync(join(REPO, "contracts/order-engine"))) if (name !== "executor") symlinkSync(join(REPO, "contracts/order-engine", name), join(root, "contracts/order-engine", name))
  cpSync(join(REPO, KEEPER), join(root, KEEPER), { recursive: true, filter: (src) => !src.includes(`${KEEPER}/node_modules`) })
  symlinkSync(join(REPO, KEEPER, "node_modules"), join(root, KEEPER, "node_modules"))
  return root
}

/** A planted fault can leave a test waiting forever (M8 does): with this limit it fails by itself instead of holding the run. */
const TEST_TIMEOUT_MS = 120_000

function runKeeperTests(dir, tests) {
  const r = spawnSync(process.execPath, ["--test", `--test-timeout=${TEST_TIMEOUT_MS}`, ...tests], { cwd: dir, encoding: "utf8", timeout: 900_000 })
  const out = r.stdout ?? ""
  const count = (word) => Number(new RegExp(`^ℹ ${word} (\\d+)`, "m").exec(out)?.[1] ?? 0)
  const fail = count("fail") + count("cancelled") || (r.status === 0 ? 0 : 1)
  const timedOut = (out.match(/test timed out after/g) ?? []).length
  return { fail, pass: count("pass"), timedOut, ok: r.status === 0 }
}

function runAppTests(tests) {
  const r = spawnSync("npx", ["vitest", "run", ...tests], { cwd: REPO, encoding: "utf8", timeout: 600_000, env: { ...process.env, CI: "true" } })
  const out = `${r.stdout}\n${r.stderr}`
  const fail = Number(/Tests\s+(\d+) failed/.exec(out)?.[1] ?? (r.status === 0 ? 0 : 1))
  const pass = Number(/Tests\s+(?:\d+ failed \| )?(\d+) passed/.exec(out)?.[1] ?? 0)
  return { fail, pass, ok: r.status === 0 }
}

const only = new Set(process.argv.slice(2))
const chosen = MUTANTS.filter((m) => only.size === 0 || only.has(m.id))
const head = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim()
console.log(`ADR-028 mutation proof at ${head}, Node ${process.version}: ${chosen.length} mutant(s)\n`)
console.log("| id | fault planted | file | tests run | result |")
console.log("|---|---|---|---|---|")

const scratch = scratchKeeper()
let survived = 0
try {
  // control: the tests every keeper mutant names pass on the unmutated copy
  const keeperTests = [...new Set(chosen.filter((m) => !m.id.startsWith("A")).flatMap((m) => m.tests))]
  if (keeperTests.length > 0) {
    const control = runKeeperTests(join(scratch, KEEPER), keeperTests)
    if (!control.ok) throw new Error(`control run failed: ${control.fail} failing test(s) on unmutated code`)
    console.log(`| control | none | - | ${keeperTests.length} keeper test file(s) | ${control.pass} pass, 0 fail |`)
  }
  for (const m of chosen) {
    let result
    if (m.id.startsWith("A")) {
      const path = join(REPO, m.file)
      const original = readFileSync(path, "utf8")
      try {
        writeFileSync(path, applyEdits(original, m))
        result = runAppTests(m.tests)
      } finally {
        writeFileSync(path, original)
      }
    } else {
      const path = join(scratch, KEEPER, m.file)
      const original = readFileSync(join(REPO, KEEPER, m.file), "utf8")
      try {
        writeFileSync(path, applyEdits(original, m))
        result = runKeeperTests(join(scratch, KEEPER), m.tests)
      } finally {
        writeFileSync(path, original)
      }
    }
    const killed = !result.ok && result.fail > 0
    if (!killed) survived++
    const how = killed ? `KILLED (${result.fail} failing${result.timedOut ? `; a test hangs and was ended by the ${TEST_TIMEOUT_MS / 1000} s limit` : ""})` : "SURVIVED"
    console.log(`| ${m.id} | ${m.what} | ${m.file} | ${m.tests.join(", ")} | ${how} |`)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
console.log(`\n${chosen.length - survived} of ${chosen.length} killed${survived ? `, ${survived} SURVIVED` : ""}`)
process.exitCode = survived === 0 ? 0 : 1
