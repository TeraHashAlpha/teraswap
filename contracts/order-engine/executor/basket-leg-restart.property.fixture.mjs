// [goal 168c R2-1 + R2-2, audit A123b] The property of a Split DCA leg left `executing` two or more fills behind the
// chain, under faults and restarts: the Auditor's draws (its probe s1prop.mjs, checked in here), each seed run twice, on
// this tree and on origin/main's keeper (main-copy.fixture.mjs, 08c697db: main records the latest fill its boot reconcile
// finds as the executor's count). Per seed, against origin/main:
//   0 seeds below origin/main: this tree's count never ends below main's, and every fill main recorded, this tree recorded;
//   0 fills recorded twice: no transaction and no execution number twice;
//   the other legs lose no fill: on each leg but the drawn one, as many fills on the chain and as high a count as main's;
//   never `executing` at the end where main is not; never more fills on the chain than the leg has chunks.
// The longest hold (cycles the drawn leg's row is `executing` after the boot) is printed, with the seed.
// Drawn from the seed (the same stream as the probe): cadence (daily 12 cycles or weekly 6), the leg (3 chunks or more)
// and k (2 to n-1 fills made elsewhere after the keeper's own; the row locked 50 s before the last), the boot (inside the
// basket, after k + 1 ticks, or after its last tick; 100 s, 400 s, 1 h or 5.6 h into the tick), the leg search's failure
// rate per step (0, 0.2, 0.5 or 0.9), ONE fault (none; one failed write of the k fills' rows; an outage of execution-row
// writes from one of them, 1 to 30 cycles; one failed receipt read), a restart right after the fault (0.5), a restart at
// a random cycle (0.4), the owner's cancel (0.3, as the API: only an `active` row), a fill elsewhere after the boot (0.3).
// 200 cycles 60 s apart after the boot (500 weekly), then every pick of every later tick to the basket's end.
//
// The seeds run in two files, side by side (basket-leg-restart.property.test.mjs: 1-170, basket-leg-restart-2.property.test.mjs:
// 171-340): each prints its totals; the 340 seeds per tree are their sum.
//
// [goal 168d R3-1, audit A123c] `insideReads`: the same draws plus, in every process (the boot's and each restart's), ONE
// fill of the drawn leg made by another executor INSIDE a read of the boot path: the nth (1 to 3) read of one kind
// (INSIDE_KINDS: the latest block, the boot window's logs, the leg search's range, the logs of one block, the keeper's
// nonce, the leg's count, the leg's count at a block, a receipt), while the leg's row is held `executing` (the boot
// path's, never the send's), when the contract allows it (count below the total, the order's interval since its last
// fill). The boot process's kind is seed % 8 (each kind ~ 1 seed in 8); the nth and the restarts' kinds come from a
// stream of their own: the round 3 draws are the same seed by seed. Extra check: every number this tree records is the
// fill's place on the chain.
// [goal 168e R4-4, audit A123d] `prunedNode`: the chain's node keeps the state of its last 128 blocks only (no archive
// state: basket-leg-search.fixture.mjs prunedState, around the RPC before any other wrapper), for both trees.
// prunedNodeProperty draws it from a stream of its own, in a third of the seeds; the other draws are unchanged.
// origin/main faces the same fills (`sameWorldAt`, from this tree's run: the cycle and the kind of each fill that
// landed): in that cycle, inside its own first read of the same kind when it makes one (the boot path's reads both trees
// share: the latest block, the window's logs, the keeper's nonce, a receipt, the logs of one block, the leg's count),
// else right after that cycle (the reads only this tree makes: the leg search's range, the count at a block; both come
// after the boot window, so main's window must not see the fill either). When the contract refuses it then (main's own
// keeper filled meanwhile: its row was not held), main's chain holds main's own fill instead.

import assert from "node:assert/strict"

import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, chainHashOf, contractGate, cycleAt, executionsOf, fillElsewhere, opsAlertsOf, sendsOf } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"
import { blocksFollowTime, prunedState } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { FAKE_API_URL, loadExecutor } from "./executor-cycle.fixture.mjs"
import { MAIN_SHA_168, mainExecutorSource } from "./main-copy.fixture.mjs"

const W = 7 * T
const START = Date.parse("2026-12-01T00:00:00.000Z")
const lower = (h) => String(h).toLowerCase()

