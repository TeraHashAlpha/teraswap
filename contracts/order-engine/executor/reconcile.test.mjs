// [ADR-028 §4.7 / goal 150 details B.6] Reconciling one owed fill from the chain: recorded exactly once,
// from what the chain says, with no limit on how long the writes take.
//
// Run: node --test contracts/order-engine/executor/reconcile.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { encodeAbiParameters, encodeEventTopics } from "viem"

import { RECONCILE_FILL, RECONCILE_MAX_CYCLES, RECONCILE_RECEIPT, createReconcileList, reconcileEntry } from "./reconcile.js"
import { ORDER_EXECUTED_EVENT } from "./record-execution.js"

const EXEC = "0x686b4f812291F4De238E59ED00BA6dD6129e60a0"
const OTHER = "0x00000000000000000000000000000000000000ee"
const TX = `0x${"ab".repeat(32)}`
const ORDER_HASH = `0x${"cd".repeat(32)}`
const OWNER = "0x00000000000000000000000000000000000000a1"
const AT = "2026-12-01T00:00:30.000Z"

const fillLog = ({ address = EXEC, tx = TX, orderHash = ORDER_HASH, amountIn = 1_000_000n, amountOut = 777n, fee = 4n, orderType = 0, block = 50n } = {}) => ({
  address,
  blockNumber: block,
  transactionHash: tx,
  logIndex: 0,
  topics: encodeEventTopics({ abi: [ORDER_EXECUTED_EVENT], eventName: "OrderExecuted", args: { orderHash, owner: OWNER, orderType } }),
  data: encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [OWNER, OWNER, amountIn, amountOut, fee]),
})
const receipt = (over = {}) => ({ status: "success", transactionHash: TX, blockNumber: 50n, gasUsed: 210_000n, logs: [fillLog()], ...over })
const limitRow = (over = {}) => ({ id: "order-1", order_type: "limit", status: "executing", amount_in: "1000000", dca_total: 1, dca_executed: 0, ...over })
const dcaRow = (over = {}) => ({ id: "order-1", order_type: "dca", status: "executing", amount_in: "4000000", dca_total: 4, dca_executed: 1, ...over })
const entryOf = (over = {}) => ({ orderId: "order-1", txHash: TX, kind: RECONCILE_FILL, execAddress: EXEC, atIso: AT, cycles: 0, nextBestOut: null, nextBestSource: null, ...over })

/** Deps that record what was read and written; each can be overridden. */
function world({ row = limitRow(), rcpt = receipt(), logs, dcaCount = 2 } = {}) {
  const w = { reads: [], inserted: [], patches: [], row, rcpt, logs, dcaCount }
  w.deps = {
    fetchRow: async (id) => (w.reads.push(`row:${id}`), w.row),
    getReceipt: async (hash) => (w.reads.push(`receipt:${hash}`), w.rcpt),
    getOrderExecutedLogs: async (q) => (w.reads.push(`logs:${q.address}:${q.orderHash}:${q.blockNumber}`), w.logs ?? (w.rcpt ? w.rcpt.logs : [])),
    readDcaExecutions: async (q) => (w.reads.push(`count:${q.address}:${q.orderHash}`), BigInt(w.dcaCount)),
    recordExecution: async (r) => {
      if (w.inserted.some((x) => x.tx_hash === r.tx_hash)) return { recorded: false, reason: "duplicate" }
      w.inserted.push(r)
      return { recorded: true }
    },
    patchOrder: async (id, patch) => (w.patches.push({ id, patch }), { ok: true }),
  }
  return w
}

