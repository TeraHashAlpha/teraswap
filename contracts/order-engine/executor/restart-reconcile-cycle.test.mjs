// [goal 150b R3.4-R3.6 / audit A114 S-1] Restarts and stops, on the SHIPPED cycle (executor-cycle.fixture.mjs).
//
// A114 S-1: the process manager restarted the keeper (memory), the stop handler exited at once, and a restart lost the
// reconcile list: a process that died between a transaction's send and the writes that record it left the row
// `executing`, the next process unlocked it after 60 s, and the fill stayed unrecorded (the chain filled, the database
// ended `expired`). Here a "kill" is a keeper whose receipt wait never ends (its cycle never finishes), and a "restart" is
// a NEW load of executor.js (empty memory) on the SAME database and chain.
//   R3.5  boot: every row left `executing` is reconciled from the chain BEFORE any unlock puts it back to `active`; a fill
//         found is recorded exactly once; with no fill (and no transaction of ours pending) the row goes back to the
//         normal flow; while the chain cannot be read the rows stay held;
//   R3.4  a stop asked while an order is in flight: that order finishes its send and its writes, no other order starts;
//   R3.6  a stale-lock release that fails is a read error of the cycle, not its end.
//
// Run: node --test contracts/order-engine/executor/restart-reconcile-cycle.test.mjs

import { test, describe, after } from "node:test"
import assert from "node:assert/strict"
import { encodeAbiParameters, keccak256 } from "viem"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { EXPECTED_ORDER_TYPEHASH_V2, EXPECTED_ORDER_TYPEHASH_V3 } from "./chain-verify.js"

const REAL_FETCH = globalThis.fetch
const REAL_RSS = process.memoryUsage.rss
after(() => {
  // a "killed" keeper's cycle never ends, so it never puts these back itself
  globalThis.fetch = REAL_FETCH
  process.memoryUsage.rss = REAL_RSS
})

const EXPORTS = [...DEFAULT_EXPORTS, ...ABI_EXPORTS, "scanState", "shutdown", "orderTargetOf"]
const START = Date.parse("2026-12-01T00:00:00.000Z")
const ENV = { TERASWAP_API_URL: FAKE_API_URL }
const nonceOf = (row) => String(row.order_data.nonce)
const rowWrites = (world, row) => world.db.writes().filter((w) => w.table === "orders" && new RegExp(`[?&]id=eq\\.${row.id}(&|$)`).test(w.search))
const unlocks = (world) => world.db.writes().filter((w) => w.method === "PATCH" && w.search.includes("status=eq.executing"))

