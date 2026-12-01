// [A73b S-9] The in-memory infra streak (executor.js orderInfraMisses, A73 S-1) must not leak or
// outlive its order:
//   - the EXPIRY pre-filter (executor.js "Check if expired") records 'expired' and `continue`s without
//     the failure handler — it dropped orderRetries + quorumSkips but not the infra streak;
//   - a CANCELLED (or filled / failed elsewhere) order simply stops appearing in fetchActiveOrders —
//     the keeper has no cancel path of its own — so every cycle prunes the ids absent from the
//     active set it just fetched.
//
// Pure: imports retry-policy.js + reads executor.js as text (it auto-runs main() on import).
// Run: node --test contracts/order-engine/executor/infra-miss-prune.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { recordInfraMiss, clearInfraMisses, pruneInfraMisses } from "./retry-policy.js"

const T0 = Date.parse("2026-11-05T10:00:00.000Z")
const seed = (ids) => {
  const map = new Map()
  for (const id of ids) recordInfraMiss(map, id, { reason: "rpc-transport", nowMs: T0 })
  return map
}

describe("pruneInfraMisses — drop the streaks of orders that left the active set", () => {
  test("ids absent from the active set are dropped; present ones keep their streak", () => {
    const map = seed(["a", "b", "c"])
    recordInfraMiss(map, "b", { reason: "rpc-transport", nowMs: T0 + 30_000 })
    const pruned = pruneInfraMisses(map, ["b", "c", "d"])
    assert.equal(pruned, 1)
    assert.deepEqual([...map.keys()].sort(), ["b", "c"])
    assert.equal(map.get("b").streak, 2)
  })
  test("an EMPTY active set leaves the map untouched (fetchActiveOrders also returns [] on a Supabase error; a stale entry is bounded by the last active set and dropped on the next non-empty fetch)", () => {
    const map = seed(["a", "b"])
    assert.equal(pruneInfraMisses(map, []), 0)
    assert.equal(map.size, 2)
  })
  test("tolerant of a missing / non-iterable active set and of an empty map", () => {
    const map = seed(["a"])
    assert.equal(pruneInfraMisses(map, null), 0)
    assert.equal(pruneInfraMisses(map, undefined), 0)
    assert.equal(map.size, 1)
    assert.equal(pruneInfraMisses(new Map(), ["a"]), 0)
  })
  test("ids are compared as strings (a row id is a uuid string; a Set or an array both work)", () => {
    const map = seed(["11111111-aaaa", "22222222-bbbb"])
    assert.equal(pruneInfraMisses(map, new Set(["11111111-aaaa"])), 1)
    assert.deepEqual([...map.keys()], ["11111111-aaaa"])
  })
  test("clearInfraMisses + prune together: an expired order's streak is gone even if it is still in the fetched set this cycle", () => {
    const map = seed(["x", "y"])
    clearInfraMisses(map, "x")
    pruneInfraMisses(map, ["x", "y"])
    assert.deepEqual([...map.keys()], ["y"])
  })
})

describe("executor.js wiring (source anchors — executor.js cannot be imported)", () => {
  const src = readFileSync(new URL("./executor.js", import.meta.url), "utf8")
  const lines = src.split("\n")
  const lineOf = (needle, from = 0) => lines.findIndex((l, i) => i >= from && l.includes(needle))

  // [ADR-028 / details B.8] CHANGED EXPECTATION: executor.js NO LONGER IMPORTS pruneInfraMisses. THE STREAKS ARE
  // PRUNED BY THE TWO-COMPLETE-READS RULE (scan-housekeeping.js createAbsenceTracker), NOT TO THE IDS OF ONE READ.
  // pruneInfraMisses itself stays in retry-policy.js and keeps its unit tests above.
  test("the streaks are pruned through the absence tracker, not through pruneInfraMisses", () => {
    const start = src.indexOf('from "./retry-policy.js"')
    const importBlock = src.slice(src.lastIndexOf("import {", start), start)
    assert.equal(importBlock.includes("pruneInfraMisses"), false, "executor.js still imports the one-read prune")
    assert.match(src, /import \{[^}]*\bcreateAbsenceTracker\b[^}]*\} from "\.\/scan-housekeeping\.js"/)
    assert.equal(src.includes("pruneInfraMisses("), false)
  })
  test("the expiry pre-filter clears the order's infra streak next to orderRetries / quorumSkips", () => {
    const at = lineOf('await updateOrderStatus(dbOrder.id, "expired")')
    assert.ok(at > 0, "expiry pre-filter not found")
    const window = lines.slice(at, at + 6).join("\n")
    assert.ok(window.includes("orderRetries.delete(dbOrder.id)"), window)
    assert.ok(window.includes("clearInfraMisses(orderInfraMisses, dbOrder.id)"), `expiry branch must clearInfraMisses:\n${window}`)
    assert.ok(window.includes("continue"), window)
  })
  // [ADR-028] CHANGED EXPECTATION: the anchors. The rows are `const orders = scanRead.rows` (every active order),
  // no longer `const orders = await fetchActiveOrders()` (the 15 oldest); the loop runs over `readyBatch`.
  // [ADR-028 / details B.8] CHANGED EXPECTATION: A STREAK IS DROPPED ONLY WHEN ITS ORDER WAS ABSENT FROM TWO
  // COMPLETE READS IN A ROW (BEFORE: FROM THE ONE READ JUST MADE), AND ONLY AFTER A COMPLETE READ. Still between
  // the cycle's read and the order loop, still against the ids that read returned.
  test("after a COMPLETE read, a streak is dropped when its order was absent from two complete reads in a row, before the order loop", () => {
    const fetched = lineOf("const orders = scanRead.rows")
    assert.ok(fetched > 0, "cycle fetch not found")
    const loop = lineOf("for (const dbOrder of readyBatch)", fetched)
    assert.ok(loop > fetched, "order loop not found after the fetch")
    const prune = lineOf("scanState.absence.infra.keep(orderInfraMisses.keys(),", fetched)
    assert.ok(prune > fetched && prune < loop, `the streak pruning must run between the read and the order loop (read@${fetched + 1}, prune@${prune + 1}, loop@${loop + 1})`)
    // [goal 150b R4.1] CHANGED EXPECTATION: AGAINST `present` (EVERY LIVE ROW READ: ACTIVE AND EXECUTING), NOT THE
    // ACTIVE ROWS ONLY: an order locked for a moment is still present.
    assert.match(lines[prune], /, present\)$/)
    assert.ok(lines.some((l) => /^\s*const present = new Set\(scanRead\.rows\.map\(\(o\) => o\.id\)\)$/.test(l)), "present = every row of the read")
    assert.match(lines[prune - 1], /^\s*if \(scanRead\.complete\) \{$/, "an incomplete read must prune nothing")
    assert.match(lines[prune + 1], /if \(!keep\.has\(id\)\) orderInfraMisses\.delete\(id\)/)
  })
})