describe("createReconcileList", () => {
  test("one entry per order, with a cycle count of 0; remove, has, ids, size", () => {
    const list = createReconcileList()
    assert.equal(list.size, 0)
    list.add({ orderId: "a", txHash: TX, kind: RECONCILE_FILL, execAddress: EXEC, atIso: AT })
    list.add({ orderId: "b", txHash: TX, kind: RECONCILE_RECEIPT, execAddress: EXEC, atIso: AT })
    assert.deepEqual(list.ids(), ["a", "b"])
    assert.equal(list.entries()[0].cycles, 0)
    assert.equal(list.has("a"), true)
    list.add({ orderId: "a", txHash: `0x${"11".repeat(32)}`, kind: RECONCILE_RECEIPT, execAddress: EXEC, atIso: AT })
    assert.equal(list.size, 2, "a second transaction for the same order replaces the first entry")
    list.remove("a")
    assert.deepEqual(list.ids(), ["b"])
    assert.equal(RECONCILE_MAX_CYCLES, 20)
  })
})

describe("reconcileEntry: what the chain says is recorded, exactly once", () => {
  test("a limit fill: the chain is read (row, receipt, the order hash's events in that block), then the row and the order are written", async () => {
    const w = world()
    const res = await reconcileEntry(entryOf(), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 1, status: "executed" })
    assert.deepEqual(w.reads, ["row:order-1", `receipt:${TX}`, `logs:${EXEC}:${ORDER_HASH}:50`])
    assert.equal(w.inserted.length, 1)
    assert.deepEqual(
      { order_id: w.inserted[0].order_id, n: w.inserted[0].execution_number, tx: w.inserted[0].tx_hash, in: w.inserted[0].amount_in, out: w.inserted[0].amount_out, fee: w.inserted[0].fee_amount, gas: w.inserted[0].gas_used, status: w.inserted[0].status },
      { order_id: "order-1", n: 1, tx: TX, in: "1000000", out: "777", fee: "4", gas: "210000", status: "confirmed" },
    )
    assert.equal(w.patches.length, 1)
    assert.deepEqual(w.patches[0].patch, { status: "executed", tx_hash: TX, updated_at: AT, consecutive_failures: 0, executed_at: AT })
  })

  test("run again for the same transaction: no second row, the same order patch (idempotent)", async () => {
    const w = world()
    await reconcileEntry(entryOf(), w.deps)
    const again = await reconcileEntry(entryOf(), w.deps)
    assert.equal(again.outcome, "recorded")
    assert.equal(w.inserted.length, 1)
    assert.deepEqual(w.patches[1].patch, w.patches[0].patch)
  })

  test("a DCA chunk: the count and the status come from the executor's dcaExecutions, not from the row", async () => {
    const w = world({ row: dcaRow({ dca_executed: 0 }), dcaCount: 3 })
    const res = await reconcileEntry(entryOf(), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 3, status: "active" })
    assert.equal(w.inserted[0].execution_number, 3)
    assert.deepEqual(w.patches[0].patch, { status: "active", tx_hash: TX, updated_at: AT, consecutive_failures: 0, dca_executed: 3, dca_last_exec: AT })
    assert.equal(w.reads.at(-1), `count:${EXEC}:${ORDER_HASH}`)
  })

  test("the last DCA chunk completes the order", async () => {
    const w = world({ row: dcaRow(), dcaCount: 4 })
    const res = await reconcileEntry(entryOf(), w.deps)
    assert.equal(res.status, "executed")
    assert.equal(w.patches[0].patch.dca_executed, 4)
    assert.equal(w.patches[0].patch.executed_at, AT)
  })

  test("the telemetry the live path had (next best quote) is kept on the row", async () => {
    const w = world()
    await reconcileEntry(entryOf({ nextBestOut: "770", nextBestSource: "odos" }), w.deps)
    assert.equal(w.inserted[0].next_best_out, "770")
    assert.equal(w.inserted[0].next_best_source, "odos")
  })
})

