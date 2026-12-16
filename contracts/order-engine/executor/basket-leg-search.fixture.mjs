// basket-leg-search.fixture.mjs — TEST-ONLY (not a test): goal 168's tools for the search of a Split DCA leg's missing
// fills (leg-chain-count.js createFillSearch, executor.js recordChainAhead).
//
// The cycle fixture's chain counts blocks one per transaction from block 1000, so every search range there reaches back
// past every fill and no test sees where a range starts. `blocksFollowTime` makes the chain's blocks follow the keeper's
// clock as on Base (one block every 2 s, MIN_BLOCK_TIME_S[8453]): a transaction is mined in the block of its time and
// getBlockNumber answers the block of now (never lower than a block already used).

import { basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, chainHashOf, contractGate, cycleAt, executionsOf, fillElsewhere, restart } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"

export const BASE_BLOCK_S = 2

/** The block of a time (seconds) on this chain. */
export const blockAtSec = (sec) => BigInt(Math.floor(sec / BASE_BLOCK_S))

/**
 * Make `world`'s chain (shared with every process started from it) follow the clock of the process whose cycle runs
 * (`chain.gate.world`, set by cycleAt and fillElsewhere). Returns the record of every eth_getLogs range asked:
 * { from, to, at } (bigint blocks; `at`: the cycle count `onCycle` keeps, see `countCycles`).
 */
export function blocksFollowTime(world) {
  const chain = world.chain
  if (chain.timed) return chain.timed
  const timed = { ranges: [], cycle: 0 }
  chain.timed = timed
  const nowBlock = () => blockAtSec(Math.floor(chain.gate.world.clock.now / 1000))
  const write = chain.walletClient.writeContract
  chain.walletClient.writeContract = async (req) => {
    const b = nowBlock()
    if (chain.block < b - 1n) chain.block = b - 1n // the write mines its transaction in chain.block + 1
    return write(req)
  }
  const getBlockNumber = chain.publicClient.getBlockNumber
  chain.publicClient.getBlockNumber = async () => {
    const b = nowBlock()
    if (chain.block < b) chain.block = b
    return getBlockNumber()
  }
  const getLogs = chain.publicClient.getLogs
  chain.publicClient.getLogs = async (args) => {
    if (args?.fromBlock !== undefined && args?.toBlock !== undefined) timed.ranges.push({ from: args.fromBlock, to: args.toBlock, at: timed.cycle })
    return getLogs(args)
  }
  return timed
}

/** The block a transaction was mined in (its receipt's). */
export const minedBlockOf = (world, hash) => world.chain.receipts.get(hash)?.blockNumber ?? null

/** [goal 168e R4-4] The blocks of past state a node without archive state keeps (geth's default: its last 128). */
export const PRUNED_KEEP_BLOCKS = 128n

/**
 * [goal 168e R4-4, audit A123d] `world`'s chain (shared with every process started from it) becomes a node WITHOUT archive
 * state: logs, receipts, blocks and the present state answer as before; a state read at a block more than `keep` blocks
 * behind the latest throws, as such a node does. The latest block is the chain's own (blocksFollowTime: the clock's); no
 * RPC call is made to know it. Installed once per chain, around the RPC as it is when called (call it before a wrapper that
 * must see the refused reads too). Returns the count of state reads at a block: { refused, served }.
 */
export function prunedState(world, { keep = PRUNED_KEEP_BLOCKS } = {}) {
  const chain = world.chain
  if (chain.pruned) return chain.pruned
  const counts = { refused: 0, served: 0 }
  chain.pruned = counts
  const latest = () => {
    const now = chain.gate?.world ? blockAtSec(Math.floor(chain.gate.world.clock.now / 1000)) : 0n
    return chain.block > now ? chain.block : now
  }
  const pc = chain.publicClient
  for (const m of ["readContract", "call", "multicall", "getBalance", "getStorageAt", "getCode"]) {
    const f = pc[m]
    if (typeof f !== "function") continue
    pc[m] = async (args) => {
      if (args?.blockNumber !== undefined && args.blockNumber !== null) {
        if (latest() - BigInt(args.blockNumber) > keep) {
          counts.refused++
          throw new Error("missing trie node (fixture: a node without archive state keeps its last 128 blocks)")
        }
        counts.served++
      }
      return f(args)
    }
  }
  return counts
}

