// [ADR-028 §7 / goal 150 details D.1] Property test of the SHIPPED cycle: 3 seeds, 500 cycles each.
//
// The world of each seed:
//   - an untrusted pool kept at the ceiling of 400 by an attacker: well-behaved fake tokens (never executable),
//     reverting tokens, gas-burning tokens and slow ones; every row the keeper fails is replaced by a new one;
//   - 100 honest untrusted orders inside that pool and about 250 to 400 honest trusted orders, each becoming
//     executable at a random cycle (some never, within the run); new honest trusted orders keep arriving;
//   - faults in three stretches of 100 cycles (0-99, 200-299, 400-499): every RPC call fails with probability
//     1/30 (2% of all the calls of the run), every database write is refused with probability 2% or slowed with
//     4%, every page read is refused with 2%. Cycles 100-199 and 300-399 are fault-free.
//
// What is asserted (owner answer 2, 2026-11-30: the literal bounds over fault-free windows and cycles; what
// happens in a window with a fault is measured and reported, not asserted against the bound):
//   ALWAYS, faults or not:
//     A1  no honest order is ever marked failed, struck, or left with an error;
//     A2  no untrusted order ever shares an eth_call with another order, and each is asked with gas 300,000;
//     A3  every honest order that became executable at least 60 cycles before the end was executed;
//   IN A FAULT-FREE WINDOW (no fault from the cycle it became executable to the cycle it was executed; for an
//   untrusted order also the 3 cycles before, the longest a row keeps its place after a read error):
//     B1  trusted: executed within 1 cycle plus the queue: e - r <= floor(Q / 5), Q = the other honest orders
//         that were executable and not yet executed when it became executable;
//     B2  untrusted: within 16 cycles plus the queue: e - r <= 15 + floor(Q / 5), Q = the most such orders
//         at any cycle of the window;
//   IN A FAULT-FREE CYCLE:
//     C1  scan calls (batched + single canExecute) <= ceil(trusted / 100) + 25;
//     C2  every other RPC call is the execution path's or the cycle's own three reads: <= 3 + 6 per row the
//         path took (the registry's hourly read and the reconcile reads are counted apart and reported).
//   ALWAYS [goal 150b R4.4]:
//     D1  ADR-028 §9.2, error term included, for every executed honest untrusted order whose window had no refused
//         orders read: e - r <= ceil((400 + E) / 25) - 1 + floor(Q / 5) (E: untrusted calls with a read error in the
//         window). A row whose window had one is measured and reported (§9.2 has no term for it: A114 L-3).
// The numbers each seed measured are printed as diagnostics (and copied to the feedback tables).
//
// Run: node --test contracts/order-engine/executor/scan-property.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, USDC, createWorld, loadExecutor, makeRow, transportError } from "./executor-cycle.fixture.mjs"

const CYCLES = 500
const POOL = 400
const SEEDS = [0x150a, 0x150b, 0x150c]
const RPC_FAULT = 1 / 30
const inFaultPhase = (c) => Math.floor(c / 100) % 2 === 0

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

const fakeToken = (n) => `0x${(0xbad00000 + n).toString(16).padStart(40, "0")}`
const nonceOf = (row) => String(row.order_data.nonce)

/**
 * The faults of the run. The defaults are this test's own (above): every draw from the seed's random stream is made as
 * before. [goal 150b R4.5 / A114 L-3] Two more runs measure what §9.2 has no term for: page-read errors alone, and a
 * restart (a new load of executor.js, empty memory, same database and chain) every `restartEvery` cycles alone.
 */
const DEFAULT_FAULTS = { faultPhase: inFaultPhase, rpcFault: RPC_FAULT, pageErrorRate: 0.02, writeErrorRate: 0.02, slowWriteBelow: 0.06, restartEvery: 0 }

