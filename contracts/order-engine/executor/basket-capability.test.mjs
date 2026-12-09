// [goal 158b §3, audit A118 S-2] basket-capability.js on a hand-driven clock: the refresh period, a failed write, the
// order of a write in flight and the shutdown's false, unknown / missing at boot. Its constants are the details' numbers.
// The rows of the details' table through the shipped keeper: basket-capability-keeper.test.mjs.
//
// Run: node --test contracts/order-engine/executor/basket-capability.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { BASKET_CHAINS_DEFAULT, CAPABILITY_REFRESH_MS, CAPABILITY_STOP_LIMIT_MS, CAPABLE_EVIDENCE_MS, CAPABLE_FRESH_MS, createBasketCapability, readBasketChains } from "./basket-capability.js"
import { BASKET_READ_EVERY_MS, BASKET_READ_FAILING_CYCLES, BASKET_READ_FAILING_MS } from "./basket-wiring.js"

test("the constants are the details' numbers: refresh 60 s, fresh 5 min, shutdown 2 s, 10 failed cycles", () => {
  assert.deepEqual([CAPABILITY_REFRESH_MS, CAPABLE_FRESH_MS, CAPABILITY_STOP_LIMIT_MS, BASKET_READ_FAILING_CYCLES], [60_000, 300_000, 2_000, 10])
})

test("[158c §1] the constants are the details' numbers: evidence at most 120 s old, false after 5 min of failed reads, a read every 60 s", () => {
  assert.deepEqual([CAPABLE_EVIDENCE_MS, BASKET_READ_FAILING_MS, BASKET_READ_EVERY_MS], [120_000, 300_000, 60_000])
})