describe("reconcileEntry: nothing is recorded that the chain does not say", () => {
  test("the transaction reverted: released, nothing written", async () => {
    const w = world({ rcpt: receipt({ status: "reverted", logs: [] }) })
    assert.deepEqual(await reconcileEntry(entryOf({ kind: RECONCILE_RECEIPT }), w.deps), { done: true, outcome: "reverted" })
    assert.equal(w.inserted.length + w.patches.length, 0)
  })

  test("no receipt yet: the order stays held, for 20 cycles, then it is released as unresolved", async () => {
    const w = world({ rcpt: null })
    const entry = entryOf({ kind: RECONCILE_RECEIPT })
    for (let i = 1; i < RECONCILE_MAX_CYCLES; i++) {
      assert.deepEqual(await reconcileEntry(entry, w.deps), { done: false, outcome: "pending" }, `cycle ${i}`)
    }
    assert.deepEqual(await reconcileEntry(entry, w.deps), { done: true, outcome: "unresolved" })
    assert.equal(w.inserted.length + w.patches.length, 0)
  })

  test("the receipt appears on a later cycle: recorded then", async () => {
    const w = world({ rcpt: null })
    const entry = entryOf({ kind: RECONCILE_RECEIPT })
    await reconcileEntry(entry, w.deps)
    await reconcileEntry(entry, w.deps)
    w.rcpt = receipt()
    assert.equal((await reconcileEntry(entry, w.deps)).outcome, "recorded")
    assert.equal(w.inserted.length, 1)
  })

  test("a successful transaction with no OrderExecuted of OUR executor in it is not a fill", async () => {
    const w = world({ rcpt: receipt({ logs: [fillLog({ address: OTHER })] }) })
    assert.deepEqual(await reconcileEntry(entryOf(), w.deps), { done: false, outcome: "pending" })
    assert.equal(w.inserted.length + w.patches.length, 0)
  })

  test("the executor's events for that order hash in that block do not hold this transaction: not recorded", async () => {
    const cases = { "no log": [], "another transaction's log": [fillLog({ tx: `0x${"99".repeat(32)}` })], "not a list": "junk", "nothing": null }
    for (const [name, logs] of Object.entries(cases)) {
      const w = world()
      w.deps.getOrderExecutedLogs = async () => logs
      assert.deepEqual(await reconcileEntry(entryOf(), w.deps), { done: false, outcome: "pending" }, name)
      assert.equal(w.inserted.length + w.patches.length, 0)
    }
  })

  test("a DCA whose on-chain count is 0 or not a number is not recorded", async () => {
    for (const dcaCount of [0, -1]) {
      const w = world({ row: dcaRow(), dcaCount })
      assert.equal((await reconcileEntry(entryOf(), w.deps)).outcome, "pending")
      assert.equal(w.inserted.length + w.patches.length, 0)
    }
  })

  test("the order row is gone: released", async () => {
    const w = world({ row: null })
    assert.deepEqual(await reconcileEntry(entryOf(), w.deps), { done: true, outcome: "gone" })
    assert.deepEqual(w.reads, ["row:order-1"])
  })
})

describe("reconcileEntry: an error loses nothing and writes nothing wrong", () => {
  const boom = async () => {
    throw new Error("fetch failed")
  }

  test("the row, the receipt, the events or the count cannot be read: the entry stays, nothing is written, the hold count does not move", async () => {
    for (const broken of ["fetchRow", "getReceipt", "getOrderExecutedLogs", "readDcaExecutions"]) {
      const w = world({ row: dcaRow() })
      w.deps[broken] = boom
      const entry = entryOf()
      for (let i = 0; i < 50; i++) assert.deepEqual(await reconcileEntry(entry, w.deps), { done: false, outcome: "unreadable" }, broken)
      assert.equal(entry.cycles, 0, `${broken}: a read error used up the hold`)
      assert.equal(w.inserted.length + w.patches.length, 0)
    }
  })

  test("the row insert is refused or throws: nothing else is written, the entry stays, with no limit", async () => {
    for (const recordExecution of [async () => ({ recorded: false, error: "HTTP 503" }), boom, async () => null]) {
      const w = world()
      w.deps.recordExecution = recordExecution
      const entry = entryOf()
      for (let i = 0; i < 100; i++) assert.deepEqual(await reconcileEntry(entry, w.deps), { done: false, outcome: "write-failed" })
      assert.equal(w.patches.length, 0, "the order was patched although its execution row is not stored")
      assert.equal(entry.cycles, 0)
    }
  })

  test("the order patch is refused or throws: the entry stays; when it lands the fill is still recorded once", async () => {
    for (const failing of [async () => ({ ok: false }), boom, async () => null]) {
      const w = world()
      const good = w.deps.patchOrder
      w.deps.patchOrder = failing
      const entry = entryOf()
      for (let i = 0; i < 30; i++) assert.deepEqual(await reconcileEntry(entry, w.deps), { done: false, outcome: "write-failed" })
      w.deps.patchOrder = good
      assert.equal((await reconcileEntry(entry, w.deps)).outcome, "recorded")
      assert.equal(w.inserted.length, 1, "the fill was recorded more than once across the retries")
      assert.equal(w.patches.length, 1)
    }
  })

  test("a row already stored by an earlier try (duplicate) counts as stored", async () => {
    const w = world()
    w.deps.recordExecution = async () => ({ recorded: false, reason: "duplicate" })
    assert.equal((await reconcileEntry(entryOf(), w.deps)).outcome, "recorded")
    assert.equal(w.patches.length, 1)
  })
})

