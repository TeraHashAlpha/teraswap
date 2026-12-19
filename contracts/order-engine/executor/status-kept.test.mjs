// [goal 184 C2] The keeper moves a row only out of the status it put the row in. A status written by anyone else
// (`cancelled`, `expired`, `failed`) while an attempt is under way is never overwritten: the keeper's unlock, its failure
// handler and a leg's unfunded miss write their status only on a row still `executing` (the path's expiry check, before the
// lock: only on a row still `active`). When that filter matches nothing, the status stays, the rest of the attempt's record
// (attempt time, miss reason, counters) is still written by a second request without `status`, and one line says
// "status kept: <status>". A recorded fill never depends on this filter (patchFillRow, PR #773).
// Measurement 177 §7 (main 8057f21c): updateOrderStatus and patchOrderRow's default filter by id only and write
// `status: "active"` on the unlock and failure paths: a cancel written while the row is `executing` was overwritten.
//
// Through the SHIPPED cycle (setTimeout faked), a `cancelled`, an `expired` and a `failed` written by another party at each
// point of an attempt (184-details.md commit 2): after the lock, during the gas read, during the gas estimate, after the
// send, during the receipt wait, during the fill write, during an infra-miss write, during the retry write, during the
// fail write, during a held leg search. At the end the other party's status is still there, the fill (if the transaction
// landed) is recorded once, and nothing is sent again (two more cycles, an hour apart).
//
// Run: node --test contracts/order-engine/executor/status-kept.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { BASKET_EXPORTS, basketWorld, cycleOnFakeTimers, loadedAt } from "./basket-cycle.fixture.mjs"
import { RACE_TEXTS, T, chainCountOf, contractGate, cycleAt, executionsOf, fillElsewhere, legWorld, raceShort, restart, sendsOf } from "./basket-leg-send.fixture.mjs"
import { blocksFollowTime } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { FAKE_API_URL, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const START = Date.parse("2026-12-01T00:00:00.000Z")

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** The statuses another party writes, each with the `error` it leaves (a `failed` row carries its reason). */
const OTHER = [
  ["cancelled", null],
  ["expired", null],
  ["failed", "insufficient_balance"],
]

/** A world of ordinary orders on the V3 executor (the chain's DCA gate installed). */
async function ordinaryWorld(rows) {
  const loaded = await loadExecutor({ exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt: START })
  const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
  contractGate(world)
  return world
}
async function cycleAtSec(world, sec) {
  world.clock.now = START + sec * 1000
  world.chain.gate.world = world
  world.chain.gate.apply()
  return cycleOnFakeTimers(world, { advanceMs: 0 })
}

/** Another party writes `status` (and `error`) on the row, once. Returns a function that says whether it has. */
function writer(world, id, [status, error]) {
  let done = false
  const write = () => {
    if (done) return
    done = true
    const row = world.db.row(id)
    row.status = status
    if (error !== null) row.error = error
  }
  write.done = () => done
  return write
}

const isOrderPatch = (req, id) => req.method === "PATCH" && req.table === "orders" && req.search.includes(`id=eq.${id}`)

/** The keeper's writes to this row that carry a `status` other than its lock's `executing` (its moves of the row). */
const statusWrites = (world, id) => world.db.writes().filter((w) => isOrderPatch(w, id) && typeof w.body?.status === "string" && w.body.status !== "executing")

/**
 * The points of an attempt. Each installs the other party's write (`write()`) at its moment, and says what the attempt
 * does: `sends` (transactions), `fills` (execution rows), and `record` (columns the second request must still write).
 */
const POINTS = [
  {
    name: "after the lock (the path's canExecute, then not executable: the unlock)",
    sends: 0,
    fills: 0,
    install(world, row, write) {
      world.chain.fail = (info) => {
        if (info.method === "readContract" && info.kind === "path" && !write.done()) {
          write()
          world.chain.set(row, { ready: false, reason: "Insufficient balance" })
        }
        return null
      }
    },
  },
  {
    name: "during the gas read (the price above the tier: the unlock)",
    sends: 0,
    fills: 0,
    install(world, row, write) {
      world.chain.fail = (info) => {
        if (info.method === "getGasPrice" && !write.done()) {
          write()
          world.chain.gasPrice = 10n ** 15n
        }
        return null
      }
    },
  },
  {
    name: "during the gas estimate (a router revert: the retry write)",
    sends: 0,
    fills: 0,
    record: { consecutive_failures: 1 },
    install(world, row, write) {
      world.chain.fail = (info) => {
        if (info.method === "writeContract" && !write.done()) {
          write()
          return Object.assign(new Error(RACE_TEXTS.router), { name: "ContractFunctionExecutionError" })
        }
        return null
      }
    },
  },
  {
    name: "after the send (the transaction reverts on chain: the retry write)",
    sends: 1,
    fills: 0,
    record: { consecutive_failures: 1 },
    install(world, row, write) {
      world.chain.set(row, { txReverts: true })
      const real = world.chain.walletClient.writeContract
      world.chain.walletClient.writeContract = async (req) => {
        const hash = await real(req)
        write()
        return hash
      }
    },
  },
  {
    name: "during the receipt wait (the receipt cannot be read: the infra-miss write, then the reconcile)",
    sends: 1,
    fills: 1,
    // [goal 187 §2] CHANGED EXPECTATION: THE ATTEMPT'S MARK (`last_infra_miss_reason` receipt-unavailable) IS WRITTEN, AND THE
    // FILL WRITE THAT RECORDS ITS FILL CLEARS IT: AT THE END THE ROW HOLDS NULL IN BOTH COLUMNS (WAS: THE MARK STILL THERE).
    // The write is checked in the request log (`marked`), the clearing on the row (`cleared`).
    marked: "receipt-unavailable",
    cleared: ["last_infra_miss_reason", "last_infra_miss_at"],
    install(world, row, write) {
      world.chain.fail = (info) => {
        if (info.method === "waitForTransactionReceipt" && !write.done()) {
          write()
          world.chain.receiptUnavailable = true
        }
        return null
      }
    },
    after(world) {
      world.chain.receiptUnavailable = false
    },
  },
  {
    name: "during the receipt wait (the receipt is read: the fill)",
    sends: 1,
    fills: 1,
    install(world, row, write) {
      world.chain.fail = (info) => {
        if (info.method === "waitForTransactionReceipt") write()
        return null
      }
    },
  },
  {
    name: "during the fill write",
    sends: 1,
    fills: 1,
    install(world, row, write) {
      world.db.fail = (req) => {
        if (isOrderPatch(req, row.id) && req.body && "tx_hash" in req.body) write()
        return null
      }
    },
  },
  {
    name: "during an infra-miss write (the swap API answers 503)",
    sends: 0,
    fills: 0,
    record: { last_infra_miss_reason: null },
    install(world, row, write) {
      world.api.swap = () => ({ status: 503, json: { error: "upstream unavailable" } })
      world.db.fail = (req) => {
        if (isOrderPatch(req, row.id) && req.body && "last_infra_miss_reason" in req.body) write()
        return null
      }
    },
  },
  {
    name: "during the retry write (the swap API finds no route)",
    sends: 0,
    fills: 0,
    record: { consecutive_failures: 1 },
    install(world, row, write) {
      world.api.swap = () => ({ status: 422, json: { error: "No route found", code: "NO_ROUTE" } })
      world.db.fail = (req) => {
        if (isOrderPatch(req, row.id) && req.body && "consecutive_failures" in req.body) write()
        return null
      }
    },
  },
  {
    name: "during the fail write (the 8th miss in a row: failed at the cap)",
    sends: 0,
    fills: 0,
    record: { consecutive_failures: 8 },
    seed: { consecutive_failures: 7, last_attempt_at: "2026-11-30T00:00:00.000Z" },
    install(world, row, write) {
      world.api.swap = () => ({ status: 422, json: { error: "No route found", code: "NO_ROUTE" } })
      world.db.fail = (req) => {
        if (isOrderPatch(req, row.id) && req.body?.status === "failed") write()
        return null
      }
    },
  },
]

describe("[184 C2] a status written by another party during an ordinary order's attempt is never overwritten", () => {
  for (const point of POINTS) {
    for (const other of OTHER) {
      test(`${other[0]} ${point.name}`, async () => {
        const dca = makeRow(1, { type: "dca", dcaTotal: 4 })
        Object.assign(dca, point.seed ?? {})
        const world = await ordinaryWorld([dca])
        const write = writer(world, dca.id, other)
        point.install(world, world.db.row(dca.id), write)
        await cycleAtSec(world, 60)
        assert.ok(write.done(), "control: the other party's write happened at this point")
        if (point.after) point.after(world)
        world.chain.fail = () => null
        world.db.fail = () => null
        for (const sec of [90, 3_700, 7_300]) await cycleAtSec(world, sec) // the reconcile's turn, then two more hours
        const row = world.db.row(dca.id)
        assert.equal(row.status, other[0], "the other party's status is still there")
        assert.equal(row.error ?? null, other[1], "its error too (the keeper's `error` goes only with its status)")
        assert.equal(sendsOf(world, dca).length, point.sends, "nothing sent again")
        assert.equal(executionsOf(world, dca).length, point.fills, "the fill, if the transaction landed, is recorded once")
        if (point.fills > 0) assert.equal(row.dca_executed, 1, "and counted")
        for (const [col, value] of Object.entries(point.record ?? {})) {
          if (value === null) assert.ok(row[col] !== null && row[col] !== undefined, `the attempt's ${col} is recorded`)
          else assert.equal(row[col], value, `the attempt's ${col} is recorded`)
        }
        if (point.marked) {
          const marks = world.db.requests.filter((r) => r.method === "PATCH" && r.table === "orders" && r.search.includes(`id=eq.${dca.id}`) && r.body?.last_infra_miss_reason === point.marked)
          assert.ok(marks.length > 0, `the attempt's mark (${point.marked}) was written`)
        }
        for (const col of point.cleared ?? []) assert.equal(row[col], null, `the fill write cleared ${col}`) // [goal 187 §2]
        for (const w of statusWrites(world, dca.id)) {
          assert.ok(w.search.includes("&status="), `every keeper move of the row names the status it replaces: ${w.search} ${JSON.stringify(w.body)}`)
        }
        if (point.fills === 0) assert.ok(world.logs.some((l) => l.includes(`Order ${dca.id.slice(0, 8)}... status kept: ${other[0]}`)), "the line says the status kept")
      })
    }
  }
})

// ---- during a held leg search (a Split DCA leg the previous process left `executing`, more than one fill behind) ----
// The setting of basket-leg-boot-search.test.mjs (goal 168b S-1): leg 0 bought by the keeper at tick 0, a fill made elsewhere
// one cadence later, the row locked `executing` 50 s before a second fill made elsewhere (the previous process died there),
// then a new process. Its first search step fails, so the row stays held; the other party writes during the hold.

async function leftExecuting({ cadence, cycles }) {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence, cycles })]
  let world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  const timed = blocksFollowTime(world)
  const leg = made[0].legs[0]
  await cycleAt(world, t0, 0, 100)
  assert.equal(sendsOf(world, leg).length, 1, "control: the keeper bought leg 0's first chunk")
  world.clock.now = (t0 + cadence + 200) * 1000
  await fillElsewhere(world, leg)
  world.clock.now = (t0 + 2 * cadence + 250) * 1000
  Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
  world.clock.now = (t0 + 2 * cadence + 300) * 1000
  await fillElsewhere(world, leg)
  assert.equal(chainCountOf(world, leg), 3)
  assert.equal(world.db.row(leg.id).dca_executed, 1)
  world = await restart(world)
  return { world, t0, leg, timed }
}

