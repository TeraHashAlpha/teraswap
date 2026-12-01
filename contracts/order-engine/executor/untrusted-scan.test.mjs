// [ADR-028 §4.3 / goal 150 details B.4] An untrusted row is asked alone, with a gas limit, in turns; strikes.
//
// Run: node --test contracts/order-engine/executor/untrusted-scan.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import {
  ASK_ANSWERED,
  ASK_EXECUTION,
  ASK_READ,
  READ_ERROR_TURNS,
  STRIKES_TO_FAIL,
  UNTRUSTED_BUDGET,
  UNTRUSTED_GAS_LIMIT,
  UNTRUSTED_POOL_ALERT_ABOVE,
  UNTRUSTED_POOL_MAX,
  askUntrusted,
  createUntrustedRotation,
} from "./untrusted-scan.js"
import { outOfGasError, revertError, transportError } from "./executor-cycle.fixture.mjs"

const iso = (n) => `${new Date(Date.parse("2026-08-01T00:00:00.000Z") + n * 1000).toISOString().slice(0, 19)}+00:00`
const uuid = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const row = (n, token = `0x${n.toString(16).padStart(40, "0")}`) => ({ id: uuid(n), created_at: iso(n), token })
const rowsOf = (n) => Array.from({ length: n }, (_, i) => row(i + 1))
const tokenOf = (r) => r.token
const ids = (picks) => picks.map((p) => Number.parseInt(p.row.id.slice(-12), 16))

describe("the limits are the ones the ADR and the details name", () => {
  test("25 per cycle, 300,000 gas, 3 strikes, 400 in the pool, alert above 200 (goal 150b R1.4; was 320)", () => {
    assert.equal(UNTRUSTED_BUDGET, 25)
    assert.equal(UNTRUSTED_GAS_LIMIT, 300_000n)
    assert.equal(STRIKES_TO_FAIL, 3)
    assert.equal(UNTRUSTED_POOL_MAX, 400)
    assert.equal(UNTRUSTED_POOL_ALERT_ABOVE, 200)
    assert.equal(Math.ceil(UNTRUSTED_POOL_MAX / UNTRUSTED_BUDGET), 16, "the ADR's bound: 16 cycles for a full pool")
  })
})

describe("askUntrusted: one eth_call per row, to that row's executor, with the gas limit", () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: uuid(i + 1), to: `0x${"e".repeat(39)}${(i % 2) + 1}`, data: `0xabcd${i.toString(16).padStart(4, "0")}` }))

  test("12 rows: 12 calls, each carrying exactly one row's calldata and gas 300,000; never a batch", async () => {
    const calls = []
    let counted = 0
    const outcomes = await askUntrusted({
      items,
      call: async (req) => (calls.push(req), { data: req.data }),
      decode: (_item, data) => data.endsWith("1"),
      onCall: () => counted++,
    })
    assert.equal(calls.length, 12)
    assert.equal(counted, 12)
    assert.deepEqual(calls.map((c) => c.data).sort(), items.map((it) => it.data).sort())
    for (const c of calls) {
      assert.equal(c.gas, 300_000n)
      assert.deepEqual(Object.keys(c).sort(), ["data", "gas", "to"])
      assert.equal(c.to, items.find((it) => it.data === c.data).to)
    }
    assert.equal(outcomes.size, 12)
    assert.deepEqual(outcomes.get(uuid(2)), { kind: ASK_ANSWERED, canExec: true })
    assert.deepEqual(outcomes.get(uuid(1)), { kind: ASK_ANSWERED, canExec: false })
  })

  test("at most 5 calls are in flight at once", async () => {
    let inFlight = 0
    let peak = 0
    await askUntrusted({
      items,
      call: async (req) => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setImmediate(r))
        inFlight--
        return { data: req.data }
      },
      decode: () => false,
    })
    assert.equal(peak, 5)
  })

  test("out of gas and revert are `execution`; a transport error, an undecodable answer and no data are `read`", async () => {
    const errors = new Map([
      [uuid(1), outOfGasError()],
      [uuid(2), revertError()],
      [uuid(3), transportError()],
    ])
    const outcomes = await askUntrusted({
      items: items.slice(0, 6),
      call: async (req) => {
        const item = items.find((it) => it.data === req.data)
        if (errors.has(item.id)) throw errors.get(item.id)
        return item.id === uuid(5) ? {} : { data: req.data }
      },
      decode: (item, data) => {
        if (item.id === uuid(4) || data === undefined) throw new Error("the answer is not a canExecute answer")
        return true
      },
    })
    assert.deepEqual(outcomes.get(uuid(1)), { kind: ASK_EXECUTION })
    assert.deepEqual(outcomes.get(uuid(2)), { kind: ASK_EXECUTION })
    assert.deepEqual(outcomes.get(uuid(3)), { kind: ASK_READ })
    assert.deepEqual(outcomes.get(uuid(4)), { kind: ASK_READ })
    assert.deepEqual(outcomes.get(uuid(5)), { kind: ASK_READ })
    assert.deepEqual(outcomes.get(uuid(6)), { kind: ASK_ANSWERED, canExec: true })
  })

  test("no rows: no call", async () => {
    let n = 0
    assert.equal((await askUntrusted({ items: [], call: async () => (n++, {}), decode: () => true })).size, 0)
    assert.equal(n, 0)
  })
})

