// [ADR-028 §4.5 / goal 150 details B.5] The ready list: order kept from cycle to cycle, never cleared by a
// read error, never held at the front by rows that are ready but do not execute.
//
// Run: node --test contracts/order-engine/executor/ready-queue.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { createReadyQueue } from "./ready-queue.js"

const rowsById = (ids) => new Map(ids.map((id) => [id, { id }]))
const batchIds = (q, ids, limit = 15, skip) => q.batch({ rowsById: rowsById(ids), limit, skip }).map((r) => r.id)

describe("createReadyQueue", () => {
  test("rows that answered true queue in the order given; a row already listed keeps its place", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b", "c"] })
    q.update({ ready: ["d", "b", "e"] })
    assert.deepEqual(q.ids(), ["a", "b", "c", "d", "e"])
    assert.equal(q.size, 5)
    assert.equal(q.has("c"), true)
  })

  test("a row that answered `not executable` leaves; a row with no answer stays", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b", "c"] })
    q.update({ notReady: ["b"] }) // a and c had no answer this cycle
    assert.deepEqual(q.ids(), ["a", "c"])
  })

  test("a row listed as both in one cycle ends up listed (asked twice, the later answer is true)", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a"], notReady: ["a"] })
    assert.deepEqual(q.ids(), ["a"])
  })

  // [goal 150b R4.1 / A114 S-4] CHANGED EXPECTATION: A ROW LEAVES AFTER TWO COMPLETE READS IN A ROW WITHOUT IT, NOT ONE
  // (b stays after its first absence). An incomplete read still removes nothing and does not count as a read.
  test("only COMPLETE reads remove a row for being absent, and only the SECOND in a row without it; an incomplete read removes nothing", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b", "c"] })
    q.update({ present: null }) // the read failed: nothing is known about absence
    assert.deepEqual(q.ids(), ["a", "b", "c"])
    q.update({ present: undefined })
    assert.deepEqual(q.ids(), ["a", "b", "c"])
    q.update({ present: new Set(["a", "c", "z"]) })
    assert.deepEqual(q.ids(), ["a", "b", "c"], "b: absent once, kept")
    q.update({ present: null }) // an incomplete read in between: not a read
    assert.deepEqual(q.ids(), ["a", "b", "c"])
    q.update({ present: new Set() })
    assert.deepEqual(q.ids(), ["a", "c"], "b: absent from two complete reads in a row; a and c: once")
    q.update({ present: new Set(["c"]) })
    assert.deepEqual(q.ids(), ["c"], "a: twice; c: present again")
    q.update({ present: new Set() })
    assert.deepEqual(q.ids(), ["c"], "c's earlier absence was ended by the read that held it")
    q.update({ present: new Set() })
    assert.deepEqual(q.ids(), [])
  })

  test("[goal 150b R4.1] answering ready again ends a row's absence", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a"] })
    q.update({ present: new Set() }) // absent once
    q.update({ ready: ["a"], present: new Set(["a"]) })
    q.update({ present: new Set() }) // absent once again, not twice
    assert.deepEqual(q.ids(), ["a"])
  })

  test("batch: the first `limit` listed rows whose fresh row was read; the others keep their place", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b", "c", "d", "e"] })
    assert.deepEqual(batchIds(q, ["a", "b", "c", "d", "e"], 3), ["a", "b", "c"])
    assert.deepEqual(batchIds(q, ["b", "d", "e"], 2), ["b", "d"], "a row that was not read this cycle is passed over, not removed")
    assert.deepEqual(q.ids(), ["a", "b", "c", "d", "e"])
  })

  test("batch: a skipped row (backoff, reconciliation) does not take one of the places and keeps its own", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b", "c", "d"] })
    assert.deepEqual(batchIds(q, ["a", "b", "c", "d"], 2, (row) => row.id === "a" || row.id === "c"), ["b", "d"])
    assert.deepEqual(q.ids(), ["a", "b", "c", "d"])
  })

  test("settle: executed rows and rows no longer executable leave; a row tried and not executed goes to the BACK", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b", "c", "d", "e", "f"] })
    q.settle({ attempted: ["a", "b", "c", "d"], filled: new Set(["a"]), notReady: new Set(["c"]) })
    assert.deepEqual(q.ids(), ["e", "f", "b", "d"])
  })

  test("settle: rows the path did not reach keep their place ahead of the rows it tried", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b", "c", "d"] })
    q.settle({ attempted: ["a", "b"] })
    assert.deepEqual(q.ids(), ["c", "d", "a", "b"])
  })

  test("settle: when the path stopped the whole cycle at a row (gas above the ceiling), that row and every row after it keep their place", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b", "c", "d", "e"] })
    q.settle({ attempted: ["a", "b", "c"], filled: new Set(["a"]), stoppedAt: "b" })
    assert.deepEqual(q.ids(), ["b", "c", "d", "e"])
    q.settle({ attempted: ["b"], stoppedAt: "b" })
    assert.deepEqual(q.ids(), ["b", "c", "d", "e"])
  })

  test("settle ignores an id that is not listed (it was removed while the path ran)", () => {
    const q = createReadyQueue()
    q.update({ ready: ["a", "b"] })
    q.remove("a")
    q.settle({ attempted: ["a", "b", "zz"] })
    assert.deepEqual(q.ids(), ["b"])
  })

  test("rows that are ready but never execute cannot hold the front: an honest row behind N of them is reached within ceil((N + 1) / limit) cycles", () => {
    for (const stuckCount of [1, 15, 16, 100, 1_000]) {
      const q = createReadyQueue()
      const stuck = Array.from({ length: stuckCount }, (_, i) => `stuck-${i}`)
      q.update({ ready: [...stuck, "honest"] })
      const all = [...stuck, "honest"]
      let cycles = 0
      for (;;) {
        cycles++
        const taken = batchIds(q, all, 15)
        if (taken.includes("honest")) break
        q.settle({ attempted: taken }) // none executed
        assert.ok(cycles < 10_000)
      }
      assert.equal(cycles, Math.ceil((stuckCount + 1) / 15), `${stuckCount} stuck rows`)
    }
  })
})
