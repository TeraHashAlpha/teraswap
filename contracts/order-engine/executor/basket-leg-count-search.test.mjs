// [goal 168d R3-1] leg-chain-count.js createCountSearch: the fills of an order made after its row's last recorded fill,
// found with no ranged log read (the executor's count at a block, bisected, and one block's log), each numbered by the
// count at its own block (its place on the chain). A fake chain: one order's fills at given blocks.
//   C1 two fills after the row's: both, in chain order, each under the count at its block;
//   C2 none after it: found, no fill (the row equals the chain);
//   C3 a fill in the block right after the row's, and one in the latest block itself;
//   C4 the read budget: `pending`, the next step goes on from where it stopped, same result, fewer reads than again;
//   C5 a read that fails: `error`, the progress kept;
//   C6 never a number by guess: the row's fill counting another number at its block, its fill with no receipt, a block
//      with two logs of the order, a count that is not a whole number: `incomplete` / `error`, no fill;
//   C7 the row moved (another fill recorded meanwhile): the search starts again from it.
//
// Run: node --test contracts/order-engine/executor/basket-leg-count-search.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { COUNT_SEARCH_READS_PER_CYCLE, createCountSearch } from "./leg-chain-count.js"

const tx = (n) => `0x${String(n).padStart(64, "0")}`

/** A chain where the order's fills are at `blocks` (in order); `latest` its latest block. Counts every read. */
function chainOf(blocks, latest, { fail = () => false, logsIn = null, countOf = null } = {}) {
  const reads = { blockNumber: 0, blockOf: 0, countAt: 0, logsAt: 0, at: [] }
  const fills = blocks.map((b, i) => ({ block: BigInt(b), tx: tx(i + 1) }))
  return {
    reads,
    fills,
    deps: {
      getBlockNumber: async () => {
        reads.blockNumber++
        if (fail("blockNumber")) throw new Error("fixture: refused")
        return BigInt(latest)
      },
      blockOf: async (hash) => {
        reads.blockOf++
        if (fail("blockOf")) throw new Error("fixture: refused")
        const f = fills.find((x) => x.tx === hash)
        return f ? f.block : null
      },
      countAt: async (block) => {
        reads.countAt++
        reads.at.push(block)
        if (fail("countAt", block)) throw new Error("fixture: missing trie node")
        if (countOf) return countOf(block)
        return BigInt(fills.filter((x) => x.block <= block).length)
      },
      logsAt: async (block) => {
        reads.logsAt++
        if (fail("logsAt", block)) throw new Error("fixture: refused")
        if (logsIn) return logsIn(block)
        return fills.filter((x) => x.block === block).map((x) => ({ transactionHash: x.tx }))
      },
    },
  }
}

