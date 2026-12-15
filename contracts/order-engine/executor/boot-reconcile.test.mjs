// [goal 150b R3.5 / audit A114 S-1] boot-reconcile.js: the rows a previous process left `executing` are looked up on
// the chain before anything can unlock them. The decisions, with every read injected.
//
// Run: node --test contracts/order-engine/executor/boot-reconcile.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { BOOT_LOG_CHUNK, BOOT_LOG_CHUNKS_PER_CYCLE, BOOT_LOOKBACK_MARGIN_S, MIN_BLOCK_TIME_S, createBootReconcile } from "./boot-reconcile.js"
import { RECONCILE_MAX_CYCLES } from "./reconcile.js"

const EXEC = "0x686b4f812291F4De238E59ED00BA6dD6129e60a0"
const hash = (n) => `0x${n.toString(16).padStart(64, "0")}`
const NOW = 1_800_000_000
const row = (n, lockAgoS = 30) => ({ id: `row-${n}`, updated_at: new Date((NOW - lockAgoS) * 1000).toISOString(), order_data: { n } })
const log = (n, block, tx = `0xtx${n}-${block}`) => ({ address: EXEC, topics: ["0xevent", hash(n)], blockNumber: BigInt(block), transactionHash: tx })

/** A chain: `latest`, `logs` (all of them), `pending` transactions of ours; `fail(kind)` may throw. */
function deps({ rows = [], latest = 100_000n, logs = [], pending = 0, fail = () => {} } = {}) {
  const calls = { getLogs: [], readExecuting: 0 }
  const d = {
    readExecuting: async () => {
      calls.readExecuting++
      fail("read")
      return rows
    },
    target: (r) => (r.order_data ? { orderHash: hash(r.order_data.n), address: EXEC } : null),
    getBlockNumber: async () => {
      fail("block")
      return d.latest
    },
    getLogs: async ({ address, orderHashes, fromBlock, toBlock }) => {
      calls.getLogs.push({ fromBlock, toBlock, n: orderHashes.length })
      fail("logs", { fromBlock, toBlock })
      return d.logs.filter((lg) => lg.address === address && orderHashes.includes(lg.topics[1]) && lg.blockNumber >= fromBlock && lg.blockNumber <= toBlock)
    },
    pendingTransactions: async () => {
      fail("pending")
      return d.pending
    },
    nowSec: () => NOW,
    latest,
    logs,
    pending,
    calls,
  }
  return d
}

