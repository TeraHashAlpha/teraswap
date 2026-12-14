// Seeded property test of basket-coordinator.js, added after the audit of 2026-11-16 (blocked 0C/3H; SPEC-BASKET-DCA §4,
// "Added after the audit"). Random baskets, a clock that moves forward while the injected calls are pending, leg
// orders whose state changes between polls, polls from keepers of other chains, and journal writes that fail or
// lose their answer. Every poll is a fresh coordinateBasket call on fresh copies of the rows, as after a restart.
//
// Four invariants, checked on every poll of every run:
//   I1  never a pick for a leg that cannot execute (an order not 'active' or 'executing', its signed expiry come, or
//       nothing left to buy), and no pick at all while any leg with chunks left cannot execute and is not stopped (S-2;
//       goal 162 C: stopped = 'cancelled', 'expired' or 'failed' with chunks left);
//   I2  never a row or a pick for a tick past its deadline: a row is written only before its time + T / 2 (the
//       reference row before t0 + T / 2), with decided_at = the clock it was written at; a pick is returned only while
//       its tick is the current one, from its slot time on, and only with its row in the journal (S-1);
//   I3  nothing at all for a basket of another chain: no read, no write, no price, no pick (S-3);
//   I4  at most one row per (basket, tick), on a store that does NOT enforce the unique key, so the property is the
//       coordinator's own (decide once).
//
// [goal 162 C] And five on baskets whose legs stop (an order cancelled, expired or failed) and come back, at any poll:
//   P1  a stopped leg is never picked (no stored pick at a decision, no pick returned);
//   P2  never beyond n, never more than 2 chunks of one leg per tick;
//   P3  after a stop at any tick, in soft mode, both other legs are complete by the last grace tick whenever they have a
//       price at every tick (every pick executes; a stable leg's price is in its band: out of it, it does not buy);
//   P4  at every tick the chunks picked for live legs are at most the calendar's due over the live legs;
//   P5  a leg that returns to active is picked again (while a tick is still to be decided: one that comes back after the
//       last grace tick's decision has no tick left), and nothing is bought twice.
//
// The oracle is written from the spec, not from the module: the executable statuses and the deadlines are spelled
// out here, so a coordinator that changed its own constants would not change the check.
//
// To run other seeds, change SEEDS in a scratch copy. No network, no real clock. Node 20 and 22.

import { test, describe, before } from "node:test"
import assert from "node:assert/strict"

import { GRACE_TICKS, chooseN } from "./basket-scheduler.js"
import { COORDINATOR_REASONS as R, FIRST_BUY, REFERENCE_TICK, basketTimeline, coordinateBasket } from "./basket-coordinator.js"

/** Seeds 1 … 300: one random basket and one random life per seed. */
const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1)

// ------------------------------------------------------------------------------------------------ the spec, spelled out
const EXECUTABLE = ["active", "executing"] // SPEC §4: a leg with chunks left must be one of these
const STOPPED = ["cancelled", "expired", "failed"] // SPEC §4: or one of these, and then the other legs go on without it
const DAY = 86_400
const CHAIN = 8453
const SPLITS = [
  [[1, 4], [1, 4], [1, 2]],
  [[2, 5], [2, 5], [1, 5]],
  [[1, 3], [1, 3], [1, 3]],
  [[3, 10], [3, 10], [2, 5]],
]
const CADENCES = [DAY, 3 * DAY, 7 * DAY]
const OTHER_STATUSES = ["cancelled", "expired", "failed", "executed", "paused-by-something-new"]
const OTHER_CHAINS = [1, 10, 42161]
const LEGS = [0, 1, 2]

/** Ticks and deadlines from SPEC §4, independently of basketTimeline. */
function specTimes(basket) {
  const T = basket.cadence_s
  const first = basket.first_buy === FIRST_BUY.REFERENCE ? basket.t0 + T : basket.t0
  const lastTick = basket.cycles + GRACE_TICKS - 1
  const tickTime = (t) => first + t * T
  return {
    T,
    lastTick,
    tickTime,
    end: tickTime(lastTick + 1),
    tickAt: (now) => (now < first ? null : Math.floor((now - first) / T)),
    deadline: (t) => (t === REFERENCE_TICK ? basket.t0 + T / 2 : tickTime(t) + T / 2),
    slotTime: (t, slot) => tickTime(t) + (slot - 1) * (T / 2),
  }
}