/** Drive a rotation for `cycles` cycles with `outcomeOf(row, cycle)`; returns the ids asked per cycle. */
function drive(rotation, rows, cycles, outcomeOf, { trustedAnswered = true, rpcDown = false } = {}) {
  const asked = []
  const failed = []
  for (let c = 0; c < cycles; c++) {
    const list = typeof rows === "function" ? rows(c) : rows
    const picks = rotation.select(list)
    const outcomes = new Map(picks.map((p) => [p.row.id, { kind: outcomeOf(p.row, c) }]))
    const res = rotation.apply({ picks, outcomes, tokenOf, trustedAnswered: typeof trustedAnswered === "function" ? trustedAnswered(c) : trustedAnswered, rpcDown: typeof rpcDown === "function" ? rpcDown(c) : rpcDown })
    asked.push(ids(picks))
    failed.push(...res.toFail.map((r) => Number.parseInt(r.id.slice(-12), 16)))
  }
  return { asked, failed }
}

describe("the rotation: 25 per cycle, each cycle goes on after the last row asked", () => {
  test("100 rows, start at the first: 1-25, 26-50, 51-75, 76-100, then 1-25 again", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const { asked } = drive(rotation, rowsOf(100), 5, () => ASK_ANSWERED)
    const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
    assert.deepEqual(asked, [span(1, 25), span(26, 50), span(51, 75), span(76, 100), span(1, 25)])
  })

  test("a full pool of 400: every row is asked exactly once in 16 cycles, from any starting position", () => {
    for (const r of [0, 0.37, 0.999]) {
      const rotation = createUntrustedRotation({ random: () => r })
      const { asked } = drive(rotation, rowsOf(400), 16, () => ASK_ANSWERED)
      const all = asked.flat()
      assert.equal(all.length, 400)
      assert.equal(new Set(all).size, 400, `start ${r}: a row was asked twice or never in 16 cycles`)
    }
  })

  test("fewer rows than the budget: all of them every cycle, none twice in a cycle", () => {
    const rotation = createUntrustedRotation({ random: () => 0.5 })
    const { asked } = drive(rotation, rowsOf(7), 3, () => ASK_ANSWERED)
    for (const cycle of asked) assert.deepEqual([...cycle].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7])
  })

  test("after a restart the rotation starts at a random position", () => {
    const starts = new Set()
    for (const r of [0, 0.1, 0.25, 0.5, 0.75, 0.99]) {
      const rotation = createUntrustedRotation({ random: () => r })
      starts.add(ids(rotation.select(rowsOf(100)))[0])
    }
    assert.deepEqual([...starts].sort((a, b) => a - b), [1, 11, 26, 51, 76, 100])
    const rotation = createUntrustedRotation({ random: () => 0.99 })
    assert.deepEqual(ids(rotation.select(rowsOf(100))).slice(0, 3), [100, 1, 2], "the rotation wraps around the end of the list")
  })

  test("rows added and removed between cycles: the rotation goes on from where it was, by row key", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const all = rowsOf(60)
    drive(rotation, all, 1, () => ASK_ANSWERED) // asked 1-25
    const fewer = all.filter((r) => ![26, 27, 30].includes(Number.parseInt(r.id.slice(-12), 16)))
    const { asked } = drive(rotation, [...fewer, row(61), row(62)], 1, () => ASK_ANSWERED)
    assert.deepEqual(asked[0].slice(0, 3), [28, 29, 31])
    assert.equal(asked[0].length, 25)
  })

  test("the position survives a row at the position being removed", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const all = rowsOf(60)
    drive(rotation, all, 1, () => ASK_ANSWERED) // the position is now row 25
    const { asked } = drive(rotation, all.filter((r) => r.id !== uuid(25)), 1, () => ASK_ANSWERED)
    assert.equal(asked[0][0], 26)
  })

  test("an empty list changes nothing and picks nothing", () => {
    const rotation = createUntrustedRotation({ random: () => 0.5 })
    assert.deepEqual(rotation.select([]), [])
    assert.deepEqual(rotation.apply({ picks: [], outcomes: new Map(), tokenOf, trustedAnswered: true, rpcDown: false }), { toFail: [], struck: 0, readErrors: 0, moved: false })
    assert.equal(rotation.snapshot().started, false, "the random start is taken when there is something to start on")
  })
})