async function runSeed(seed, faults = DEFAULT_FAULTS) {
  const f = { ...DEFAULT_FAULTS, ...faults }
  const rnd = mulberry32(seed)
  const realRandom = Math.random
  Math.random = () => rnd() // the rotation's random start, from the seed
  try {
    let loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS] })
    let restarts = 0
    let reconciledBefore = 0
    let nextN = 1
    const honest = new Map() // nonce -> { row, trusted, readyAt, executedAt }
    const hostileNonces = new Set()

    const newTrusted = (cycle) => {
      const row = makeRow(nextN++)
      honest.set(nonceOf(row), { row, trusted: true, readyAt: rnd() < 0.2 ? Infinity : cycle + 1 + Math.floor(rnd() * 120), executedAt: null })
      return row
    }
    const newHonestUntrusted = () => {
      const n = nextN++
      const row = makeRow(n, { tokenIn: fakeToken(n) })
      honest.set(nonceOf(row), { row, trusted: false, readyAt: rnd() < 0.25 ? Infinity : 3 + Math.floor(rnd() * (CYCLES - 70)), executedAt: null })
      return row
    }
    const hostileKinds = []
    const newHostile = (chain) => {
      const n = nextN++
      // a handful of tokens shared by the attacker's rows, so some cycles ask only one token
      const row = makeRow(n, { tokenIn: fakeToken(900_000 + Math.floor(rnd() * 40)) })
      const k = rnd()
      const kind = k < 0.4 ? "well-behaved" : k < 0.6 ? "reverting" : k < 0.9 ? "gas-burning" : "slow"
      hostileKinds.push(kind)
      hostileNonces.add(nonceOf(row))
      if (chain) {
        chain.markUntrusted(row)
        chain.set(row, kind === "reverting" ? { revert: true } : kind === "gas-burning" ? { burn: true } : kind === "slow" ? { slowMs: 1 } : {})
      }
      return { row, kind }
    }

    // The table at cycle 0: 250 trusted honest orders, 100 honest untrusted orders, 300 hostile ones.
    const initial = []
    const pendingHostile = []
    for (let i = 0; i < 250; i++) initial.push(newTrusted(0))
    for (let i = 0; i < 100; i++) initial.push(newHonestUntrusted())
    for (let i = 0; i < POOL - 100; i++) {
      const h = newHostile(null)
      pendingHostile.push(h)
      initial.push(h.row)
    }
    // the trusted orders created before the run become executable from cycle 0 on
    for (const h of honest.values()) if (h.trusted && h.readyAt !== Infinity) h.readyAt = Math.floor(rnd() * (CYCLES - 70))

    let world = createWorld({ loaded, rows: initial, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
    world.db.cacheRows = true
    world.db.keepRequests = false
    for (const h of honest.values()) if (!h.trusted) world.chain.markUntrusted(h.row)
    for (const { row, kind } of pendingHostile) {
      world.chain.markUntrusted(row)
      world.chain.set(row, kind === "reverting" ? { revert: true } : kind === "gas-burning" ? { burn: true } : kind === "slow" ? { slowMs: 1 } : {})
    }

    const faultCycle = new Array(CYCLES).fill(false)
    const pendingAt = new Array(CYCLES).fill(0)
    // [goal 150b R4.4] per cycle: untrusted single calls that got a read error (§9.2's error term), refused page reads
    const untrustedReadErrors = new Array(CYCLES).fill(0)
    const pageErrors = new Array(CYCLES).fill(0)
    const perCycle = []
    let rpcCalls = 0
    let rpcFaults = 0
    let dbFaults = 0
    let slowWrites = 0
    let cycle = 0
    let counts = null

    world.chain.fail = (info) => {
      rpcCalls++
      const key = info.method === "getTransactionReceipt" || info.kind === "logs" || info.kind === "dcaExecutions" ? "reconcile" : info.kind
      counts[key] = (counts[key] ?? 0) + 1
      if (f.faultPhase(cycle) && rnd() < f.rpcFault) {
        rpcFaults++
        faultCycle[cycle] = true
        if (info.kind === "single" && world.chain.untrusted.has(info.ids[0])) untrustedReadErrors[cycle]++
        return transportError()
      }
      return null
    }
    world.db.fail = (req) => {
      if (!f.faultPhase(cycle)) return null
      const write = req.method === "PATCH" || req.method === "POST"
      const page = req.method === "GET" && req.table === "orders"
      if (!write && !page) return null
      const x = rnd()
      if (x < (page ? f.pageErrorRate : f.writeErrorRate)) {
        dbFaults++
        faultCycle[cycle] = true
        if (page) pageErrors[cycle]++
        return { status: 503 }
      }
      if (write && x < f.slowWriteBelow) {
        slowWrites++
        return 1
      }
      return null
    }

    const pending = new Set()
    let fillsSeen = 0
    for (cycle = 0; cycle < CYCLES; cycle++) {
      // [goal 150b R4.5] a restart: a new keeper process (empty memory) on the same database and chain. Its cycle is
      // counted as a faulty one (the bounds have no term for a restart: A114 L-3).
      if (f.restartEvery > 0 && cycle > 0 && cycle % f.restartEvery === 0) {
        reconciledBefore += loaded.mod.stats.reconciled
        loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], startAt: loaded.clock.now })
        world = createWorld({ loaded, from: world, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
        faultCycle[cycle] = true
        restarts++
      }
      // new honest trusted orders keep arriving
      if (rnd() < 0.5) world.db.tables.orders.push(structuredClone(newTrusted(cycle)))
      // orders that become executable now
      for (const [nonce, h] of honest) {
        if (h.readyAt === cycle) {
          world.chain.set(h.row, { ready: true })
          pending.add(nonce)
        }
      }
      for (const nonce of pending) honest.get(nonce).queueAtReady ??= pending.size - 1
      pendingAt[cycle] = pending.size

      const trustedLive = world.db.tables.orders.filter((r) => r.status === "active" && r.token_in === USDC).length
      counts = {}
      await world.cycle()
      perCycle.push({ trustedLive, counts })

      for (; fillsSeen < world.chain.fills.length; fillsSeen++) {
        const nonce = world.chain.fills[fillsSeen].nonce
        const h = honest.get(nonce)
        assert.ok(h, `a hostile order was executed (nonce ${nonce})`)
        assert.equal(h.executedAt, null, `an honest order was executed twice (nonce ${nonce})`)
        h.executedAt = cycle
        pending.delete(nonce)
      }

      // the attacker keeps the untrusted pool at the ceiling
      let untrustedLive = 0
      for (const r of world.db.tables.orders) if ((r.status === "active" || r.status === "executing") && r.token_in !== USDC) untrustedLive++
      for (; untrustedLive < POOL; untrustedLive++) world.db.tables.orders.push(structuredClone(newHostile(world.chain).row))
    }

    // ── A1: no honest order failed, was struck, or carries an error ──
    for (const h of honest.values()) {
      const stored = world.db.row(h.row.id)
      assert.notEqual(stored.status, "failed", `honest order ${h.row.id} was marked failed (${stored.error})`)
      assert.equal(stored.error, null, `honest order ${h.row.id} carries the error ${stored.error}`)
      assert.equal(stored.consecutive_failures, 0, `a fault was counted against honest order ${h.row.id}`)
    }
    // ── A2: an untrusted order is always asked alone, with the gas limit ──
    assert.deepEqual(world.chain.violations, [])
    // ── A3: every honest order that became executable in good time was executed ──
    for (const h of honest.values()) {
      if (h.readyAt <= CYCLES - 60) assert.notEqual(h.executedAt, null, `honest ${h.trusted ? "trusted" : "untrusted"} order ready at cycle ${h.readyAt} was never executed`)
    }

    // ── B1, B2: the bounds, in fault-free windows; the worst delays, everywhere ──
    const clean = (from, to) => {
      for (let c = Math.max(0, from); c <= to; c++) if (faultCycle[c]) return false
      return true
    }
    const stats = { trusted: { asserted: 0, worstClean: 0, worstAny: 0, executed: 0 }, untrusted: { asserted: 0, worstClean: 0, worstAny: 0, executed: 0 } }
    for (const h of honest.values()) {
      if (h.executedAt === null) continue
      const s = h.trusted ? stats.trusted : stats.untrusted
      const delay = h.executedAt - h.readyAt
      s.executed++
      s.worstAny = Math.max(s.worstAny, delay)
      if (!clean(h.trusted ? h.readyAt : h.readyAt - 3, h.executedAt)) continue
      s.asserted++
      s.worstClean = Math.max(s.worstClean, delay)
      if (h.trusted) {
        const bound = Math.floor(h.queueAtReady / 5)
        assert.ok(delay <= bound, `trusted order ready at cycle ${h.readyAt} was executed ${delay} cycle(s) later; ${h.queueAtReady} orders were ahead of it (bound ${bound})`)
      } else {
        let q = 0
        for (let c = h.readyAt; c <= h.executedAt; c++) q = Math.max(q, pendingAt[c] - 1)
        const bound = 15 + Math.floor(q / 5)
        assert.ok(delay <= bound, `untrusted order ready at cycle ${h.readyAt} was executed ${delay} cycle(s) later; at most ${q} orders were waiting (bound ${bound})`)
      }
    }

    // ── C1, C2: RPC calls per cycle, in fault-free cycles ──
    const calls = { cleanCycles: 0, worstScan: 0, worstScanOverBound: -Infinity, worstOther: 0, worstTotal: 0, registry: 0, reconcile: 0 }
    perCycle.forEach(({ trustedLive, counts: k }, c) => {
      const scan = (k.multicall ?? 0) + (k.single ?? 0)
      const other = Object.entries(k).reduce((sum, [kind, n]) => sum + (["multicall", "single", "registry", "reconcile"].includes(kind) ? 0 : n), 0)
      calls.registry += k.registry ?? 0
      calls.reconcile += k.reconcile ?? 0
      calls.worstTotal = Math.max(calls.worstTotal, scan + other + (k.registry ?? 0) + (k.reconcile ?? 0))
      if (faultCycle[c]) return
      calls.cleanCycles++
      const scanBound = Math.ceil(trustedLive / 100) + 25
      assert.ok(scan <= scanBound, `cycle ${c}: ${scan} scan calls for ${trustedLive} trusted orders (bound ${scanBound})`)
      const took = k.path ?? 0
      assert.ok(other <= 3 + 6 * took, `cycle ${c}: ${other} calls outside the scan for ${took} row(s) the path took (bound ${3 + 6 * took})`)
      assert.ok(took <= 15)
      calls.worstScan = Math.max(calls.worstScan, scan)
      calls.worstScanOverBound = Math.max(calls.worstScanOverBound, scan - scanBound)
      calls.worstOther = Math.max(calls.worstOther, other)
    })

    // ── [goal 150b R4.4] every executed honest UNTRUSTED order against ADR-028 §9.2, error term included ──
    // bound = ceil((POOL + E) / 25) - 1 + floor(Q / 5): the test's own convention (15 when E = 0, as B2), E = untrusted
    // single calls with a read error in [readyAt - 3, executedAt], Q = the most other honest orders waiting in that
    // window. P = cycles of that window with a refused orders read (pages, the path's re-read, the boot read): §9.2 has
    // no term for them (A114 L-3), so a row above the bound is reported with its P, its E and the cycles it waited.
    const r92 = { executed: 0, over: 0, overWithoutPageErrors: 0, worst: [] }
    for (const h of honest.values()) {
      if (h.trusted || h.executedAt === null) continue
      let E = 0
      let P = 0
      let q = 0
      for (let c = Math.max(0, h.readyAt - 3); c <= h.executedAt; c++) {
        E += untrustedReadErrors[c]
        P += pageErrors[c] > 0 ? 1 : 0
      }
      for (let c = h.readyAt; c <= h.executedAt; c++) q = Math.max(q, pendingAt[c] - 1)
      const delay = h.executedAt - h.readyAt
      const bound = Math.ceil((POOL + E) / 25) - 1 + Math.floor(q / 5)
      r92.executed++
      if (delay > bound) {
        r92.over++
        if (P === 0) r92.overWithoutPageErrors++
      }
      r92.worst.push({ readyAt: h.readyAt, delay, bound, E, P, q })
    }
    r92.worst = r92.worst.sort((a, b) => b.delay - b.bound - (a.delay - a.bound)).slice(0, 3)

    const failedHostile = world.db.tables.orders.filter((r) => r.status === "failed").length
    return {
      bound92: r92,
      seed: `0x${seed.toString(16)}`,
      cycles: CYCLES,
      rows: world.db.tables.orders.length,
      honest: honest.size,
      hostile: hostileNonces.size,
      hostileKinds: Object.fromEntries(["well-behaved", "reverting", "gas-burning", "slow"].map((k) => [k, hostileKinds.filter((x) => x === k).length])),
      failedUnexecutable: failedHostile,
      fills: world.chain.fills.length,
      rpcCalls,
      rpcFaults,
      rpcFaultRate: Number((rpcFaults / rpcCalls).toFixed(4)),
      dbFaults,
      slowWrites,
      faultCycles: faultCycle.filter(Boolean).length,
      reconciled: reconciledBefore + loaded.mod.stats.reconciled,
      restarts,
      trusted: stats.trusted,
      untrusted: stats.untrusted,
      calls,
      maxQueue: Math.max(...pendingAt),
    }
  } finally {
    Math.random = realRandom
  }
}