// ------------------------------------------------------------------------------------------------ the world
const through = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)))
const iso = (seconds) => new Date(seconds * 1000).toISOString()

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeScenario(seed, { maxCycles = 12, earlyExpiry = 0.12, noPrice = 0.08 } = {}) {
  const rnd = mulberry32(seed)
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)]
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1))
  const cadence = pick(CADENCES)
  const cycles = int(6, maxCycles)
  const weights = pick(SPLITS)
  const n = chooseN(weights, int(60, 5_000), cycles, pick([3, 16]))
  const stableLeg = rnd() < 0.3 ? int(0, 2) : null
  const t0 = 1_800_000_000 + int(0, 10_000_000)
  const basket = {
    id: `basket-${seed}`,
    wallet: `0x${"b".repeat(40)}`,
    chain_id: CHAIN,
    token_in: `0x${"a".repeat(40)}`,
    capital: "1000000000",
    cadence_s: cadence,
    cycles,
    t0,
    first_buy: rnd() < 0.5 ? FIRST_BUY.REFERENCE : FIRST_BUY.NOW,
    mode: rnd() < 0.7 ? "soft" : "rigid",
    threshold_bps: pick([1000, 2500, 4000]),
    stable_leg: stableLeg,
    band_bps: stableLeg === null ? null : pick([100, 300]),
    band_ack_at: null,
    status: "active",
  }
  for (const i of LEGS) {
    basket[`leg${i}_token_out`] = `0x${String(i + 1).repeat(40)}`
    basket[`leg${i}_weight_num`] = weights[i][0]
    basket[`leg${i}_weight_den`] = weights[i][1]
    basket[`leg${i}_n`] = n[i]
    basket[`leg${i}_order_hash`] = `0x${`0${i + 10}`.slice(-2).repeat(32)}`
  }
  const times = specTimes(basket)
  const signedExpiry = t0 + (cycles + (basket.first_buy === FIRST_BUY.NOW ? 3 : 4)) * cadence + 3_600
  const orders = LEGS.map((i) => ({
    id: `order-${seed}-${i}`,
    basket_id: basket.id,
    order_type: "dca",
    status: "active",
    chain_id: CHAIN,
    wallet: basket.wallet,
    token_in: basket.token_in,
    token_out: basket[`leg${i}_token_out`],
    dca_total: n[i],
    dca_executed: 0,
    order_hash: basket[`leg${i}_order_hash`],
    order_data: {
      owner: basket.wallet,
      tokenIn: basket.token_in,
      tokenOut: basket[`leg${i}_token_out`],
      dcaTotal: String(n[i]),
      // Now and then a signed expiry inside the basket's life, so that it comes while the basket runs.
      expiry: String(rnd() < earlyExpiry ? int(t0, times.end) : signedExpiry),
    },
  }))
  // A random walk per leg, one price per tick (index 0 = before the first tick); a stable leg stays near 1.
  const prices = []
  const level = LEGS.map((i) => (i === stableLeg ? 1 : 10 + rnd() * 1000))
  for (let k = 0; k <= times.lastTick + 2; k += 1) {
    prices.push(
      LEGS.map((i) => {
        level[i] = i === stableLeg ? 1 + (rnd() - 0.5) * 0.04 : level[i] * (1 + (rnd() - 0.5) * 0.3)
        return rnd() < noPrice ? null : level[i]
      }),
    )
  }
  // Polls: a few in every tick, many of them near the instants that matter (the tick time, + T / 2, the next tick).
  const T = cadence
  const offsets = [0, 1, 5, 60, T / 2 - 60, T / 2 - 1, T / 2, T / 2 + 1, T - 60, T - 1]
  const schedule = []
  for (const s of [-180, -60, -1, 0, 7, T / 2 - 1, T / 2]) if (rnd() < 0.4) schedule.push(t0 + s)
  for (let t = 0; t <= times.lastTick + 1; t += 1) {
    const count = int(1, 5)
    for (let k = 0; k < count; k += 1) schedule.push(times.tickTime(t) + (rnd() < 0.8 ? pick(offsets) : Math.floor(rnd() * T)))
  }
  schedule.sort((a, b) => a - b)
  return { rnd, pick, int, basket, orders, times, prices, schedule }
}