// [goal 168d R3-1, audit A123c] A Split DCA leg's boot-found fill: `numberAtBlock` (numbered by the executor's count AT
// the receipt's block, less this order's fills later in that block; a read the node cannot serve holds it) and
// `recount` (the last fill a boot path found: the latest count beyond the row after it keeps the row `executing`).
describe("[168d R3-1] reconcileEntry: numberAtBlock and recount", () => {
  /** Counts by block: `atBlock` answers a read at a block, `latest` a read without one. */
  function legWorld({ dcaExecuted = 1, atBlock = 2, latest = 2, logs } = {}) {
    const w = world({ row: dcaRow({ dca_executed: dcaExecuted }), logs })
    w.deps.readDcaExecutions = async (q) => {
      w.reads[w.reads.length] = q.blockNumber === undefined ? "count:latest" : `count:at:${q.blockNumber}`
      return BigInt(q.blockNumber === undefined ? latest : atBlock)
    }
    return w
  }

  test("numbered by the count at its block, never by the latest count", async () => {
    const w = legWorld({ atBlock: 2, latest: 3 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true }), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 2, status: "active" })
    assert.deepEqual(w.reads.filter((r) => r.startsWith("count")), ["count:at:50"], "one read, at the receipt's block")
    assert.equal(w.inserted[0].execution_number, 2)
  })

  test("a later fill of the same order in that block (never on the V3 executor; a node answering so): its own place", async () => {
    const later = { ...fillLog({ tx: `0x${"ef".repeat(32)}` }), logIndex: 3 }
    const mine = { ...fillLog(), logIndex: 1 }
    const w = legWorld({ atBlock: 3, latest: 3, logs: [mine, later] })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true }), w.deps)
    assert.equal(res.executionNumber, 2, "the count at the block (3) less the 1 later in it")
  })

  // [goal 168e R4-4, audit A123d] CHANGED EXPECTATION: A NODE THAT CANNOT SERVE THE STATE AT THAT BLOCK NO LONGER HOLDS THE
  // FILL ("unreadable" for good on a node without archive state, where origin/main records it): ONE FILL BEHIND, IT IS
  // NUMBERED BY THE COUNT NOW (#2), AS ORIGIN/MAIN DOES
  test("the node cannot serve the state at that block, the chain one fill beyond the row: numbered by the count now (#2), as origin/main", async () => {
    const w = legWorld()
    w.deps.readDcaExecutions = async (q) => {
      w.reads[w.reads.length] = q.blockNumber === undefined ? "count:latest" : `count:at:${q.blockNumber}`
      if (q.blockNumber !== undefined) throw new Error("missing trie node")
      return 2n
    }
    const res = await reconcileEntry(entryOf({ numberAtBlock: true }), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 2, status: "active", numberedNow: true })
    assert.deepEqual(w.reads.filter((r) => r.startsWith("count")), ["count:at:50", "count:latest"], "the block's first, then the count now")
    assert.equal(w.inserted[0].execution_number, 2)
    assert.equal(w.patches[0].patch.dca_executed, 2)
  })

  test("a fill the row counts already: its execution row written, the row never patched back", async () => {
    const w = legWorld({ dcaExecuted: 3, atBlock: 2, latest: 3 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true }), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 2, status: null, counted: true })
    assert.equal(w.inserted[0].execution_number, 2)
    assert.equal(w.patches.length, 0)
  })

  test("recount: the latest count beyond the row after this fill keeps the row executing (and its lock), with chainAhead and the row", async () => {
    const w = legWorld({ atBlock: 2, latest: 4 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true, recount: true }), w.deps)
    assert.equal(res.outcome, "recorded")
    assert.equal(res.executionNumber, 2)
    assert.equal(res.status, "executing")
    assert.equal(res.chainAhead, 4)
    assert.equal(res.row.dca_executed, 2)
    assert.equal(res.row.tx_hash, TX)
    assert.equal(w.patches[0].patch.status, "executing")
    assert.equal(Object.hasOwn(w.patches[0].patch, "updated_at"), false, "the lock kept")
  })

  test("recount: the latest count equal to the row after it: released as before, no chainAhead", async () => {
    const w = legWorld({ atBlock: 2, latest: 2 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true, recount: true }), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 2, status: "active" })
  })

  test("recount on a fill with its own number (a search's): the count read for it is the one compared", async () => {
    const w = legWorld({ dcaExecuted: 1, latest: 4 })
    const res = await reconcileEntry(entryOf({ executionNumber: 3, recount: true }), w.deps)
    assert.equal(res.executionNumber, 3)
    assert.equal(res.chainAhead, 4)
    assert.equal(res.status, "executing")
    assert.deepEqual(w.reads.filter((r) => r.startsWith("count")), ["count:latest"], "one count read")
  })

  test("recount on a counted fill: no patch, chainAhead against the row's own count", async () => {
    const w = legWorld({ dcaExecuted: 3, atBlock: 2, latest: 5 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true, recount: true }), w.deps)
    assert.equal(res.counted, true)
    assert.equal(res.chainAhead, 5)
    assert.equal(res.row.dca_executed, 3)
    assert.equal(w.patches.length, 0)
  })

  test("recount ignored on a held fill (`hold`: more found fills follow) and on the order's last fill", async () => {
    let w = legWorld({ atBlock: 2, latest: 4 })
    let res = await reconcileEntry(entryOf({ numberAtBlock: true, recount: true, hold: true }), w.deps)
    assert.equal(res.chainAhead, undefined)
    assert.equal(res.status, "executing")
    w = legWorld({ atBlock: 4, latest: 4 })
    w.row.dca_total = 4
    res = await reconcileEntry(entryOf({ numberAtBlock: true, recount: true }), w.deps)
    assert.equal(res.status, "executed")
    assert.equal(res.chainAhead, undefined)
  })

  test("without either flag: the count read when the write lands, as on origin/main", async () => {
    const w = legWorld({ atBlock: 2, latest: 3 })
    const res = await reconcileEntry(entryOf(), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 3, status: "active" })
    assert.deepEqual(w.reads.filter((r) => r.startsWith("count")), ["count:latest"])
  })
})

