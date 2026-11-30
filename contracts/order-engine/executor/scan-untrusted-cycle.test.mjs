// [ADR-028 §4.3 / goal 150 details B.4] The SHIPPED cycle and untrusted rows: asked alone with a gas limit,
// 25 per cycle in rotation, three strikes with a healthy RPC = failed / unexecutable_token.
//
// Run: node --test contracts/order-engine/executor/scan-untrusted-cycle.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, createWorld, loadExecutor, makeRow, transportError } from "./executor-cycle.fixture.mjs"

const fakeToken = (n) => `0x${(0xbad0000 + n).toString(16).padStart(40, "0")}`
/** An untrusted row: its tokenIn has no registered feed. `token` shared by several rows when given. */
const untrustedRow = (n, token = fakeToken(n)) => makeRow(n, { tokenIn: token })
const nonceOf = (row) => String(row.order_data.nonce)

async function setup(rows) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS] })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  for (const row of rows) if (row.token_in !== makeRow(0).token_in) world.chain.markUntrusted(row)
  return world
}
const singles = (calls) => calls.filter((c) => c.kind === "single")

// The rotation starts at a random position after a restart; these tests fix where.
const realRandom = Math.random
let randomValue = 0
beforeEach(() => {
  randomValue = 0
  Math.random = () => randomValue
})
afterEach(() => {
  Math.random = realRandom
})

describe("no untrusted row ever shares an eth_call with another row", () => {
  test("60 trusted and 90 untrusted rows, 12 cycles: every untrusted row is asked alone, with gas 300,000, never in a batch", async () => {
    const trusted = Array.from({ length: 60 }, (_, i) => makeRow(i + 1))
    const untrusted = Array.from({ length: 90 }, (_, i) => untrustedRow(100 + i))
    const world = await setup([...trusted, ...untrusted])
    const untrustedNonces = new Set(untrusted.map(nonceOf))
    for (let c = 0; c < 12; c++) await world.cycle()
    assert.deepEqual(world.chain.violations, [])
    let askedAlone = 0
    for (const call of world.chain.calls) {
      const holdsUntrusted = call.ids.some((id) => untrustedNonces.has(id))
      if (!holdsUntrusted) continue
      assert.equal(call.kind, "single", `an untrusted row was asked through ${call.kind}`)
      assert.equal(call.ids.length, 1)
      assert.equal(call.gas, 300_000n)
      askedAlone++
    }
    assert.equal(askedAlone, 12 * 25)
    // and the trusted rows were never asked alone
    assert.equal(singles(world.chain.calls).some((c) => !untrustedNonces.has(c.ids[0])), false)
  })

  test("a row that is not executable is never locked (main locked every row it examined)", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => untrustedRow(i + 1))
    const world = await setup(rows)
    await world.cycle()
    assert.equal(world.db.writes().filter((w) => w.body?.status === "executing").length, 0)
    assert.equal(singles(world.chain.calls).length, 10)
    assert.equal(world.chain.calls.filter((c) => c.kind === "path").length, 0)
  })
})

describe("25 per cycle, in rotation", () => {
  test("a full pool of 400: 25 asked per cycle, every row exactly once in 16 cycles", async () => {
    const rows = Array.from({ length: 400 }, (_, i) => untrustedRow(i + 1, fakeToken(i % 7)))
    const world = await setup(rows)
    const seen = []
    for (let c = 0; c < 16; c++) {
      const from = world.chain.calls.length
      await world.cycle()
      const asked = singles(world.callsSince(from)).map((x) => x.ids[0])
      assert.equal(asked.length, 25, `cycle ${c + 1}`)
      seen.push(...asked)
    }
    assert.equal(new Set(seen).size, 400)
    assert.deepEqual(seen.slice(0, 3), rows.slice(0, 3).map(nonceOf))
  })

  test("an honest untrusted row that is executable is executed within 16 cycles, wherever the rotation starts", async () => {
    for (const start of [0, 0.3, 0.62, 0.999]) {
      randomValue = start
      const rows = Array.from({ length: 400 }, (_, i) => untrustedRow(i + 1, fakeToken(i % 5)))
      const world = await setup(rows)
      // the row just BEHIND the starting position waits the longest
      const startIndex = Math.min(399, Math.floor(start * 400))
      const worst = rows[(startIndex + 399) % 400]
      world.chain.set(worst, { ready: true })
      let at = null
      for (let c = 1; c <= 16 && at === null; c++) {
        await world.cycle()
        if (world.chain.fills.length) at = c
      }
      assert.equal(at, 16, `start ${start}: the worst-placed row`)
      assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(worst)])
    }
  })

  test("after a restart the rotation starts somewhere else", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => untrustedRow(i + 1))
    const first = []
    for (const start of [0, 0.5, 0.9]) {
      randomValue = start
      const world = await setup(rows)
      await world.cycle()
      first.push(singles(world.chain.calls)[0].ids[0])
    }
    assert.deepEqual(first, [rows[0], rows[50], rows[90]].map(nonceOf))
  })

  test("an executable untrusted row: asked alone by the scan, then locked, asked again by the path, executed", async () => {
    const row = untrustedRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    await world.cycle()
    assert.deepEqual(world.chain.calls.filter((c) => c.kind !== "registry").map((c) => [c.kind, c.gas]), [["single", 300_000n], ["path", undefined]])
    assert.equal(world.db.row(row.id).status, "executed")
  })
})

