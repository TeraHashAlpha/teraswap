// basket-leg-send.property.fixture.mjs — TEST-ONLY (not a test): goal 167's property run of a Split DCA leg's send path,
// through the SHIPPED cycle (setTimeout faked by the caller). One basket of 3 + 2 + 1 chunks over 6 daily cycles ("buy now"
// mode, so 3 grace ticks), cycles at five points of every tick, and, drawn per cycle from the seed:
//   receipt   the transaction's receipt cannot be read (the send happened)
//   infra     the write that records that miss fails too (the row is left `executing`)
//   patch     the order patch that records a fill fails (live path and reconcile)
//   row       the order_executions insert fails
//   restart   a new keeper process before the cycle (the old one's memory is gone: its reconcile list, its backoffs)
// Faults stop after tick 6; ticks 7 and 8 (grace) are quiet, so what was owed can be recorded.
// Properties, per leg:
//   P1 its transactions in a tick never outnumber the picks of that leg the journal stored for that tick (a pick is
//      never sent twice);
//   P2 its transactions never pass its signed count n;
//   P3 at the end its execution rows are exactly the chain's fills: as many as the executor's count, numbered 1..count,
//      one per transaction of the chain, and the row's dca_executed says the same.

import { T, chainCountOf, cycleAt, executionsOf, legWorld, restart } from "./basket-leg-send.fixture.mjs"

export function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const OFFSETS = [100, 130, T / 2 + 100, T / 2 + 130, T - 100]
export const FAULT_TICKS = 7 // ticks 0..6 draw faults; 7 and 8 are quiet
export const LAST_TICK = 8

const isOrderPatch = (req, field) => req.method === "PATCH" && req.table === "orders" && req.body !== null && typeof req.body === "object" && field in req.body

/**
 * One seed. Returns { violations, stats }. `p` overrides the fault probabilities.
 * @param {number} seed
 */
export async function runSeed(seed, p = { receipt: 0.15, infra: 0.3, patch: 0.1, row: 0.1, restart: 0.12 }, onCycle = null) {
  const rng = mulberry32(seed)
  let { world, made, t0 } = await legWorld()
  const basket = made[0]
  const legs = basket.legs
  const sendsAt = [] // { nonce, sec }
  const real = world.chain.walletClient.writeContract
  world.chain.walletClient.writeContract = async (req) => {
    const hash = await real(req)
    sendsAt.push({ nonce: req.args[0].nonce.toString(), sec: Math.floor(world.chain.gate.world.clock.now / 1000), hash })
    return hash
  }
  const stats = { cycles: 0, receipt: 0, infra: 0, patch: 0, row: 0, restarts: 0, sends: 0 }
  const violations = []
  for (let tick = 0; tick <= LAST_TICK; tick++) {
    for (const offset of OFFSETS) {
      const faulty = tick < FAULT_TICKS
      const f = {
        receipt: faulty && rng() < p.receipt,
        infra: false,
        patch: faulty && rng() < p.patch,
        row: faulty && rng() < p.row,
        restart: faulty && rng() < p.restart,
      }
      f.infra = f.receipt && rng() < p.infra
      if (f.restart) {
        world = await restart(world)
        stats.restarts++
      }
      for (const k of ["receipt", "infra", "patch", "row"]) if (f[k]) stats[k]++
      world.chain.receiptUnavailable = f.receipt
      world.db.fail = (req) => {
        if (f.infra && isOrderPatch(req, "last_infra_miss_reason")) return { status: 503 }
        if (f.patch && isOrderPatch(req, "dca_executed")) return { status: 503 }
        if (f.row && req.method === "POST" && req.table === "order_executions") return { status: 503 }
        return null
      }
      const mark = world.logs.length
      await cycleAt(world, t0, tick, offset)
      if (onCycle) onCycle({ world, legs, tick, offset, f, logs: world.logs.slice(mark) })
      world.chain.receiptUnavailable = false
      world.db.fail = () => null
      stats.cycles++
    }
  }
  stats.sends = sendsAt.length
  const journal = world.db.tables.basket_ticks.filter((r) => r.basket_id === basket.basket.id)
  legs.forEach((leg, i) => {
    const nonce = String(leg.order_data.nonce)
    const mine = sendsAt.filter((s) => s.nonce === nonce)
    const byTick = new Map()
    for (const s of mine) {
      const k = Math.floor((s.sec - t0) / T)
      byTick.set(k, (byTick.get(k) ?? 0) + 1)
    }
    for (const [k, sent] of byTick) {
      const picks = journal.filter((r) => r.tick === k).flatMap((r) => (Array.isArray(r.picks) ? r.picks : [])).filter((pk) => pk.leg === i).length
      if (sent > picks) violations.push(`seed ${seed} P1: leg ${i} sent ${sent} transaction(s) in tick ${k} on ${picks} stored pick(s)`)
    }
    const n = Number(leg.dca_total)
    if (mine.length > n) violations.push(`seed ${seed} P2: leg ${i} sent ${mine.length} transaction(s), n = ${n}`)
    const count = chainCountOf(world, leg)
    const execs = executionsOf(world, leg)
    const numbers = execs.map((e) => e.execution_number).sort((a, b) => a - b)
    const hashes = new Set(execs.map((e) => String(e.tx_hash).toLowerCase()))
    const chainHashes = new Set(mine.map((s) => s.hash.toLowerCase()))
    const row = world.db.row(leg.id)
    if (execs.length !== count) violations.push(`seed ${seed} P3: leg ${i} has ${execs.length} execution row(s), the chain ${count} fill(s)`)
    else if (numbers.some((x, j) => x !== j + 1)) violations.push(`seed ${seed} P3: leg ${i} execution numbers ${numbers.join(",")}`)
    else if ([...chainHashes].some((h) => !hashes.has(h))) violations.push(`seed ${seed} P3: leg ${i} execution rows are not the chain's transactions`)
    if (row.dca_executed !== count) violations.push(`seed ${seed} P3: leg ${i} dca_executed ${row.dca_executed}, the chain ${count}`)
  })
  return { violations, stats }
}