const load = (source, startAt) => loadExecutor({ ...(source ? { source } : {}), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt })
async function restartOf(world, source) {
  const next = await basketWorld({ loaded: await load(source, world.clock.now), from: world })
  contractGate(next)
  return next
}

/** The chain's RPC, once per chain (shared by every process): the leg search's ranges fail per step, one receipt read fails once. */
function instrument(world, st) {
  const pc = world.chain.publicClient
  if (pc.__r22) return
  pc.__r22 = true
  for (const m of Object.keys(pc)) {
    if (typeof pc[m] !== "function") continue
    const f = pc[m]
    pc[m] = async (a) => {
      const isSearch = m === "getLogs" && typeof a?.args?.orderHash === "string" && a.fromBlock !== a.toBlock
      if (m === "getTransactionReceipt" && st.receiptFault && !st.receiptFaultDone && lower(a?.hash) === st.receiptFault) {
        st.receiptFaultDone = true
        st.faultAt = st.cycle
        throw new Error("fixture: the receipt read failed once")
      }
      if (isSearch) {
        if (st.stepCycle !== st.cycle) {
          st.stepCycle = st.cycle
          st.stepFails = st.r() < st.pSearchFail
        }
        if (st.stepFails) throw new Error("fixture: the node refused the range")
      }
      return f(a)
    }
  }
}

/** [goal 168d R3-1] The kinds of boot-path read a fill made elsewhere can land inside (`insideReads`). */
export const INSIDE_KINDS = Object.freeze(["blockNumber", "windowLogs", "searchLogs", "blockLogs", "nonce", "count", "countAt", "receipt"])

/** [goal 168d R3-1] Does the read `m(a)` belong to `kind` for the order hash `hash`? */
function readOfKind(kind, m, a, hash) {
  const oh = a?.args?.orderHash
  switch (kind) {
    case "blockNumber": return m === "getBlockNumber"
    case "windowLogs": return m === "getLogs" && Array.isArray(oh) && oh.some((h) => lower(h) === hash)
    case "searchLogs": return m === "getLogs" && typeof oh === "string" && lower(oh) === hash && a.fromBlock !== a.toBlock
    case "blockLogs": return m === "getLogs" && typeof oh === "string" && lower(oh) === hash && a.fromBlock === a.toBlock
    case "nonce": return m === "getTransactionCount"
    case "count": return m === "readContract" && a?.functionName === "dcaExecutions" && a.blockNumber === undefined && lower(a.args?.[0]) === hash
    case "countAt": return m === "readContract" && a?.functionName === "dcaExecutions" && a.blockNumber !== undefined && lower(a.args?.[0]) === hash
    case "receipt": return m === "getTransactionReceipt"
    default: return false
  }
}

/**
 * [goal 168d R3-1] The chain's RPC, once per chain, OUTSIDE instrument(): in the process `st.world`, while `st.inside` is
 * armed and the leg's row is `executing`, the nth read of its kind first makes one fill of the leg elsewhere (when the
 * contract allows it), then answers.
 */
function insideReadsOn(world, st, leg) {
  const pc = world.chain.publicClient
  if (pc.__r4) return
  pc.__r4 = true
  for (const m of Object.keys(pc)) {
    if (typeof pc[m] !== "function") continue
    const f = pc[m]
    pc[m] = async (a) => {
      const w = st.world
      const inside = st.inside
      const same = st.sameNow
      if (same && same.left > 0 && w && readOfKind(same.kind, m, a, chainHashOf(w, leg))) {
        same.left = 0
        await landSame(w, st, leg)
      }
      if (inside && inside.left > 0 && w && w.db.row(leg.id).status === "executing" && readOfKind(inside.kind, m, a, chainHashOf(w, leg))) {
        inside.seen++
        if (inside.seen === inside.nth) {
          inside.left = 0
          const nowSec = Math.floor(w.clock.now / 1000)
          const last = w.chain.gate.lastFillSec.get(String(leg.order_data.nonce))
          if (chainCountOf(w, leg) < Number(leg.dca_total) && (last === undefined || nowSec >= last + Number(leg.order_data.dcaInterval))) {
            await fillElsewhere(w, leg)
            st.insideLanded[inside.kind] = (st.insideLanded[inside.kind] ?? 0) + 1
            st.insideCycles[st.insideCycles.length] = { cycle: st.cycle, kind: inside.kind }
          }
        }
      }
      return f(a)
    }
  }
}