describe("property: a hostile mix, faults, and the bounds of ADR-028 §5", () => {
  for (const seed of SEEDS) {
    test(`seed 0x${seed.toString(16)}: ${CYCLES} cycles`, async (t) => {
      const r = await runSeed(seed)
      t.diagnostic(`PROPERTY ${JSON.stringify(r)}`)
      // the run was what the header says it is (a property that asserted nothing would pass)
      assert.ok(r.rpcFaultRate >= 0.015 && r.rpcFaultRate <= 0.025, `RPC faults on ${(r.rpcFaultRate * 100).toFixed(2)}% of calls`)
      assert.ok(r.dbFaults >= 20, `${r.dbFaults} refused database requests`)
      assert.ok(r.slowWrites >= 20, `${r.slowWrites} slow writes`)
      assert.ok(r.trusted.asserted >= 60, `only ${r.trusted.asserted} trusted orders had a fault-free window`)
      assert.ok(r.untrusted.asserted >= 12, `only ${r.untrusted.asserted} untrusted orders had a fault-free window`)
      assert.ok(r.calls.cleanCycles >= 200)
      assert.ok(r.failedUnexecutable >= 30, `only ${r.failedUnexecutable} hostile orders were failed`)
      assert.ok(r.reconciled >= 1, "no fill went through reconcile")
      // [goal 150b R4.4] ADR-028 §9.2 with its error term holds for every honest untrusted order whose window had no
      // refused orders read (§9.2 has no term for those, A114 L-3: they are reported in `bound92.worst` with their P)
      assert.equal(r.bound92.overWithoutPageErrors, 0, `an untrusted order above §9.2 with no page error in its window: ${JSON.stringify(r.bound92.worst)}`)
      assert.ok(r.bound92.executed >= 60, `only ${r.bound92.executed} honest untrusted orders were executed`)
      for (const kind of ["well-behaved", "reverting", "gas-burning", "slow"]) assert.ok(r.hostileKinds[kind] >= 20, `${kind}: ${r.hostileKinds[kind]}`)
    })
  }
})

