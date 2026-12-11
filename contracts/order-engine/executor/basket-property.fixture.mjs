// [goal 158 details F.1] The seeded property test of the SHIPPED cycle with Split DCA baskets: one or two keeper
// processes (executor.js under the cycle fixture, sharing one database and one chain) run two baskets and two ordinary
// orders tick by tick, under the faults the details name:
//   down     the keeper is down for a whole tick (no cycle at all)
//   price    every price source answers nothing for a cycle
//   journal  the journal insert fails: before it is stored, or AFTER it is stored (the answer is lost)
//   restart  the process dies at its k-th outbound call (database or chain; that call lands or not) and a new process
//            starts on the same database and chain. In the seeds k is drawn; the sweep kills a deciding cycle at EVERY
//            one of its outbound calls, both ways. Outbound = a database request or an RPC call; a price API read or a
//            Telegram send changes nothing these invariants read, so a death there is a death at the next call, unlanded
//   rpc      every RPC call fails for a cycle
//   leg      a leg is cancelled mid-basket (goal 162 C: it is stopped, the other two go on), or a leg was signed with an
//            expiry that comes mid-basket (the scan marks it expired: stopped from the next cycle on)
//   two      a second keeper process: while there are two, most rounds run their cycles CONCURRENTLY (interleaved at
//            every await), the others one after the other
// The chain is the V3 contract as far as this test needs it: its executeOrder refuses what its canExecute refuses (a
// DCA chunk before dcaInterval, T / 2 for a leg; a complete order), so a send it would refuse is a REVERTED
// transaction here (the fake chain itself records every send). Two processes truly at once can both pass lockOrder
// (pre-existing: it cannot tell a lost race from a win, docs/feedback/fix-keeper-order-scan-adr028.md:226) and both
// send one pick: the contract reverts the second. Counted as refusedSends; with ONE process it must be 0.
// The mix (details F.1): a soft basket (stable leg USDT) and a rigid one (stable leg DAI), the stables' prices in their
// band or out of it, tick by tick (the market: also in the control seeds), beside a trusted Limit, a trusted DCA and an
// untrusted Limit order.
// Invariants, checked as the run goes:
//   (a) no leg transaction without a stored pick of the CURRENT tick: each fill's tick (the clock of the cycle that sent
//       it) has a journal row holding a pick for that leg, and the leg's fills in that tick never outnumber its picks
//   (b) a (basket, tick) is decided at most once: one stored row, one successful insert; a second process's insert
//       meets the unique key (counted: duplicateInserts) and reads the stored row back
//   (c) the picks executed are the picks stored: every fill (a send the chain accepted) is one stored pick, and the
//       chain's count of fills is the order row's dca_executed for every leg at the end; with no fault, every stored
//       pick is executed exactly once
//   (d) no decision while a leg is in flight: at every journal insert, no leg of the basket is `executing` and every
//       leg's fills on the chain are recorded in its row
//   (e) [goal 158c §2, A118b R2-3] the DEADLINE seeds only (`deadline`): no pick is ever used unless its journal row was
//       stored before the deadline of the basket step that used it. The keeper is a copy of executor.js whose one
//       basket-wiring.js import names a double: the real module, its basket step with a short `deadlineMs`, every run
//       recorded (the picks it returned; when its deadline fired, by a twin timer started right after the step's own, so
//       it fires right after it). Journal rows stored, the twin timers and the runs' ends share one sequence, so the
//       check reads an order of events, not a wall clock. The faults add `slow`: in a drawn cycle the basket reads, or
//       the journal inserts, answer late enough for the deadline to come in the middle of the reads or of the decisions.
//
//   (f) [goal 162 C] a stopped leg is never sent: no fill of a leg from the moment its order is cancelled, and no journal
//       row decided while a leg is stopped (cancelled, expired or failed, chunks left) holds a pick for it
//
// This file is the runner (no test in it): basket-property.test.mjs runs the seeds, basket-restart-sweep-{1,2,3}.test.mjs
// the restart sweep in three shards (node --test runs files side by side; each run waits on the price sources' real
// pacing, COINGECKO_REQUEST_DELAY_MS, so one file would take minutes of wall clock and little CPU).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { FAKE_API_URL, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { BASE, BASE_FEEDS, makeBasket, v3OrderHash } from "./basket.fixture.mjs"
import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
import { basketTimeline } from "./basket-coordinator.js"