/** [goal 168d R3-1] origin/main's copy of a fill this tree saw land inside a read, when the contract allows it. */
async function landSame(world, st, leg) {
  const last = world.chain.gate.lastFillSec.get(String(leg.order_data.nonce))
  const nowSec = Math.floor(world.clock.now / 1000)
  if (chainCountOf(world, leg) >= Number(leg.dca_total) || (last !== undefined && nowSec < last + Number(leg.order_data.dcaInterval))) return
  world.chain.gate.world = world
  await fillElsewhere(world, leg)
  world.clock.now = nowSec * 1000
  st.insideLanded.sameWorld = (st.insideLanded.sameWorld ?? 0) + 1
}

/** [goal 168d R3-1] The kinds of read origin/main makes too (`sameWorldAt`: inside it; the others after the cycle). */
const SHARED_KINDS = new Set(["blockNumber", "windowLogs", "nonce", "receipt", "blockLogs", "count"])

/**
 * One seed on one tree (`source`: null for this tree). [goal 168d R3-1] `insideReads`: see the header. `sameWorldAt`
 * (origin/main's run): this tree's fills that landed inside a read, { cycle, kind }: main gets each (when the contract
 * allows it) inside its own first read of that kind in that cycle when it makes one, else right after the cycle.
 */
export async function runSeed(seed, source, { insideReads = false, sameWorldAt = null, prunedNode = false } = {}) {
  const r = mulberry32(seed)
  const pick = (xs) => xs[Math.floor(r() * xs.length)]
  const weekly = r() < 0.35
  const cadence = weekly ? W : T
  const cycles = weekly ? 6 : 12
  const legI = Math.floor(r() * 3)
  const t0 = Math.floor(START / 1000) - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence, cycles })]
  let world = await basketWorld({ loaded: await load(source, START), baskets: made })
  contractGate(world)
  blocksFollowTime(world)
  if (prunedNode) prunedState(world) // [goal 168e R4-4] innermost: every wrapper after it sees the refused reads too
  const legJ = Number(made[0].legs[legI].dca_total) >= 3 ? legI : 0
  const leg = made[0].legs[legJ]
  const total = Number(leg.dca_total)
  await cycleAt(world, t0, 0, 100)
  const maxK = Math.min(total - 1, cycles - 1)
  if (maxK < 2) return { seed, skip: true }
  const k = 2 + Math.floor(r() * (maxK - 1))
  for (let j = 1; j <= k; j++) {
    world.clock.now = (t0 + j * cadence + 250) * 1000
    if (j === k) Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
    world.clock.now = (t0 + j * cadence + 300) * 1000
    await fillElsewhere(world, leg)
  }
  const inside = r() < 0.5 && k + 1 < cycles
  const bootTick = inside ? k + 1 + Math.floor(r() * (cycles - k - 1)) : cycles + 2 + Math.floor(r() * 4)
  const bootSec = t0 + bootTick * cadence + pick([100, 400, 3600, 20000])
  const st = { r, cycle: 0, stepCycle: -1, stepFails: false, pSearchFail: pick([0, 0, 0.2, 0.5, 0.9]), faultAt: null }
  const fault = pick(["none", "none", "write1", "outage", "receipt"])
  const faultFill = 1 + Math.floor(r() * k)
  const outageLen = 1 + Math.floor(r() * 30)
  const restartAfterFault = r() < 0.5
  const restartAt = r() < 0.4 ? Math.floor(r() * 40) : -1
  const cancelAt = r() < 0.3 ? Math.floor(r() * 40) : -1
  const outsideAfterAt = r() < 0.3 && k + 1 < total ? Math.floor(r() * 20) : -1
  const N = weekly ? 500 : 200
  world.clock.now = bootSec * 1000
  world = await restartOf(world, source)
  instrument(world, st)
  // [goal 168d R3-1] a stream of its own: the round 3 draws above and below are unchanged
  const r4 = mulberry32((seed * 7919) ^ 0x2468ace)
  st.insideLanded = {}
  st.insideCycles = []
  const arm = (kind) => {
    if (!insideReads) return
    st.world = world
    // the count at a block is read once or twice per fill a boot path numbers: its first read, else the nth (1 to 3)
    st.inside = { kind, nth: kind === "countAt" ? 1 : 1 + Math.floor(r4() * 3), left: 1, seen: 0 }
  }
  if (insideReads || sameWorldAt) insideReadsOn(world, st, leg)
  arm(INSIDE_KINDS[seed % INSIDE_KINDS.length])
  let outageFrom = null
  let restarts = 0
  let held = 0
  for (st.cycle = 0; st.cycle < N; st.cycle++) {
    const sec = bootSec + st.cycle * 60
    world.clock.now = sec * 1000
    const target = lower(sendsOf(world, leg)[faultFill]?.hash)
    if (fault === "receipt" && st.cycle === 0) st.receiptFault = target
    if (fault === "write1" || fault === "outage") {
      world.db.fail = (req) => {
        if (req.method !== "POST" || req.table !== "order_executions") return null
        if (outageFrom === null && lower(req.body?.tx_hash) === target) {
          outageFrom = st.cycle
          st.faultAt = st.cycle
          return { status: 503 }
        }
        return fault === "outage" && outageFrom !== null && st.cycle < outageFrom + outageLen ? { status: 503 } : null
      }
    }
    if (cancelAt >= 0 && st.cycle >= cancelAt && world.db.row(leg.id).status === "active") world.db.row(leg.id).status = "cancelled"
    if (st.cycle === outsideAfterAt && world.db.row(leg.id).status !== "cancelled" && chainCountOf(world, leg) < total) {
      world.chain.gate.world = world
      await fillElsewhere(world, leg)
      world.clock.now = sec * 1000
    }
    // [goal 168d R3-1] origin/main: this cycle's fill inside its own read of the same kind, else right after the cycle
    const sameHere = sameWorldAt ? sameWorldAt.filter((x) => x.cycle === st.cycle) : []
    st.world = world
    st.sameNow = sameHere.length > 0 && SHARED_KINDS.has(sameHere[0].kind) ? { kind: sameHere[0].kind, left: 1 } : null
    if (world.db.row(leg.id).status === "executing") held++
    const rel = sec - t0
    await cycleAt(world, t0, Math.floor(rel / T), rel % T)
    if (sameHere.length > 0 && !(st.sameNow && st.sameNow.left === 0)) await landSame(world, st, leg)
    st.sameNow = null
    if ((restartAfterFault && st.faultAt === st.cycle) || st.cycle === restartAt) {
      world = await restartOf(world, source)
      restarts++
      arm(INSIDE_KINDS[Math.floor(r4() * INSIDE_KINDS.length)])
    }
  }
  world.db.fail = () => null
  // every pick of every later tick, to the basket's end and past it
  const endSec = t0 + (cycles + 4) * cadence
  const later = []
  for (let j = 0; j <= cycles + 4; j++) for (const off of [100, 130, cadence / 2 + 100]) later[later.length] = t0 + j * cadence + off
  later.splice(later.length, 0, endSec, endSec + 60, endSec + 120)
  for (const sec of later) {
    if (sec <= bootSec + N * 60) continue
    world.clock.now = sec * 1000
    const rel = sec - t0
    await cycleAt(world, t0, Math.floor(rel / T), rel % T)
  }
  const row = world.db.row(leg.id)
  const chainTx = [...world.chain.receipts.values()]
    .filter((x) => x.status === "success" && x.logs.some((lg) => lg.topics[1].toLowerCase() === chainHashOf(world, leg)))
    .sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0))
    .map((x) => lower(x.transactionHash))
  return {
    seed,
    draw: { weekly, legJ, k, total, inside, fault, restartAfterFault, restartAt, cancelAt, outsideAfterAt, pSearchFail: st.pSearchFail },
    legJ,
    total,
    chain: chainTx.length,
    chainTx,
    dca: Number(row.dca_executed),
    status: row.status,
    rows: executionsOf(world, leg).map((e) => ({ n: e.execution_number, tx: lower(e.tx_hash) })),
    restarts,
    held,
    gaveUp: opsAlertsOf(world, "basket-leg-fill-unrecorded").length,
    legChain: made[0].legs.map((l) => chainCountOf(world, l)),
    legDca: made[0].legs.map((l) => Number(world.db.row(l.id).dca_executed)),
    insideLanded: st.insideLanded,
    insideCycles: st.insideCycles,
    pruned: world.chain.pruned ? { ...world.chain.pruned } : null, // [goal 168e R4-4] the state reads at a block
    numberedNow: world.logs.filter((l) => /numbered by the executor's count now/.test(l)).length,
  }
}

