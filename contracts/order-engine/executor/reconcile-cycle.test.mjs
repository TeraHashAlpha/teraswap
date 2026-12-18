// [ADR-028 §4.7 / goal 150 details B.6] The SHIPPED cycle: a fill is sent, a write that records it fails (or
// its receipt cannot be read), and the NEXT cycle records what the chain says, exactly once, before anything
// else touches the row. No time limit on those writes.
//
// Run: node --test contracts/order-engine/executor/reconcile-cycle.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, FAKE_API_URL, createWorld, loadExecutor, makeRow, transportError } from "./executor-cycle.fixture.mjs"
import { isBootMarkedRead } from "./boot-marked-read.fixture.mjs"

const nonceOf = (row) => String(row.order_data.nonce)
async function setup(rows, { env } = {}) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], env })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/** The writes to one order row, as [status, …other keys] summaries. */
const rowWrites = (world, row) => world.db.writes().filter((w) => w.table === "orders" && w.search.includes(`id=eq.${row.id}`))
const isFillPatch = (req, row) => req.method === "PATCH" && req.table === "orders" && req.search.includes(`id=eq.${row.id}`) && req.body?.tx_hash !== undefined
const isExecutionInsert = (req) => req.method === "POST" && req.table === "order_executions"

describe("a fill is sent and the write that records it fails: the next cycle records it, exactly once", () => {
  test("the order patch answers 503: held, then recorded from the chain; one transaction, one execution row", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    let failing = true
    world.db.fail = (req) => (failing && isFillPatch(req, row) ? { status: 503 } : null)
    await world.cycle()
    assert.equal(world.chain.fills.length, 1)
    assert.equal(world.db.row(row.id).status, "executing", "the fill's status write did not land")
    assert.ok(world.logs.some((l) => l.includes("a write that records this fill did not land")))

    // still failing, and no row is active any more (this one is `executing`): the keeper must not go idle
    const from = world.chain.calls.length
    assert.ok((await world.cycle()) >= 1, "a fill is still owed: the keeper must not go idle")
    // the reconcile stored the execution row (that write works) and its order patch failed again: still held
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.equal(world.db.row(row.id).status, "executing")

    failing = false
    assert.equal(await world.cycle(), 0, "once the fill is recorded nothing is owed and nothing is active")
    assert.equal(world.chain.fills.length, 1, "the order was executed a second time")
    assert.equal(world.db.tables.order_executions.length, 1)
    const stored = world.db.row(row.id)
    assert.equal(stored.status, "executed")
    assert.equal(stored.tx_hash, world.chain.fills[0].hash)
    assert.equal(world.db.tables.order_executions[0].tx_hash, world.chain.fills[0].hash)
    assert.equal(world.db.tables.order_executions[0].amount_out, "777", "the amounts are the chain's (the OrderExecuted event)")
    assert.equal(world.mod.stats.reconciled, 1)
    assert.equal(world.callsSince(from).some((c) => c.ids.includes(nonceOf(row))), false, "a held row was asked before it was reconciled")
    assert.ok(world.logs.some((l) => l.includes("Reconciled order") && l.includes("fill #1 is recorded (status executed)")))

    // and a third cycle changes nothing
    await world.cycle()
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.equal(world.chain.fills.length, 1)
  })

  test("the order_executions insert answers 500 (the order patch landed): recorded next cycle, once", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    let failing = true
    world.db.fail = (req) => (failing && isExecutionInsert(req) ? { status: 500 } : null)
    await world.cycle()
    assert.equal(world.db.tables.order_executions.length, 0)
    assert.equal(world.db.row(row.id).status, "executed")
    failing = false
    await world.cycle()
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.equal(world.chain.fills.length, 1)
  })

  test("the write THROWS (the network drops): it is not treated as a failed attempt, no infra miss is written, the fill is recorded next cycle", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    let failing = true
    world.db.fail = (req) => (failing && isFillPatch(req, row) ? "throw" : null)
    await world.cycle()
    const stored = world.db.row(row.id)
    assert.equal(stored.status, "executing")
    assert.equal(stored.last_infra_miss_at, undefined, "a confirmed fill was written down as an infra miss")
    assert.equal(world.logs.some((l) => l.includes("infra miss")), false)
    assert.equal(world.mod.stats.totalErrors, 0, "a confirmed fill counted as an execution error")
    failing = false
    await world.cycle()
    assert.equal(world.db.row(row.id).status, "executed")
    assert.equal(world.db.tables.order_executions.length, 1)
  })

  test("both writes fail for 30 cycles: the order stays held with NO limit, is never executed again, ops is told at 20; then it is recorded once", async () => {
    const row = makeRow(1)
    const other = makeRow(2)
    const world = await setup([row, other])
    world.chain.set(row, { ready: true })
    let failing = true
    world.db.fail = (req) => (failing && (isFillPatch(req, row) || isExecutionInsert(req)) ? { status: 503 } : null)
    for (let c = 0; c < 31; c++) await world.cycle()
    assert.equal(world.chain.fills.length, 1)
    assert.equal(world.db.tables.order_executions.length, 0)
    assert.equal(world.telegram.filter((t) => t.includes("reconcile-pending")).length, 1)
    assert.equal(world.telegram.filter((t) => t.includes("reconcile-unresolved")).length, 0, "a failing WRITE must never release the order")
    failing = false
    await world.cycle()
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.equal(world.db.row(row.id).status, "executed")
  })

  test("while an order is held, the stale-lock release and the expiry write leave it alone", async () => {
    const past = Math.floor(Date.parse("2026-11-30T00:00:00.000Z") / 1000)
    const row = makeRow(1)
    const overdue = makeRow(2, { expiry: past })
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    world.db.fail = (req) => (isFillPatch(req, row) ? { status: 503 } : null)
    await world.cycle()
    world.db.tables.orders.push(structuredClone(overdue))
    world.clock.now += 120_000 // the lock is now older than the stale-lock limit
    await world.cycle()
    const unlock = world.db.writes().filter((w) => /status=eq\.executing/.test(w.search)).at(-1)
    assert.ok(unlock.search.endsWith(`&id=not.in.(${row.id})`), unlock.search)
    const expire = world.db.writes().filter((w) => w.body?.status === "expired").at(-1)
    assert.ok(expire.search.endsWith(`&id=not.in.(${row.id})`), expire.search)
    assert.equal(world.db.row(row.id).status, "executing", "a held row was released by the stale-lock write")
  })

  test("a DCA chunk whose writes fail: the count and the status are the chain's, the chunk is recorded once and the next chunk is not blocked", async () => {
    const row = makeRow(1, { type: "dca" })
    const world = await setup([row], { env: { TERASWAP_API_URL: FAKE_API_URL } })
    world.chain.set(row, { ready: true })
    let failing = true
    world.db.fail = (req) => (failing && (isFillPatch(req, row) || isExecutionInsert(req)) ? { status: 503 } : null)
    await world.cycle()
    assert.equal(world.chain.fills.length, 1, world.logs.slice(-12).join("\n"))
    assert.equal(world.db.row(row.id).dca_executed, 0)
    failing = false
    await world.cycle()
    const stored = world.db.row(row.id)
    assert.equal(stored.dca_executed, 1)
    assert.equal(stored.status, "active")
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.equal(world.db.tables.order_executions[0].execution_number, 1)
    assert.equal(world.chain.fills.length, 1)
  })
})

