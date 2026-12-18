// [goal 184b §3, audit A127 S-3] The executor's cancelledOrders is read at a CONFIRMED depth, one constant per chain
// (CANCEL_READ_DEPTH_BLOCKS: Ethereum 12, Base 60, Arbitrum One 480 blocks; the repo had no per-chain confirmation depth). On
// 943e2bac it was read at `latest`: a cancel that a reorg then dropped had already made the row `cancelled` for good (the
// order live again on the chain, never tried). Here it is read at the block `depth` below the latest block the node gives (one
// getBlockNumber per cycle); a cancel newer than that is not seen until the depth passes; a read the node refuses changes
// nothing. The fake chain models the block a cancel lands in and the reorg that drops it (executor-cycle.fixture.mjs
// `cancelledAt`, basket-leg-send.fixture.mjs `cancelOnChain(…, { block })` and `dropCancel`).
//
// Run: node --test contracts/order-engine/executor/cancel-read-depth.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, cycleOnFakeTimers } from "./basket-cycle.fixture.mjs"
import { cancelOnChain, chainHashOf, contractGate, dropCancel, opsAlertsOf } from "./basket-leg-send.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const START = Date.parse("2026-12-01T00:00:00.000Z")
const KIND = "order-cancelled-on-chain"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

async function ordinaryWorld(rows) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, optional: ["CANCEL_READ_DEPTH_BLOCKS"], env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  contractGate(world)
  return { world, loaded }
}
async function cycleAtSec(world, sec, block) {
  if (block !== undefined) world.chain.block = BigInt(block)
  world.clock.now = START + sec * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}
/** Every cancelledOrders read of this row: the block it was made at ("latest" when none). */
function cancelReads(world, row) {
  const hash = chainHashOf(world, row)
  const reads = []
  const inner = world.chain.publicClient.readContract.bind(world.chain.publicClient)
  world.chain.publicClient.readContract = (args) => {
    if (args.functionName === "cancelledOrders" && String(args.args[0]).toLowerCase() === hash) reads.push(args.blockNumber ?? "latest")
    return inner(args)
  }
  return reads
}
/** Counts this world's getBlockNumber calls from now on. */
function countBlockReads(world) {
  const count = { n: 0 }
  const inner = world.chain.publicClient.getBlockNumber.bind(world.chain.publicClient)
  world.chain.publicClient.getBlockNumber = (...a) => {
    count.n++
    return inner(...a)
  }
  return count
}