/** Seeds `from`..`to`, each on this tree and on origin/main: { violations, totals }. [goal 168d R3-1] `insideReads`: see the header. */
export async function runProperty(from, to, { insideReads = false, prunedThird = false } = {}) {
  const violations = []
  const t = { seeds: 0, skipped: 0, weekly: 0, inside: 0, restarted: 0, cancelled: 0, outsideAfter: 0, faults: {}, searchFails: 0, gaveUp: 0, equalsChain: 0, mainEqualsChain: 0, longestHold: 0, longestHoldSeed: null, drawnLegFewerSends: [], drawnLegMoreSends: 0, headRows: 0, mainRows: 0 }
  if (insideReads) Object.assign(t, { insideLanded: {}, insideLandedMain: {}, seedsWithInsideFill: 0, numbersChecked: 0 })
  if (prunedThird) Object.assign(t, { archiveDraws: 0, refusedAtBlock: 0, servedAtBlock: 0, seedsRefused: 0, numberedNow: 0, seedsNumberedNow: 0, mainRefusedAtBlock: 0 })
  for (let seed = from; seed <= to; seed++) {
    // [goal 168e R4-4] the node, drawn from a stream of its own (the round 4 draws unchanged): a third of the seeds. The
    // others are the round 4 property's own draws (basket-leg-boot-read*.property.test.mjs runs them, unchanged): skipped.
    const prunedNode = prunedThird && mulberry32((seed * 104_729) ^ 0x168e44)() < 1 / 3
    if (prunedThird && !prunedNode) {
      t.archiveDraws++
      continue
    }
    const head = await runSeed(seed, null, { insideReads, prunedNode })
    // [goal 168d R3-1] main faces the same chain: the fills that landed inside this tree's reads, before the same cycle
    const main = await runSeed(seed, mainExecutorSource(MAIN_SHA_168), { ...(insideReads ? { sameWorldAt: head.insideCycles } : {}), prunedNode })
    if (prunedNode && head.pruned && main.pruned) {
      t.refusedAtBlock += head.pruned.refused
      t.servedAtBlock += head.pruned.served
      t.mainRefusedAtBlock += main.pruned.refused + main.pruned.served
      if (head.pruned.refused > 0) t.seedsRefused++
      t.numberedNow += head.numberedNow
      if (head.numberedNow > 0) t.seedsNumberedNow++
    }
    if (head.skip || main.skip) {
      t.skipped++
      continue
    }
    assert.deepEqual(head.draw, main.draw, `seed ${seed}: the same draws on both trees`)
    t.seeds++
    const d = head.draw
    if (d.weekly) t.weekly++
    if (d.inside) t.inside++
    if (head.restarts > 0) t.restarted++
    if (d.cancelAt >= 0) t.cancelled++
    if (d.outsideAfterAt >= 0) t.outsideAfter++
    if (d.pSearchFail > 0) t.searchFails++
    t.faults[d.fault] = (t.faults[d.fault] ?? 0) + 1
    if (head.gaveUp > 0) t.gaveUp++
    if (head.held > t.longestHold) {
      t.longestHold = head.held
      t.longestHoldSeed = seed
    }
    t.headRows += head.rows.length
    t.mainRows += main.rows.length
    const headTx = new Set(head.rows.map((e) => e.tx))
    if (head.dca < main.dca) violations.push(`seed ${seed} below main: count ${head.dca}, main ${main.dca}`)
    for (const e of main.rows) if (!headTx.has(e.tx)) violations.push(`seed ${seed} below main: main recorded ${e.tx.slice(0, 10)} (#${e.n}), this tree did not`)
    if (headTx.size !== head.rows.length) violations.push(`seed ${seed} a fill recorded twice`)
    if (new Set(head.rows.map((e) => e.n)).size !== head.rows.length) violations.push(`seed ${seed} an execution number twice`)
    if (head.status === "executing" && main.status !== "executing") violations.push(`seed ${seed} still executing at the end`)
    if (head.chain > head.total) violations.push(`seed ${seed} over-filled: ${head.chain} fills of ${head.total}`)
    for (let i = 0; i < 3; i++) {
      if (i === head.legJ) continue
      if (head.legChain[i] < main.legChain[i] || head.legDca[i] < main.legDca[i]) {
        violations.push(`seed ${seed} leg ${i} lost a fill: chain ${head.legChain[i]} (main ${main.legChain[i]}), count ${head.legDca[i]} (main ${main.legDca[i]})`)
      }
    }
    if (head.legChain[head.legJ] < main.legChain[head.legJ]) t.drawnLegFewerSends.push(seed)
    if (head.legChain[head.legJ] > main.legChain[head.legJ]) t.drawnLegMoreSends++
    const eq = head.rows.length === head.chainTx.length && head.rows.every((e) => head.chainTx[e.n - 1] === e.tx)
    if (eq) t.equalsChain++
    if (insideReads) {
      // [goal 168d R3-1] every number this tree records is the fill's place on the chain
      for (const e of head.rows) {
        t.numbersChecked++
        if (head.chainTx[e.n - 1] !== e.tx) violations[violations.length] = `seed ${seed} #${e.n} is not the chain's fill #${e.n}: ${e.tx.slice(0, 10)} is #${head.chainTx.indexOf(e.tx) + 1}`
      }
      for (const [k, n] of Object.entries(head.insideLanded)) t.insideLanded[k] = (t.insideLanded[k] ?? 0) + n
      for (const [k, n] of Object.entries(main.insideLanded)) t.insideLandedMain[k] = (t.insideLandedMain[k] ?? 0) + n
      if (Object.keys(head.insideLanded).length > 0) t.seedsWithInsideFill++
    }
    if (main.rows.length === main.chainTx.length) t.mainEqualsChain++
  }
  return { violations, totals: t }
}