describe("three strikes with a healthy RPC: failed / unexecutable_token", () => {
  test("a gas-burning tokenIn beside trusted rows: failed at its third turn, with the reason; asked no more", async () => {
    const trusted = [makeRow(1), makeRow(2)]
    const burner = untrustedRow(10)
    const world = await setup([...trusted, burner])
    world.chain.set(burner, { burn: true })
    await world.cycle()
    await world.cycle()
    assert.equal(world.db.row(burner.id).status, "active")
    await world.cycle()
    const row = world.db.row(burner.id)
    assert.equal(row.status, "failed")
    assert.equal(row.error, "unexecutable_token")
    const failWrites = world.db.writes().filter((w) => w.body?.status === "failed")
    assert.equal(failWrites.length, 1)
    assert.equal(failWrites[0].search, `?id=eq.${burner.id}&status=eq.active&chain_id=eq.8453`)
    assert.deepEqual(Object.keys(failWrites[0].body).sort(), ["error", "status", "updated_at"])
    assert.equal(world.mod.stats.failedUnexecutable, 1)
    assert.ok(world.logs.some((l) => l.includes("FAILED -- reason=unexecutable_token")))
    const from = world.chain.calls.length
    await world.cycle()
    assert.equal(singles(world.callsSince(from)).length, 0)
    for (const t of trusted) assert.equal(world.db.row(t.id).status, "active")
  })

  test("a reverting tokenIn is failed the same way", async () => {
    const reverter = untrustedRow(10)
    const world = await setup([makeRow(1), reverter])
    world.chain.set(reverter, { revert: true })
    for (let c = 0; c < 3; c++) await world.cycle()
    assert.equal(world.db.row(reverter.id).error, "unexecutable_token")
  })

  test("no trusted rows, but an untrusted row of ANOTHER token answered in the same cycle: strikes count", async () => {
    const burner = untrustedRow(1)
    const honest = untrustedRow(2)
    const world = await setup([burner, honest])
    world.chain.set(burner, { burn: true })
    for (let c = 0; c < 3; c++) await world.cycle()
    assert.equal(world.db.row(burner.id).status, "failed")
    assert.equal(world.db.row(honest.id).status, "active")
  })

  test("no proof that the RPC works (only rows of the burner's own token, no trusted row): never failed", async () => {
    const token = fakeToken(1)
    const rows = Array.from({ length: 30 }, (_, i) => untrustedRow(i + 1, token))
    const world = await setup(rows)
    for (const row of rows) world.chain.set(row, { burn: true })
    for (let c = 0; c < 20; c++) await world.cycle()
    assert.ok(world.db.tables.orders.every((r) => r.status === "active"))
    assert.equal(world.mod.stats.failedUnexecutable, 0)
  })

  test("an answer between two failed calls resets the strikes", async () => {
    const flaky = untrustedRow(10)
    const world = await setup([makeRow(1), flaky])
    world.chain.set(flaky, { burn: true })
    await world.cycle()
    await world.cycle()
    world.chain.set(flaky, { burn: false })
    await world.cycle()
    world.chain.set(flaky, { burn: true })
    await world.cycle()
    await world.cycle()
    assert.equal(world.db.row(flaky.id).status, "active")
    await world.cycle()
    assert.equal(world.db.row(flaky.id).status, "failed")
  })

  test("an RPC outage is never taken for hostility: honest rows are not struck, not failed, and keep their place", async () => {
    const trusted = [makeRow(1), makeRow(2)]
    const untrusted = Array.from({ length: 60 }, (_, i) => untrustedRow(10 + i))
    const world = await setup([...trusted, ...untrusted])
    await world.cycle() // 25 asked: the rotation is at the 25th untrusted row
    world.chain.fail = () => transportError() // everything fails, the balance read too
    for (let c = 0; c < 8; c++) await world.cycle()
    assert.ok(world.db.tables.orders.every((r) => r.status === "active" && r.error === null))
    assert.equal(world.mod.stats.failedUnexecutable, 0)
    world.chain.fail = () => null
    const from = world.chain.calls.length
    await world.cycle()
    assert.deepEqual(
      singles(world.callsSince(from)).map((c) => c.ids[0]),
      untrusted.slice(25, 50).map(nonceOf),
      "the outage moved the rotation: the rows it hid were skipped",
    )
  })

  test("transport errors on the burner's own call are not strikes: it is failed only after three real failures", async () => {
    const burner = untrustedRow(10)
    const world = await setup([makeRow(1), burner])
    world.chain.set(burner, { burn: true })
    let turn = 0
    world.chain.fail = (info) => (info.kind === "single" && ++turn % 2 === 1 ? transportError() : null) // every other ask errors
    for (let c = 0; c < 5; c++) await world.cycle()
    assert.equal(world.db.row(burner.id).status, "active", "a read error counted as a strike")
    await world.cycle()
    assert.equal(world.db.row(burner.id).status, "failed")
  })

  test("the write that fails the row does not land: the row stays active and the write is tried again at its next turn", async () => {
    const burner = untrustedRow(10)
    const world = await setup([makeRow(1), burner])
    world.chain.set(burner, { burn: true })
    world.db.fail = (req) => (req.method === "PATCH" && req.body?.status === "failed" ? { status: 503 } : null)
    for (let c = 0; c < 4; c++) await world.cycle()
    assert.equal(world.db.row(burner.id).status, "active")
    assert.equal(world.mod.stats.failedUnexecutable, 0)
    assert.equal(world.db.writes().filter((w) => w.body?.status === "failed").length, 2)
    world.db.fail = () => null
    await world.cycle()
    assert.equal(world.db.row(burner.id).status, "failed")
    assert.equal(world.mod.stats.failedUnexecutable, 1)
  })

  test("a row cancelled while the keeper was striking it stays cancelled", async () => {
    const burner = untrustedRow(10)
    const world = await setup([makeRow(1), burner])
    world.chain.set(burner, { burn: true })
    await world.cycle()
    await world.cycle()
    // the user cancels after the third read but before the write: the fake applies it on the failing PATCH
    world.db.fail = (req) => {
      if (req.method === "PATCH" && req.body?.status === "failed") world.db.row(burner.id).status = "cancelled"
      return null
    }
    await world.cycle()
    assert.equal(world.db.row(burner.id).status, "cancelled")
    assert.equal(world.db.row(burner.id).error, null)
  })

  test("50 burners in the pool do not delay an honest executable row beyond the rotation", async () => {
    const burners = Array.from({ length: 50 }, (_, i) => untrustedRow(1 + i))
    const others = Array.from({ length: 349 }, (_, i) => untrustedRow(100 + i))
    const honest = untrustedRow(900)
    const world = await setup([...burners, ...others, honest])
    for (const b of burners) world.chain.set(b, { burn: true })
    world.chain.set(honest, { ready: true })
    let at = null
    for (let c = 1; c <= 16 && at === null; c++) {
      await world.cycle()
      if (world.chain.fills.length) at = c
    }
    assert.equal(at, 16)
    assert.deepEqual(world.chain.violations, [])
  })
})