// [goal 150b R4.5 / audit A114 L-3] What §9.2 has no term for, MEASURED (the Architect adds the terms to the ADR): the
// worst waits with 10% of the orders reads refused on every cycle (no other fault), and with a restart every 10
// cycles (no other fault). One seed each. Asserted here is only what holds whatever the faults (inside runSeed: no
// honest order failed or struck, no untrusted order batched, every honest order ready 60 cycles before the end
// executed; the bounds in the windows without a fault), and that the run had the faults it claims.
describe("A114 L-3: worst waits with page-read errors, and with restarts (measured)", () => {
  test(`seed 0x150a, ${CYCLES} cycles, 10% of the orders reads refused`, async (t) => {
    const r = await runSeed(0x150a, { faultPhase: () => true, rpcFault: 0, pageErrorRate: 0.1, writeErrorRate: 0, slowWriteBelow: 0 })
    t.diagnostic(`L3-PAGES ${JSON.stringify({ trusted: r.trusted, untrusted: r.untrusted, bound92: r.bound92, dbFaults: r.dbFaults, faultCycles: r.faultCycles })}`)
    assert.ok(r.dbFaults >= 100, `${r.dbFaults} refused reads`)
    assert.equal(r.rpcFaults, 0)
  })

  test(`seed 0x150a, ${CYCLES} cycles, a restart every 10 cycles`, async (t) => {
    const r = await runSeed(0x150a, { faultPhase: () => true, rpcFault: 0, pageErrorRate: 0, writeErrorRate: 0, slowWriteBelow: 0, restartEvery: 10 })
    t.diagnostic(`L3-RESTARTS ${JSON.stringify({ trusted: r.trusted, untrusted: r.untrusted, bound92: r.bound92, restarts: r.restarts })}`)
    assert.equal(r.restarts, CYCLES / 10 - 1)
    assert.equal(r.dbFaults + r.rpcFaults, 0)
  })
})