/**
 * [goal 168e R4-4] The two seeds of prunedNodeProperty below origin/main, ACCEPTED BY THE OWNER IN WRITING ON 2026-12-16
 * (FEEDBACK, "Accepted by the owner, 2026-12-16"): reopen before a second executor is ever whitelisted on the V3 contract.
 * Both draw pSearchFail 0.9 (9 in 10 of the leg's ranged log reads refused) and a fill a SECOND executor makes inside the
 * boot path's log search; without past state no read the keeper makes finds that fill. origin/main is ahead by its timing:
 *   170  it numbered the boot's fill (#2) by a later count (3): its count 3, this tree's 2 (the recount still searching);
 *   226  it released the row at once and sent that fill itself (#3); this tree held the row for its search, and the fill was
 *        made by the second executor meanwhile: never found (and two other legs each sent one fill fewer).
 * Pinned whole: on dc887eba 29 seeds were below origin/main.
 */
export const PRUNED_ACCEPTED_VIOLATIONS = Object.freeze({
  170: Object.freeze(["seed 170 below main: count 2, main 3", "seed 170 still executing at the end"]),
  226: Object.freeze([
    "seed 226 below main: count 2, main 3",
    "seed 226 below main: main recorded 0x8046e461 (#3), this tree did not",
    "seed 226 leg 0 lost a fill: chain 1 (main 2), count 1 (main 2)",
    "seed 226 leg 2 lost a fill: chain 0 (main 1), count 0 (main 1)",
  ]),
})