const T = 86_400
const UNTRUSTED_TOKEN = "0x0000000000000000000000000000000000bad001" // no feed in the registry: an untrusted ordinary order
const HALF = T / 2
const START_AT = Date.parse("2026-12-01T00:00:00.000Z")
/** Seeds with faults, and two control seeds (no fault: every stored pick must execute). */
export const FAULT_SEEDS = [11, 23, 37, 41, 59, 61, 73, 89, 97, 101, 131, 149]
export const CONTROL_SEEDS = [7, 13]
/** [goal 158c §2] The deadline seeds (invariant (e)), and their basket step's deadline (the shipped one is 15 s). */
export const DEADLINE_SEEDS = [211, 223, 227, 229, 233, 239]
// A deciding step here stores its two journal rows about 1 s after it starts (the price sources' real pacing; measured
// 1012 ms and 1017 ms): 2 s is past an ordinary decision, and a slow insert (0.35 x 2 s) puts the deadline between them.
export const DEADLINE_TEST_MS = 2_000

/** [goal 158c §2] One sequence for the deadline seeds' events (journal rows stored, deadlines fired, runs returned). */
const seqBox = (globalThis.__basketPropertySeq ??= { n: 0 })
const nextSeq = () => ++seqBox.n

/**
 * [goal 158c §2] A keeper whose basket step has `ms` as its deadline: a copy of executor.js whose one basket-wiring.js
 * import names a double (the real module; createBasketStep with `deadlineMs: ms`, each run recorded in `__stepRuns`).
 * Returns the copy (loadExecutor's `source`), the runs, and the clean-up.
 */
