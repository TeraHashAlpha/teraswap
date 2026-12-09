// [goal 158c §1, audit A118b R2-1] basket_capable follows the evidence, by the clock, on a chain with no active order
// and on a busy one, through the SHIPPED keeper loop: main()'s runTick and cadence under the shipped cycle loop, its real
// timers faked (basket-tick.fixture.mjs). Round 2 refreshed `true` on the idle probe tick with no basket read at all and
// counted only failed full cycles (one every 300 s on an idle chain): reads failing from minute 6 left the flag readable
// as capable until minute 55 (A118b). The rules (details §1): `true` only when the most recent basket read answered and
// is at most 120 s old; a basket read at least once a minute (on an idle chain the probe tick makes it); `false` at once
// when the reads have failed for 5 minutes by the clock; `true` again at the first good read.
//
// This file imports nothing new of the keeper (the details' numbers are literals here; basket-capability.test.mjs pins
// the modules' constants to them), so it runs unchanged against round 2's 40326008: the failing-first proof.
//
// Run: node --test contracts/order-engine/executor/basket-capability-clock.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { makeRow } from "./executor-cycle.fixture.mjs"
import { basketWorld } from "./basket-cycle.fixture.mjs"
import { keeperLoop, loadKeeper, stampRequests } from "./basket-tick.fixture.mjs"

const MIN = 60_000
// the details' numbers (158c §1) and the readers' rule (158b §3)
const FRESH_MS = 5 * MIN
const FAILING_MS = 5 * MIN
const EVIDENCE_MS = 2 * MIN
const BOUND = { idle: 7 * MIN, busy: 6 * MIN } // from the first failed read, the flag no longer readable as capable
const ALERT = "Ops issue: basket-read-failing"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
})
afterEach(() => {
  Math.random = realRandom
})

const isBasketTable = (req) => req.table === "baskets" || req.table === "basket_ticks"
const iso = (ms) => new Date(ms).toISOString()
const mmss = (ms) => `${Math.floor(ms / MIN)}:${String(Math.floor((ms % MIN) / 1000)).padStart(2, "0")}`

/**
 * One keeper process from its boot: the basket tables present (0 baskets), the chain's keeper_runtime_config row, and
 * `busy`: one ordinary order that never becomes executable (every tick is then a full cycle) or none (idle). Basket reads
 * fail with 503 between `failFrom` and `failTo` (minutes after the boot); order reads and the capability write work.
 */
async function run({ busy, failFrom = null, failTo = null, minutes, source }) {
  const loaded = await loadKeeper(source ? { source } : {})
  const t0 = loaded.clock.now
  const world = await basketWorld({ loaded, rows: busy ? [makeRow(1)] : [], baskets: [], boot: false })
  world.db.tables.keeper_runtime_config.push({ chain_id: 8453, no_price_fill_cap_usd: 250, updated_at: "2026-11-30T00:00:00.000Z" })
  const failing = () => failFrom !== null && world.clock.now >= t0 + failFrom && world.clock.now < t0 + failTo
  world.db.fail = (req) => (isBasketTable(req) && failing() ? { status: 503 } : null)
  const requests = stampRequests(world)
  await world.run((mod) => mod.bootBaskets())
  const k = keeperLoop(world)
  try {
    await k.start()
    await k.until(t0 + minutes * MIN)
  } finally {
    k.stop()
  }
  assert.deepEqual(k.errors, [], "no tick threw")
  // the writes of the capability, as the database stored them (the fake database answers at once: stored at the stamp)
  // `seq`: the request's place in the order the database saw them (a write and a read can share a fake instant)
  const writes = requests.map((x, seq) => ({ ...x, seq })).filter((r) => r.table === "keeper_runtime_config" && r.method === "PATCH" && r.body && "basket_capable" in r.body).map((r) => ({ seq: r.seq, at: r.at, capable: r.body.basket_capable, stamp: Date.parse(r.body.basket_capable_at) }))
  for (const w of writes) assert.equal(w.stamp, w.at, "the stamp is the keeper's clock when it writes")
  const reads = requests.map((x, seq) => ({ ...x, seq })).filter((r) => r.method === "GET" && r.table === "baskets").map((r) => ({ seq: r.seq, at: r.at, ok: !(failFrom !== null && r.at >= t0 + failFrom && r.at < t0 + failTo) }))
  return { world, t0, writes, reads, requests, ticks: k.ticks }
}