// [goal 168e R4-4, audit A123d] The count at the fill's block is an improvement when the node serves it, never a
// requirement: when that read fails (or answers no whole number above 0), the count now decides.
describe("[168e R4-4] reconcileEntry: numberAtBlock on a node that cannot serve the fill's block", () => {
  /** The read at a block refused (`at`: "throw", or a value it answers), the count now `latest` (or "throw"). */
  function prunedWorld({ dcaExecuted = 1, latest = 2, at = "throw", txHash } = {}) {
    const w = world({ row: dcaRow({ dca_executed: dcaExecuted, ...(txHash ? { tx_hash: txHash } : {}) }) })
    w.deps.readDcaExecutions = async (q) => {
      w.reads[w.reads.length] = q.blockNumber === undefined ? "count:latest" : `count:at:${q.blockNumber}`
      const v = q.blockNumber === undefined ? latest : at
      if (v === "throw") throw new Error("missing trie node")
      return BigInt(v)
    }
    return w
  }

  test("a block answering 0 (a node with no state there that does not say so): the count now, as for a refusal", async () => {
    const w = prunedWorld({ at: 0 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true }), w.deps)
    assert.equal(res.executionNumber, 2)
    assert.equal(res.numberedNow, true)
  })

  test("the fill is the row's own last recorded one: the row's number, counted, the row never patched", async () => {
    const w = prunedWorld({ dcaExecuted: 1, latest: 2, txHash: TX })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true }), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 1, status: null, counted: true, numberedNow: true })
    assert.equal(w.inserted[0].execution_number, 1)
    assert.equal(w.patches.length, 0)
  })

  test("the chain two or more fills beyond the row: moved, nothing written (a leg boot search takes the row)", async () => {
    const w = prunedWorld({ dcaExecuted: 1, latest: 3 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true, recount: true }), w.deps)
    assert.equal(res.done, false)
    assert.equal(res.outcome, "moved")
    assert.equal(res.chainCount, 3)
    assert.equal(res.row.id, "order-1")
    assert.equal(res.blockNumber, 50n)
    assert.equal(res.logIndex, 0)
    assert.equal(w.inserted.length, 0)
    assert.equal(w.patches.length, 0)
  })

  test("numberIfUnread (the give-up's): that number (the boot's count, origin/main's), never one the row counts, never above the count now", async () => {
    let w = prunedWorld({ dcaExecuted: 1, latest: 4 })
    let res = await reconcileEntry(entryOf({ numberAtBlock: true, numberIfUnread: 3 }), w.deps)
    assert.equal(res.executionNumber, 3, "the boot's count, not the count now (4: a fill made since)")
    assert.equal(res.numberedNow, true)
    w = prunedWorld({ dcaExecuted: 1, latest: 3 })
    res = await reconcileEntry(entryOf({ numberAtBlock: true, numberIfUnread: 2, hold: true, rest: [{ txHash: `0x${"ef".repeat(32)}` }] }), w.deps)
    assert.equal(res.executionNumber, 2, "the first boot's fill, before the latest")
    assert.equal(res.status, "executing", "held for the one after it")
    for (const [row, n, latest] of [[2, 2, 3], [2, 1, 3], [1, 4, 3], [1, 0, 3]]) {
      w = prunedWorld({ dcaExecuted: row, latest })
      res = await reconcileEntry(entryOf({ numberAtBlock: true, numberIfUnread: n }), w.deps)
      assert.deepEqual(res, { done: false, outcome: "pending" }, `row ${row}, number ${n}, count now ${latest}: never written`)
      assert.equal(w.inserted.length, 0)
    }
  })

  test("the count now refused too: unreadable, nothing written; read again next cycle", async () => {
    const w = prunedWorld({ latest: "throw" })
    assert.deepEqual(await reconcileEntry(entryOf({ numberAtBlock: true }), w.deps), { done: false, outcome: "unreadable" })
    assert.equal(w.inserted.length, 0)
    assert.equal(w.patches.length, 0)
  })

  test("recount: the count now read once, compared with the row after this fill", async () => {
    const w = prunedWorld({ dcaExecuted: 1, latest: 2 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true, recount: true }), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 2, status: "active", numberedNow: true })
    assert.deepEqual(w.reads.filter((r) => r.startsWith("count")), ["count:at:50", "count:latest"])
  })

  test("the block's state served: its count, never the count now (unchanged from dc887eba)", async () => {
    const w = prunedWorld({ dcaExecuted: 1, latest: 3, at: 2 })
    const res = await reconcileEntry(entryOf({ numberAtBlock: true }), w.deps)
    assert.deepEqual(res, { done: true, outcome: "recorded", executionNumber: 2, status: "active" })
    assert.deepEqual(w.reads.filter((r) => r.startsWith("count")), ["count:at:50"])
  })
})