async function deadlineKeeper(ms) {
  const dir = mkdtempSync(join(tmpdir(), "basket-step-deadline-"))
  const real = new URL("./basket-wiring.js", import.meta.url).href
  const double = join(dir, "basket-wiring-deadline.mjs")
  writeFileSync(
    double,
    [
      `import * as real from ${JSON.stringify(real)}`,
      `export * from ${JSON.stringify(real)}`,
      "export const __stepRuns = []",
      "const seq = () => ++globalThis.__basketPropertySeq.n",
      "export function createBasketStep(p) {",
      `  const step = real.createBasketStep({ ...p, deadlineMs: ${ms} })`,
      "  const run = step.run",
      "  step.run = async (c) => {",
      "    // the step's own deadline timer starts synchronously inside run(); the twin, started right after it with the",
      "    // same delay, fires right after it",
      "    const pending = run(c)",
      "    const rec = { firedSeq: null, endSeq: null, deadline: false, picks: [] }",
      `    const twin = setTimeout(() => { rec.firedSeq = seq() }, ${ms})`,
      "    try {",
      "      const out = await pending",
      "      rec.endSeq = seq()",
      "      rec.deadline = out.stats.deadline === 1",
      "      rec.picks = [...out.picks.values()].map((x) => ({ basketId: x.basketId, tick: x.tick, leg: x.leg }))",
      "      return out",
      "    } finally {",
      "      clearTimeout(twin)",
      "      __stepRuns.push(rec)",
      "    }",
      "  }",
      "  return step",
      "}",
      "",
    ].join("\n"),
  )
  const src = readFileSync(new URL("./executor.js", import.meta.url), "utf8")
  const imports = src.match(/^import \{[^}\n]*\} from "\.\/basket-wiring\.js"$/gm) ?? []
  if (imports.length !== 1) throw new Error(`executor.js imports basket-wiring.js ${imports.length} time(s), not once: update the fixture`)
  const copy = join(dir, "executor.js")
  writeFileSync(copy, src.replace(imports[0], imports[0].replace('"./basket-wiring.js"', JSON.stringify(pathToFileURL(double).href))))
  const { __stepRuns } = await import(pathToFileURL(double).href)
  return { source: copy, runs: __stepRuns, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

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

/** A leg signed with another expiry: the order hash is that of the new signed fields, in the row and in the basket. */
function signLegExpiry(made, i, expiry) {
  const leg = made.legs[i]
  leg.order_data = { ...leg.order_data, expiry: String(expiry) }
  leg.expiry = expiry
  leg.order_hash = v3OrderHash(leg.order_data)
  made.basket[`leg${i}_order_hash`] = leg.order_hash
}

const response = (status) => new Response(JSON.stringify({ message: "fixture fault" }), { status, headers: { "content-type": "application/json" } })
const deadError = () => Object.assign(new Error("the process died"), { name: "ProcessDied" })

/**
 * One run. `faults`: draw the faults from the seed (false: none). `death`: a planned death in the FIRST cycle, at its
 * k-th outbound call ({ k, landed }); `countCalls` makes that first cycle count its calls instead.
 */
export async function runScenario({ seed = 1, faults = false, baskets = 2, cycles = 6, lastTick = null, death = null, countCalls = false, deadline = null }) {
  // [goal 158c §2] `deadline` ({ ms }): the deadline seeds; the other seeds run exactly as before (no draw added)
  const dk = deadline ? await deadlineKeeper(deadline.ms) : null
  try {
    return await scenario({ seed, faults, baskets, cycles, lastTick, death, countCalls, deadline, dk })
  } finally {
    dk?.cleanup()
  }
}

async function scenario({ seed, faults, baskets, cycles, lastTick, death, countCalls, deadline, dk }) {
  const r = mulberry32(seed)
  const p = (x) => faults && r() < x
  const t0 = Math.floor(START_AT / 1000) + 60
  // both modes, each with a stable leg (soft: USDT, rigid: DAI), whose price the market below puts in or out of its band
  const made = [
    makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles, mode: "soft", tokens: [BASE.WETH, BASE.CBBTC, BASE.USDT], stableLeg: 2 }),
    makeBasket(2, { firstBuy: "now", t0, cadence: T, cycles, mode: "rigid", tokens: [BASE.WETH, BASE.DAI, BASE.VIRTUAL], stableLeg: 1, weights: [1, 1, 1] }),
  ].slice(0, baskets)
  // the market: not a fault (the control seeds have it too), its own stream so the fault draws stay the seed's
  const market = mulberry32(seed ^ 0x5eed)
  const plan = {
    two: p(0.4) ? 1 + Math.floor(r() * 3) : null, // the tick the second process starts
    cancel: p(0.3) ? { tick: 1 + Math.floor(r() * 3), leg: Math.floor(r() * 3) } : null,
    expire: p(0.3) && made.length > 1 ? { leg: Math.floor(r() * 3), at: t0 + (1 + Math.floor(r() * 3)) * T + HALF } : null,
  }
  if (plan.expire) signLegExpiry(made[1], plan.expire.leg, plan.expire.at)
  const timelines = new Map(made.map((m) => [m.basket.id, basketTimeline(m.basket)]))
  const legOf = new Map()
  for (const m of made) m.legs.forEach((leg, i) => legOf.set(String(leg.order_data.nonce), { basketId: m.basket.id, leg: i }))

  const spawn = async (at, from) => {
    const loaded = await loadExecutor({ ...(dk ? { source: dk.source } : {}), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: at })
    return from ? basketWorld({ loaded, from }) : basketWorld({ loaded, rows: [makeRow(1), makeRow(2, { type: "dca" }), makeRow(3, { tokenIn: UNTRUSTED_TOKEN })], baskets: made })
  }
  const first = await spawn(START_AT, null)
  const { db, chain, api } = first
  chain.markUntrusted(db.tables.orders.find((o) => o.order_data.nonce === "1000003"))
  // a slot's time has come: every order the chain has not finished may run (the legs' dcaInterval is T / 2, the slots'
  // spacing); a filled limit order and a complete DCA stay refused
  const ready = () => {
    for (const row of db.tables.orders) {
      const nonce = String(row.order_data.nonce)
      const fills = chain.fills.filter((f) => f.nonce === nonce && chain.receipts.get(f.hash)?.status === "success").length
      chain.set(row, { ready: row.order_type === "dca" ? fills < Number(row.order_data.dcaTotal) : fills === 0 })
    }
  }
  ready()
  // the contract's own refusal at send time (see the header)
  const send = chain.walletClient.writeContract
  chain.walletClient.writeContract = async (req) => {
    const nonce = req.args[0].nonce.toString()
    const before = chain.behaviour.get(nonce) ?? { ready: false }
    if (before.ready) return send(req)
    stats.refusedSends++
    chain.behaviour.set(nonce, { ...before, txReverts: true })
    try {
      return await send(req)
    } finally {
      chain.behaviour.set(nonce, before)
    }
  }

  // ── the observer of every journal insert (installed once: the database is every process's) ──
  const stats = { decisionsBesideStopped: 0, fillsBesideStopped: 0, cycles: 0, outOfBandTicks: 0, concurrentRounds: 0, refusedSends: 0, cycleErrors: 0, deadCycleErrors: 0, decisions: 0, duplicateInserts: 0, journalFaults: 0, priceFaults: 0, rpcFaults: 0, downTicks: 0, deaths: 0, deathsLanded: 0, inFlightChecks: 0, fillsChecked: 0, calls: 0 }
  // [goal 158c §2] the deadline seeds' numbers (absent from the other seeds' summary)
  if (deadline) Object.assign(stats, { slowFaults: 0, slowReads: 0, slowInserts: 0, stepRuns: 0, deadlineHits: 0, deadlineHitsWithPicks: 0, picksChecked: 0 })
  const storedSeq = new Map() // `${basketId}:${tick}` -> the sequence number of the store (deadline seeds)
  const violations = []
  const inserted = new Map() // `${basketId}:${tick}` -> successful inserts
  const fault = { journal: null }
  const base = db.handle
  db.handle = async (url, init = {}) => {
    const table = url.pathname.replace(/^\/rest\/v1\//, "")
    if (table === "basket_ticks" && (init.method || "GET").toUpperCase() === "POST") {
      const body = JSON.parse(init.body)
      const row = Array.isArray(body) ? body[0] : body
      // (d) no decision while a leg is in flight: the legs as they stand when the insert reaches the database. It is a
      // decision only if it stores the row (a second process's insert meets the unique key and decides nothing)
      const inFlight = []
      for (const leg of db.tables.orders.filter((o) => o.basket_id === row.basket_id)) {
        const onChain = chain.dcaCount.get(String(leg.order_hash).toLowerCase()) ?? 0
        if (leg.status === "executing" || onChain !== leg.dca_executed) inFlight.push(`(d) tick ${row.tick} of ${row.basket_id.slice(0, 8)} decided while leg ${leg.id.slice(0, 8)} is in flight (${leg.status}, chain ${onChain}, row ${leg.dca_executed})`)
      }
      if (fault.journal === "before") {
        stats.journalFaults++
        return response(503)
      }
      const res = await base(url, init)
      const key = `${row.basket_id}:${row.tick}`
      if (res.status === 201 || res.status === 200) {
        // (f) the legs' statuses as the database has them when the decision is stored
        for (const leg of db.tables.orders.filter((o) => o.basket_id === row.basket_id)) {
          if (!["cancelled", "expired", "failed"].includes(leg.status) || leg.dca_executed >= leg.dca_total) continue
          stats.decisionsBesideStopped++
          const i = legOf.get(String(leg.order_data.nonce)).leg
          if (Array.isArray(row.picks) && row.picks.some((pk) => pk.leg === i)) violations.push(`(f) tick ${row.tick} of ${row.basket_id.slice(0, 8)} picked leg ${i}, which is ${leg.status}`)
        }
        if (dk && !storedSeq.has(key)) storedSeq.set(key, nextSeq())
        inserted.set(key, (inserted.get(key) ?? 0) + 1)
        stats.decisions++
        stats.inFlightChecks++
        violations.push(...inFlight)
      } else if (res.status === 409) stats.duplicateInserts++
      if (fault.journal === "after") {
        stats.journalFaults++
        return response(503)
      }
      return res
    }
    return base(url, init)
  }

  // ── the faults of one cycle (or one concurrent round). Returns how to undo them, and whether the process died ──
  let planned = death
  // [goal 158c §2] the `slow` fault: its own stream, so the seed's other draws are what they would be without it
  const slow = mulberry32(seed ^ 0xdead1)
  function faultsOf({ solo }) {
    const undo = []
    if (deadline && faults && slow() < 0.5) {
      const kind = slow() < 1 / 3 ? "reads" : "inserts"
      stats.slowFaults++
      stats[kind === "reads" ? "slowReads" : "slowInserts"]++
      const was = db.fail
      // reads: each basket read answers at 0.6 x the deadline (the journal read crosses it); inserts: each journal insert
      // is stored 0.35 x the deadline after it is sent (after the ~1 s of prices: the first row before the deadline, the
      // second after it)
      db.fail = (req) =>
        kind === "reads"
          ? req.method === "GET" && (req.table === "baskets" || req.table === "basket_ticks")
            ? Math.round(deadline.ms * 0.6)
            : null
          : req.method === "POST" && req.table === "basket_ticks"
            ? Math.round(deadline.ms * 0.35)
            : null
      undo.push(() => {
        db.fail = was
      })
    }
    fault.journal = p(0.15) ? (r() < 0.5 ? "before" : "after") : null
    if (p(0.12)) {
      stats.priceFaults++
      const prices = new Map(api.prices)
      const feeds = new Map(chain.feedPrices)
      api.prices.clear()
      chain.feedPrices.clear()
      undo.push(() => {
        for (const [k, v] of prices) api.prices.set(k, v)
        for (const [k, v] of feeds) chain.feedPrices.set(k, v)
      })
    }
    if (p(0.1)) {
      stats.rpcFaults++
      const was = chain.fail
      chain.fail = () => new Error("rpc outage")
      undo.push(() => {
        chain.fail = was
      })
    }
    // a death gates the SHARED database and chain: only in a cycle that runs alone
    let deathNow = null
    if (planned) {
      deathNow = planned
      planned = null
    } else if (solo && p(0.1)) deathNow = { k: 1 + Math.floor(r() * 40), landed: r() < 0.5 }
    const state = { died: false }
    if (deathNow || countCalls) {
      let n = 0
      const gate = async (call) => {
        n++
        stats.calls = n
        if (state.died) throw deadError()
        if (deathNow && n === deathNow.k) {
          state.died = true
          stats.deaths++
          if (deathNow.landed) {
            stats.deathsLanded++
            try {
              await call()
            } catch {
              /* it landed or not: the process never learns */
            }
          }
          throw deadError()
        }
        return call()
      }
      const handle = db.handle
      db.handle = (url, init) => gate(() => handle(url, init))
      const proxy = (client) => new Proxy(client, { get: (target, prop) => (typeof target[prop] === "function" ? (...args) => gate(() => target[prop](...args)) : target[prop]) })
      const pc = chain.publicClient
      const wc = chain.walletClient
      chain.publicClient = proxy(pc)
      chain.walletClient = proxy(wc)
      undo.push(() => {
        db.handle = handle
        chain.publicClient = pc
        chain.walletClient = wc
      })
      countCalls = false
    }
    return {
      died: () => state.died,
      undo() {
        for (const u of undo.reverse()) u()
        fault.journal = null
      },
    }
  }

  // ── (e) [goal 158c §2] over the basket steps run since the last check (deadline seeds) ──
  let lastRun = 0
  function checkRuns() {
    if (!dk) return
    for (const run of dk.runs.slice(lastRun)) {
      stats.stepRuns++
      if (run.deadline) stats.deadlineHits++
      if (run.deadline && run.picks.length > 0) stats.deadlineHitsWithPicks++
      // the deadline fired (twin) before the run returned, or the run returned first: the bound is the earlier
      const bound = run.firedSeq !== null && run.firedSeq < run.endSeq ? run.firedSeq : run.endSeq
      for (const pick of run.picks) {
        stats.picksChecked++
        const stored = storedSeq.get(`${pick.basketId}:${pick.tick}`)
        if (stored === undefined || stored > bound) violations.push(`(e) leg ${pick.leg} of ${pick.basketId.slice(0, 8)} tick ${pick.tick}: a pick used whose journal row was stored ${stored === undefined ? "never" : "after the step's deadline"}`)
      }
    }
    lastRun = dk.runs.length
  }

  // ── (a) and (c) over the fills sent since the last check, at the tick of the cycle(s) that sent them ──
  let now = START_AT
  let lastFill = 0
  const cancelledNonces = new Set() // [goal 162 C] the legs cancelled so far, and their baskets
  const cancelledBaskets = new Set()
  const executed = new Map() // `${basketId}:${tick}:${leg}` -> fills
  function checkFills(atSec) {
    for (const fill of chain.fills.slice(lastFill)) {
      const leg = legOf.get(String(fill.nonce))
      if (!leg || chain.receipts.get(fill.hash)?.status !== "success") continue
      stats.fillsChecked++
      if (cancelledNonces.has(String(fill.nonce))) violations.push(`(f) leg ${leg.leg} of ${leg.basketId.slice(0, 8)} sent after its order was cancelled`)
      else if (cancelledBaskets.has(leg.basketId)) stats.fillsBesideStopped++
      const tick = timelines.get(leg.basketId).tickAt(atSec)
      const row = db.tables.basket_ticks.find((t) => t.basket_id === leg.basketId && t.tick === tick)
      const picks = row ? row.picks.filter((pk) => pk.leg === leg.leg).length : 0
      const key = `${leg.basketId}:${tick}:${leg.leg}`
      executed.set(key, (executed.get(key) ?? 0) + 1)
      if (picks === 0) violations.push(`(a) leg ${leg.leg} of ${leg.basketId.slice(0, 8)} sent in tick ${tick} with no stored pick`)
      else if (executed.get(key) > picks) violations.push(`(c) leg ${leg.leg} of ${leg.basketId.slice(0, 8)} sent ${executed.get(key)} times in tick ${tick} for ${picks} pick(s)`)
    }
    lastFill = chain.fills.length
  }

  async function solo(proc) {
    proc.world.clock.now = Math.max(proc.world.clock.now, now)
    const atSec = Math.floor(proc.world.clock.now / 1000)
    const f = faultsOf({ solo: true })
    try {
      await proc.world.cycle()
    } catch {
      // main() catches a cycle's error and runs the next cycle ("Cycle error:"): so does this harness. A dead process's
      // cycle ends in one by construction; a live one's is counted.
      if (f.died()) stats.deadCycleErrors++
      else stats.cycleErrors++
    } finally {
      f.undo()
    }
    stats.cycles++
    now = Math.max(now, proc.world.clock.now)
    checkRuns()
    checkFills(atSec)
    return f.died()
  }

  async function together(procs) {
    for (const x of procs) x.world.clock.now = Math.max(x.world.clock.now, now)
    const atSec = Math.floor(now / 1000)
    const f = faultsOf({ solo: false })
    // one fetch for both: every process's fetch answers from the same database, chain, APIs and Telegram
    procs[0].world.install()
    try {
      await Promise.all(procs.map((x) => x.world.mod.executeCycle(chain.publicClient, chain.walletClient, null, null, null, null).catch(() => stats.cycleErrors++)))
    } finally {
      procs[0].world.uninstall()
      f.undo()
      for (const x of procs) x.world.clock.now += 30_000
    }
    stats.cycles += procs.length
    stats.concurrentRounds++
    now = Math.max(now, ...procs.map((x) => x.world.clock.now))
    checkRuns()
    checkFills(atSec)
  }

  // ── the run: every tick, a round at its start and one past its half (the second slot) ──
  let procs = [{ name: "A", world: first }]
  let spawned = 0
  const round = async () => {
    if (procs.length > 1 && r() < 0.7) return together(procs)
    for (const proc of [...procs]) {
      if (await solo(proc)) {
        const next = await spawn(now, first)
        procs = procs.map((x) => (x === proc ? { name: `${proc.name}${++spawned}`, world: next } : x))
      }
    }
  }
  const last = lastTick ?? cycles + 3
  for (let tick = 0; tick <= last; tick++) {
    const tickStart = (t0 + tick * T) * 1000
    if (plan.two === tick && procs.length === 1) procs.push({ name: "B", world: await spawn(Math.max(now, tickStart), first) })
    if (plan.cancel && plan.cancel.tick === tick) {
      const leg = db.tables.orders.find((o) => o.id === made.at(-1).legs[plan.cancel.leg].id)
      leg.status = "cancelled"
      cancelledNonces.add(String(leg.order_data.nonce))
      cancelledBaskets.add(leg.basket_id)
    }
    const outOfBand = market() < 0.35
    if (outOfBand) stats.outOfBandTicks++
    // out of band BELOW the band: a leg's minAmountOut is signed at the reference price less 3%, so a stable 3% dearer
    // would make that leg unfillable by its own signed floor (as any DCA order), which is not what this test is about
    for (const [token, inBand, out] of [[BASE.USDT, 1.0002, 0.97], [BASE.DAI, 0.9998, 0.97]]) {
      api.prices.set(token, outOfBand ? out : inBand)
      chain.feedPrices.set(BASE_FEEDS[token], outOfBand ? out : inBand)
    }
    if (p(0.12)) {
      stats.downTicks++
      continue
    }
    for (const at of [tickStart + 60_000, tickStart + HALF * 1000 + 60_000]) {
      now = Math.max(now, at)
      ready()
      for (let k = 0; k < 2; k++) await round()
    }
  }
  // quiet: no fault from here; the reconcile records every fill
  faults = false
  now = Math.max(now, (t0 + (last + 1) * T) * 1000)
  for (let k = 0; k < 3; k++) await round()

  // (b): one stored row per (basket, tick), and one successful insert each
  const rows = new Map()
  for (const t of db.tables.basket_ticks) rows.set(`${t.basket_id}:${t.tick}`, (rows.get(`${t.basket_id}:${t.tick}`) ?? 0) + 1)
  for (const [key, n] of rows) if (n !== 1) violations.push(`(b) ${n} stored rows for ${key}`)
  for (const [key, n] of inserted) if (n !== 1) violations.push(`(b) ${n} successful inserts for ${key}`)
  // ordinary rows: an untrusted row was never asked inside a batch, nor alone with another gas limit (the fake chain's own
  // ADR-028 check)
  for (const v of chain.violations) violations.push(`(ADR-028) ${v}`)
  // (c) at the end: the chain's count is the row's, for every leg
  let picksStored = 0
  for (const t of db.tables.basket_ticks) picksStored += t.picks.length
  let picksExecuted = 0
  for (const n of executed.values()) picksExecuted += n
  for (const m of made) {
    for (const leg of m.legs) {
      const row = db.tables.orders.find((o) => o.id === leg.id)
      const onChain = chain.dcaCount.get(leg.order_hash.toLowerCase()) ?? 0
      if (onChain !== row.dca_executed) violations.push(`(c) leg ${leg.id.slice(0, 8)}: ${onChain} fill(s) on the chain, ${row.dca_executed} in its row`)
    }
  }
  return { seed, plan, stats, picksStored, picksExecuted, violations, processes: procs.map((x) => x.name) }
}

export const summary = (out) => JSON.stringify({ plan: out.plan, ...out.stats, picksStored: out.picksStored, picksExecuted: out.picksExecuted, processes: out.processes })

/** The restart sweep's scenario: one basket, ticks 0 and 1, seed 1, no drawn fault. */
export const SWEEP = { seed: 1, baskets: 1, lastTick: 1 }
/** The deciding cycle's outbound calls, counted once (the sweep's k runs 1..n). */
export async function sweepCalls() {
  const counted = await runScenario({ ...SWEEP, countCalls: true })
  return { n: counted.stats.calls, violations: counted.violations }
}