describe("strikes: out of gas or revert, only with the RPC healthy in the same cycle", () => {
  const burner = (r) => (r.id === uuid(3) ? ASK_EXECUTION : ASK_ANSWERED)

  test("three failed calls in a row with a trusted call answered: the row is to be failed at the third", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const { failed } = drive(rotation, rowsOf(5), 2, burner)
    assert.deepEqual(failed, [])
    assert.equal(rotation.strikesOf(uuid(3)), 2)
    const third = drive(rotation, rowsOf(5), 1, burner)
    assert.deepEqual(third.failed, [3])
    assert.equal(rotation.strikesOf(uuid(1)), 0)
  })

  test("no trusted call answered, but an untrusted call of ANOTHER token answered: a strike", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    drive(rotation, rowsOf(5), 1, burner, { trustedAnswered: false })
    assert.equal(rotation.strikesOf(uuid(3)), 1)
  })

  test("no trusted call answered and the only answers are for the SAME token: no strike", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const sameToken = [row(1, "0xaa"), row(2, "0xaa"), row(3, "0xaa")]
    drive(rotation, sameToken, 5, (r) => (r.id === uuid(3) ? ASK_EXECUTION : ASK_ANSWERED), { trustedAnswered: false })
    assert.equal(rotation.strikesOf(uuid(3)), 0)
  })

  test("no call answered at all in the cycle (every row fails): no strike for any of them, however many cycles", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const { failed } = drive(rotation, rowsOf(5), 10, () => ASK_EXECUTION, { trustedAnswered: false })
    assert.deepEqual(failed, [])
    for (let i = 1; i <= 5; i++) assert.equal(rotation.strikesOf(uuid(i)), 0)
  })

  test("an unhealthy cycle between two strikes neither counts nor resets; an answer resets", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const rows = rowsOf(5)
    drive(rotation, rows, 1, burner)
    drive(rotation, rows, 1, () => ASK_EXECUTION, { trustedAnswered: false }) // unhealthy: nothing answered
    assert.equal(rotation.strikesOf(uuid(3)), 1)
    drive(rotation, rows, 1, burner)
    assert.equal(rotation.strikesOf(uuid(3)), 2)
    drive(rotation, rows, 1, () => ASK_ANSWERED) // the row answers once
    assert.equal(rotation.strikesOf(uuid(3)), 0)
    const { failed } = drive(rotation, rows, 2, burner)
    assert.deepEqual(failed, [], "strikes must be consecutive")
  })

  test("a read error is never a strike and never resets one", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const rows = rowsOf(5)
    drive(rotation, rows, 2, burner)
    const { failed } = drive(rotation, rows, 6, (r) => (r.id === uuid(3) ? ASK_READ : ASK_ANSWERED))
    assert.deepEqual(failed, [])
    assert.equal(rotation.strikesOf(uuid(3)), 2)
  })

  test("while the write that fails the row does not land, every further failed call names the row again", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const { failed } = drive(rotation, rowsOf(5), 5, burner)
    assert.deepEqual(failed, [3, 3, 3])
    rotation.forget(uuid(3))
    assert.equal(rotation.strikesOf(uuid(3)), 0)
  })

  test("a missing outcome is a read error", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const picks = rotation.select(rowsOf(3))
    const res = rotation.apply({ picks, outcomes: new Map([[uuid(1), { kind: ASK_ANSWERED }]]), tokenOf, trustedAnswered: true, rpcDown: false })
    assert.equal(res.readErrors, 2)
    assert.equal(res.struck, 0)
  })
})