/** One life of one basket: every poll, its result and what the four invariants found. */
async function live(seed) {
  const s = makeScenario(seed)
  const { rnd, pick, basket, orders, times } = s
  const store = [] // basket_ticks rows; the unique key is deliberately NOT enforced (I4)
  const violations = { I1: [], I2: [], I3: [], I4: [] }
  const reasons = {}
  let clock = s.schedule[0]
  let polls = 0
  let straddles = 0 // polls in which the clock passed a deadline while an injected call was pending
  let lastPicks = []
  let besideStopped = 0 // polls that returned picks while another leg was stopped

  for (const scheduled of s.schedule) {
    if (basket.status !== "active") break
    clock = Math.max(clock, scheduled)
    // Between polls: the outside world changes the leg orders.
    for (const i of LEGS) {
      const r = rnd()
      if (r < 0.03) orders[i].status = pick(OTHER_STATUSES)
      else if (r < 0.06) orders[i].status = "executing"
      else if (r < 0.4) orders[i].status = "active"
    }
    const foreign = rnd() < 0.08 ? pick(OTHER_CHAINS) : null
    const inFlight = rnd() < 0.1 ? lastPicks.map((p) => ({ orderId: p.orderId })) : []

    // The injected calls. Each may answer later than it was asked: the clock jumps forward while it is pending.
    const at = { calls: [], inserts: [] }
    const deadlines = []
    const pending = () => {
      if (rnd() < 0.3) {
        const before = clock
        clock += pick([1, 2, 30, 600, Math.floor(times.T / 4), times.T / 2, times.T]) * (rnd() < 0.5 ? 1 : rnd())
        clock = Math.ceil(clock)
        deadlines.push([before, clock])
      }
    }
    const db = {
      async readTicks(basketId) {
        at.calls.push("readTicks")
        const rows = through(store.filter((row) => row.basket_id === basketId)).reverse()
        pending()
        return rows
      },
      async insertTick(row) {
        at.calls.push("insertTick")
        at.inserts.push({ row: through(row), clock })
        const outcome = rnd()
        if (outcome < 0.08) {
          pending()
          throw new Error("write failed")
        }
        const stored = { id: `row-${store.length}`, ...through(row) }
        store.push(stored)
        pending()
        if (outcome < 0.16) throw new Error("the answer was lost; the row is stored")
        return through(stored)
      },
      async setBasketStatus(basketId, status) {
        at.calls.push("setBasketStatus")
        pending()
        if (basketId !== basket.id || basket.status !== "active") return false
        basket.status = status
        return true
      },
    }
    const resolvePrice = async (token, hint) => {
      at.calls.push("resolvePrice")
      const leg = LEGS.find((i) => basket[`leg${i}_token_out`] === token)
      const tick = times.tickAt(clock)
      const price = s.prices[tick === null ? 0 : Math.min(tick + 1, s.prices.length - 1)][leg]
      pending()
      if (price === null) return { price: null }
      return hint.stable ? { price, source: "prop", bandAdd: rnd() < 0.5 ? 0 : 0.003 } : { price, source: "prop" }
    }

    const input = { basket: through(basket), orders: through(orders), inFlight }
    const result = await coordinateBasket(input, { now: () => clock, db, resolvePrice, chainId: foreign ?? CHAIN })
    polls += 1
    reasons[result.reason ?? "picks"] = (reasons[result.reason ?? "picks"] ?? 0) + 1
    const after = clock // the coordinator's last reading: the clock moves only while an injected call is pending
    const where = `seed ${seed}, poll ${polls} (t0 + ${after - basket.t0} s, ${result.reason ?? "picks"})`
    if (deadlines.some(([from, to]) => crossesDeadline(times, from, to))) straddles += 1

    // I3: another chain's basket: nothing at all.
    if (foreign !== null) {
      if (at.calls.length > 0) violations.I3.push(`${where}: ${at.calls.join(", ")} for a basket of another chain`)
      if (result.picks.length > 0) violations.I3.push(`${where}: a pick for a basket of another chain`)
      if (result.reason !== R.CHAIN_MISMATCH) violations.I3.push(`${where}: answered ${result.reason}`)
    }

    // I1: no pick for a leg that cannot execute, and none at all while any leg with chunks left cannot.
    // [goal 162 C, owner decision 2026-12-11] CHANGED EXPECTATION: "NONE AT ALL" NO LONGER HOLDS FOR A STOPPED LEG (THE OTHER
    // LEGS GO ON); "NEVER A PICK FOR THAT LEG ITSELF" (BELOW) IS UNCHANGED.
    const stopped = (i) => orders[i].dca_executed < orders[i].dca_total && STOPPED.includes(orders[i].status)
    const cannot = (i) =>
      orders[i].dca_executed < orders[i].dca_total &&
      !stopped(i) &&
      (!EXECUTABLE.includes(orders[i].status) || after >= Number(orders[i].order_data.expiry))
    if (result.picks.length > 0 && LEGS.some(stopped)) besideStopped += 1
    if (result.picks.length > 0 && LEGS.some(cannot)) violations.I1.push(`${where}: picks while leg ${LEGS.find(cannot)} cannot execute`)
    for (const p of result.picks) {
      const order = orders.find((o) => o.id === p.orderId)
      if (!order) violations.I1.push(`${where}: a pick for an order that is not a leg`)
      else if (!EXECUTABLE.includes(order.status)) violations.I1.push(`${where}: a pick for a '${order.status}' leg`)
      else if (after >= Number(order.order_data.expiry)) violations.I1.push(`${where}: a pick for a leg whose signed expiry has come`)
      else if (order.dca_executed >= order.dca_total) violations.I1.push(`${where}: a pick for a complete leg`)
    }

    // I2: rows only before their deadline, decided_at = the clock they were written at; picks only for the current
    // tick, from their slot time on, with their row in the journal.
    for (const { row, clock: written } of at.inserts) {
      if (written >= times.deadline(row.tick)) violations.I2.push(`${where}: tick ${row.tick} written ${written - times.deadline(row.tick)} s past its deadline`)
      if (row.tick !== REFERENCE_TICK && times.tickAt(written) !== row.tick) violations.I2.push(`${where}: tick ${row.tick} written during tick ${times.tickAt(written)}`)
      if (row.decided_at !== iso(written)) violations.I2.push(`${where}: tick ${row.tick} decided_at ${row.decided_at}, written at ${iso(written)}`)
    }
    for (const p of result.picks) {
      if (times.tickAt(after) !== p.tick || after >= times.end) violations.I2.push(`${where}: a pick of tick ${p.tick} returned during tick ${times.tickAt(after)}`)
      if (after < times.slotTime(p.tick, p.slot)) violations.I2.push(`${where}: slot ${p.slot} of tick ${p.tick} before its time`)
      if (!store.some((row) => row.tick === p.tick)) violations.I2.push(`${where}: a pick of tick ${p.tick} with no row`)
    }

    // I4: decide once, with no unique key to lean on.
    const perTick = new Map()
    for (const row of store) perTick.set(row.tick, (perTick.get(row.tick) ?? 0) + 1)
    for (const [tick, count] of perTick) if (count > 1) violations.I4.push(`${where}: ${count} rows for tick ${tick}`)

    // Never a rejection, and a reason exactly when there is no pick.
    if ((result.reason === null) !== (result.picks.length > 0)) violations.I2.push(`${where}: reason ${result.reason} with ${result.picks.length} picks`)

    // The outside world executes most of what it is handed.
    for (const p of result.picks) {
      const order = orders.find((o) => o.id === p.orderId)
      if (order && rnd() < 0.75 && order.dca_executed < order.dca_total) order.dca_executed += 1
    }
    lastPicks = result.picks
  }
  return { violations, reasons, polls, straddles, besideStopped }
}