describe("basket-capability.js on a hand-driven clock", () => {
  // [goal 158c §1] `ev`: the basket reads' evidence. `auto` (the default): the most recent read answered just now, so the
  // rows of round 2 below are tested as before; a test of the evidence itself sets `auto` false and the two fields.
  function rig({ state = "present", unmet = [], answer = () => ({ ok: true, rows: 1, reason: "published" }) } = {}) {
    const clock = { ms: Date.parse("2027-01-01T00:00:00.000Z") }
    const tables = { state }
    const ev = { auto: true, lastRead: null, failingSince: null }
    const sent = []
    const lines = []
    const db = {
      publishBasketCapable: async (capable, nowIso, opts) => {
        sent[sent.length] = { capable, nowIso, opts }
        return answer(capable)
      },
    }
    const reads = () => (ev.auto ? { lastRead: { at: clock.ms, ok: true }, failingSince: null } : { lastRead: ev.lastRead, failingSince: ev.failingSince })
    const cap = createBasketCapability({ db, tables, reads, chainId: 8453, log: (l) => lines.push(l), nowMs: () => clock.ms })
    // [goal 158c §2] update() no longer waits for its write (the cycle must not): the rig's `up()` is update() and then
    // the write's answer and its line (settled()), so each step below sees what the one before it stored. Every
    // expectation of rounds 1 and 2 is unchanged; the write not awaited is tested by itself below.
    const up = async () => {
      const sent = cap.update()
      await cap.settled()
      return sent
    }
    /** [158c §1] reads failing from `ms` before now (the most recent one just now) */
    const failingFor = (ms) => {
      ev.auto = false
      ev.lastRead = { at: clock.ms, ok: false }
      ev.failingSince = clock.ms - ms
    }
    return { cap, up, clock, tables, ev, failingFor, sent, lines, boot: () => cap.boot(unmet) }
  }

  test("the refresh: the same true no sooner than 60 s after the last try; a change at once", async () => {
    const r = rig()
    await r.boot()
    for (const step of [0, 30_000, 29_999]) {
      r.clock.ms += step
      assert.equal(await r.up(), false)
    }
    r.clock.ms += 1
    assert.equal(await r.up(), true)
    // [goal 158c §1] CHANGED EXPECTATION: THE CHANGE TO FALSE IS CAUSED BY 5 MINUTES OF FAILED READS (THE CLOCK), NO
    // LONGER BY 10 FAILED CYCLES (the rule under test, a change written at once, is the same)
    r.failingFor(BASKET_READ_FAILING_MS)
    r.clock.ms += 1
    assert.equal(await r.up(), true, "a change is written at once")
    r.clock.ms += 120_000
    assert.equal(await r.up(), false, "false is not refreshed")
    assert.deepEqual(r.sent.map((s) => s.capable), [true, true, false])
  })

  test("a failed write: the next try no sooner than 60 s after it, change or not", async () => {
    let ok = false
    const r = rig({ answer: () => (ok ? { ok: true, rows: 1, reason: "published" } : { ok: false, rows: null, reason: "timeout, HTTP -" }) })
    await r.boot()
    r.clock.ms += 59_999
    assert.equal(await r.up(), false)
    r.clock.ms += 1
    ok = true
    assert.equal(await r.up(), true)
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
    assert.equal(await r.up(), false, "nothing after stop()")
  })

  test("unknown at boot: nothing; present later: written by the next update; missing: never", async () => {
    const r = rig({ state: "unknown" })
    await r.boot()
    assert.equal(await r.up(), false)
    r.tables.state = "present"
    assert.equal(await r.up(), true)
    const m = rig({ state: "missing" })
    await m.boot()
    m.tables.state = "present"
    assert.equal(await m.up(), false, "the boot saw the tables missing: this process never writes")
    await m.cap.stop()
    assert.deepEqual(m.sent, [])
  })

  test("[158c §1] true only on the evidence: the most recent read answered and is at most 120 s old; else nothing is written", async () => {
    const r = rig()
    await r.boot()
    r.ev.auto = false
    // a good read 120 s ago: still evidence (the refresh is due 60 s after the boot's write)
    r.clock.ms += CAPABILITY_REFRESH_MS
    r.ev.lastRead = { at: r.clock.ms - CAPABLE_EVIDENCE_MS, ok: true }
    assert.equal(await r.up(), true, "a good read 120 s old is evidence")
    // one millisecond older: no refresh, ever, until a newer good read
    r.clock.ms += CAPABILITY_REFRESH_MS
    r.ev.lastRead = { at: r.clock.ms - CAPABLE_EVIDENCE_MS - 1, ok: true }
    assert.equal(await r.up(), false, "a good read older than 120 s is not evidence")
    // the most recent read failed (a good one before it does not count): no refresh, minute after minute
    r.ev.lastRead = { at: r.clock.ms, ok: false }
    r.ev.failingSince = r.clock.ms
    for (let k = 0; k < 4; k++) {
      r.clock.ms += 60_000
      assert.equal(await r.up(), false, `minute ${k + 1} of failed reads: nothing written`)
    }
    // no read at all (a new process before its first read): nothing
    r.ev.lastRead = null
    r.ev.failingSince = null
    assert.equal(await r.up(), false)
    assert.deepEqual(r.sent.map((s) => s.capable), [true, true])
  })

  test("[158c §1] false by the clock: reads failing for 5 minutes, whatever the cycles; at 4:59.999 nothing yet; true again on the first good read", async () => {
    const r = rig()
    await r.boot()
    r.clock.ms += CAPABILITY_REFRESH_MS
    r.failingFor(BASKET_READ_FAILING_MS - 1)
    assert.equal(await r.up(), false, "4:59.999 of failed reads: not false yet, and no refresh either")
    r.clock.ms += 1
    assert.equal(await r.up(), true, "5:00: false at once")
    assert.equal(r.sent.at(-1).capable, false)
    assert.ok(r.lines.at(-1).endsWith("baskets: basket_capable=false on chain 8453 (no basket read has answered for 5 minute(s))"), r.lines.at(-1))
    r.clock.ms += 600_000
    assert.equal(await r.up(), false, "false is not refreshed")
    // the first good read: true at once (a change), the run over
    r.ev.lastRead = { at: r.clock.ms, ok: true }
    r.ev.failingSince = null
    assert.equal(await r.up(), true)
    assert.deepEqual(r.sent.map((s) => s.capable), [true, false, true])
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

  // [goal 158c §2, audit A118b R2-3] the cycle never waits for the write
  test("[158c §2] update() sends the write and returns at once (a boolean, not a promise); while it is out a due write is skipped; stored and the line follow its answer", async () => {
    let hang = false
    let release = null
    const r = rig({
      answer: () =>
        hang
          ? new Promise((resolve) => {
              release = () => resolve({ ok: true, rows: 1, reason: "published" })
            })
          : { ok: true, rows: 1, reason: "published" },
    })
    await r.boot()
    hang = true
    r.failingFor(BASKET_READ_FAILING_MS)
    const sent = r.cap.update()
    assert.equal(sent, true, "sent, and update() did not wait for it")
    assert.deepEqual(r.sent.map((x) => [x.capable, x.opts]), [[true, undefined], [false, undefined]], "the write's own limit: the adapter's default (10 s)")
    assert.equal(r.cap.stored, true, "nothing is stored before the write answers")
    assert.ok(!r.lines.some((l) => l.includes("basket_capable=false")), "no line before the write answers")
    // never two in flight: a write due while one is out is skipped (the next tick asks again)
    r.ev.auto = true
    r.clock.ms += 120_000
    assert.equal(r.cap.update(), false)
    assert.equal(r.sent.length, 2)
    release()
    await r.cap.settled()
    assert.equal(r.cap.stored, false)
    assert.ok(r.lines.at(-1).endsWith("baskets: basket_capable=false on chain 8453 (no basket read has answered for 5 minute(s))"), r.lines.at(-1))
    // it answered: the next due write goes out
    hang = false
    assert.equal(r.cap.update(), true)
    await r.cap.settled()
    assert.deepEqual(r.sent.map((x) => x.capable), [true, false, true])
    assert.equal(r.cap.stored, true)
  })

  test("[158c §2] a write that never answers holds nothing: update() returns at once every time; the shutdown still sends false after it, bounded by shutdown.js", async () => {
    let calls = 0
    const r = rig({ answer: (capable) => (++calls === 2 ? new Promise(() => {}) : { ok: true, rows: 1, reason: "published" }) })
    await r.boot()
    r.clock.ms += CAPABILITY_REFRESH_MS
    assert.equal(r.cap.update(), true, "the refresh is sent (it never answers)")
    for (let k = 1; k <= 5; k++) {
      r.clock.ms += CAPABILITY_REFRESH_MS
      assert.equal(r.cap.update(), false, `tick ${k}: skipped while the write is out`)
    }
    assert.equal(r.sent.length, 2)
    // stop(): unchanged since round 2 (it waits for the write in flight; shutdown.js bounds the whole at 2 s)
    let stopped = false
    r.cap.stop().then(() => (stopped = true))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stopped, false)
    assert.equal(r.sent.length, 2, "the false waits for the write in flight, as in round 2")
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