describe("read errors: the row keeps its turn; an outage moves nothing; nothing can freeze the rotation", () => {
  test("a row whose call had a read error is asked FIRST in the next cycle, inside the 25", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const rows = rowsOf(100)
    const { asked } = drive(rotation, rows, 2, (r, c) => (c === 0 && [7, 19].includes(Number.parseInt(r.id.slice(-12), 16)) ? ASK_READ : ASK_ANSWERED))
    assert.deepEqual(asked[1].slice(0, 2), [7, 19])
    assert.equal(asked[1].length, 25)
    assert.deepEqual(asked[1].slice(2), Array.from({ length: 23 }, (_, i) => 26 + i), "the rotation goes on after the kept turns")
  })

  test("an outage (no call answered, no trusted answer, the keeper's own read of the chain failed): NOTHING moves", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const rows = rowsOf(100)
    drive(rotation, rows, 1, () => ASK_ANSWERED) // 1-25 asked: they are at the back of the line now
    const before = rotation.snapshot()
    assert.equal(before.line.length, 100)
    const { asked } = drive(rotation, rows, 10, () => ASK_READ, { trustedAnswered: false, rpcDown: true })
    for (const cycle of asked) assert.deepEqual(cycle, Array.from({ length: 25 }, (_, i) => 26 + i), "the outage moved the position")
    const after = rotation.snapshot()
    assert.deepEqual(after.line, before.line, "the outage moved a row in the line")
    assert.equal(after.keptTurns.size, 0)
    assert.equal(after.strikes.size, 0)
    // the RPC is back: the very rows the outage hid are asked now
    assert.deepEqual(drive(rotation, rows, 1, () => ASK_ANSWERED).asked[0], Array.from({ length: 25 }, (_, i) => 26 + i))
  })

  test(`a row whose call ALWAYS has a read error keeps its turn ${READ_ERROR_TURNS} cycles in a row, then waits for its normal turn: the rotation is never frozen`, () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const rows = rowsOf(400)
    const bad = new Set(Array.from({ length: 30 }, (_, i) => uuid(i + 1))) // 30 such rows, more than one cycle's budget
    const lastAsked = new Map()
    let worstGap = 0
    for (let c = 0; c < 80; c++) {
      const picks = rotation.select(rows)
      assert.equal(picks.length, 25)
      const outcomes = new Map(picks.map((p) => [p.row.id, { kind: bad.has(p.row.id) ? ASK_READ : ASK_ANSWERED }]))
      rotation.apply({ picks, outcomes, tokenOf, trustedAnswered: true, rpcDown: false })
      for (const p of picks) {
        if (bad.has(p.row.id)) continue
        if (lastAsked.has(p.row.id)) worstGap = Math.max(worstGap, c - lastAsked.get(p.row.id))
        lastAsked.set(p.row.id, c)
      }
    }
    assert.equal(lastAsked.size, 370, "an honest row was never asked")
    // 400 rows + 30 rows asked 2 more times each per pass = 460 asks per pass: 19 cycles at 25 per cycle.
    assert.ok(worstGap <= Math.ceil((400 + 30 * (READ_ERROR_TURNS - 1)) / UNTRUSTED_BUDGET), `an honest row waited ${worstGap} cycles`)
    for (const id of bad) assert.equal(rotation.strikesOf(id), 0, "a read error counted a strike")
  })

  test("with the RPC partly failing, a kept turn costs one slot of the 25 and no row is skipped", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const rows = rowsOf(100)
    let seed = 7
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), seed / 0x1_0000_0000)
    const answeredAt = new Map()
    for (let c = 0; c < 12; c++) {
      const picks = rotation.select(rows)
      const outcomes = new Map(picks.map((p) => [p.row.id, { kind: rnd() < 0.1 ? ASK_READ : ASK_ANSWERED }]))
      rotation.apply({ picks, outcomes, tokenOf, trustedAnswered: true, rpcDown: false })
      for (const p of picks) if (outcomes.get(p.row.id).kind === ASK_ANSWERED && !answeredAt.has(p.row.id)) answeredAt.set(p.row.id, c)
    }
    assert.equal(answeredAt.size, 100, "a row never got an answer although the RPC mostly worked")
  })

  test("forget() drops a row's place, kept turn and strikes; ids() lists every row in the line", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    drive(rotation, rowsOf(5), 1, (r) => (r.id === uuid(2) ? ASK_READ : r.id === uuid(3) ? ASK_EXECUTION : ASK_ANSWERED))
    assert.deepEqual([...rotation.ids()].sort(), [1, 2, 3, 4, 5].map(uuid))
    assert.equal(rotation.snapshot().keptTurns.has(uuid(2)), true)
    assert.equal(rotation.strikesOf(uuid(3)), 1)
    rotation.forget(uuid(2))
    rotation.forget(uuid(3))
    assert.deepEqual([...rotation.ids()].sort(), [1, 4, 5].map(uuid))
    assert.equal(rotation.snapshot().keptTurns.size, 0)
    assert.equal(rotation.strikesOf(uuid(3)), 0)
    assert.equal(rotation.snapshot().line.includes(uuid(2)), false)
  })
})