describe("a flood of new orders cannot starve an order that is already waiting", () => {
  test("pool at 400; every cycle the attacker cancels the 25 rows just asked and creates 25 new ones: an honest row asked in cycle 1 is asked again, and executed, in cycle 17", async () => {
    const rows = Array.from({ length: 400 }, (_, i) => untrustedRow(i + 1))
    const honest = rows[0]
    const world = await setup(rows)
    let nextN = 1_000
    let executedAt = null
    for (let cycle = 1; cycle <= 17 && executedAt === null; cycle++) {
      const from = world.chain.calls.length
      await world.cycle()
      if (world.chain.fills.length > 0) executedAt = cycle
      if (cycle === 1) world.chain.set(honest, { ready: true }) // it was asked in cycle 1 (not executable then) and is now at the back
      // the attacker: cancel what was just asked (never the honest row), create as many new rows, the newest of the table
      const asked = new Set(singles(world.callsSince(from)).map((c) => c.ids[0]))
      let cancelled = 0
      for (const r of world.db.tables.orders) {
        if (r.status === "active" && r.id !== honest.id && asked.has(String(r.order_data.nonce))) {
          r.status = "cancelled"
          cancelled++
        }
      }
      for (let i = 0; i < cancelled; i++) {
        const fresh = untrustedRow(nextN++)
        world.db.tables.orders.push(structuredClone(fresh))
        world.chain.markUntrusted(fresh)
      }
      assert.equal(world.db.tables.orders.filter((r) => r.status === "active").length, executedAt === null ? 400 : 399)
    }
    assert.equal(executedAt, 17, "the honest row was not reached in one pass of the line (16 cycles after its last turn)")
    assert.deepEqual(world.chain.fills.map((f) => f.nonce), [nonceOf(honest)])
    assert.deepEqual(world.chain.violations, [])
  })
})
