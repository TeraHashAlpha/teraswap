// [goal 168b S-6, audit A123] One test per mutant that survived round 1 and has a realistic input (adr028-mutants.mjs K12
// to K17 plant them):
//   K12 the picked leg's count read once per ROW COUNT, not per pick: a leg read at one pick (0 = 0) whose whole remainder
//       is then filled elsewhere is never read again (database 0, chain 3, for good);
//   K13 a pending search reused after the chain moved (the search's key not compared): a fill made elsewhere while a long
//       search is pending; the old range ends before it, so the search finds it "incomplete";
//   K14 one block skipped between two chunks of the search: a fill mined in a chunk's first block is never seen;
//   K15 a mark that cannot be READ (it is there, but unreadable) treated as "sent": the alert is never said again;
//   K16 the mark's name keyed by a short hash (4 hex characters): two baskets whose names collide share one mark, and the
//       second basket's alert is never said (with 300 baskets the odds of one collision are about one in two);
//   K17 SwapFailed's selector compared case-sensitively: revert data in upper-case hex (the JSON-RPC answer does not fix the
//       case of hex digits; the executor's two selectors are already read in either case) with the router's text in the
//       node's message is read as a shortfall again.
// The two other survivors are argued in FEEDBACK (Round 2): "closed rows read too" is not in goal 168b's list, and a
// search reused after only the ROW moved (the chain the same) ends with the same fills recorded.
//
// Run: node --test contracts/order-engine/executor/basket-leg-s6-mutants.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmodSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, contractGate, cycleAt, errorStringData, executionsOf, fillElsewhere, legWorld, nodeRevert, opsAlertsOf, restart, sendsOf, swapFailedData } from "./basket-leg-send.fixture.mjs"
import { basketIdOf, makeBasket } from "./basket.fixture.mjs"
import { createFillSearch } from "./leg-chain-count.js"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** A chain for createFillSearch: OrderExecuted logs (tx, block), the latest block, the row's transaction's block. */
function searchChain(logs, latest) {
  const chain = { logs, latest, ranges: [] }
  chain.deps = {
    getBlockNumber: async () => chain.latest,
    getLogs: async ({ fromBlock, toBlock }) => {
      chain.ranges.splice(chain.ranges.length, 0, [fromBlock, toBlock])
      return chain.logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock).map((l) => ({ ...l, logIndex: 0 }))
    },
    nowSec: () => 1_800_000_000,
    blockOf: async (hash) => chain.logs.find((l) => l.transactionHash === hash)?.blockNumber ?? null,
  }
  return chain
}
const log = (n, block) => ({ transactionHash: `0x${String(n).repeat(64).slice(0, 64)}`, blockNumber: BigInt(block) })

async function stepUntilDone(search, id, want, deps, max = 20) {
  for (let i = 0; i < max; i++) {
    const r = await search.step(id, want, deps)
    if (r.outcome !== "pending") return r
  }
  return { outcome: "never ended" }
}