async function keeper(startAt = START) {
  return loadExecutor({ exports: EXPORTS, env: ENV, startAt })
}
async function firstWorld(rows) {
  const loaded = await keeper()
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/** A new process on the same database and chain, `afterMs` after the old one's clock. */
async function restart(world, afterMs = 90_000) {
  const loaded = await keeper(world.clock.now + afterMs)
  return createWorld({ loaded, from: world, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/** Run a cycle that never ends (the receipt wait hangs) until its transaction is on the chain: the process "dies" there. */
async function killAfterSend(world) {
  world.chain.hangReceipts = true
  const before = world.chain.fills.length
  void world.cycle()
  // real timer turns (the DCA path's price reads need them), 5 s at most
  for (let i = 0; i < 5_000 && world.chain.fills.length === before; i++) await new Promise((r) => setTimeout(r, 1))
  assert.equal(world.chain.fills.length, before + 1, "the transaction was sent")
  world.chain.hangReceipts = false
}
/** Mine a pending transaction in a new block. */
function mine(world, hash) {
  world.chain.block += 1n
  const r = world.chain.receipts.get(hash)
  r.pending = false
  r.blockNumber = world.chain.block
  for (const lg of r.logs) lg.blockNumber = world.chain.block
}

describe("R3.5: killed between the send and the record; the restart records the fill exactly once, before any unlock", () => {
  test("a Limit order: the execution row exists, the order is executed, one transaction, and no unlock touched it first", async () => {
    const row = makeRow(1)
    const a = await firstWorld([row])
    a.chain.set(row, { ready: true })
    await killAfterSend(a)
    assert.equal(a.db.row(row.id).status, "executing")
    assert.equal(a.db.tables.order_executions.length, 0, "the old process recorded nothing")
    const { hash } = a.chain.fills[0]

    const b = await restart(a) // 90 s later: the 60 s stale-lock rule would unlock it
    await b.cycle()
    assert.equal(b.db.tables.order_executions.length, 1)
    assert.equal(b.db.tables.order_executions[0].tx_hash, hash)
    assert.equal(b.db.tables.order_executions[0].order_id, row.id)
    assert.equal(b.db.row(row.id).status, "executed")
    assert.equal(b.db.row(row.id).tx_hash, hash)
    assert.equal(b.chain.fills.length, 1, "no second transaction")
    // the writes to the row after the lock: the reconcile's record only, never a release to `active`
    const writes = rowWrites(b, row)
    assert.equal(writes[0].body.status, "executing", "the old process's lock")
    assert.deepEqual(writes.slice(1).map((w) => w.body.status), ["executed"])
    assert.ok(b.logs.some((l) => l.includes(`Boot reconcile: order ${row.id.slice(0, 8)}... was left executing and the chain holds its fill`)))
    assert.equal(b.mod.stats.bootReconciled, 1)

    // again, and a third process: still exactly one execution row
    await b.cycle()
    const c = await restart(b)
    await c.cycle()
    await c.cycle()
    assert.equal(c.db.tables.order_executions.length, 1)
    assert.equal(c.db.row(row.id).status, "executed")
    assert.equal(c.chain.fills.length, 1)
  })

  test("a DCA order: the chunk is recorded as the chain counts it (dca_executed 1, still active), once", async () => {
    const row = makeRow(2, { type: "dca" })
    const a = await firstWorld([row])
    a.chain.set(row, { ready: true })
    await killAfterSend(a)
    const b = await restart(a)
    await b.cycle()
    assert.equal(b.db.tables.order_executions.length, 1)
    assert.equal(b.db.tables.order_executions[0].execution_number, 1)
    assert.equal(b.db.row(row.id).dca_executed, 1)
    assert.equal(b.db.row(row.id).status, "active")
    await b.cycle()
    assert.equal(b.db.tables.order_executions.length, 1)
    assert.equal(b.chain.fills.length, 1, "the next chunk is not due (the contract's interval): no second send")
  })

  test("locked, then killed BEFORE any send: no fill on the chain, released to the normal flow, then executed", async () => {
    const row = makeRow(3, { status: "executing" })
    row.updated_at = new Date(START - 120_000).toISOString() // the old process locked it 2 minutes ago
    const a = await firstWorld([row])
    a.chain.set(row, { ready: true })
    const b = await restart(a, 0)
    await b.cycle()
    assert.ok(b.logs.some((l) => l.includes("Boot reconcile: 1 order(s) left executing have no fill on the chain -- released to the normal flow")))
    for (let c = 0; c < 2 && b.chain.fills.length === 0; c++) await b.cycle()
    assert.equal(b.chain.fills.length, 1)
    assert.equal(b.db.row(row.id).status, "executed")
  })

  test("the transaction is still pending at the restart: held (never unlocked) until it is mined, then recorded", async () => {
    const row = makeRow(4)
    const a = await firstWorld([row])
    a.chain.set(row, { ready: true, txPending: true })
    await killAfterSend(a)
    const { hash } = a.chain.fills[0]
    const b = await restart(a)
    const since = b.db.requests.length
    for (let c = 0; c < 3; c++) await b.cycle()
    assert.equal(b.db.row(row.id).status, "executing", "held: a transaction of ours is pending")
    assert.deepEqual(rowWrites(b, row).slice(1), [], "nothing touched the row")
    const ownUnlocks = unlocks(b).filter((w) => b.db.requests.indexOf(w) >= since)
    assert.ok(ownUnlocks.length >= 1)
    for (const w of ownUnlocks) assert.ok(decodeURIComponent(w.search).includes(`id=not.in.(${row.id})`), "every unlock of the new process leaves the row out")
    mine(b, hash)
    await b.cycle()
    assert.equal(b.db.tables.order_executions.length, 1)
    assert.equal(b.db.row(row.id).status, "executed")
  })

  test("the chain cannot be read at the restart: nothing is unlocked at all; the next cycle records the fill", async () => {
    const row = makeRow(5)
    const a = await firstWorld([row])
    a.chain.set(row, { ready: true })
    await killAfterSend(a)
    const b = await restart(a)
    let down = true
    b.chain.fail = (info) => (down && (info.method === "getLogs" || info.method === "getBlockNumber") ? new Error("HTTP request failed. Status: 503") : null)
    await b.cycle()
    assert.equal(b.db.row(row.id).status, "executing")
    assert.deepEqual(rowWrites(b, row).slice(1), [])
    assert.match(b.lastLine("scan "), /read_errors=[1-9]/)
    down = false
    await b.cycle()
    assert.equal(b.db.tables.order_executions.length, 1)
    assert.equal(b.db.row(row.id).status, "executed")
  })

  test("the rows left executing cannot even be listed: no unlock runs (not one PATCH of `executing` rows) until they are", async () => {
    const row = makeRow(6)
    const a = await firstWorld([row])
    a.chain.set(row, { ready: true })
    await killAfterSend(a)
    const b = await restart(a)
    const since = b.db.requests.length // the old process's own unlocks are in the shared log
    b.db.fail = (req) => (req.method === "GET" && req.search.includes("status=eq.executing") ? { status: 503 } : null)
    await b.cycle()
    await b.cycle()
    assert.deepEqual(unlocks(b).filter((w) => b.db.requests.indexOf(w) >= since), [])
    b.db.fail = () => null
    await b.cycle()
    assert.equal(b.db.tables.order_executions.length, 1)
  })

  test("the order hash the keeper looks for is the executor's getOrderHash: keccak256(abi.encode(ORDER_TYPEHASH, fields)), v2 and v3", async () => {
    const loaded = await keeper()
    for (const row of [makeRow(7), makeRow(8, { type: "dca" }), makeRow(9, { v3: false }), makeRow(10, { type: "dca", v3: false })]) {
      const t = loaded.mod.orderTargetOf(row)
      const isV3 = Object.hasOwn(row.order_data, "maxSlippageBps")
      const abi = isV3 ? loaded.mod.ORDER_EXECUTOR_V3_ABI : loaded.mod.ORDER_EXECUTOR_ABI
      const fields = abi.find((f) => f.name === "canExecute").inputs[0].components
      const od = row.order_data
      const values = fields.map(({ name, type }) => (type === "address" || type === "bytes32" ? od[name] ?? `0x${"00".repeat(32)}` : BigInt(od[name])))
      const contractStyle = keccak256(encodeAbiParameters([{ type: "bytes32" }, ...fields.map(({ type }) => ({ type }))], [isV3 ? EXPECTED_ORDER_TYPEHASH_V3 : EXPECTED_ORDER_TYPEHASH_V2, ...values]))
      assert.equal(t.orderHash, contractStyle, row.order_type)
      assert.equal(t.address, isV3 ? "0x686b4f812291F4De238E59ED00BA6dD6129e60a0" : "0x135B339902Ea4E0fB4CF059961dc8856bA1D2598")
    }
  })
})

describe("R3.4: a stop while an order is in flight", () => {
  test("that order finishes its send, receipt and writes; no other order is locked; the ready list keeps them", async () => {
    const rows = [makeRow(11), makeRow(12), makeRow(13)]
    const world = await firstWorld(rows)
    for (const r of rows) world.chain.set(r, { ready: true })
    const send = world.chain.walletClient.writeContract
    world.chain.walletClient.writeContract = async (req) => {
      world.mod.shutdown.request() // SIGTERM arrives while this order is being sent
      return send(req)
    }
    await world.cycle()
    assert.equal(world.chain.fills.length, 1)
    assert.equal(world.db.tables.order_executions.length, 1, "the order in flight was recorded")
    const [first, ...rest] = rows
    assert.equal(world.db.row(first.id).status, "executed")
    for (const r of rest) {
      assert.equal(world.db.row(r.id).status, "active")
      assert.deepEqual(rowWrites(world, r), [], "never locked")
    }
    assert.deepEqual(world.mod.scanState.ready.ids().sort(), rest.map((r) => r.id).sort())
  })
})

describe("R3.6: the stale-lock release fails", () => {
  test("a network error there: a read error of the cycle, which goes on and executes the ready order", async () => {
    const row = makeRow(14)
    const world = await firstWorld([row])
    world.chain.set(row, { ready: true })
    world.db.fail = (req) => (req.method === "PATCH" && req.search.includes("status=eq.executing") ? "throw" : null)
    await world.cycle()
    assert.equal(world.chain.fills.length, 1)
    assert.match(world.lastLine("scan "), /executed=1 failed_unexecutable=0 read_errors=1$/)
    assert.ok(world.logs.some((l) => l.includes("WARNING: stale locks NOT released (TypeError: fetch failed) -- tried again next cycle")))
  })

  test("refused (HTTP 500): the same", async () => {
    const world = await firstWorld([makeRow(15)])
    world.db.fail = (req) => (req.method === "PATCH" && req.search.includes("status=eq.executing") ? { status: 500 } : null)
    await world.cycle()
    assert.match(world.lastLine("scan "), /read_errors=1$/)
    assert.ok(world.logs.some((l) => l.includes("WARNING: stale locks NOT released (HTTP 500)")))
  })
})