describe("a transaction is sent and its receipt cannot be read (owner answer 4a)", () => {
  test("the receipt read fails: the miss is ADR-026's `receipt-unavailable` as before, the order is held, and the fill is recorded next cycle", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    world.chain.receiptUnavailable = true
    await world.cycle()
    assert.equal(world.chain.fills.length, 1)
    assert.ok(world.logs.some((l) => l.includes("infra miss (receipt-unavailable)")), "the path's own handling of an unreadable receipt changed")
    assert.equal(world.db.row(row.id).status, "active")
    assert.equal(world.db.row(row.id).consecutive_failures, 0)
    assert.ok(world.logs.some((l) => l.includes("the transaction's outcome could not be read")))

    world.chain.receiptUnavailable = false
    await world.cycle()
    assert.equal(world.chain.fills.length, 1, "a second transaction was sent while the first was unresolved")
    assert.equal(world.db.row(row.id).status, "executed")
    assert.equal(world.db.tables.order_executions.length, 1)
  })

  test("the transaction is still pending: the order is held 20 cycles (no second transaction), then released and ops is told once", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true, txPending: true })
    world.chain.receiptUnavailable = true
    await world.cycle()
    assert.equal(world.chain.fills.length, 1)
    // the executor already counted the nonce, as it would once the pending transaction lands; keep it ready
    // so that only the hold stops a second transaction
    world.chain.set(row, { ready: true })
    for (let c = 0; c < 19; c++) await world.cycle()
    assert.equal(world.chain.fills.length, 1, "a second transaction was sent while the first was pending")
    assert.equal(world.telegram.filter((t) => t.includes("reconcile-unresolved")).length, 0)
    await world.cycle() // the 20th cycle of the hold
    assert.equal(world.telegram.filter((t) => t.includes("reconcile-unresolved")).length, 1)
    assert.equal(world.mod.stats.reconcileUnresolved, 1)
    assert.equal(world.db.tables.order_executions.length, 0)
    await world.cycle() // released: the normal flow takes the row again
    assert.equal(world.chain.fills.length, 2)
  })

  test("the pending transaction lands inside the hold: recorded then", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true, txPending: true })
    world.chain.receiptUnavailable = true
    await world.cycle()
    for (let c = 0; c < 5; c++) await world.cycle()
    assert.equal(world.db.tables.order_executions.length, 0)
    world.chain.receipts.get(world.chain.fills[0].hash).pending = false
    await world.cycle()
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.equal(world.db.row(row.id).status, "executed")
    assert.equal(world.chain.fills.length, 1)
  })

  test("the receipt, read at last, says REVERTED: nothing is recorded, the order is released, the ladder did not move", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true, txReverts: true })
    world.chain.receiptUnavailable = true
    await world.cycle()
    world.chain.receiptUnavailable = false
    world.chain.set(row, { ready: false })
    await world.cycle()
    assert.ok(world.logs.some((l) => l.includes("reverted -- nothing to record, the order is released")))
    assert.equal(world.db.tables.order_executions.length, 0)
    assert.equal(world.db.row(row.id).status, "active")
    assert.equal(world.db.row(row.id).consecutive_failures, 0)
    assert.equal(world.mod.stats.reconciled, 0)
  })

  test("the chain cannot be read during the hold: the order stays held without using the hold up, and is recorded when the RPC is back", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    world.chain.receiptUnavailable = true
    await world.cycle()
    world.chain.fail = () => transportError()
    for (let c = 0; c < 40; c++) await world.cycle()
    assert.equal(world.telegram.filter((t) => t.includes("reconcile-unresolved")).length, 0, "an RPC outage released a held order")
    assert.equal(world.chain.fills.length, 1)
    world.chain.fail = () => null
    world.chain.receiptUnavailable = false
    await world.cycle()
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.equal(world.db.row(row.id).status, "executed")
  })
})

