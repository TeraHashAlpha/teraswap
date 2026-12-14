// [goal 167 B] The property run of 164-details.md for a Split DCA leg short of balance or allowance, 300 seeds, through the
// SHIPPED cycle (setTimeout faked). One basket of 3 + 2 + 1 chunks over 6 daily cycles ("buy now" mode: grace ticks 6-8),
// cycles at 8 points of every tick (the slot, the back-off's retries, the second slot), and, drawn from the seed per leg:
// up to two shortfall windows (start tick 0-7, a start inside the tick, 1-4 ticks long) of one kind:
//   scan      the wallet is short when the keeper looks (canExecute false: nothing is attempted, as on origin/main)
//   balance / allowance              short only at the send's gas estimate: the executor's own error, selector only
//   text-balance / text-allowance    the same, a node's revert text
// and a keeper restart before 5% of the cycles. Properties, checked after EVERY cycle and at the end, per leg:
//   Q1 its transactions never pass its signed count n;
//   Q2 never more than 2 of its chunks bought in one tick;
//   Q3 a pick is never bought twice: its transactions in a tick never outnumber the journal's picks of it for that tick;
//   Q4 it is never failed, and nothing is ever counted on the 8-miss ladder (no other fault is drawn);
//   Q5 the basket ends as today: completed when every leg reached n, never completed otherwise.
// Report only (164: the pace of the other two legs while one leg is unfunded): for each tick in which exactly one leg was
// short from its first cycle to its last, the other legs' purchases in that tick against a run of the same basket with no
// shortfall (same, fewer, more).
// On origin/main 8ebeac6e the same 300 seeds fail Q4 (see FEEDBACK: the count of seeds and violations).
//
// Run: node --test contracts/order-engine/executor/basket-leg-unfunded.property.test.mjs