describe("[168b S-6] the mutants round 1 left alive, each with a realistic input", () => {
  test("K12: a leg read at one pick (0 = 0), then its whole remainder filled elsewhere: read again at the next pick, all recorded", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0] // 3 chunks, picked at ticks 0 and 3
    world.chain.gate.short.set(String(leg0.order_data.nonce), "balance") // its owner short: never ready at tick 0
    await cycleAt(world, t0, 0, 100)
    await cycleAt(world, t0, 0, 130)
    assert.equal(chainCountOf(world, leg0), 0, "control: nothing bought at tick 0")
    assert.ok(world.logs.some((l) => /Split DCA leg NOT bought: its owner's balance is short/.test(l)) || world.lastLine("scan ")?.includes(" ready=0 "), "control: leg 0 not bought at its first pick")
    world.chain.gate.short.delete(String(leg0.order_data.nonce))
    const fills = []
    for (const at of [T / 2 + 200, T + 300, (3 * T) / 2 + 400]) {
      world.clock.now = (t0 + at) * 1000
      fills.splice(fills.length, 0, await fillElsewhere(world, leg0))
    }
    assert.equal(chainCountOf(world, leg0), 3, "control: the whole remainder filled elsewhere")
    assert.equal(world.db.row(leg0.id).dca_executed, 0, "control: database 0, chain 3")
    for (const tick of [2, 3, 4]) await cycleAt(world, t0, tick, 100)
    assert.deepEqual(executionsOf(world, leg0).map((e) => [e.execution_number, e.tx_hash]), [[1, fills[0]], [2, fills[1]], [3, fills[2]]])
    assert.equal(world.db.row(leg0.id).status, "executed")
    assert.equal(sendsOf(world, leg0).length, 3, "nothing sent by the keeper")
  })

  test("K13: a fill made elsewhere while a long search is pending: the search starts again and finds both", async () => {
    const search = createFillSearch({ chainId: 8453, chunk: 10, chunksPerCycle: 2 })
    const a = log(1, 100) // the row's last recorded fill
    const b = log(2, 105)
    const chain = searchChain([a, b], 160n) // 61 blocks: 4 cycles of 20
    const first = await search.step("o", { fromSec: 0, rowTxHash: a.transactionHash, rowCount: 1, chainCount: 2, createdSec: 0 }, chain.deps)
    assert.equal(first.outcome, "pending", "control: the search is not finished in one cycle")
    const c = log(3, 170)
    chain.logs.splice(chain.logs.length, 0, c)
    chain.latest = 175n
    const r = await stepUntilDone(search, "o", { fromSec: 0, rowTxHash: a.transactionHash, rowCount: 1, chainCount: 3, createdSec: 0 }, chain.deps)
    assert.equal(r.outcome, "found", JSON.stringify(r))
    assert.deepEqual(r.fills, [{ txHash: b.transactionHash, executionNumber: 2 }, { txHash: c.transactionHash, executionNumber: 3 }])
  })

  test("control for the row-only variant: the row moved, the chain the same: the same fills are found either way", async () => {
    const search = createFillSearch({ chainId: 8453, chunk: 10, chunksPerCycle: 2 })
    const a = log(1, 100)
    const b = log(2, 105)
    const c = log(3, 140)
    const chain = searchChain([a, b, c], 160n)
    assert.equal((await search.step("o", { fromSec: 0, rowTxHash: a.transactionHash, rowCount: 1, chainCount: 3, createdSec: 0 }, chain.deps)).outcome, "pending")
    const r = await stepUntilDone(search, "o", { fromSec: 0, rowTxHash: b.transactionHash, rowCount: 2, chainCount: 3, createdSec: 0 }, chain.deps)
    assert.deepEqual(r.fills, [{ txHash: c.transactionHash, executionNumber: 3 }])
  })

  test("K14: a fill mined in the first block of a chunk is found (no block skipped between chunks)", async () => {
    for (const offset of [10, 20, 30]) {
      const search = createFillSearch({ chainId: 8453, chunk: 10, chunksPerCycle: 20 })
      const a = log(1, 100)
      const b = log(2, 100 + offset) // the first block of the chunk after `offset / 10` chunks
      const chain = searchChain([a, b], 150n)
      const r = await stepUntilDone(search, "o", { fromSec: 0, rowTxHash: a.transactionHash, rowCount: 1, chainCount: 2, createdSec: 0 }, chain.deps)
      assert.equal(r.outcome, "found", `fill at +${offset}: ${JSON.stringify(r)}`)
      const covered = chain.ranges.reduce((n, [f, t]) => n + Number(t - f + 1n), 0)
      assert.equal(covered, 51, `every block of 100..150 read once (+${offset})`)
    }
  })

  test("K15: a mark that is there but cannot be read: the alert is said again (louder, never quieter)", async () => {
    const { world, made, t0 } = await legWorld()
    world.db.row(made[0].legs[1].id).status = "cancelled"
    await cycleAt(world, t0, 0, 100)
    assert.equal(opsAlertsOf(world, "basket-leg-stopped").length, 1)
    const dir = join(world.machine.home, ".teraswap-keeper")
    const [mark] = readdirSync(dir).filter((f) => f.startsWith("leg-alert-"))
    chmodSync(join(dir, mark), 0o000) // there, but unreadable (EACCES, not ENOENT)
    try {
      const next = await restart(world)
      await cycleAt(next, t0, 0, 160)
      assert.equal(opsAlertsOf(next, "basket-leg-stopped").length, 2, "said again")
    } finally {
      chmodSync(join(dir, mark), 0o600)
    }
  })

  test("K16: two baskets whose marks would share a short name each say their stopped alert once", async () => {
    // two basket ids whose mark digests share their first 4 hex characters (the mutant's name)
    const digest = (id) => createHash("sha256").update(`8453:basket-leg-stopped:${id}`).digest("hex")
    const seen = new Map()
    let pair = null
    for (let seq = 1; seq < 400_000 && !pair; seq++) {
      const p = digest(basketIdOf(seq)).slice(0, 4)
      if (seen.has(p)) pair = [seen.get(p), seq]
      else seen.set(p, seq)
    }
    assert.ok(pair, "control: a pair found")
    assert.notEqual(digest(basketIdOf(pair[0])).slice(0, 32), digest(basketIdOf(pair[1])).slice(0, 32), "control: their full names differ")
    const { loaded, nowSec } = await loadedAt()
    const t0 = nowSec - 100
    const made = pair.map((seq) => makeBasket(seq, { firstBuy: "now", t0, cadence: T }))
    const world = await basketWorld({ loaded, baskets: made })
    contractGate(world)
    for (const m of made) world.db.row(m.legs[1].id).status = "cancelled"
    await cycleAt(world, t0, 0, 100)
    const next = await restart(world)
    await cycleAt(next, t0, 0, 160)
    const alerts = opsAlertsOf(next, "basket-leg-stopped")
    for (const m of made) assert.equal(alerts.filter((a) => a.includes(m.basket.id.slice(0, 8)) || a.includes(m.basket.id)).length >= 1, true, `basket seq ${m.basket.id}`)
    assert.equal(alerts.length, 2, "one each, across the restart")
  })

  test("K17: SwapFailed data in upper-case hex, the router's text in the node's message: not a shortfall", async () => {
    const { unfundedCauseOf } = await import("./leg-unfunded.js")
    const { world } = await legWorld()
    const text = "ERC20: transfer amount exceeds balance"
    const lowerData = swapFailedData(errorStringData(text))
    const upper = `0x${lowerData.slice(2).toUpperCase()}`
    assert.equal(upper.length, lowerData.length, "length sentinel")
    const err = await nodeRevert(world.mod.ORDER_EXECUTOR_V3_ABI, { data: upper, message: `execution reverted: ${text}` })
    const row = { expiry: 4_000_000_000 }
    assert.equal(unfundedCauseOf({ dbOrder: row, err, nowSec: 1_800_000_000 }), null)
    // control: the same text with no SwapFailed data is the owner's shortfall
    const bare = await nodeRevert(world.mod.ORDER_EXECUTOR_V3_ABI, { data: errorStringData(text), message: `execution reverted: ${text}` })
    assert.equal(unfundedCauseOf({ dbOrder: row, err: bare, nowSec: 1_800_000_000 }), "balance")
  })
})
