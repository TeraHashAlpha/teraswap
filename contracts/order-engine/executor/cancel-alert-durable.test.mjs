// [goal 184b §1, audit A127 S-1 and M-1] The `order-cancelled-on-chain` alert can no longer be lost, and the scan's
// cancel step no longer holds the cycle for minutes.
// On 943e2bac (round 1) the alert was ONE send after the move (cancelledOnChain's alertOps, best effort): a 429, a 502, a
// network error or a hang at that send lost it for good, a move whose answer was lost sent none, and Telegram limiting at
// 20 messages lost 18 of 38 cancels; the scan read and alerted the cancelled rows one after the other (38 reads that hang:
// 190 s; 38 sends that hang: 380 s). Here the alert goes through the Split DCA leg alerts' durable machinery: pending on
// disk BEFORE the move, settled when the database says the move changed one row (else by a read of the row before the
// send), delivered mark only on Telegram's OK, retried every 10 minutes (the timeout ladder after a hang), sent by a new
// process at its first cycle. 4 or more due at once go as one message per 30 orders (owner decision 2026-12-18, "Name
// every order": never "and N more"). The scan reads the mapping 5 at a time and starts none after 15 s (owner decision
// 2026-12-18).
//
// Every count below fails on 943e2bac (FEEDBACK "Round 2", evidence 1), but the one marked CONTROL.
//
// Run: node --test contracts/order-engine/executor/cancel-alert-durable.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { BASKET_EXPORTS, cycleOnFakeTimers } from "./basket-cycle.fixture.mjs"
import { cancelOnChain, contractGate, opsAlertsOf, sendsOf } from "./basket-leg-send.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const START = Date.parse("2026-12-01T00:00:00.000Z")
const KIND = "order-cancelled-on-chain"
const ALERT_TEXT_MAX = 4_000 // alert.js ALERT_TEXT_MAX: a longer text is cut

let consoleLines = []
const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
  consoleLines = []
  for (const level of ["error", "warn"]) mock.method(console, level, (...args) => void consoleLines.splice(consoleLines.length, 0, args.map(String).join(" ")))
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
  mock.restoreAll()
})

async function ordinaryWorld(rows) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  contractGate(world)
  return world
}
/** The same machine, database, chain and Telegram; a new keeper process. */
async function restartOrdinary(world) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: world.clock.now })
  const next = createWorld({ loaded, from: world })
  contractGate(next)
  return next
}
async function cycleAtSec(world, sec) {
  world.clock.now = START + sec * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}
const rowsOf = (from, count) => Array.from({ length: count }, (_, i) => makeRow(from + i, { type: "limit" }))
/** How many DELIVERED cancel alerts name the order (a batch names each of its orders once). */
const deliveredFor = (world, row) => opsAlertsOf(world, KIND).filter((t) => t.includes(row.id)).length
const pendingFile = (world) => join(world.machine.home, ".teraswap-keeper", "pending-leg-alerts-8453.json")
const pendingOf = (world) => (existsSync(pendingFile(world)) ? Object.values(JSON.parse(readFileSync(pendingFile(world), "utf-8"))) : [])
const failedLines = () => consoleLines.filter((l) => l.includes("[ALERT] Telegram") && l.includes(`kind=${KIND}`))

describe("[184b §1] a failed first send: exactly one alert delivered, across 3 cycles, a restart and 3 more cycles", () => {
  for (const fault of [429, 502, "network", "hang"]) {
    for (const [spacing, gapSec] of [["30 s apart (the retry is not due before the restart: the new process sends it)", 30], ["11 minutes apart (the same process retries it)", 660]]) {
      test(`${fault} at the first send, cycles ${spacing}`, async () => {
        const row = makeRow(1, { type: "limit" })
        let world = await ordinaryWorld([row])
        cancelOnChain(world, row)
        let faults = 0
        world.telegram.fault = (text) => (text.includes(`Ops issue: ${KIND}`) && faults++ === 0 ? fault : null)
        let sec = 60
        await cycleAtSec(world, sec)
        assert.equal(world.db.row(row.id).status, "cancelled", "control: the row is moved")
        assert.equal(faults, 1, "control: the first send met the fault")
        assert.equal(deliveredFor(world, row), 0, "control: not delivered at the first send")
        const pendingFirst = pendingOf(world).map((p) => [p.kind, p.id, p.settled])
        for (let i = 0; i < 3; i++) await cycleAtSec(world, (sec += gapSec))
        world = await restartOrdinary(world)
        for (let i = 0; i < 3; i++) await cycleAtSec(world, (sec += gapSec))
        const delivered = deliveredFor(world, row)
        world = await restartOrdinary(world)
        await cycleAtSec(world, (sec += 3_700))
        console.log(`[184b S-1] ${fault} at the first send, cycles ${gapSec} s apart: delivered ${delivered} after 3 cycles, a restart and 3 cycles; ${deliveredFor(world, row)} after one more restart`)
        assert.equal(delivered, 1, "exactly one delivered")
        assert.equal(deliveredFor(world, row), 1, "a further restart says nothing again")
        assert.deepEqual(pendingFirst, [[KIND, row.id, true]], "it was pending on disk after the failed send, settled (the database said one row changed)")
        assert.deepEqual(pendingOf(world), [], "nothing pending")
      })
    }
  }
})