describe("[184 C2] a status written by another party during a held leg search is never overwritten", () => {
  for (const other of OTHER) {
    test(`${other[0]} while the boot search holds the leg: every fill recorded, the status kept, nothing sent`, async () => {
      const s = await leftExecuting({ cadence: T, cycles: 12 })
      const chain = s.world.chain
      const getLogs = chain.publicClient.getLogs
      let failing = true
      let failed = 0
      chain.publicClient.getLogs = async (args) => {
        if (failing && typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) {
          failed++
          throw new Error("fixture: the node refused the range")
        }
        return getLogs(args)
      }
      const write = writer(s.world, s.leg.id, other)
      let done = false
      for (let i = 0; i < 60 && !done; i++) {
        const at = s.t0 + 2 * T + 400 + i * 60
        if (i === 1) {
          assert.equal(s.world.db.row(s.leg.id).status, "executing", "control: the search holds the row")
          write()
          failing = false
        }
        await cycleAt(s.world, s.t0, Math.floor((at - s.t0) / T), (at - s.t0) % T)
        s.timed.cycle++
        done = write.done() && s.world.db.row(s.leg.id).dca_executed === 3
      }
      assert.ok(failed >= 1, "control: the search's first range failed (the row was held)")
      assert.ok(done, "every fill recorded")
      assert.equal(executionsOf(s.world, s.leg).length, 3, "each fill once")
      for (const k of [1, 2]) await cycleAt(s.world, s.t0, 2 + k, 400) // two more ticks
      const row = s.world.db.row(s.leg.id)
      assert.equal(row.status, other[0], "the other party's status is still there")
      assert.equal(row.error ?? null, other[1], "its error too")
      assert.equal(sendsOf(s.world, s.leg).length, 3, "nothing sent by the keeper after (its own fill and the two made elsewhere)")
    })
  }
})