/**
 * [goal 168e R4-4, audit A123d] The round 4 seeds again (the boot-read property's draws, fills inside every read of the
 * boot path), with a node without archive state in a third of the draws (its own stream): 0 seeds below origin/main (its
 * count and every fill it recorded), 0 fills twice, every number the chain's place. Run for those seeds only (the
 * others are the round 4 property's, run unchanged by basket-leg-boot-read*.property.test.mjs).
 */
export async function prunedNodeProperty(from, to) {
  const { violations, totals: t } = await runProperty(from, to, { insideReads: true, prunedThird: true })
  console.log(`[168e R4-4 pruned-node property, seeds ${from}-${to}] ${JSON.stringify(t)}`)
  // [goal 168e] CHANGED EXPECTATION, ACCEPTED BY THE OWNER IN WRITING ON 2026-12-16: SEEDS 170 AND 226 STAY BELOW ORIGIN/MAIN
  // (PRUNED_ACCEPTED_VIOLATIONS). Every other seed: no violation. Those two: exactly these violations, no more, no fewer.
  const seedOf = (v) => Number(String(v).split(" ")[1])
  const isAccepted = (v) => Object.hasOwn(PRUNED_ACCEPTED_VIOLATIONS, seedOf(v))
  const others = violations.filter((v) => !isAccepted(v))
  assert.deepEqual(others.slice(0, 20), [], `${others.length} violation(s) outside the seeds the owner accepted`)
  const expected = Object.entries(PRUNED_ACCEPTED_VIOLATIONS)
    .filter(([seed]) => Number(seed) >= from && Number(seed) <= to)
    .flatMap(([, v]) => v)
  assert.deepEqual(violations.filter(isAccepted).sort(), [...expected].sort(), "the accepted seeds' violations, exactly (a change is a finding: fixed, or worse)")
  assert.equal(t.seeds + t.skipped + t.archiveDraws, to - from + 1, "control: every seed drawn")
  // the node was drawn in about a third of the seeds and mattered: it refused reads at a block, the count now numbered fills
  assert.ok(t.seeds + t.skipped >= Math.floor((to - from + 1) / 4) && t.seeds + t.skipped <= Math.ceil((to - from + 1) / 2.4), `control: the node in ${t.seeds + t.skipped} of ${to - from + 1} seeds`)
  // CHANGED CONTROL (goal 168e, before its first full run): A QUARTER, NOT HALF, OF THE NODE'S SEEDS HAD A READ AT A BLOCK
  // REFUSED: measured 25 of 71 (seeds 1-170) and 17 of 58 (171-340); dcd59051's half was a guess the violations hid (many
  // draws never reach a past-block read: no leg left behind, or every fill numbered by the logs)
  assert.ok(t.seedsRefused >= Math.floor(t.seeds / 4), `control: only ${t.seedsRefused} seed(s) of ${t.seeds} had a read at a block refused`)
  assert.ok(t.seedsNumberedNow > 0, "control: no fill numbered by the count now")
  assert.equal(t.mainRefusedAtBlock, 0, "control: origin/main reads no state at a past block")
  for (const key of ["restarted", "searchFails", "gaveUp"]) assert.ok(t[key] > 0, `control: no seed with ${key}`)
  assert.ok(t.numbersChecked > t.seeds, "control: numbers checked")
  assert.ok(t.headRows > t.mainRows, "control: this tree records fills main does not")
  assert.ok(t.longestHold <= 200, `the longest hold: ${t.longestHold} cycles (seed ${t.longestHoldSeed})`)
}