describe("[184b §1] the move's outcome not known: the row is read before the send", () => {
  test("the move commits and its answer is lost: one alert (on 943e2bac: none, for good)", async () => {
    const row = makeRow(2, { type: "limit" })
    const world = await ordinaryWorld([row])
    cancelOnChain(world, row)
    let lost = 0
    world.db.fail = (req) => {
      if (req.method === "PATCH" && req.table === "orders" && req.body?.status === "cancelled" && lost++ === 0) {
        Object.assign(world.db.row(row.id), { status: "cancelled", error: "cancelled" }) // it landed
        return "throw" // and its answer never came
      }
      return null
    }
    await cycleAtSec(world, 60)
    assert.equal(lost, 1, "control: the answer was lost")
    assert.ok(world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... is cancelled on the chain; the write that records it failed`)), "control: the keeper did not know")
    for (const sec of [120, 180, 900]) await cycleAtSec(world, sec)
    assert.equal(opsAlertsOf(world, KIND).length, 1, "one alert")
    const settle = world.db.requests.filter((r) => r.method === "GET" && r.table === "orders" && r.search.includes("select=id,status,error"))
    assert.equal(settle.length, 1, "one read of the row settled it")
  })

  test("the answer lost, then the process dies before any send: the next process reads the row and sends one", async () => {
    const row = makeRow(3, { type: "limit" })
    let world = await ordinaryWorld([row])
    cancelOnChain(world, row)
    world.telegram.fault = () => 502 // nothing goes out in the first process
    let lost = 0
    world.db.fail = (req) => {
      if (req.method === "PATCH" && req.table === "orders" && req.body?.status === "cancelled" && lost++ === 0) {
        Object.assign(world.db.row(row.id), { status: "cancelled", error: "cancelled" })
        return "throw"
      }
      if (req.method === "GET" && req.search?.includes("select=id,status,error")) return "throw" // nor can it read the row
      return null
    }
    await cycleAtSec(world, 60)
    assert.deepEqual(pendingOf(world).map((p) => [p.id, p.settled]), [[row.id, false]], "pending, not settled")
    world.db.fail = () => null
    world.telegram.fault = null
    world = await restartOrdinary(world)
    await cycleAtSec(world, 120)
    assert.equal(opsAlertsOf(world, KIND).length, 1)
    assert.deepEqual(pendingOf(world), [])
  })

  test("CONTROL (0 on 943e2bac too): a row someone else cancelled in the database meanwhile: no alert, ever", async () => {
    const row = makeRow(4, { type: "limit" })
    let world = await ordinaryWorld([row])
    cancelOnChain(world, row)
    world.db.fail = (req) => {
      if (req.method === "PATCH" && req.table === "orders" && req.body?.status === "cancelled") world.db.row(row.id).status = "cancelled"
      return null
    }
    await cycleAtSec(world, 60)
    world.db.fail = () => null
    assert.equal(world.db.row(row.id).status, "cancelled")
    assert.equal(world.db.row(row.id).error, null, "the other party's cancel, as it wrote it")
    world = await restartOrdinary(world)
    for (const sec of [120, 900, 3_700]) await cycleAtSec(world, sec)
    assert.equal(opsAlertsOf(world, KIND).length, 0)
  })

  test("that row: its pending alert is dropped with one line, nothing left pending", async () => {
    const row = makeRow(6, { type: "limit" })
    const world = await ordinaryWorld([row])
    cancelOnChain(world, row)
    world.db.fail = (req) => {
      if (req.method === "PATCH" && req.table === "orders" && req.body?.status === "cancelled") world.db.row(row.id).status = "cancelled"
      return null
    }
    await cycleAtSec(world, 60)
    assert.ok(world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... no ${KIND} alert: the row is cancelled (not the keeper's cancel)`)), "dropped with one line")
    assert.deepEqual(pendingOf(world), [])
  })

  test("a refused move (HTTP 500): the row is read, still active: no alert; the next refusal moves it, one alert", async () => {
    const row = makeRow(5, { type: "limit" })
    const world = await ordinaryWorld([row])
    cancelOnChain(world, row)
    let refused = 0
    world.db.fail = (req) => (req.method === "PATCH" && req.table === "orders" && req.body?.status === "cancelled" && refused++ === 0 ? { status: 500 } : null)
    await cycleAtSec(world, 60)
    assert.equal(world.db.row(row.id).status, "active")
    assert.equal(opsAlertsOf(world, KIND).length, 0)
    assert.ok(world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... no ${KIND} alert: the row is active`)))
    await cycleAtSec(world, 120)
    assert.equal(world.db.row(row.id).status, "cancelled")
    assert.equal(opsAlertsOf(world, KIND).length, 1)
  })
})

describe("[184b §1] 4 or more due at once: one message per 30 orders, every order named once", () => {
  for (const [count, messages] of [
    [3, 3],
    [4, 1],
    [30, 1],
    [31, 2],
    [38, 2],
  ]) {
    test(`${count} cancelled in one cycle: ${messages} message(s)`, async () => {
      const rows = rowsOf(10, count)
      const world = await ordinaryWorld(rows)
      for (const r of rows) cancelOnChain(world, r)
      await cycleAtSec(world, 60)
      const texts = opsAlertsOf(world, KIND)
      assert.equal(texts.length, messages)
      for (const r of rows) {
        assert.equal(deliveredFor(world, r), 1, `${r.id} named once`)
        assert.equal(world.db.row(r.id).status, "cancelled")
      }
      for (const t of texts) {
        assert.ok(t.length < ALERT_TEXT_MAX, `not cut: ${t.length} characters`)
        assert.ok(!t.includes("[truncated"), "no cut marker")
        for (const r of rows) assert.ok(!t.toLowerCase().includes(r.wallet.toLowerCase()), "no wallet")
        assert.ok(!t.includes("fixture-telegram-token"), "no secret")
      }
      if (count >= 4) {
        assert.ok(texts[0].includes(`${Math.min(count, 30)} orders on chain 8453 are cancelled on the chain`), texts[0])
        assert.match(texts[0], new RegExp(`${rows[0].id} chain 8453 executor 0x[0-9a-fA-F]{40}`))
        if (process.env.PRINT_BATCH === "1") console.log(texts[0])
      }
    })
  }
})

describe("[184b §1] Telegram takes 20 messages, then refuses for an hour: all 38 alerted, 0 lost, 0 twice", () => {
  /** Telegram answers OK to its first 20 messages, then 429 until `recoverAt` (the time of the keeper process `now()` names). */
  const limited = (world, recoverAt, now) => {
    let taken = 0
    world.telegram.fault = () => {
      if (now() >= recoverAt) return null
      if (taken < 20) {
        taken++
        return null
      }
      return 429
    }
  }

  test("38 cancelled in one cycle (A127's shape: on 943e2bac 20 delivered, 18 lost)", async () => {
    const rows = rowsOf(100, 38)
    const world = await ordinaryWorld(rows)
    for (const r of rows) cancelOnChain(world, r)
    limited(world, START + 3_600_000, () => world.clock.now)
    await cycleAtSec(world, 60)
    for (let sec = 660; sec <= 7_200; sec += 600) await cycleAtSec(world, sec)
    const counts = rows.map((r) => deliveredFor(world, r))
    console.log(`[184b S-1] 38 cancels in one cycle, Telegram takes 20 then refuses for an hour: ${counts.filter((c) => c === 1).length} alerted once, ${counts.filter((c) => c === 0).length} lost, ${counts.filter((c) => c > 1).length} twice, in ${opsAlertsOf(world, KIND).length} messages`)
    assert.deepEqual([counts.filter((c) => c === 0).length, counts.filter((c) => c > 1).length], [0, 0], "0 lost, 0 twice")
  })

  test("38 cancelled two per cycle (singles: the limit is met), then Telegram recovers", async () => {
    const rows = rowsOf(200, 38)
    let world = await ordinaryWorld(rows)
    limited(world, START + 60 * 60_000, () => world.clock.now) // `world` is the process running now (reassigned at the restart)
    let sec = 0
    for (let i = 0; i < 19; i++) {
      cancelOnChain(world, rows[2 * i])
      cancelOnChain(world, rows[2 * i + 1])
      await cycleAtSec(world, (sec += 60))
    }
    const lostAtFirst = rows.filter((r) => deliveredFor(world, r) === 0).length
    assert.equal(lostAtFirst, 18, "control: 18 refused at their first send")
    assert.equal(failedLines().length > 0, true, "control: the refusals were logged")
    world = await restartOrdinary(world) // and a restart while they wait
    for (let i = 0; i < 12; i++) await cycleAtSec(world, (sec += 300))
    const counts = rows.map((r) => deliveredFor(world, r))
    console.log(`[184b S-1] 38 cancels two per cycle, Telegram takes 20 then refuses for an hour, a restart: ${counts.filter((c) => c === 1).length} alerted once, ${counts.filter((c) => c === 0).length} lost, ${counts.filter((c) => c > 1).length} twice, in ${opsAlertsOf(world, KIND).length} messages`)
    assert.deepEqual([counts.filter((c) => c === 0).length, counts.filter((c) => c > 1).length], [0, 0], "0 lost, 0 twice")
    assert.deepEqual(pendingOf(world), [])
  })
})

describe("[184b §1, A127 M-1] 38 cancelled rows: the worst time they add to a cycle is under 30 s, ordinary orders still sent", () => {
  /** The cycle's time (faked ms) with the 38 rows cancelled on the chain, and with the same 38 refused for another reason. */
  async function addedMs(fault) {
    const ms = {}
    for (const cancelled of [false, true]) {
      const rows = rowsOf(300, 38)
      const ordinary = makeRow(400, { type: "limit" })
      const world = await ordinaryWorld([...rows, ordinary])
      world.chain.set(ordinary, { ready: true })
      for (const r of rows) {
        if (cancelled) cancelOnChain(world, r)
        else world.chain.set(r, { ready: false, reason: "Insufficient balance" })
      }
      fault(world)
      world.clock.now = START + 60_000
      world.chain.gate.world = world
      world.chain.gate.apply()
      const { elapsedMs } = await cycleOnFakeTimers(world, { advanceMs: 0, limitMs: 900_000 })
      ms[cancelled ? "cancelled" : "baseline"] = elapsedMs
      assert.equal(sendsOf(world, ordinary).length, 1, `the ordinary order is sent (${cancelled ? "with" : "without"} the cancels)`)
      if (cancelled) ms.moved = rows.filter((r) => world.db.row(r.id).status === "cancelled").length
    }
    return ms
  }

  test("(a) Telegram does not answer", async () => {
    const ms = await addedMs((world) => {
      world.telegram.fault = () => "hang"
    })
    const added = ms.cancelled - ms.baseline
    console.log(`[184b M-1] Telegram hangs: the cycle took ${ms.cancelled} ms with 38 cancels, ${ms.baseline} ms without; added ${added} ms; rows moved ${ms.moved}`)
    assert.equal(ms.moved, 38)
    assert.ok(added < 30_000, `added ${added} ms`)
  })

  test("(b) the cancelledOrders reads do not answer", async () => {
    const ms = await addedMs((world) => {
      const real = world.chain.publicClient.readContract
      world.chain.publicClient.readContract = (args) => (args.functionName === "cancelledOrders" ? new Promise(() => {}) : real(args))
    })
    const added = ms.cancelled - ms.baseline
    console.log(`[184b M-1] reads hang: the cycle took ${ms.cancelled} ms with 38 cancels, ${ms.baseline} ms without; added ${added} ms; rows moved ${ms.moved}`)
    assert.equal(ms.moved, 0)
    assert.ok(added < 30_000, `added ${added} ms`)
  })

  test("at most 5 reads at once; the rows not read this cycle are read at the next", async () => {
    const rows = rowsOf(500, 38)
    const world = await ordinaryWorld(rows)
    for (const r of rows) cancelOnChain(world, r)
    let open = 0
    let most = 0
    let slow = true
    const real = world.chain.publicClient.readContract
    world.chain.publicClient.readContract = (args) => {
      if (args.functionName !== "cancelledOrders") return real(args)
      open++
      most = Math.max(most, open)
      const answer = slow ? new Promise((resolve) => setTimeout(resolve, 4_000)).then(() => real(args)) : real(args) // 4 s: within the read's 5 s limit
      return answer.finally(() => void open--)
    }
    await cycleAtSec(world, 60)
    assert.equal(most, 5, "5 at a time")
    const movedFirst = rows.filter((r) => world.db.row(r.id).status === "cancelled").length
    assert.equal(movedFirst, 20, "4 rounds of 5 (at 0, 4, 8 and 12 s), none started after 15 s")
    assert.ok(world.logs.some((l) => l.includes(`18 of the 38 orders whose canExecute said "Order cancelled" were not read this cycle`)), "the line")
    slow = false
    await cycleAtSec(world, 120)
    assert.equal(rows.filter((r) => world.db.row(r.id).status === "cancelled").length, 38, "the rest moved at the next cycle")
    assert.equal(opsAlertsOf(world, KIND).length, 2, "one message per cycle (20, then 18)")
  })
})