// ---- a Split DCA leg's own moves: its unfunded miss (legUnfundedMiss, the infra-miss trail) and its not-sent unlock
// (legNotSent: the executor's count could not be read with the row locked). Leg 0 of one basket, its pick at tick 0.

const LEG_POINTS = [
  {
    name: "during a leg's send, its owner short (the unfunded miss write)",
    record: { last_infra_miss_reason: "unfunded:balance" },
    async install(world, leg, write) {
      const short = await raceShort(world)
      short.set(String(leg.order_data.nonce), "balance")
      const prev = world.chain.fail
      world.chain.fail = (info) => {
        if (info.method === "writeContract" && info.ids[0] === String(leg.order_data.nonce)) write()
        return prev(info)
      }
      return () => short.clear()
    },
  },
  {
    name: "during a leg's count read with the row locked (the read fails: the not-sent unlock)",
    record: {},
    async install(world, leg, write) {
      world.chain.fail = (info) => {
        if (info.method === "readContract" && info.kind === "dcaExecutions" && world.db.row(leg.id).status === "executing" && !write.done()) {
          write()
          return new Error("fixture: the node did not answer the count")
        }
        return null
      }
      return () => {
        world.chain.fail = () => null
      }
    },
  },
]

describe("[184 C2] a status written by another party during a Split DCA leg's attempt is never overwritten", () => {
  for (const point of LEG_POINTS) {
    for (const other of OTHER) {
      test(`${other[0]} ${point.name}`, async () => {
        const { world, made, t0 } = await legWorld()
        const leg = made[0].legs[0]
        const write = writer(world, leg.id, other)
        const clear = await point.install(world, leg, write)
        await cycleAt(world, t0, 0, 100)
        assert.ok(write.done(), "control: the other party's write happened at this point")
        clear()
        for (const offset of [130, 400, T / 2 + 100]) await cycleAt(world, t0, 0, offset)
        await cycleAt(world, t0, 1, 100)
        const row = world.db.row(leg.id)
        assert.equal(row.status, other[0], "the other party's status is still there")
        assert.equal(row.error ?? null, other[1], "its error too")
        assert.equal(sendsOf(world, leg).length, 0, "nothing sent")
        for (const [col, value] of Object.entries(point.record)) assert.equal(row[col], value, `the attempt's ${col} is recorded`)
        assert.ok(world.logs.some((l) => l.includes(`Order ${leg.id.slice(0, 8)}... status kept: ${other[0]}`)), "the line says the status kept")
      })
    }
  }
})

