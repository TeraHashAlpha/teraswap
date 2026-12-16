// [goal 168c, CodeQL js/http-to-file-access on 56d34756] The pending leg alerts file (pending-leg-alerts-<chain>.json)
// holds text from ONE fixed alphabet, printable ASCII and "§" (what every leg alert text is made of): a database value
// reaches the file only through executor.js storableText. On 56d34756 an order or basket id, and the detail built from
// them, went to the file as the database returned them (the verify's CodeQL run: a new http-to-file-access alert at
// rpc-auth.js writeOwnedState, from executor.js's Supabase fetch).
//   S1  a pending file as an earlier process left it: A (a detail with a bell, a tab, a snowman, a division sign and a
//       "§"), C (plain, Telegram takes it), D (an id with a bell). Process 2's first cycle: C delivered; its save writes A
//       with each character outside the alphabet as "?" ("§" kept, every other character as it was) and leaves D out,
//       with one line (once per process); D stays pending in that process. A restart (process 3), Telegram answering: A
//       delivered exactly once, with the stored text; D, not stored, is not sent by process 3 (an id is a UUID: never in
//       practice);
//   S2  D in its own process: retried by its 10-minute retry and delivered once when Telegram answers;
//   S3  control: a keeper-built text (ASCII and "§") is stored byte for byte.
//
// Run: node --test contracts/order-engine/executor/basket-leg-alert-storable.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, contractGate, cycleAt, opsAlertsOf, restart } from "./basket-leg-send.fixture.mjs"
import { blocksFollowTime } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
  for (const level of ["error", "warn"]) mock.method(console, level, () => {})
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
  mock.restoreAll()
})

const stateDir = (world) => join(world.machine.home, ".teraswap-keeper")
const pendingFile = (world) => join(stateDir(world), "pending-leg-alerts-8453.json")
const pendingOf = (world) => (existsSync(pendingFile(world)) ? Object.values(JSON.parse(readFileSync(pendingFile(world), "utf-8"))) : [])
const NOT_STORED = /Split DCA leg alert basket-leg-unfunded: its id has characters the pending file does not hold -- not stored, retried by this process only/

const A = { kind: "basket-leg-fill-unrecorded", id: "0a0a0a0a-0000-4000-8000-00000000000a", detail: "AAA bell \u0007 tab \t snowman ☃ division ÷ section § 11 end" }
const A_STORED = "AAA bell ? tab ? snowman ? division ? section § 11 end"
const C = { kind: "basket-leg-stopped", id: "0c0c0c0c-0000-4000-8000-00000000000c", detail: "CCC a stopped leg. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11." }
const D = { kind: "basket-leg-unfunded", id: "0d0d0d0d-\u0007-4000-8000-00000000000d", detail: "DDD leg 1 short of balance" }

/** Process 1 runs a cycle; the pending file is written as an earlier process leaves it; process 2 is started. */
async function withPending(entries) {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  let world = await basketWorld({ loaded, baskets: [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })] })
  contractGate(world)
  blocksFollowTime(world)
  await cycleAt(world, t0, 0, 100)
  mkdirSync(stateDir(world), { recursive: true, mode: 0o700 })
  writeFileSync(pendingFile(world), JSON.stringify(Object.fromEntries(entries.map((e) => [`${e.kind}:${e.id}`, e]))), { mode: 0o600 })
  world = await restart(world)
  const s = { world, t0, sec: t0 + 140, failing: true }
  // Telegram refuses A's and D's texts while `failing` (502), takes every other one
  world.telegram.fault = (text) => (s.failing && (String(text).includes("AAA") || String(text).includes("DDD")) ? 502 : null)
  /** One cycle `step` seconds after the last (the first at t0 + 200). */
  s.cycle = async (step = 60) => {
    s.sec += step
    const at = s.sec - t0
    return cycleAt(s.world, t0, Math.floor(at / T), at % T)
  }
  return s
}
const delivered = (s, marker) => s.world.telegram.filter((t) => String(t).includes(marker))

describe("[168c] the pending leg alerts file holds one alphabet", () => {
  test("S1 A stored with '?' for what is outside it, D left out with one line; process 3 delivers A's stored text once", async () => {
    const s = await withPending([A, C, D])
    await s.cycle()
    assert.equal(opsAlertsOf(s.world, "basket-leg-stopped").length, 1, "control: C delivered at the first cycle (its save rewrites the file)")
    assert.deepEqual(pendingOf(s.world), [{ kind: A.kind, id: A.id, detail: A_STORED }], "A through the alphabet, D not stored, C gone")
    assert.equal(s.world.logs.filter((l) => NOT_STORED.test(l)).length, 1)
    await s.cycle(11 * 60) // D's and A's 10-minute retry, still refused: the file is written again the same way
    assert.equal(delivered(s, "AAA").length + delivered(s, "DDD").length, 0)
    assert.equal(s.world.logs.filter((l) => NOT_STORED.test(l)).length, 1, "once per process")
    s.world = await restart(s.world)
    s.failing = false
    await s.cycle()
    assert.equal(delivered(s, "AAA").length, 1)
    assert.ok(delivered(s, "AAA")[0].includes(A_STORED), `the stored text: ${delivered(s, "AAA")[0]}`)
    assert.equal(delivered(s, "DDD").length, 0, "D was never on disk")
    for (let i = 0; i < 3; i++) await s.cycle(11 * 60)
    s.world = await restart(s.world)
    await s.cycle()
    assert.equal(delivered(s, "AAA").length, 1, "exactly once")
    assert.deepEqual(pendingOf(s.world), [])
  })

  test("S2 D, not stored, is retried in its own process and delivered once", async () => {
    const s = await withPending([D])
    await s.cycle()
    assert.equal(delivered(s, "DDD").length, 0)
    s.failing = false
    await s.cycle(5 * 60)
    assert.equal(delivered(s, "DDD").length, 0, "not before 10 minutes")
    await s.cycle(6 * 60)
    assert.equal(delivered(s, "DDD").length, 1)
    for (let i = 0; i < 3; i++) await s.cycle(11 * 60)
    assert.equal(delivered(s, "DDD").length, 1)
  })

  test("S3 control: a text of ASCII and '§' is stored byte for byte", async () => {
    const plain = { kind: "basket-leg-fill-unrecorded", id: A.id, detail: "AAA the executor counts 3 fill(s), the database 1 -- list-missing-fills.mjs / backfill-execution.mjs. Runbook: docs/Runbooks/EXECUTOR-OPERATIONS.md § 11. ~`!@#$%^&*()_+={}[]|\\:;\"'<>,.?" }
    const s = await withPending([plain, C])
    await s.cycle()
    assert.equal(opsAlertsOf(s.world, "basket-leg-stopped").length, 1, "control: C's save rewrote the file")
    assert.deepEqual(pendingOf(s.world), [plain])
  })
})