describe("the rows left executing, before any unlock", () => {
  test("no row executing: done at the first step, nothing held", async () => {
    const b = createBootReconcile({ chainId: 8453 })
    assert.equal(b.heldIds(), null, "before the read: nothing may be unlocked")
    const r = await b.step(deps())
    assert.deepEqual(r, { fills: [], released: [], readErrors: 0, outcome: "done" })
    assert.equal(b.done(), true)
    assert.deepEqual([...b.heldIds()], [])
  })

  test("the read fails: nothing may be unlocked (heldIds null), a read error, tried again next step", async () => {
    const b = createBootReconcile({ chainId: 8453 })
    let failing = true
    const d = deps({ rows: [row(1)], logs: [log(1, 99_990)], fail: (k) => { if (failing && k === "read") throw new Error("503") } })
    const r1 = await b.step(d)
    assert.equal(r1.outcome, "error")
    assert.equal(r1.readErrors, 1)
    assert.equal(b.heldIds(), null)
    failing = false
    const r2 = await b.step(d)
    // [goal 168d R3-1] CHANGED EXPECTATION: EACH FILL CARRIES ITS BLOCK (AND ITS LOG INDEX WHEN THE LOG HAS ONE)
    assert.deepEqual(r2.fills, [{ orderId: "row-1", txHash: "0xtx1-99990", execAddress: EXEC, blockNumber: 99990n }])
    assert.equal(r2.outcome, "done")
  })

  test("a fill on the chain: handed to the reconcile list, the latest one of that order; a row with none, no transaction pending: released", async () => {
    const b = createBootReconcile({ chainId: 8453 })
    // locked 30 s ago on Base: the events are read from ~315 blocks back (30 s + the 600 s margin, at 2 s a block)
    const d = deps({ rows: [row(1), row(2), row(3)], logs: [log(1, 99_900), log(1, 99_950), log(9, 99_960)] })
    const r = await b.step(d)
    // [goal 168d R3-1] CHANGED EXPECTATION: EACH FILL CARRIES ITS BLOCK (AND ITS LOG INDEX WHEN THE LOG HAS ONE)
    assert.deepEqual(r.fills, [{ orderId: "row-1", txHash: "0xtx1-99950", execAddress: EXEC, blockNumber: 99950n }])
    assert.deepEqual(r.released.sort(), ["row-2", "row-3"])
    assert.equal(r.outcome, "done")
  })

  test("a row with no usable order_data: released at once (the path cannot have sent it)", async () => {
    const b = createBootReconcile({ chainId: 8453 })
    const r = await b.step(deps({ rows: [{ id: "x", updated_at: new Date(NOW * 1000).toISOString(), order_data: null }] }))
    assert.deepEqual(r, { fills: [], released: ["x"], readErrors: 0, outcome: "done" })
  })

  test("a transaction of ours is still pending: the rows stay held; the next blocks are read until its fill appears", async () => {
    const b = createBootReconcile({ chainId: 8453 })
    const d = deps({ rows: [row(1)], pending: 1 })
    const r1 = await b.step(d)
    assert.equal(r1.outcome, "waiting")
    assert.deepEqual([...b.heldIds()], ["row-1"])
    // the transaction is mined in a new block
    d.latest = 100_010n
    d.logs.push(log(1, 100_005))
    d.pending = 0
    const r2 = await b.step(d)
    // [goal 168d R3-1] CHANGED EXPECTATION: EACH FILL CARRIES ITS BLOCK (AND ITS LOG INDEX WHEN THE LOG HAS ONE)
    assert.deepEqual(r2.fills, [{ orderId: "row-1", txHash: "0xtx1-100005", execAddress: EXEC, blockNumber: 100005n }])
    assert.equal(r2.outcome, "done")
    // the second pass read only the new blocks
    const last = d.calls.getLogs.at(-1)
    assert.deepEqual([last.fromBlock, last.toBlock], [100_001n, 100_010n])
  })

  test("the range: from the earliest lock minus the margin, at the chain's shortest block time, to the latest block", async () => {
    for (const [chainId, blockTime] of Object.entries(MIN_BLOCK_TIME_S)) {
      const b = createBootReconcile({ chainId: Number(chainId), chunk: 10_000_000 })
      const d = deps({ rows: [row(1, 3_000), row(2, 60)], latest: 50_000_000n })
      await b.step(d)
      const want = 50_000_000n - BigInt(Math.ceil((3_000 + BOOT_LOOKBACK_MARGIN_S) / blockTime))
      assert.equal(d.calls.getLogs[0].fromBlock, want, `chain ${chainId}`)
      assert.equal(d.calls.getLogs.at(-1).toBlock, 50_000_000n)
    }
  })

  test(`a long range: ${BOOT_LOG_CHUNK} blocks per call, ${BOOT_LOG_CHUNKS_PER_CYCLE} calls per step, continued next step from where it stopped`, async () => {
    const b = createBootReconcile({ chainId: 42161 })
    const ago = 86_400 // a day on Arbitrum at 0.25 s: ~348,000 blocks
    const d = deps({ rows: [row(1, ago)], latest: 10_000_000n, logs: [log(1, 10_000_000 - 4 * 86_400 + 100)] })
    const r1 = await b.step(d)
    assert.equal(r1.outcome, "pending")
    assert.equal(d.calls.getLogs.length, BOOT_LOG_CHUNKS_PER_CYCLE)
    assert.deepEqual([...b.heldIds()], ["row-1"])
    let steps = 1
    let r = r1
    while (r.outcome === "pending" && steps < 10) {
      r = await b.step(d)
      steps++
    }
    assert.equal(r.outcome, "done")
    assert.equal(r.fills.length, 1)
    // contiguous, without a gap or an overlap
    const ranges = d.calls.getLogs.map((c) => [c.fromBlock, c.toBlock])
    for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i][0], ranges[i - 1][1] + 1n)
    for (const [from, to] of ranges) assert.ok(to - from + 1n <= BigInt(BOOT_LOG_CHUNK))
  })

  test("a chunk the provider refuses is asked once more at half its size; refused again: the step stops there, held, a read error", async () => {
    const b = createBootReconcile({ chainId: 8453, chunk: 1_000 })
    let refuseBig = true
    let refuseAll = false
    const d = deps({ rows: [row(1, 1_000)], latest: 100_000n, logs: [log(1, 99_500)], fail: (k, range) => {
      if (k !== "logs") return
      if (refuseAll) throw new Error("down")
      if (refuseBig && range.toBlock - range.fromBlock + 1n > 500n) throw new Error("range too large")
    } })
    const r1 = await b.step(d)
    assert.ok(r1.readErrors >= 1)
    assert.equal(r1.outcome, "done", "the halved chunks answered")
    assert.equal(r1.fills.length, 1)

    const b2 = createBootReconcile({ chainId: 8453 })
    refuseAll = true
    const r2 = await b2.step(d)
    assert.equal(r2.outcome, "error")
    assert.equal(r2.readErrors, 2)
    assert.deepEqual([...b2.heldIds()], ["row-1"])
    refuseAll = false
    refuseBig = false
    assert.equal((await b2.step(d)).fills.length, 1)
  })

  test(`given up after ${RECONCILE_MAX_CYCLES} steps that could not finish: every row still held is released, outcome unresolved`, async () => {
    const b = createBootReconcile({ chainId: 8453 })
    const d = deps({ rows: [row(1), row(2)], fail: (k) => { if (k === "logs") throw new Error("down") } })
    let r
    for (let i = 0; i < RECONCILE_MAX_CYCLES; i++) r = await b.step(d)
    assert.equal(r.outcome, "unresolved")
    assert.deepEqual(r.released.sort(), ["row-1", "row-2"])
    assert.equal(b.done(), true)
    assert.deepEqual((await b.step(d)).outcome, "done")
  })

  test("the read never succeeds: given up too (heldIds no longer null)", async () => {
    const b = createBootReconcile({ chainId: 8453, maxCycles: 3 })
    const d = deps({ fail: (k) => { if (k === "read") throw new Error("down") } })
    for (let i = 0; i < 2; i++) assert.equal((await b.step(d)).outcome, "error")
    assert.equal(b.heldIds(), null)
    assert.equal((await b.step(d)).outcome, "unresolved")
    assert.deepEqual([...b.heldIds()], [])
  })
})