/** Whether moving the clock from `from` to `to` passed the decision deadline of the tick `from` was in. */
function crossesDeadline(times, from, to) {
  const tick = times.tickAt(from)
  const deadline = times.deadline(tick === null ? REFERENCE_TICK : tick)
  return from < deadline && to >= deadline
}

describe(`property: ${SEEDS.length} seeded baskets (seeds ${SEEDS[0]} … ${SEEDS[SEEDS.length - 1]}), clocks that move inside the awaits`, () => {
  const total = { I1: [], I2: [], I3: [], I4: [], reasons: {}, polls: 0, straddles: 0, besideStopped: 0 }

  before(async () => {
    for (const seed of SEEDS) {
      const run = await live(seed)
      for (const key of ["I1", "I2", "I3", "I4"]) total[key].push(...run.violations[key])
      for (const [reason, count] of Object.entries(run.reasons)) total.reasons[reason] = (total.reasons[reason] ?? 0) + count
      total.polls += run.polls
      total.straddles += run.straddles
      total.besideStopped += run.besideStopped
    }
  })

  test("the runs reach every path the invariants are about (the property is not vacuous)", (t) => {
    const seen = (reason) => total.reasons[reason] ?? 0
    t.diagnostic(`polls ${total.polls}; a deadline passed during an injected call in ${total.straddles}; by reason ${JSON.stringify(total.reasons)}`)
    assert.ok(total.polls >= 10_000, `${total.polls} polls`)
    assert.ok(seen("picks") >= 1_000, `${seen("picks")} polls returned picks`)
    assert.ok(total.straddles >= 400, `${total.straddles} polls had a deadline pass during an injected call`)
    t.diagnostic(`polls that returned picks beside a stopped leg: ${total.besideStopped}`)
    assert.ok(total.besideStopped >= 100, `${total.besideStopped} polls returned picks beside a stopped leg`)
    for (const reason of [R.TICK_MISSED, R.TICK_ENDED, R.LEG_NOT_EXECUTABLE, R.CHAIN_MISMATCH, R.REFERENCE_RECORDED, R.JOURNAL_WRITE_FAILED, R.IN_FLIGHT, R.SLOT_NOT_REACHED, R.BEFORE_FIRST_TICK]) {
      assert.ok(seen(reason) >= 10, `${reason}: ${seen(reason)} polls (${JSON.stringify(total.reasons)})`)
    }
    assert.ok(seen(R.COMPLETED) + seen(R.EXPIRED) >= SEEDS.length / 2, "most baskets reach their end")
  })

  test("I1: never a pick for a leg that cannot execute, and none at all while a leg with chunks left neither can nor is stopped (S-2)", () => {
    assert.deepEqual(total.I1.slice(0, 5), [], `${total.I1.length} violations`)
  })

  test("I2: never a row or a pick for a tick past its deadline; decided_at is the clock the row was written at (S-1)", () => {
    assert.deepEqual(total.I2.slice(0, 5), [], `${total.I2.length} violations`)
  })

  test("I3: nothing at all for a basket of another chain: no read, no write, no price, no pick (S-3)", () => {
    assert.deepEqual(total.I3.slice(0, 5), [], `${total.I3.length} violations`)
  })

  test("I4: at most one row per (basket, tick), on a store with no unique key (decide once)", () => {
    assert.deepEqual(total.I4.slice(0, 5), [], `${total.I4.length} violations`)
  })
})

