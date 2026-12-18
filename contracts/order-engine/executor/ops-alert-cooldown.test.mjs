// [goal 150b R5.3 / audit A114 S-5] alertOps gets a cooldown per alert kind: at most one alert of a kind per 10
// minutes, the suppressed ones counted in the next. Alerts about a sent transaction, a freeze or a reconcile are never
// suppressed. A114 measured 14.7 Telegram alerts per cycle (one `pinned-route-unusable` per order, every cycle).
//
// Run: node --test contracts/order-engine/executor/ops-alert-cooldown.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { OPS_ALERT_COOLDOWN_MS_DEFAULT, OPS_ALERT_NEVER_SUPPRESSED, createOpsAlertGate, readOpsAlertCooldownMs } from "./alert.js"

function gate(opts = {}) {
  const sent = []
  let t = Date.parse("2026-12-01T12:00:00.000Z")
  const g = createOpsAlertGate({ send: async (p, score) => (sent.push({ ...p, score }), "sent"), now: () => t, ...opts })
  return { g, sent, advance: (ms) => (t += ms) }
}

describe("one alert of a kind per cooldown", () => {
  test("10 minutes by default; the second of a kind inside them is held back and counted; the next one after them says how many", async () => {
    assert.equal(OPS_ALERT_COOLDOWN_MS_DEFAULT, 600_000)
    const { g, sent, advance } = gate()
    assert.equal(await g.alert({ kind: "pinned-route-unusable", detail: "order 1" }, 7), "sent")
    for (let i = 2; i <= 15; i++) assert.equal(await g.alert({ kind: "pinned-route-unusable", detail: `order ${i}` }, 7), null)
    assert.equal(g.suppressedOf("pinned-route-unusable"), 14)
    advance(599_999)
    assert.equal(await g.alert({ kind: "pinned-route-unusable", detail: "order 16" }, 7), null)
    advance(1)
    await g.alert({ kind: "pinned-route-unusable", detail: "order 17" }, 7)
    assert.deepEqual(sent.map((s) => s.detail), [
      "order 1",
      "order 17 (15 more alert(s) of this kind were suppressed since 12:00 UTC: one per 10 min)",
    ])
    assert.equal(g.suppressedOf("pinned-route-unusable"), 0, "the count starts again")
  })

  test("each kind has its own cooldown", async () => {
    const { g, sent } = gate()
    await g.alert({ kind: "rpc", detail: "a" }, 1)
    await g.alert({ kind: "submission-blocked", detail: "b" }, 1)
    await g.alert({ kind: "rpc", detail: "c" }, 1)
    assert.deepEqual(sent.map((s) => s.detail), ["a", "b"])
  })

  test(`never suppressed: ${OPS_ALERT_NEVER_SUPPRESSED.join(", ")} (a sent transaction, a freeze, a reconcile)`, async () => {
    // [goal 150c R2-1(c)] CHANGED EXPECTATION: "failed-exec" IS NO LONGER IN THE LIST (THE LADDER'S CAP ALERT, ONE PER
    // ORDER, FOLLOWS THE COOLDOWN); THE DCA FREEZE HAS ITS OWN KIND, "dca-frozen", WHICH IS.
    // [goal 150c R2-3] CHANGED EXPECTATION: "dca-deviation" (ABOUT A FILL THE KEEPER SENDS) JOINS THE LIST.
    // [goal 158 details D.3] CHANGED EXPECTATION: ONE MORE KIND IS NEVER HELD BACK, `basket-leg-without-pick` (A SPLIT DCA
    // LEG FOUND EXECUTED WITH NO STORED PICK: A LEG THAT TOOK THE ORDINARY PATH). The keeper sends it once per leg and fill
    // count (basket-wiring.js), so the cooldown has nothing to hold back.
    // [goal 162 C] CHANGED EXPECTATION: AND `basket-leg-stopped` (ONCE PER BASKET AND PROCESS: ONE HELD BACK WOULD BE LOST).
    // [goal 167 A] CHANGED EXPECTATION: AND `basket-leg-chain-behind` AND `basket-leg-fill-unrecorded` (ONCE PER ORDER AND
    // PROCESS: ONE HELD BACK WOULD BE LOST).
    // [goal 167 B] CHANGED EXPECTATION: AND `basket-leg-unfunded` (ONCE PER BASKET AND PROCESS).
    // [goal 184 C3] CHANGED EXPECTATION: AND `order-cancelled-on-chain` (ONCE PER ORDER: THE KEEPER MOVES A ROW ONCE).
    assert.deepEqual([...OPS_ALERT_NEVER_SUPPRESSED].sort(), ["basket-leg-chain-behind", "basket-leg-fill-unrecorded", "basket-leg-stopped", "basket-leg-unfunded", "basket-leg-without-pick", "boot-reconcile-unresolved", "dca-deviation", "dca-frozen", "long-cycle", "order-cancelled-on-chain", "pinned-route-revert", "reconcile-pending", "reconcile-unresolved"])
    const { g, sent } = gate()
    for (const kind of OPS_ALERT_NEVER_SUPPRESSED) for (let i = 0; i < 3; i++) await g.alert({ kind, detail: `${kind} ${i}` }, 1)
    assert.equal(sent.length, OPS_ALERT_NEVER_SUPPRESSED.length * 3)
  })

  test("[goal 150c R2-1(c)] failed-exec follows the cooldown; dca-frozen never does", async () => {
    const { g, sent, advance } = gate()
    for (let i = 1; i <= 4; i++) await g.alert({ kind: "failed-exec", detail: `order ${i} at the cap` }, 7)
    for (let i = 1; i <= 3; i++) await g.alert({ kind: "dca-frozen", detail: `frozen ${i}` }, 7)
    advance(600_000)
    await g.alert({ kind: "failed-exec", detail: "order 5 at the cap" }, 7)
    assert.deepEqual(sent.map((s) => s.detail), [
      "order 1 at the cap",
      "frozen 1",
      "frozen 2",
      "frozen 3",
      "order 5 at the cap (3 more alert(s) of this kind were suppressed since 12:00 UTC: one per 10 min)",
    ])
  })

  test("[goal 150c R2-3 / A114b] dca-deviation (a DCA fill sent at its window's end, still below the best quote): every one is sent", async () => {
    const { g, sent, advance } = gate()
    for (let i = 1; i <= 5; i++) {
      assert.equal(await g.alert({ kind: "dca-deviation", detail: `order ${i} executed at window-end still deviated 1.20%` }, 0), "sent")
      advance(30_000)
    }
    assert.equal(sent.length, 5)
    assert.equal(g.suppressedOf("dca-deviation"), 0)
    assert.ok(sent.every((s) => !s.detail.includes("suppressed")))
  })

  test("a cooldown of 0 sends every alert (the behaviour before it)", async () => {
    const { g, sent } = gate({ cooldownMs: 0 })
    for (let i = 0; i < 5; i++) await g.alert({ kind: "rpc", detail: String(i) }, 1)
    assert.equal(sent.length, 5)
  })

  test("OPS_ALERT_COOLDOWN_MS: a non-negative integer of ms; anything else is the default", () => {
    assert.equal(readOpsAlertCooldownMs({}), 600_000)
    assert.equal(readOpsAlertCooldownMs({ OPS_ALERT_COOLDOWN_MS: "0" }), 0)
    assert.equal(readOpsAlertCooldownMs({ OPS_ALERT_COOLDOWN_MS: " 120000 " }), 120_000)
    for (const bad of ["", "abc", "-5", "1.5", "1e3"]) assert.equal(readOpsAlertCooldownMs({ OPS_ALERT_COOLDOWN_MS: bad }), 600_000, bad)
  })
})

describe("executor.js sends every ops alert through it", () => {
  const SRC = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")
  test("alert.js's alertOps is imported under another name, and the keeper's own alertOps is the gate's", () => {
    assert.match(SRC, /\n {2}alertOps as sendOpsAlert,\n/)
    assert.match(SRC, /const opsAlertGate = createOpsAlertGate\(\{ send: \(p, score\) => sendOpsAlert\(p, score\), cooldownMs: readOpsAlertCooldownMs\(\), now: \(\) => Date\.now\(\) \}\)/)
    assert.match(SRC, /\nasync function alertOps\(p, score\) \{\n {2}return opsAlertGate\.alert\(p, score\)\n\}\n/)
    assert.equal((SRC.match(/sendOpsAlert/g) ?? []).length, 2, "nothing else calls alert.js's alertOps directly")
  })
})