describe("[168d R3-1] the count search: fills after the row's last, by the count at a block, no ranged read", () => {
  test("C1: two fills after the row's #3: both, in chain order, each under the count at its own block", async () => {
    const c = chainOf([100, 400, 1_000, 1_500, 2_600], 5_000)
    const r = await createCountSearch().step("o", { rowTxHash: tx(3), rowCount: 3 }, c.deps)
    assert.equal(r.outcome, "found")
    assert.deepEqual(r.fills, [
      { txHash: tx(4), executionNumber: 4, blockNumber: 1_500n },
      { txHash: tx(5), executionNumber: 5, blockNumber: 2_600n },
    ])
    assert.equal(c.reads.logsAt, 2, "one block's logs per fill")
    assert.ok(c.reads.countAt <= 2 + 2 * 13, `a bisection per fill: ${c.reads.countAt} count reads`)
  })

  test("C2: no fill after the row's: found, none", async () => {
    const c = chainOf([100, 400, 1_000], 5_000)
    const r = await createCountSearch().step("o", { rowTxHash: tx(3), rowCount: 3 }, c.deps)
    assert.deepEqual(r, { outcome: "found", fills: [], reads: r.reads })
    assert.equal(c.reads.logsAt, 0)
  })

  test("C3: a fill in the block right after the row's, and one in the latest block itself", async () => {
    const c = chainOf([1_000, 1_001, 5_000], 5_000)
    const r = await createCountSearch().step("o", { rowTxHash: tx(1), rowCount: 1 }, c.deps)
    assert.deepEqual(r.fills.map((f) => [f.executionNumber, f.blockNumber, f.txHash]), [[2, 1_001n, tx(2)], [3, 5_000n, tx(3)]])
  })

  test("C4: the read budget: pending, then the next step goes on from where it stopped (same fills, no read made twice)", async () => {
    const blocks = [10, 70_000, 900_000]
    const fresh = chainOf(blocks, 1_000_000)
    const all = await createCountSearch({ readsPerCycle: 1_000 }).step("o", { rowTxHash: tx(1), rowCount: 1 }, fresh.deps)
    assert.equal(all.outcome, "found")
    const c = chainOf(blocks, 1_000_000)
    const search = createCountSearch({ readsPerCycle: 8 })
    let r
    let steps = 0
    do {
      r = await search.step("o", { rowTxHash: tx(1), rowCount: 1 }, c.deps)
      steps++
      assert.ok(r.reads <= 8, `a step made ${r.reads} reads`)
    } while (r.outcome === "pending" && steps < 100)
    assert.ok(steps > 2, "control: the budget split the search")
    assert.deepEqual(r.fills, all.fills)
    assert.equal(c.reads.countAt, fresh.reads.countAt, "the same reads in all: none made twice")
    assert.equal(COUNT_SEARCH_READS_PER_CYCLE, 32)
  })

  test("C5: a count read that fails mid-search: error, and the next step goes on from the progress kept", async () => {
    const fresh = chainOf([10, 70_000, 900_000], 1_000_000)
    const freshSearch = createCountSearch()
    let f
    do f = await freshSearch.step("o", { rowTxHash: tx(1), rowCount: 1 }, fresh.deps)
    while (f.outcome === "pending")
    let failOnce = 5
    const c = chainOf([10, 70_000, 900_000], 1_000_000, { fail: (k) => k === "countAt" && --failOnce === 0 })
    const search = createCountSearch()
    const r1 = await search.step("o", { rowTxHash: tx(1), rowCount: 1 }, c.deps)
    assert.equal(r1.outcome, "error")
    assert.equal(search.has("o"), true, "the progress is kept")
    let r2
    do r2 = await search.step("o", { rowTxHash: tx(1), rowCount: 1 }, c.deps)
    while (r2.outcome === "pending")
    assert.equal(r2.outcome, "found")
    assert.deepEqual(r2.fills, f.fills)
    assert.equal(c.reads.blockOf, 1, "the start is not read again")
    assert.equal(c.reads.countAt, fresh.reads.countAt + 1, "only the failed read is made again")
  })

  test("C6: never a number by guess: incomplete or error, no fill", async () => {
    // the row's fill is the chain's #2 at its block while the row counts 3
    let c = chainOf([100, 400, 1_000], 5_000)
    let r = await createCountSearch().step("o", { rowTxHash: tx(2), rowCount: 3 }, c.deps)
    assert.equal(r.outcome, "incomplete")
    assert.match(r.why, /the row's fill is the chain's #2 at its block, the row counts 3/)
    // the row's fill has no receipt
    c = chainOf([100, 400], 5_000)
    r = await createCountSearch().step("o", { rowTxHash: tx(9), rowCount: 2 }, c.deps)
    assert.deepEqual([r.outcome, r.why], ["incomplete", "the row's fill has no receipt"])
    // a block with two logs of the order (a node answering wrongly: the contract never fills an order twice in a block)
    c = chainOf([100, 400, 700], 5_000, { logsIn: (b) => (b === 400n ? [{ transactionHash: tx(2) }, { transactionHash: tx(8) }] : [{ transactionHash: tx(3) }]) })
    r = await createCountSearch().step("o", { rowTxHash: tx(1), rowCount: 1 }, c.deps)
    assert.equal(r.outcome, "incomplete")
    assert.match(r.why, /block 400 holds 2 log\(s\) of the order, not one/)
    // a block with no log where the count says one landed
    c = chainOf([100, 400], 5_000, { logsIn: () => [] })
    r = await createCountSearch().step("o", { rowTxHash: tx(1), rowCount: 1 }, c.deps)
    assert.equal(r.outcome, "incomplete")
    // a count that is not a whole number
    c = chainOf([100, 400], 5_000, { countOf: (b) => (b === 100n ? 1n : "x") })
    r = await createCountSearch().step("o", { rowTxHash: tx(1), rowCount: 1 }, c.deps)
    assert.equal(r.outcome, "error")
    // a row with no fill recorded
    r = await createCountSearch().step("o", { rowTxHash: null, rowCount: 0 }, chainOf([100], 5_000).deps)
    assert.equal(r.outcome, "incomplete")
    // the chain counting fewer than the row at its latest block
    c = chainOf([100, 400], 5_000, { countOf: (b) => (b === 400n ? 2n : 1n) })
    r = await createCountSearch().step("o", { rowTxHash: tx(2), rowCount: 2 }, c.deps)
    assert.equal(r.outcome, "incomplete")
  })

  test("C7: the row moved (a fill recorded meanwhile): the search starts again from its new last fill", async () => {
    const c = chainOf([10, 70_000, 900_000], 1_000_000)
    const search = createCountSearch({ readsPerCycle: 6 })
    const r1 = await search.step("o", { rowTxHash: tx(1), rowCount: 1 }, c.deps)
    assert.equal(r1.outcome, "pending")
    let r
    do r = await search.step("o", { rowTxHash: tx(2), rowCount: 2 }, c.deps)
    while (r.outcome === "pending")
    assert.deepEqual(r.fills.map((f) => [f.executionNumber, f.txHash]), [[3, tx(3)]])
    assert.equal(c.reads.blockOf, 2, "started again: the new fill's block read")
  })
})