// ------------------------------------------------------------------------------------------------ stopped legs (goal 162 C)
/** The product's largest N is 86 (SPEC §2). */
const MAX_N = 86

/**
 * One basket whose legs stop and come back, polled four times a tick on a clock that stands still during a poll.
 *   family "stop"    soft mode, a price for every leg at every tick (the stable leg's in its band), every pick executes; ONE
 *                    leg stops at a drawn poll, for good (P3)
 *   family "return"  the same, and the leg comes back at a later drawn poll (P5)
 *   family "storm"   either mode, missing prices, a pick in four does not execute, every leg may stop and come back at any
 *                    poll, several at once (P1, P2, P4 and "nothing twice")
 */
async function stoppedLife(seed, family) {
  const storm = family === "storm"
  const s = makeScenario(seed, { maxCycles: MAX_N, earlyExpiry: 0, noPrice: storm ? 0.08 : 0 })
  const { rnd, pick, int, basket, orders, times } = s
  if (!storm) {
    basket.mode = "soft"
    if (basket.stable_leg !== null) for (const row of s.prices) row[basket.stable_leg] = 1 + (rnd() - 0.5) * 0.01
  }
  const polls = [1, times.T / 4, times.T / 2, times.T - 1]
    .flatMap((offset) => Array.from({ length: times.lastTick + 1 }, (_, t) => ({ t, now: times.tickTime(t) + offset })))
    .sort((a, b) => a.now - b.now)
  const leg = int(0, 2)
  const stopAt = int(0, polls.length - 1)
  const returnAt = family === "return" ? int(stopAt + 1, polls.length) : null // polls.length: it never comes back

  const store = []
  const violations = { P1: [], P2: [], P3: [], P4: [], P5: [] }
  const seen = { decisions: 0, withStopped: 0, dueWithStopped: 0, executions: 0, stoppedWithStoredPick: 0, returned: 0, returnedInTick: 0, pickedAfterReturn: 0 }
  const ran = new Set() // tick:leg:slot of every chunk bought
  let completed = false
  let clock = 0
  const db = {
    readTicks: async () => store.slice(),
    async insertTick(row) {
      store.push(row)
      return row
    },
    async setBasketStatus(_, status) {
      completed = status === "completed"
      basket.status = status
      return true
    },
  }
  const resolvePrice = async (token, hint) => {
    const i = LEGS.find((k) => basket[`leg${k}_token_out`] === token)
    const tick = times.tickAt(clock)
    const price = s.prices[tick === null ? 0 : tick + 1][i]
    if (price === null) return { price: null }
    return hint.stable ? { price, source: "prop", bandAdd: 0 } : { price, source: "prop" }
  }
  const poll = (now) => {
    clock = now
    return coordinateBasket({ basket, orders, inFlight: [] }, { now: () => clock, db, resolvePrice, chainId: CHAIN })
  }
  if (basket.first_buy === FIRST_BUY.REFERENCE && rnd() < 0.7) await poll(basket.t0 + 1) // the reference row

  const left = (i) => orders[i].dca_total - orders[i].dca_executed
  const isStopped = (i) => left(i) > 0 && STOPPED.includes(orders[i].status)
  let back = null // the poll at which the leg of the "return" family came back with chunks left and a tick still to decide
  let boughtAfterReturn = 0
  for (let k = 0; k < polls.length && basket.status === "active"; k += 1) {
    const { t, now } = polls[k]
    if (storm) {
      for (const i of LEGS) {
        const r = rnd()
        if (r < 0.04) orders[i].status = pick(STOPPED)
        else if (r < 0.2) orders[i].status = "active"
      }
    } else if (k === stopAt) orders[leg].status = pick(STOPPED)
    else if (k === returnAt) {
      orders[leg].status = "active"
      const decided = store.some((row) => row.tick === t)
      if (left(leg) > 0 && (t < times.lastTick || !decided)) {
        back = k
        seen.returned += 1
        if (decided) seen.returnedInTick += 1
      }
    }
    const at = `${family} seed ${seed}, N ${basket.cycles}, tick ${t}, ${now - times.tickTime(t)} s into it`
    const before = store.length
    const doneBefore = orders.map((o) => o.dca_executed)
    const result = await poll(now)
    if (result.failClosed) violations.P3.push(`${at}: refused (${result.reason}: ${result.detail})`)

    const row = store.slice(before).find((r) => r.tick === t)
    if (row !== undefined) {
      seen.decisions += 1
      const live = LEGS.filter((i) => !isStopped(i))
      const M = live.reduce((sum, i) => sum + orders[i].dca_total, 0)
      const done = live.reduce((sum, i) => sum + doneBefore[i], 0)
      const N = basket.cycles
      const due = (t >= N - 1 ? M : Math.floor((M * (t + 1) + N - 1) / N)) - done
      if (live.length < 3) seen.withStopped += 1
      if (live.length < 3 && due > 0) seen.dueWithStopped += 1
      const count = [0, 0, 0]
      for (const p of row.picks) count[p.leg] += 1
      for (const i of LEGS) {
        if (isStopped(i) && count[i] > 0) violations.P1.push(`${at}: leg ${i} is ${orders[i].status} and was picked ${count[i]} time(s)`)
        if (isStopped(i) !== (row.per_leg[i].reason === "stopped")) violations.P1.push(`${at}: leg ${i} is ${orders[i].status}, its reason is ${row.per_leg[i].reason}`)
        if (count[i] > 2) violations.P2.push(`${at}: ${count[i]} chunks of leg ${i} in one tick`)
        if (doneBefore[i] + count[i] > orders[i].dca_total) violations.P2.push(`${at}: leg ${i}: ${doneBefore[i]} done and ${count[i]} picked, of ${orders[i].dca_total}`)
      }
      if (row.picks.length > Math.max(0, due)) violations.P4.push(`${at}: ${row.picks.length} picks for ${due} due over legs ${live.join(", ")}`)
      if (live.every((i) => left(i) === 0) && row.idle_reason !== "complete") violations.P4.push(`${at}: every leg is complete or stopped, idle_reason ${row.idle_reason}`)
    }
    const stored = store.find((r) => r.tick === t)
    if (stored?.picks.some((p) => isStopped(p.leg))) seen.stoppedWithStoredPick += 1
    for (const p of result.picks) {
      if (isStopped(p.leg)) violations.P1.push(`${at}: a pick returned for leg ${p.leg}, ${orders[p.leg].status}`)
      if (storm && rnd() < 0.25) continue // the pick does not execute
      const key = `${p.tick}:${p.leg}:${p.slot}`
      if (ran.has(key)) violations.P5.push(`${at}: ${key} bought twice`)
      ran.add(key)
      orders[p.leg].dca_executed += 1
      seen.executions += 1
      if (orders[p.leg].dca_executed > orders[p.leg].dca_total) violations.P2.push(`${at}: leg ${p.leg} beyond n`)
      if (back !== null && p.leg === leg) boughtAfterReturn += 1
    }
  }
  if (!storm) {
    for (const i of LEGS) if (i !== leg && left(i) > 0) violations.P3.push(`${family} seed ${seed}: leg ${i} ends with ${left(i)} chunk(s) left (leg ${leg} stopped at poll ${stopAt} of ${polls.length})`)
    if (back !== null) {
      if (boughtAfterReturn === 0) violations.P5.push(`${family} seed ${seed}: leg ${leg} came back at poll ${back} of ${polls.length} and was never picked again`)
      else seen.pickedAfterReturn += 1
    }
  }
  return { violations, seen, completed }
}

