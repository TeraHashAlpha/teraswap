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

import assert from "node:assert/strict"

import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, chainHashOf, contractGate, cycleAt, executionsOf, fillElsewhere, opsAlertsOf, sendsOf } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"
import { blocksFollowTime } from "./basket-leg-search.fixture.mjs"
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

/** One seed on one tree (`source`: null for this tree). */
export async function runSeed(seed, source) {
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
    if (world.db.row(leg.id).status === "executing") held++
    const rel = sec - t0
    await cycleAt(world, t0, Math.floor(rel / T), rel % T)
    if ((restartAfterFault && st.faultAt === st.cycle) || st.cycle === restartAt) {
      world = await restartOf(world, source)
      restarts++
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
  }
}

/** Seeds `from`..`to`, each on this tree and on origin/main: { violations, totals }. */
export async function runProperty(from, to) {
  const violations = []
  const t = { seeds: 0, skipped: 0, weekly: 0, inside: 0, restarted: 0, cancelled: 0, outsideAfter: 0, faults: {}, searchFails: 0, gaveUp: 0, equalsChain: 0, mainEqualsChain: 0, longestHold: 0, longestHoldSeed: null, drawnLegFewerSends: [], drawnLegMoreSends: 0, headRows: 0, mainRows: 0 }
  for (let seed = from; seed <= to; seed++) {
    const head = await runSeed(seed, null)
    const main = await runSeed(seed, mainExecutorSource(MAIN_SHA_168))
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
    if (main.rows.length === main.chainTx.length) t.mainEqualsChain++
  }
  return { violations, totals: t }
}