describe("what reconcile never does", () => {
  test("no row is held when every write lands (the common path is untouched)", async () => {
    const rows = [makeRow(1), makeRow(2)]
    const world = await setup(rows)
    for (const row of rows) world.chain.set(row, { ready: true })
    await world.cycle()
    assert.equal(world.db.tables.order_executions.length, 2)
    assert.equal(world.logs.some((l) => l.includes("held") && l.includes("next cycle records")), false)
    // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): BUT THE BOOT RECONCILE'S ONE READ OF THE MARKED ROWS
    // (`status=not.in.(active,executing)`, boot-marked-read.fixture.mjs), ONCE AT THE BOOT, WHICH HOLDS NO ROW
    assert.equal(world.db.requests.filter(isBootMarkedRead).length, 1)
    assert.equal(world.db.requests.some((r) => r.search.includes("not.in") && !isBootMarkedRead(r)), false)
    assert.equal(world.chain.calls.some((c) => c.kind === "logs"), false)
  })

  test("the writes after a fill carry no time limit (no AbortSignal reaches the fake database for them)", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    let slow = 0
    world.db.fail = (req) => (isFillPatch(req, row) || isExecutionInsert(req) ? (slow++, 150) : null) // each takes 150 ms
    await world.cycle()
    assert.equal(slow, 2)
    assert.equal(world.db.row(row.id).status, "executed")
    assert.equal(world.db.tables.order_executions.length, 1)
    assert.deepEqual(rowWrites(world, row).map((w) => w.body.status), ["executing", "executed"])
  })
})