// ---- the path's expiry check before the lock (updateOrderStatus(id, "expired"): from `active`, as the path read it).
// Two rows on the path; while the first is handled (its own canExecute), the second's expiry passes and the other party
// writes on it. When the loop reaches the second row, it is past its expiry: the keeper's `expired` lands only on a row
// still `active`.

describe("[184 C2] the path's expiry check moves only a row still active", () => {
  for (const other of OTHER) {
    test(`${other[0]} written on a row whose expiry passed while the path handled the row before it`, async () => {
      const startSec = Math.floor(START / 1000)
      const a = makeRow(1, { type: "limit" })
      const b = makeRow(2, { type: "limit", expiry: startSec + 120 })
      const world = await ordinaryWorld([a, b])
      world.chain.set(a, { ready: true })
      world.chain.set(b, { ready: true })
      let victim = null
      let write = null
      world.chain.fail = (info) => {
        if (info.method === "readContract" && info.kind === "path" && victim === null) {
          const first = [a, b].find((r) => String(r.order_data.nonce) === info.ids[0])
          victim = first.id === a.id ? b : a
          world.chain.set(first, { ready: false, reason: "Insufficient balance" })
          world.clock.now = START + 200_000 // past the second row's expiry (only b has one this close)
          write = writer(world, victim.id, other)
          write()
        }
        return null
      }
      await cycleAtSec(world, 60)
      assert.ok(victim !== null && write.done(), "control: the other party wrote while the path handled the first row")
      assert.equal(victim.id, b.id, "control: the row whose expiry passed is the second on the path")
      world.chain.fail = () => null
      for (const sec of [3_700, 7_300]) await cycleAtSec(world, sec)
      const row = world.db.row(b.id)
      assert.equal(row.status, other[0], "the other party's status is still there")
      assert.equal(row.error ?? null, other[1], "its error too")
      assert.equal(sendsOf(world, b).length, 0, "nothing sent")
      assert.ok(world.logs.some((l) => l.includes(`Order ${b.id.slice(0, 8)}... status kept: ${other[0]}`)), "the line says the status kept")
      const expiredWrites = world.db.writes().filter((w) => isOrderPatch(w, b.id) && w.body?.status === "expired")
      assert.ok(expiredWrites.length >= 1 && expiredWrites.every((w) => w.search.includes("&status=eq.active")), "the keeper's expiry write names the status it replaces")
    })
  }
})