describe("the rotation is a line: a row seen for the first time joins at the BACK", () => {
  test("rows created while others wait are asked after every row that was already waiting", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const first = rowsOf(60)
    drive(rotation, first, 1, () => ASK_ANSWERED) // 1-25 asked
    const more = [...first, ...Array.from({ length: 10 }, (_, i) => row(61 + i))]
    const { asked } = drive(rotation, more, 3, () => ASK_ANSWERED)
    const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
    assert.deepEqual(asked[0], span(26, 50))
    assert.deepEqual(asked[1], [...span(51, 60), ...span(1, 15)], "the new rows were asked before rows that had been waiting longer")
    assert.deepEqual(asked[2], [...span(16, 25), ...span(61, 70), ...span(26, 30)])
  })

  test("a flood cannot starve a waiting row: 25 new rows every cycle while 25 asked ones are removed, pool at 400, and a row is still asked every 16 cycles", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    let rows = rowsOf(400)
    let nextN = 401
    const honest = uuid(1)
    const askedAt = []
    for (let c = 0; c < 200; c++) {
      const picks = rotation.select(rows)
      assert.equal(picks.length, 25)
      if (picks.some((p) => p.row.id === honest)) askedAt.push(c)
      rotation.apply({ picks, outcomes: new Map(picks.map((p) => [p.row.id, { kind: ASK_ANSWERED }])), tokenOf, trustedAnswered: true, rpcDown: false })
      // the attacker cancels the 25 rows just asked (never the honest one) and creates 25 new ones, the newest rows of the table
      const gone = new Set(picks.map((p) => p.row.id).filter((id) => id !== honest))
      rows = [...rows.filter((r) => !gone.has(r.id)), ...Array.from({ length: gone.size }, () => row(nextN++))]
      for (const id of gone) rotation.forget(id)
      assert.equal(rows.length, 400)
    }
    assert.ok(askedAt.length >= 12, `the honest row was asked ${askedAt.length} times in 200 cycles`)
    for (let i = 1; i < askedAt.length; i++) assert.ok(askedAt[i] - askedAt[i - 1] <= 16, `the honest row waited ${askedAt[i] - askedAt[i - 1]} cycles between two asks`)
    assert.ok(200 - askedAt.at(-1) <= 16)
  })

  test("a row that was asked goes to the back; a row that had a read error does not", () => {
    const rotation = createUntrustedRotation({ random: () => 0 })
    const rows = rowsOf(30)
    drive(rotation, rows, 1, (r) => (r.id === uuid(3) ? ASK_READ : ASK_ANSWERED))
    const line = rotation.snapshot().line
    assert.equal(line[0], uuid(3), "the row whose call had a read error lost its place")
    assert.deepEqual(line.slice(1, 6), [26, 27, 28, 29, 30].map(uuid))
    assert.equal(line.at(-1), uuid(25))
  })
})