describe(`goal 162 C, P1 to P5: ${SEEDS.length} seeded baskets per family whose legs stop and come back, N from 6 to ${MAX_N}`, () => {
  const total = { violations: { P1: [], P2: [], P3: [], P4: [], P5: [] }, seen: {}, families: {} }
  before(async () => {
    for (const family of ["stop", "return", "storm"]) {
      const f = { completed: 0 }
      for (const seed of SEEDS) {
        const life = await stoppedLife(seed, family)
        for (const [p, list] of Object.entries(life.violations)) total.violations[p].push(...list)
        for (const [what, count] of Object.entries(life.seen)) {
          total.seen[what] = (total.seen[what] ?? 0) + count
          f[what] = (f[what] ?? 0) + count
        }
        if (life.completed) f.completed += 1
      }
      total.families[family] = f
    }
  })

  test("the runs reach what the properties are about", (t) => {
    for (const [family, f] of Object.entries(total.families)) t.diagnostic(`${family}: ${JSON.stringify(f)}`)
    const { seen } = total
    assert.ok(seen.decisions >= 30_000, JSON.stringify(seen))
    assert.ok(seen.dueWithStopped >= 5_000, JSON.stringify(seen))
    assert.ok(seen.stoppedWithStoredPick >= 100, JSON.stringify(seen))
    assert.ok(seen.returned >= 100 && seen.returnedInTick >= 50, JSON.stringify(seen))
    const { completed } = total.families.stop
    assert.ok(completed > 0 && completed < SEEDS.length / 2, `${completed}: some legs stop after their last chunk, most before`)
  })

  for (const [p, what] of [
    ["P1", "a stopped leg is never picked, and never returned as executable"],
    ["P2", "never beyond n, never more than 2 chunks of one leg per tick"],
    ["P3", "after a stop at any tick, in soft mode with a price at every tick, both other legs are complete by the last grace tick; a stopped leg never refuses the basket"],
    ["P4", "the chunks picked are at most the calendar's due over the legs that are not stopped"],
    ["P5", "a leg that returns to active is picked again, and nothing is bought twice"],
  ]) {
    test(`${p}: ${what}`, () => assert.deepEqual(total.violations[p].slice(0, 5), [], `${total.violations[p].length} violations`))
  }
})

test("the timeline the oracle spells out is the coordinator's", () => {
  for (const seed of SEEDS.slice(0, 40)) {
    const { basket, times } = makeScenario(seed)
    const tl = basketTimeline(basket)
    assert.equal(tl.end, times.end, `seed ${seed}`)
    assert.equal(tl.referenceDeadline ?? basket.t0 + basket.cadence_s / 2, times.deadline(REFERENCE_TICK))
    for (let t = 0; t <= times.lastTick; t += 1) {
      assert.equal(tl.decisionDeadline(t), times.deadline(t))
      assert.equal(tl.slotTime(t, 2), times.slotTime(t, 2))
    }
  }
})
