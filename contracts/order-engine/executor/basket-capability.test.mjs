// [goal 158b §3, audit A118 S-2] basket-capability.js on a hand-driven clock: the refresh period, a failed write, the
// order of a write in flight and the shutdown's false, unknown / missing at boot. Its constants are the details' numbers.
// The rows of the details' table through the shipped keeper: basket-capability-keeper.test.mjs.
//
// Run: node --test contracts/order-engine/executor/basket-capability.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { BASKET_CHAINS_DEFAULT, CAPABILITY_REFRESH_MS, CAPABILITY_STOP_LIMIT_MS, CAPABLE_FRESH_MS, createBasketCapability, readBasketChains } from "./basket-capability.js"
import { BASKET_READ_FAILING_CYCLES } from "./basket-wiring.js"

test("the constants are the details' numbers: refresh 60 s, fresh 5 min, shutdown 2 s, 10 failed cycles", () => {
  assert.deepEqual([CAPABILITY_REFRESH_MS, CAPABLE_FRESH_MS, CAPABILITY_STOP_LIMIT_MS, BASKET_READ_FAILING_CYCLES], [60_000, 300_000, 2_000, 10])
})

describe("basket-capability.js on a hand-driven clock", () => {
  function rig({ state = "present", unmet = [], answer = () => ({ ok: true, rows: 1, reason: "published" }) } = {}) {
    const clock = { ms: Date.parse("2027-01-01T00:00:00.000Z") }
    const tables = { state }
    const failing = { n: 0 }
    const sent = []
    const lines = []
    const db = {
      publishBasketCapable: async (capable, nowIso, opts) => {
        sent[sent.length] = { capable, nowIso, opts }
        return answer(capable)
      },
    }
    const cap = createBasketCapability({ db, tables, failingCycles: () => failing.n, chainId: 8453, log: (l) => lines.push(l), nowMs: () => clock.ms })
    return { cap, clock, tables, failing, sent, lines, boot: () => cap.boot(unmet) }
  }

  test("the refresh: the same true no sooner than 60 s after the last try; a change at once", async () => {
    const r = rig()
    await r.boot()
    for (const step of [0, 30_000, 29_999]) {
      r.clock.ms += step
      assert.equal(await r.cap.update(), false)
    }
    r.clock.ms += 1
    assert.equal(await r.cap.update(), true)
    r.failing.n = BASKET_READ_FAILING_CYCLES
    r.clock.ms += 1
    assert.equal(await r.cap.update(), true, "a change is written at once")
    r.clock.ms += 120_000
    assert.equal(await r.cap.update(), false, "false is not refreshed")
    assert.deepEqual(r.sent.map((s) => s.capable), [true, true, false])
  })

  test("a failed write: the next try no sooner than 60 s after it, change or not", async () => {
    let ok = false
    const r = rig({ answer: () => (ok ? { ok: true, rows: 1, reason: "published" } : { ok: false, rows: null, reason: "timeout, HTTP -" }) })
    await r.boot()
    r.clock.ms += 59_999
    assert.equal(await r.cap.update(), false)
    r.clock.ms += 1
    ok = true
    assert.equal(await r.cap.update(), true)
    assert.equal(r.cap.stored, true)
    assert.equal(r.lines.filter((l) => l.includes("NOT stored")).length, 1)
  })

  test("a write in flight at the signal lands first; the false is sent after it, with the 2 s limit; nothing after stop()", async () => {
    let releaseFirst = null
    const r = rig({
      answer: (capable) =>
        capable
          ? new Promise((resolve) => {
              releaseFirst = () => resolve({ ok: true, rows: 1, reason: "published" })
            })
          : { ok: true, rows: 1, reason: "published" },
    })
    const booting = r.boot()
    await new Promise((resolve) => setImmediate(resolve))
    const stopping = r.cap.stop()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(r.sent.map((s) => s.capable), [true], "the false waits for the write in flight")
    releaseFirst()
    await booting
    await stopping
    assert.deepEqual(r.sent.map((s) => [s.capable, s.opts?.timeoutMs]), [[true, undefined], [false, CAPABILITY_STOP_LIMIT_MS]])
    assert.equal(r.cap.stored, false)
    r.clock.ms += 600_000
    assert.equal(await r.cap.update(), false, "nothing after stop()")
  })

  test("unknown at boot: nothing; present later: written by the next update; missing: never", async () => {
    const r = rig({ state: "unknown" })
    await r.boot()
    assert.equal(await r.cap.update(), false)
    r.tables.state = "present"
    assert.equal(await r.cap.update(), true)
    const m = rig({ state: "missing" })
    await m.boot()
    m.tables.state = "present"
    assert.equal(await m.cap.update(), false, "the boot saw the tables missing: this process never writes")
    await m.cap.stop()
    assert.deepEqual(m.sent, [])
  })

  test("a writer that throws is a failed write (never thrown)", async () => {
    const r = rig({
      answer: () => {
        throw new Error("boom")
      },
    })
    await r.boot()
    assert.equal(r.cap.stored, null)
    assert.ok(r.lines.some((l) => l.endsWith("-- NOT stored: error, HTTP -")))
  })
})


describe("[158b §4] readBasketChains: BASKET_CHAINS as the keeper reads it", () => {
  test("unset: the default, Base only (SPEC §1: Arbitrum is not in phase 1)", () => {
    assert.deepEqual(BASKET_CHAINS_DEFAULT, [8453])
    assert.deepEqual(readBasketChains(undefined), { chains: [8453], problem: null })
    assert.deepEqual(readBasketChains(null), { chains: [8453], problem: null })
  })
  test("a comma-separated list of chain ids (spaces allowed, duplicates once)", () => {
    assert.deepEqual(readBasketChains("8453"), { chains: [8453], problem: null })
    assert.deepEqual(readBasketChains(" 8453 , 42161 "), { chains: [8453, 42161], problem: null })
    assert.deepEqual(readBasketChains("1,1,8453"), { chains: [1, 8453], problem: null })
  })
  test("anything else: the default, with the problem said (never the value)", () => {
    for (const raw of ["", " ", "base", "8453,", ",8453", "8453;1", "0", "-1", "8453.0", "08453", "8453,abc", "12345678901"]) {
      const got = readBasketChains(raw)
      assert.deepEqual(got.chains, [8453], JSON.stringify(raw))
      assert.equal(got.problem, "BASKET_CHAINS is not a comma-separated list of chain ids: the default (8453) applies", JSON.stringify(raw))
    }
  })
})