import { test, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { T, contractGate, cycleAt, legWorld, raceShort, restart, sendsOf } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"

const SEEDS = 300
const LAST_TICK = 8
const OFFSETS = [100, 130, 200, 400, 1_000, T / 2 + 100, T / 2 + 130, T - 100]
const KINDS = ["scan", "balance", "allowance", "text-balance", "text-allowance"]

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** The windows of one seed: per leg, a list of { from, to, kind } in cycle indexes (tick * OFFSETS.length + i). */
function drawWindows(rng) {
  return [0, 1, 2].map(() => {
    const out = []
    const count = rng() < 0.75 ? (rng() < 0.4 ? 2 : 1) : 0
    for (let k = 0; k < count; k++) {
      const startTick = Math.floor(rng() * 8)
      const from = startTick * OFFSETS.length + Math.floor(rng() * OFFSETS.length)
      const to = from + Math.floor((1 + rng() * 4) * OFFSETS.length)
      out.push({ from, to, kind: KINDS[Math.floor(rng() * KINDS.length)] })
    }
    return out
  })
}

/** One seed (null: the run with no shortfall). Returns { violations, stats, perTick, shortAll }. */
async function runSeed(seed) {
  const rng = seed === null ? () => 0.99 : mulberry32(seed * 7919 + 167)
  const windows = seed === null ? [[], [], []] : drawWindows(rng)
  let { world, made, t0 } = await legWorld()
  const basket = made[0]
  const legs = basket.legs
  const nonces = legs.map((l) => String(l.order_data.nonce))
  const race = await raceShort(world)
  const gate = contractGate(world)
  const violations = []
  const stats = { cycles: 0, restarts: 0, shortCycles: 0, raceAttempts: 0, sends: 0 }
  const perTick = [] // per tick: purchases per leg
  const shortAll = [] // per tick: per leg, short in every cycle of the tick
  const v = (msg) => violations.push(`seed ${seed} ${msg}`)
  for (let tick = 0; tick <= LAST_TICK; tick++) {
    const before = legs.map((l) => sendsOf(world, l).length)
    const shortEvery = [true, true, true]
    for (let i = 0; i < OFFSETS.length; i++) {
      const c = tick * OFFSETS.length + i
      if (seed !== null && rng() < 0.05) {
        world = await restart(world)
        stats.restarts++
      }
      race.clear()
      gate.short.clear()
      legs.forEach((_, j) => {
        const w = windows[j].find((x) => c >= x.from && c < x.to)
        if (!w) {
          shortEvery[j] = false
          return
        }
        stats.shortCycles++
        if (w.kind === "scan") gate.short.set(nonces[j], j % 2 === 0 ? "balance" : "allowance")
        else race.set(nonces[j], w.kind)
      })
      await cycleAt(world, t0, tick, OFFSETS[i])
      stats.cycles++
      legs.forEach((leg, j) => {
        const row = world.db.row(leg.id)
        if (row.status === "failed") v(`Q4: leg ${j} failed at tick ${tick} +${OFFSETS[i]} (${row.error})`)
        if (Number(row.consecutive_failures ?? 0) !== 0) v(`Q4: leg ${j} counted ${row.consecutive_failures} on the ladder at tick ${tick} +${OFFSETS[i]}`)
        if (sendsOf(world, leg).length > Number(leg.dca_total)) v(`Q1: leg ${j} sent ${sendsOf(world, leg).length}, n = ${leg.dca_total}`)
      })
    }
    const bought = legs.map((l, j) => sendsOf(world, l).length - before[j])
    bought.forEach((b, j) => {
      if (b > 2) v(`Q2: leg ${j} bought ${b} chunks in tick ${tick}`)
    })
    const journal = world.db.tables.basket_ticks.filter((r) => r.basket_id === basket.basket.id && r.tick === tick)
    bought.forEach((b, j) => {
      const picks = journal.flatMap((r) => (Array.isArray(r.picks) ? r.picks : [])).filter((pk) => pk.leg === j).length
      if (b > picks) v(`Q3: leg ${j} bought ${b} in tick ${tick} on ${picks} stored pick(s)`)
    })
    perTick.push(bought)
    shortAll.push(shortEvery)
  }
  // Q4 once more and Q5, after the last grace tick and the orders' own expiry
  race.clear()
  gate.short.clear()
  await cycleAt(world, t0, 10, 3_700)
  legs.forEach((leg, j) => {
    if (world.db.row(leg.id).status === "failed") v(`Q4: leg ${j} failed at the end`)
  })
  const allAtN = legs.every((l) => world.db.row(l.id).dca_executed === Number(l.dca_total))
  const status = world.db.tables.baskets.find((b) => b.id === basket.basket.id).status
  if (allAtN && status !== "completed") v(`Q5: every leg at n, the basket ${status}`)
  if (!allAtN && status === "completed") v(`Q5: the basket completed with a leg short of n`)
  stats.raceAttempts = [...race.attempts.values()].reduce((a, b) => a + b, 0)
  stats.sends = legs.reduce((a, l) => a + sendsOf(world, l).length, 0)
  stats.completed = status === "completed" ? 1 : 0
  return { violations, stats, perTick, shortAll }
}

test(`[167 B] Q1-Q5 over ${SEEDS} seeds: a leg short of balance or allowance is never failed, never counted, never bought beyond n, twice, or more than 2 a tick`, async () => {
  const base = await runSeed(null)
  assert.deepEqual(base.violations, [])
  const violations = []
  const totals = { cycles: 0, restarts: 0, shortCycles: 0, raceAttempts: 0, sends: 0, completed: 0 }
  const pace = { same: 0, fewer: 0, more: 0, ticks: 0 }
  for (let seed = 1; seed <= SEEDS; seed++) {
    const out = await runSeed(seed)
    violations.push(...out.violations)
    for (const k of Object.keys(totals)) totals[k] += out.stats[k]
    out.shortAll.forEach((short, tick) => {
      if (short.filter(Boolean).length !== 1) return
      pace.ticks++
      short.forEach((s, j) => {
        if (s) return
        const d = out.perTick[tick][j] - base.perTick[tick][j]
        if (d === 0) pace.same++
        else if (d < 0) pace.fewer++
        else pace.more++
      })
    })
  }
  console.log(`[167 B] property totals ${JSON.stringify(totals)}; pace of the other legs in ${pace.ticks} ticks with exactly one leg short throughout: same ${pace.same}, fewer ${pace.fewer}, more ${pace.more} (against the run with no shortfall)`)
  // the shortfalls did happen, and the race reached the send's estimate, in numbers that make the run mean something
  assert.ok(totals.shortCycles > 5_000 && totals.raceAttempts > 1_000 && totals.restarts > 500, JSON.stringify(totals))
  const byProperty = {}
  for (const x of violations) {
    const q = x.match(/ (Q\d):/)?.[1] ?? "?"
    byProperty[q] = (byProperty[q] ?? 0) + 1
  }
  const seeds = new Set(violations.map((x) => x.split(" ")[1])).size
  assert.deepEqual(violations, [], `${violations.length} violation(s) in ${seeds} seed(s), ${JSON.stringify(byProperty)}: ${violations.slice(0, 20).join("; ")}`)
})