/** [goal 168d R3-1] The run and its controls, for seeds `from`..`to` (shared with the -2 file). */
export async function bootReadProperty(from, to) {
  const { violations, totals: t } = await runProperty(from, to, { insideReads: true })
  console.log(`[168d R3-1 boot-read property, seeds ${from}-${to}] ${JSON.stringify(t)}`)
  assert.deepEqual(violations.slice(0, 20), [], `${violations.length} violation(s)`)
  assert.equal(t.seeds + t.skipped, to - from + 1, "control: every seed ran")
  // the property drew what it is about: a fill inside each kind of boot-path read, on this tree. The keeper's nonce is
  // read by the boot only for a row with NO fill in its window, which these draws never leave (a leg two or more behind,
  // its latest fill in the window): basket-leg-boot-fill-number.test.mjs K1 lands a fill inside that read.
  for (const k of INSIDE_KINDS) if (k !== "nonce") assert.ok((t.insideLanded[k] ?? 0) > 0, `control: no fill landed inside a ${k} read`)
  assert.ok(t.seedsWithInsideFill >= Math.floor((to - from + 1) / 3), `control: only ${t.seedsWithInsideFill} seed(s) with a fill inside a read`)
  for (const key of ["restarted", "searchFails", "gaveUp"]) assert.ok(t[key] > 0, `control: no seed with ${key}`)
  assert.ok(t.numbersChecked > t.seeds, "control: numbers checked")
  assert.ok(t.headRows > t.mainRows, "control: this tree records fills main does not")
  assert.ok(t.longestHold <= 200, `the longest hold: ${t.longestHold} cycles (seed ${t.longestHoldSeed})`)
}