describe("[184b §3] the cancel is read at the chain's confirmed depth", () => {
  test("the constants: Ethereum 12, Base 60, Arbitrum One 480 blocks (the testnets as their mainnets)", async () => {
    const { loaded } = await ordinaryWorld([])
    assert.deepEqual({ ...loaded.mod.CANCEL_READ_DEPTH_BLOCKS__opt }, { 1: 12, 8453: 60, 42161: 480, 11155111: 12, 84532: 60 })
    assert.ok(Object.isFrozen(loaded.mod.CANCEL_READ_DEPTH_BLOCKS__opt))
  })

  test("a cancel newer than the depth is not moved until the depth passes (on 943e2bac: moved at once, read at latest)", async () => {
    const row = makeRow(1, { type: "limit" })
    const { world } = await ordinaryWorld([row])
    const reads = cancelReads(world, row)
    world.chain.block = 2_000n
    cancelOnChain(world, row, { block: 2_000n })
    await cycleAtSec(world, 60)
    assert.equal(world.db.row(row.id).status, "active", "not yet: the cancel is newer than the depth")
    await cycleAtSec(world, 90, 2_059n)
    assert.equal(world.db.row(row.id).status, "active", "59 blocks: still not")
    await cycleAtSec(world, 120, 2_060n)
    assert.deepEqual(reads, [1_940n, 1_999n, 2_000n], "read at latest - 60, each cycle")
    assert.equal(world.db.row(row.id).status, "cancelled", "60 blocks deep: moved")
    assert.equal(opsAlertsOf(world, KIND).length, 1)
  })

  test("a cancel a reorg drops before the depth is never moved (on 943e2bac: cancelled for good)", async () => {
    const row = makeRow(2, { type: "limit" })
    const { world } = await ordinaryWorld([row])
    const reads = cancelReads(world, row)
    world.chain.block = 2_000n
    cancelOnChain(world, row, { block: 2_000n })
    await cycleAtSec(world, 60, 2_010n)
    dropCancel(world, row) // the reorg: the cancel is no longer on the chain; this node still answers "Order cancelled"
    await cycleAtSec(world, 90, 2_030n)
    await cycleAtSec(world, 120, 2_070n)
    world.chain.set(row, { ready: false, reason: "Insufficient balance" }) // the node caught up
    await cycleAtSec(world, 150, 2_200n)
    assert.equal(world.db.row(row.id).status, "active", "never moved")
    assert.equal(opsAlertsOf(world, KIND).length, 0, "no alert")
    assert.equal(reads.length, 3, "control: read at each \"Order cancelled\" refusal")
  })

  test("CONTROL: a cancel deeper than the depth is moved at the first refusal", async () => {
    const row = makeRow(3, { type: "limit" })
    const { world } = await ordinaryWorld([row])
    world.chain.block = 900n
    cancelOnChain(world, row, { block: 900n })
    await cycleAtSec(world, 60, 960n)
    assert.equal(world.db.row(row.id).status, "cancelled")
  })

  test("a read the node refuses at that block: nothing changes, one line; read again at the next refusal", async () => {
    const row = makeRow(4, { type: "limit" })
    const { world } = await ordinaryWorld([row])
    cancelOnChain(world, row, { block: 900n })
    const inner = world.chain.publicClient.readContract.bind(world.chain.publicClient)
    let refuse = true
    world.chain.publicClient.readContract = (args) => {
      if (refuse && args.functionName === "cancelledOrders") return Promise.reject(new Error("missing trie node"))
      return inner(args)
    }
    await cycleAtSec(world, 60, 1_100n)
    assert.equal(world.db.row(row.id).status, "active")
    assert.ok(world.logs.some((l) => l.includes(`Order ${row.id.slice(0, 8)}... the executor's cancelled state could not be read`)), world.logs.join("\n"))
    refuse = false
    await cycleAtSec(world, 90)
    assert.equal(world.db.row(row.id).status, "cancelled")
  })

  test("the latest block cannot be read: no cancel is read at all (never at latest instead); read next cycle", async () => {
    const row = makeRow(5, { type: "limit" })
    const { world } = await ordinaryWorld([row])
    const reads = cancelReads(world, row)
    cancelOnChain(world, row, { block: 900n })
    const realBlock = world.chain.publicClient.getBlockNumber
    world.chain.publicClient.getBlockNumber = () => Promise.reject(new Error("fixture: the node did not answer"))
    await cycleAtSec(world, 60, 1_100n)
    world.chain.publicClient.getBlockNumber = realBlock
    assert.deepEqual(reads, [], "no read at latest")
    assert.equal(world.db.row(row.id).status, "active")
    assert.ok(world.logs.some((l) => l.includes("the latest block could not be read")), world.logs.join("\n"))
    await cycleAtSec(world, 90)
    assert.deepEqual(reads, [1_040n])
    assert.equal(world.db.row(row.id).status, "cancelled")
  })

  test("one getBlockNumber per cycle, however many refusals say \"Order cancelled\"; none when no refusal does", async () => {
    const rows = [6, 7, 8].map((n) => makeRow(n, { type: "limit" }))
    const { world } = await ordinaryWorld(rows)
    for (const row of rows) world.chain.set(row, { ready: false, reason: "Insufficient balance" })
    await cycleAtSec(world, 30, 1_000n) // the boot cycle
    const count = countBlockReads(world)
    await cycleAtSec(world, 45, 1_000n)
    const quiet = count.n
    for (const row of rows) cancelOnChain(world, row, { block: 900n })
    await cycleAtSec(world, 60, 1_000n)
    assert.equal(count.n - quiet, 1, "one block read for the three cancels")
    assert.ok(rows.every((r) => world.db.row(r.id).status === "cancelled"))
    assert.equal(quiet, 0, "control: no refusal says \"Order cancelled\", no block read")
  })

  // the keeper of each chain takes its own depth (CHAIN_ID at load; the reads above are Base's, the fixture's chain)
  for (const [chainId, depth] of [[1, 12n], [8453, 60n], [42161, 480n], [999, 480n]]) {
    test(`chain ${chainId}: its keeper reads ${depth} blocks below the latest${chainId === 999 ? " (a chain with no entry: the deepest)" : ""}`, async () => {
      const loaded = await loadExecutor({ exports: BASKET_EXPORTS, optional: ["CANCEL_READ_DEPTH"], env: { TERASWAP_API_URL: FAKE_API_URL, CHAIN_ID: String(chainId) }, startAt: START })
      assert.equal(loaded.mod.CANCEL_READ_DEPTH__opt, depth)
    })
  }
})