// ── the property (goal 168 S-2, commit 4: the whole remainder) ─────────────────────────────────────────────────────

export const SEARCH_OFFSETS = [100, 130, T / 2 + 100, T - 100]
export const SEARCH_FAULT_TICKS = 9 // ticks 0..8 draw fills elsewhere, the failing write and restarts; the rest are quiet
export const SEARCH_LAST_TICK = 15 // 12 cycles + 3 grace ticks ("buy now"), and one more

const sameHash = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()

/**
 * One seed of the property. One basket of 12 daily cycles ("buy now": legs of 5 + 5 + 2 chunks), the chain's blocks
 * following the clock, cycles at four points of every tick. Drawn from the seed:
 *   leg        the leg whose fills are made elsewhere (0, 1 or 2)
 *   k          how many (1 to n); each one at a random time between two cycles, when the contract allows it (its
 *              interval since the leg's last fill, the leg not complete) and, unless `wholeRemainder`, when it leaves the
 *              keeper at least one chunk of the leg (the remainder filled elsewhere is commit 4's case)
 *   write      ONE write that records one of those fills, the execution row (POST order_executions) or the order patch
 *              (PATCH orders), fails in the first `F` cycles that attempt it (F: 1, 2, 3 or 5)
 *   restart    before any cycle of ticks 0..8, a new keeper process (probability 0.12)
 * Returns { violations, stats, lag }: lag = the most cycles the database stayed unequal to the chain after the last
 * fault (fill elsewhere, failing write, restart) that preceded it.
 */