/** The readers' rule at `t`: the last stored write is true and its stamp under 5 minutes old. */
function readableAt(writes, t) {
  let last = null
  for (const w of writes) if (w.at <= t) last = w
  return last !== null && last.capable === true && t - last.stamp < FRESH_MS
}

/** The last second in [from, to) at which the flag is readable as capable (null: none). */
function lastReadable(writes, from, to) {
  let last = null
  for (let t = from; t < to; t += 1000) if (readableAt(writes, t)) last = t
  return last
}

/** Minute by minute: the stored value and stamp age at the start of each minute, and the reads and writes in it. */
function timeline(r, minutes) {
  const rows = []
  for (let m = 0; m < minutes; m++) {
    const t = r.t0 + m * MIN
    let last = null
    for (const w of r.writes) if (w.at <= t) last = w
    const inMinute = (x) => x.at >= t && x.at < t + MIN
    rows.push(
      `${String(m).padStart(2)}: stored ${last ? `${last.capable} (stamp ${Math.round((t - last.stamp) / 1000)} s old)` : "nothing"} readable=${readableAt(r.writes, t)}` +
        ` | reads ${r.reads.filter(inMinute).map((x) => `${mmss(x.at - r.t0)}${x.ok ? "" : " FAILED"}`).join(", ") || "-"}` +
        ` | writes ${r.writes.filter(inMinute).map((w) => `${mmss(w.at - r.t0)} ${w.capable}`).join(", ") || "-"}`,
    )
  }
  return rows
}

function failingReadsCase(kind) {
  const busy = kind === "busy"
  test(`${kind} chain: reads failing from minute 6 to 20: no true after the first failed read; false at its 5th minute; not readable as capable from minute 12 (details: ${BOUND[kind] / MIN} min after the first failed read at most); true again within 2 minutes of the first good read`, { timeout: 120_000 }, async (t) => {
    const r = await run({ busy, failFrom: 6 * MIN, failTo: 20 * MIN, minutes: 24 })
    for (const line of timeline(r, 24)) t.diagnostic(line)
    // the path under test: idle = a full cycle every 300 s and probe ticks between; busy = a full cycle every tick
    const full = r.ticks.filter((x) => x.full).map((x) => (x.at - r.t0) / 1000)
    if (busy) assert.equal(full.length, r.ticks.length, "busy: every tick is a full cycle")
    else assert.deepEqual(full.slice(0, 5), [0, 300, 600, 900, 1200], "idle: a full cycle every 300 s, probe ticks between")
    // the outcome first (the goal's test): from minute 12 to the end of the failures, never readable as capable
    assert.equal(lastReadable(r.writes, r.t0 + 12 * MIN, r.t0 + 20 * MIN), null, "readable as capable after minute 12 while the reads fail")
    const firstFailed = r.reads.find((x) => !x.ok)
    const firstGoodAfter = r.reads.find((x) => x.ok && x.at > firstFailed.at)
    assert.equal(firstFailed.at - r.t0, 6 * MIN, "the first failed read is minute 6's")
    assert.equal(firstGoodAfter.at - r.t0, 20 * MIN, "the first good read after them is minute 20's")
    // readable as capable until the reads failed, and never again until a good read
    const lastOk = lastReadable(r.writes, r.t0, firstGoodAfter.at)
    t.diagnostic(`${kind}: first failed read ${mmss(firstFailed.at - r.t0)}; last second readable as capable ${mmss(lastOk - r.t0)} (${(lastOk + 1000 - firstFailed.at) / 1000} s after the first failed read)`)
    assert.ok(lastOk + 1000 - firstFailed.at <= BOUND[kind], `readable ${(lastOk + 1000 - firstFailed.at) / 1000} s after the first failed read (bound ${BOUND[kind] / 1000} s)`)
    // no `true` on the strength of anything but a good read: none after the first failed read until the first good one
    // (in the database's order: on a busy chain the cycle of minute 6 refreshes on minute 5:30's read, then reads)
    const during = r.writes.filter((w) => w.seq > firstFailed.seq && w.seq < firstGoodAfter.seq)
    assert.deepEqual(during.filter((w) => w.capable === true), [], `true written while the reads failed: ${JSON.stringify(during)}`)
    // false by the clock: written once, when the run of failed reads is 5 minutes old (an idle chain has had 1 or 2 full
    // cycles by then; counting cycles took 50 minutes)
    assert.deepEqual(during.map((w) => [mmss(w.at - r.t0), w.capable]), [[mmss(firstFailed.at + FAILING_MS - r.t0), false]])
    assert.ok(r.world.logs.some((l) => l.endsWith("baskets: basket_capable=false on chain 8453 (no basket read has answered for 5 minute(s))")))
    // the alert, once: by the clock on an idle chain (at the 5 minutes), by the 10 cycles on a busy one (cycle 10 of the run)
    const alerts = r.world.telegram.filter((m) => m.includes(ALERT))
    assert.equal(alerts.length, 1, `basket-read-failing alerts: ${alerts.length}`)
    if (busy) assert.ok(alerts[0].includes("has failed in 10 cycle(s) in a row (last: http, HTTP 503)"), alerts[0])
    else assert.ok(alerts[0].includes("no basket read has answered for 5 minute(s)"), alerts[0])
    // recovery: true within 2 minutes of the first good read, readable again
    const back = r.writes.find((w) => w.at >= firstGoodAfter.at && w.capable === true)
    assert.ok(back && back.at - firstGoodAfter.at <= 2 * MIN, `true again ${back ? (back.at - firstGoodAfter.at) / 1000 : "never"} s after the first good read`)
    assert.ok(readableAt(r.writes, r.t0 + 24 * MIN - 1), "readable as capable at the end")
  })
}