// ---- the move's own answer: unreadable (no content-range), or refused (503). No other party here.
describe("[184 C2] the answer to a status move", () => {
  const noRoute = (world) => {
    world.api.swap = () => ({ status: 422, json: { error: "No route found", code: "NO_ROUTE" } })
  }
  const isMove = (req, id) => isOrderPatch(req, id) && req.search.includes("&status=eq.executing") && typeof req.body?.status === "string"

  test("an answer that cannot be read: the record is written again without the status, the status read, the line says so", async () => {
    const dca = makeRow(1, { type: "dca", dcaTotal: 4 })
    const world = await ordinaryWorld([dca])
    noRoute(world)
    let hit = 0
    world.db.fail = (req) => {
      if (isMove(req, dca.id) && hit++ === 0) return { status: 204, headers: {} } // the write is NOT applied; no content-range
      return null
    }
    await cycleAtSec(world, 60)
    assert.equal(hit >= 1, true, "control: the move was answered without a range")
    const row = world.db.row(dca.id)
    assert.equal(row.status, "executing", "the move did not land (the fixture answered without applying it); nothing more is claimed")
    assert.equal(row.consecutive_failures, 1, "the attempt's record is written by the second request")
    const second = world.db.writes().filter((w) => isOrderPatch(w, dca.id) && w.search.endsWith("&select=status") && !("status" in (w.body ?? {})))
    assert.equal(second.length, 1, "one second request, without `status`")
    assert.ok(world.logs.some((l) => l.includes(`Order ${dca.id.slice(0, 8)}... the keeper's executing -> active has an answer that cannot be read (no content-range); the row is now executing`)), "the line")
  })

  test("a refused move (503): logged as any failed orders PATCH, nothing more asked", async () => {
    const dca = makeRow(1, { type: "dca", dcaTotal: 4 })
    const world = await ordinaryWorld([dca])
    noRoute(world)
    world.db.fail = (req) => (isMove(req, dca.id) ? { status: 503 } : null)
    await cycleAtSec(world, 60)
    const after = world.db.writes().filter((w) => isOrderPatch(w, dca.id) && !isMove(w, dca.id) && w.body?.status !== "executing")
    assert.equal(after.length, 0, "no second request")
    assert.ok(world.logs.some((l) => l.includes(`Order ${dca.id.slice(0, 8)}... orders PATCH FAILED (503`)), "the failed PATCH is logged (console.error, captured in world.logs)")
    assert.equal(world.logs.filter((l) => l.includes("status kept")).length, 0, "no status line: nothing is known of the status")
  })
})