export async function runSearchSeed(seed, { wholeRemainder = false, onCycle = null } = {}) {
  const rng = mulberry32(seed)
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
  let world = await basketWorld({ loaded, baskets: made })
  const gate = contractGate(world)
  blocksFollowTime(world)
  const legs = made[0].legs
  const L = Math.floor(rng() * 3)
  const target = legs[L]
  const n = Number(target.dca_total)
  const k = 1 + Math.floor(rng() * n)
  const j = Math.floor(rng() * k) // the fill (0-based, among those made elsewhere) whose record fails
  const writeKind = rng() < 0.5 ? "row" : "patch"
  const F = [1, 2, 3, 5][Math.floor(rng() * 4)]
  const elsewhere = [] // hashes
  const failCycles = new Set()
  let cycleNo = 0
  const keeperSends = [] // { nonce, sec, hash }
  const real = world.chain.walletClient.writeContract
  let byElsewhere = false
  world.chain.walletClient.writeContract = async (req) => {
    const hash = await real(req)
    if (!byElsewhere) keeperSends.push({ nonce: req.args[0].nonce.toString(), sec: Math.floor(gate.world.clock.now / 1000), hash })
    return hash
  }
  const failing = (req) => {
    const hash = elsewhere[j]
    if (!hash) return false
    const hit = writeKind === "row"
      ? req.method === "POST" && req.table === "order_executions" && sameHash(req.body?.tx_hash, hash)
      : req.method === "PATCH" && req.table === "orders" && req.body && typeof req.body === "object" && "dca_executed" in req.body && sameHash(req.body.tx_hash, hash)
    if (!hit) return false
    failCycles.add(cycleNo)
    return failCycles.size <= F
  }
  const stats = { leg: L, n, k, made: 0, writeKind, F, failedCycles: 0, restarts: 0, cycles: 0, keeperSends: 0 }
  const violations = []
  let lastFault = -1
  let lag = 0
  let lastSec = t0
  for (let tick = 0; tick <= SEARCH_LAST_TICK; tick++) {
    for (const offset of SEARCH_OFFSETS) {
      const faulty = tick < SEARCH_FAULT_TICKS
      const sec = t0 + tick * T + offset
      // a fill elsewhere, at a random time since the last cycle, when the contract allows it
      if (faulty && elsewhere.length < k && rng() < 0.35) {
        const at = lastSec + 1 + Math.floor(rng() * Math.max(1, sec - lastSec - 2))
        const count = chainCountOf(world, target)
        const last = gate.lastFillSec.get(String(target.order_data.nonce))
        const allowed = count < n && (last === undefined || at >= last + Number(target.order_data.dcaInterval))
        const leaves = wholeRemainder || count + 1 < n
        if (allowed && leaves) {
          const keep = world.clock.now
          world.clock.now = at * 1000
          byElsewhere = true
          try {
            elsewhere.push(await fillElsewhere(world, target))
          } finally {
            byElsewhere = false
          }
          world.clock.now = keep
          stats.made++
          lastFault = cycleNo
        }
      }
      if (faulty && rng() < 0.12) {
        world = await restart(world)
        stats.restarts++
        lastFault = cycleNo
      }
      world.db.fail = (req) => (failing(req) ? { status: 503 } : null)
      const before = failCycles.size
      const mark = world.logs.length
      await cycleAt(world, t0, tick, offset)
      if (onCycle) onCycle({ world, tick, offset, target, elsewhere, logs: world.logs.slice(mark) })
      if (failCycles.size > before && failCycles.size <= F) lastFault = cycleNo
      world.db.fail = () => null
      lastSec = sec
      // the database against the chain, for every leg, at the end of the cycle
      const unequal = legs.some((leg) => world.db.row(leg.id).dca_executed !== chainCountOf(world, leg))
      if (unequal && lastFault >= 0) lag = Math.max(lag, cycleNo - lastFault)
      cycleNo++
      stats.cycles++
    }
  }
  stats.failedCycles = Math.min(failCycles.size, F)
  stats.keeperSends = keeperSends.length
  // the leg's last chunk was a fill made elsewhere (its whole remainder at that point: never ready again for the keeper)
  const targetFills = [...world.chain.receipts.values()]
    .filter((r) => r.status === "success" && r.logs.some((lg) => lg.topics[1].toLowerCase() === chainHashOf(world, target)))
    .sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0))
  const lastFill = targetFills[targetFills.length - 1]
  stats.lastByElsewhere = targetFills.length === n && lastFill !== undefined && elsewhere.some((h) => sameHash(h, lastFill.transactionHash))
  const journal = world.db.tables.basket_ticks
  legs.forEach((leg, i) => {
    const nonce = String(leg.order_data.nonce)
    const mine = keeperSends.filter((s) => s.nonce === nonce)
    const byTick = new Map()
    for (const s of mine) {
      const t = Math.floor((s.sec - t0) / T)
      byTick.set(t, (byTick.get(t) ?? 0) + 1)
    }
    for (const [t, sent] of byTick) {
      const picks = journal.filter((r) => r.tick === t).flatMap((r) => (Array.isArray(r.picks) ? r.picks : [])).filter((pk) => pk.leg === i).length
      if (sent > picks) violations.push(`seed ${seed} double send: leg ${i} sent ${sent} transaction(s) in tick ${t} on ${picks} stored pick(s)`)
    }
    const count = chainCountOf(world, leg)
    const nLeg = Number(leg.dca_total)
    if (count > nLeg) violations.push(`seed ${seed} double send: leg ${i} has ${count} fills, n = ${nLeg}`)
    // the chain's fills of the leg, in chain order
    const chainTx = [...world.chain.receipts.values()]
      .filter((r) => r.status === "success" && r.logs.some((lg) => lg.topics[1].toLowerCase() === chainHashOf(world, leg)))
      .sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0))
      .map((r) => r.transactionHash.toLowerCase())
    if (chainTx.length !== count) violations.push(`seed ${seed} harness: leg ${i} ${chainTx.length} receipts, count ${count}`)
    const execs = executionsOf(world, leg)
      .slice()
      .sort((a, b) => a.execution_number - b.execution_number)
    const tx = execs.map((e) => String(e.tx_hash).toLowerCase())
    if (new Set(tx).size !== tx.length) violations.push(`seed ${seed} recorded twice: leg ${i} ${tx.length} rows, ${new Set(tx).size} transactions`)
    if (execs.length !== count) violations.push(`seed ${seed} database != chain: leg ${i} has ${execs.length} execution row(s), the chain ${count} fill(s)`)
    else if (execs.some((e, x) => e.execution_number !== x + 1)) violations.push(`seed ${seed} database != chain: leg ${i} execution numbers ${execs.map((e) => e.execution_number).join(",")}`)
    else if (tx.some((h, x) => h !== chainTx[x])) violations.push(`seed ${seed} database != chain: leg ${i} execution rows are not the chain's fills in order`)
    const row = world.db.row(leg.id)
    if (row.dca_executed !== count) violations.push(`seed ${seed} database != chain: leg ${i} dca_executed ${row.dca_executed}, the chain ${count}`)
  })
  return { violations, stats, lag, alerts: world.telegram.length }
}