describe("158c §1: the capability by the clock, through the shipped keeper loop", () => {
  failingReadsCase("idle")
  failingReadsCase("busy")

  test("idle chain, nothing failing, one hour: a basket read every minute (one GET), one refresh PATCH a minute, the stamp never older than 60 s; nothing else of keeper_runtime_config", { timeout: 120_000 }, async (t) => {
    // the hour from minute 5 to minute 65: past the boot (its probe reads both tables once)
    const r = await run({ busy: false, minutes: 66 })
    const from = r.t0 + 5 * MIN
    const hour = (x) => x.at >= from && x.at < from + 60 * MIN
    const reads = r.reads.filter(hour)
    const patches = r.writes.filter(hour)
    const config = r.requests.filter((x) => hour(x) && x.table === "keeper_runtime_config")
    const ticks = r.requests.filter((x) => hour(x) && x.table === "basket_ticks")
    t.diagnostic(`idle, one hour: ${reads.length} GET baskets, ${ticks.length} basket_ticks requests, ${patches.length} capability PATCHes (${patches.filter((w) => w.capable).length} true), ${config.length} keeper_runtime_config requests in all; full cycles ${r.ticks.filter((x) => x.full && hour(x)).length}, probe ticks ${r.ticks.filter((x) => !x.full && hour(x)).length}`)
    const gaps = reads.slice(1).map((x, i) => x.at - reads[i].at)
    assert.equal(reads.length, 60, "one basket read a minute")
    assert.deepEqual([...new Set(gaps)], [MIN], `the gaps between basket reads: ${[...new Set(gaps)]}`)
    assert.equal(patches.length, 60)
    assert.ok(patches.every((w) => w.capable === true))
    assert.equal(config.length, patches.length, "every keeper_runtime_config request is a capability write")
    // the evidence every refresh stands on: a good read at most 2 minutes before it
    for (const w of patches.slice(1)) assert.ok(reads.some((x) => x.at <= w.at && w.at - x.at <= EVIDENCE_MS), `the refresh at ${mmss(w.at - r.t0)} stands on no read`)
    let worst = 0
    for (let s = from; s < from + 60 * MIN; s += 1000) {
      let last = null
      for (const w of patches) if (w.at <= s) last = w
      worst = Math.max(worst, s - last.stamp)
    }
    assert.ok(worst < MIN, `the stamp was ${worst / 1000} s old`)
  })
})

export { iso }
