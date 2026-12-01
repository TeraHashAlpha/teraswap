// [ADR-028 §4.2 / goal 150 details B.2, B.3] The paged read of every active row and the trusted batch ask.
//
// Run: node --test contracts/order-engine/executor/order-scan.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { decodeFunctionData, encodeFunctionResult } from "viem"

import {
  ASK_EXECUTION,
  ASK_READ,
  SCAN_PAGE_SIZE,
  SCAN_READ_TIMEOUT_MS,
  TRUSTED_CEILING,
  TRUSTED_CHUNK,
  activeOrdersPath,
  askTrusted,
  buildOrderStruct,
  classifyAskError,
  compareRowKeys,
  parseCreatedAt,
  readActiveRows,
  selectTrusted,
} from "./order-scan.js"
import { MULTICALL3_ABI, MULTICALL3_ADDRESS } from "./multicall3.js"
import { startRpcStub } from "./viem-wrapped-errors.fixture.mjs"

const iso = (n, micros = 0) => {
  const s = new Date(Date.parse("2026-08-01T00:00:00.000Z") + n * 1000).toISOString().slice(0, 19)
  return micros ? `${s}.${String(micros).padStart(6, "0").replace(/0+$/, "")}+00:00` : `${s}+00:00`
}
const uuid = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const row = (n, extra = {}) => ({ id: uuid(n), created_at: iso(n), ...extra })

describe("the limits are the ones the details name", () => {
  test("500 rows per page, 100 trusted calls per batch, 2,000 trusted rows per cycle, 10 s per scan read", () => {
    assert.equal(SCAN_PAGE_SIZE, 500)
    assert.equal(TRUSTED_CHUNK, 100)
    assert.equal(TRUSTED_CEILING, 2_000)
    assert.equal(SCAN_READ_TIMEOUT_MS, 10_000)
  })
})

describe("row order: created_at as a timestamp, then id", () => {
  test("parseCreatedAt reads PostgREST's shapes to the microsecond", () => {
    assert.deepEqual(parseCreatedAt("2026-08-01T00:00:01+00:00"), [Date.parse("2026-08-01T00:00:01Z") / 1000, 0])
    assert.deepEqual(parseCreatedAt("2026-08-01T00:00:01.5+00:00"), [Date.parse("2026-08-01T00:00:01Z") / 1000, 500_000])
    assert.deepEqual(parseCreatedAt("2026-08-01T00:00:01.123456+00:00"), [Date.parse("2026-08-01T00:00:01Z") / 1000, 123_456])
    assert.deepEqual(parseCreatedAt("2026-08-01T01:00:01.000001+01:00"), [Date.parse("2026-08-01T00:00:01Z") / 1000, 1])
    assert.deepEqual(parseCreatedAt("2026-08-01 00:00:01.25+00"), [Date.parse("2026-08-01T00:00:01Z") / 1000, 250_000])
    assert.deepEqual(parseCreatedAt("2026-08-01T00:00:01Z"), [Date.parse("2026-08-01T00:00:01Z") / 1000, 0])
    for (const bad of [null, undefined, 5, "", "yesterday", "2026-08-01"]) assert.equal(parseCreatedAt(bad), null)
  })

  test("a later microsecond is later, whatever the text width; equal times fall back to the id", () => {
    const a = { id: uuid(2), created_at: "2026-08-01T00:00:01.5+00:00" }
    const b = { id: uuid(1), created_at: "2026-08-01T00:00:01.51+00:00" }
    const c = { id: uuid(3), created_at: "2026-08-01T00:00:01.500000+00:00" }
    const d = { id: uuid(9), created_at: "2026-08-01T00:00:01+00:00" }
    assert.ok(compareRowKeys(a, b) < 0)
    assert.ok(compareRowKeys(b, a) > 0)
    assert.ok(compareRowKeys(a, c) < 0, "same instant: the smaller id first")
    assert.ok(compareRowKeys(d, a) < 0)
    assert.equal(compareRowKeys(a, { ...a }), 0)
    assert.ok(compareRowKeys({ id: "AB", created_at: a.created_at }, { id: "ac", created_at: a.created_at }) < 0, "ids compare in lower case")
  })

  test("the same instant written in two time zones is the same instant", () => {
    const utc = { id: uuid(1), created_at: "2026-08-01T00:00:01.000002+00:00" }
    const plus1 = { id: uuid(1), created_at: "2026-08-01T01:00:01.000002+01:00" }
    assert.equal(compareRowKeys(utc, plus1), 0)
  })
})

describe("activeOrdersPath", () => {
  // [goal 150b R4.1] CHANGED EXPECTATION: STATUS IN (ACTIVE, EXECUTING), WAS STATUS = ACTIVE. A locked row is still an
  // order of the chain: it counts as present (the ready list keeps it); only active rows are examined.
  test("the first page: this chain's live rows (active or executing), oldest first, id breaking ties, 500 at most", () => {
    assert.equal(
      activeOrdersPath({ chainId: 8453 }),
      "orders?status=in.(active,executing)&chain_id=eq.8453&select=*&order=created_at.asc,id.asc&limit=500",
    )
  })

  test("a later page asks for the rows strictly after the last one read, with its created_at text untouched", () => {
    const after = { created_at: "2026-08-01T00:00:01.123456+00:00", id: uuid(7) }
    const path = activeOrdersPath({ chainId: 42161, after })
    const params = new URLSearchParams(path.slice(path.indexOf("?") + 1))
    assert.equal(params.get("chain_id"), "eq.42161")
    assert.equal(params.get("order"), "created_at.asc,id.asc")
    assert.equal(
      params.get("or"),
      `(created_at.gt."2026-08-01T00:00:01.123456+00:00",and(created_at.eq."2026-08-01T00:00:01.123456+00:00",id.gt.${uuid(7)}))`,
    )
    assert.equal(path.includes("+00:00"), false, "an unencoded + reaches PostgREST as a space")
  })

  test("the chain id and the limit are numbers, whatever was passed", () => {
    assert.match(activeOrdersPath({ chainId: "8453&status=eq.executed" }), /chain_id=eq\.NaN&/)
    assert.match(activeOrdersPath({ chainId: 1, limit: 7 }), /&limit=7$/)
  })
})

/** A fake table served in keyset pages, as PostgREST would. */
function fakeTable(rows, { pageSize = SCAN_PAGE_SIZE } = {}) {
  const sorted = [...rows].sort(compareRowKeys)
  const world = { calls: [], failOnCall: new Set(), junkOnCall: new Map() }
  const fetchPage = async (after) => {
    const n = world.calls.length
    world.calls.push(after)
    if (world.failOnCall.has(n)) throw new Error("HTTP 503")
    if (world.junkOnCall.has(n)) return world.junkOnCall.get(n)
    const from = after ? sorted.findIndex((r) => compareRowKeys(r, after) > 0) : 0
    return from < 0 ? [] : sorted.slice(from, from + pageSize)
  }
  return { world, fetchPage, sorted }
}

describe("readActiveRows: every active row, page by page", () => {
  test("no rows: one page, complete", async () => {
    const { world, fetchPage } = fakeTable([])
    assert.deepEqual(await readActiveRows({ fetchPage }), { rows: [], complete: true, pages: 1, error: null })
    assert.deepEqual(world.calls, [null])
  })

  test("1,234 rows come back whole, in order, in 3 pages; each page starts after the last row of the one before", async () => {
    const rows = Array.from({ length: 1_234 }, (_, i) => row(i + 1))
    const { world, fetchPage, sorted } = fakeTable(rows)
    const res = await readActiveRows({ fetchPage })
    assert.equal(res.complete, true)
    assert.equal(res.pages, 3)
    assert.equal(res.error, null)
    assert.deepEqual(res.rows.map((r) => r.id), sorted.map((r) => r.id))
    assert.deepEqual(world.calls, [null, { created_at: sorted[499].created_at, id: sorted[499].id }, { created_at: sorted[999].created_at, id: sorted[999].id }])
  })

  test("exactly one full page needs a second, empty page to know it is complete", async () => {
    const { world, fetchPage } = fakeTable(Array.from({ length: 500 }, (_, i) => row(i + 1)))
    const res = await readActiveRows({ fetchPage })
    assert.equal(res.rows.length, 500)
    assert.equal(res.complete, true)
    assert.equal(world.calls.length, 2)
  })

  test("600 rows created in the same microsecond are all read (the id breaks the tie)", async () => {
    const rows = Array.from({ length: 600 }, (_, i) => ({ id: uuid(i + 1), created_at: iso(5, 123456) }))
    const { fetchPage } = fakeTable(rows)
    const res = await readActiveRows({ fetchPage })
    assert.equal(res.complete, true)
    assert.equal(new Set(res.rows.map((r) => r.id)).size, 600)
  })

  test("a page error ends the reading: what was read is kept, the read is not complete", async () => {
    const rows = Array.from({ length: 1_234 }, (_, i) => row(i + 1))
    const { world, fetchPage, sorted } = fakeTable(rows)
    world.failOnCall.add(1)
    const res = await readActiveRows({ fetchPage })
    assert.equal(res.complete, false)
    assert.equal(res.pages, 1)
    assert.equal(res.error.message, "HTTP 503")
    assert.deepEqual(res.rows.map((r) => r.id), sorted.slice(0, 500).map((r) => r.id))
  })

  test("an error on the first page: no rows, not complete", async () => {
    const { world, fetchPage } = fakeTable([row(1)])
    world.failOnCall.add(0)
    const res = await readActiveRows({ fetchPage })
    assert.deepEqual({ rows: res.rows, complete: res.complete, pages: res.pages }, { rows: [], complete: false, pages: 0 })
  })

  test("a page that is not a list, or holds a row without id or created_at, is an error (nothing of it is used)", async () => {
    for (const junk of [null, {}, "x", [{ id: uuid(1) }], [{ created_at: iso(1) }], [null], [{ id: 5, created_at: iso(1) }]]) {
      const { world, fetchPage } = fakeTable([row(1)])
      world.junkOnCall.set(0, junk)
      const res = await readActiveRows({ fetchPage })
      assert.equal(res.complete, false, JSON.stringify(junk))
      assert.deepEqual(res.rows, [])
      assert.ok(res.error instanceof Error)
    }
  })

  test("a server that keeps answering the same full page is stopped, as an error", async () => {
    const page = Array.from({ length: 500 }, (_, i) => row(i + 1))
    let calls = 0
    const res = await readActiveRows({ fetchPage: async () => (calls++, page) })
    assert.equal(calls, 2)
    assert.equal(res.complete, false)
    assert.equal(res.rows.length, 500)
    assert.match(res.error.message, /did not advance/)
  })

  test("a row served twice across pages is kept once", async () => {
    const first = Array.from({ length: 500 }, (_, i) => row(i + 1))
    const second = [row(500), row(501)]
    let n = 0
    const res = await readActiveRows({ fetchPage: async () => (n++ === 0 ? first : second) })
    assert.equal(res.rows.length, 501)
    assert.equal(res.complete, true)
  })
})

describe("selectTrusted: 2,000 per cycle, the rows examined longest ago first", () => {
  test("at or under the ceiling: every row, in read order, nothing left over", () => {
    const rows = Array.from({ length: TRUSTED_CEILING }, (_, i) => row(i + 1))
    const { selected, over } = selectTrusted({ rows, lastExamined: new Map() })
    assert.equal(selected, rows)
    assert.equal(over, 0)
  })

  test("above the ceiling: never-examined rows first, then the oldest examined; read order breaks ties", () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i + 1))
    const lastExamined = new Map([
      [uuid(1), 7],
      [uuid(2), 3],
      [uuid(3), 3],
      [uuid(4), 9],
      // 5..10 never examined
    ])
    const { selected, over } = selectTrusted({ rows, lastExamined, ceiling: 8 })
    assert.deepEqual(selected.map((r) => r.id), [5, 6, 7, 8, 9, 10, 2, 3].map(uuid))
    assert.equal(over, 2)
  })

  test("a row never examined waits from the cycle it was first seen: it goes behind rows that have waited longer, ahead of rows examined since", () => {
    const rows = Array.from({ length: 6 }, (_, i) => row(i + 1))
    const lastExamined = new Map([
      [uuid(1), 10],
      [uuid(2), 11],
      [uuid(3), 12],
    ])
    // rows 4 and 5 first seen in cycle 12 (never examined), row 6 in cycle 11
    const firstSeen = new Map([[uuid(4), 12], [uuid(5), 12], [uuid(6), 11]])
    const { selected } = selectTrusted({ rows, lastExamined, firstSeen, ceiling: 5 })
    assert.deepEqual(selected.map((r) => r.id), [1, 6, 2, 4, 5].map(uuid))
  })

  test("a flood cannot starve a waiting row: as many NEW rows per cycle as the ceiling, and every old row is still examined, within ceil(rows present at its last turn / ceiling) cycles", () => {
    const ceiling = 10
    let rows = Array.from({ length: 25 }, (_, i) => row(i + 1))
    const old = new Set(rows.map((r) => r.id))
    const lastExamined = new Map()
    const firstSeen = new Map()
    const lastTurn = new Map() // old row id -> { cycle, rowsThen }
    const turns = new Map()
    let nextN = 26
    for (let cycle = 0; cycle < 150; cycle++) {
      for (const r of rows) if (!firstSeen.has(r.id)) firstSeen.set(r.id, cycle)
      const { selected } = selectTrusted({ rows, lastExamined, firstSeen, ceiling })
      assert.equal(selected.length, ceiling)
      for (const r of selected) {
        lastExamined.set(r.id, cycle)
        if (!old.has(r.id)) continue
        const before = lastTurn.get(r.id)
        if (before) {
          const bound = Math.ceil(before.rowsThen / ceiling)
          assert.ok(cycle - before.cycle <= bound, `an old row waited ${cycle - before.cycle} cycles; ${before.rowsThen} rows were present at its last turn (bound ${bound})`)
        }
        lastTurn.set(r.id, { cycle, rowsThen: rows.length })
        turns.set(r.id, (turns.get(r.id) ?? 0) + 1)
      }
      // 10 brand-new rows every cycle: exactly the ceiling. Ranked "never examined goes first", they would take
      // every slot of every cycle from here on and no old row would ever be examined again.
      rows = [...rows, ...Array.from({ length: ceiling }, () => row(nextN++))]
    }
    assert.equal(turns.size, 25, "an old row was never examined")
    for (const id of old) assert.ok(turns.get(id) >= 3, `an old row was examined ${turns.get(id)} time(s) in 150 cycles`)
  })

  test("with more rows than the ceiling, every row is examined once per ceil(rows / ceiling) cycles", () => {
    const rows = Array.from({ length: 25 }, (_, i) => row(i + 1))
    const lastExamined = new Map()
    const gaps = new Map(rows.map((r) => [r.id, 0]))
    let worst = 0
    for (let cycle = 0; cycle < 60; cycle++) {
      const { selected } = selectTrusted({ rows, lastExamined, ceiling: 10 })
      assert.equal(selected.length, 10)
      const asked = new Set(selected.map((r) => r.id))
      for (const r of rows) {
        if (asked.has(r.id)) {
          gaps.set(r.id, 0)
          lastExamined.set(r.id, cycle)
        } else {
          gaps.set(r.id, gaps.get(r.id) + 1)
          worst = Math.max(worst, gaps.get(r.id))
        }
      }
    }
    assert.equal(worst, Math.ceil(25 / 10) - 1, "a row waited longer than the rotation needs")
  })
})

/** A fake chain for askTrusted: `book` id → "ok" | "revert-in-batch" ; the call log is kept. */
function fakeChain(itemsById) {
  const world = { calls: [], failMulticall: new Set(), singleErrors: new Map(), garbleMulticall: new Set() }
  const dataOf = (id) => `0x${Buffer.from(`answer:${id}`).toString("hex")}`
  const call = async (req) => {
    const n = world.calls.length
    world.calls.push(req)
    if (req.to === MULTICALL3_ADDRESS) {
      if (world.failMulticall.has(n)) throw new Error("fetch failed")
      const { args } = decodeFunctionData({ abi: MULTICALL3_ABI, data: req.data })
      if (world.garbleMulticall.has(n)) {
        return { data: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: [] }) }
      }
      const results = args[0].map((c) => {
        const item = itemsById.get(c.callData)
        assert.equal(c.allowFailure, true)
        assert.equal(c.target.toLowerCase(), item.to.toLowerCase())
        return item.revertInBatch ? { success: false, returnData: "0x" } : { success: true, returnData: dataOf(item.id) }
      })
      return { data: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: results }) }
    }
    const item = itemsById.get(req.data)
    if (world.singleErrors.has(item.id)) throw world.singleErrors.get(item.id)
    return { data: dataOf(item.id) }
  }
  return { world, call, dataOf }
}

const EXEC = "0x686b4f812291F4De238E59ED00BA6dD6129e60a0"
const makeItems = (n, extra = {}) =>
  Array.from({ length: n }, (_, i) => ({ id: uuid(i + 1), to: EXEC, data: `0x${(0xabcd0000 + i).toString(16)}`, ...(extra[i + 1] ?? {}) }))
const byData = (items) => new Map(items.map((it) => [it.data, it]))

describe("askTrusted: Multicall3 in chunks of 100, no row is ever hostile for lack of an answer", () => {
  test("250 rows: 3 batched calls to Multicall3 and nothing else; every row answered with its own data", async () => {
    const items = makeItems(250)
    const { world, call, dataOf } = fakeChain(byData(items))
    const kinds = []
    const res = await askTrusted({ items, call, onCall: (k) => kinds.push(k) })
    assert.equal(world.calls.length, 3)
    assert.ok(world.calls.every((c) => c.to === MULTICALL3_ADDRESS))
    assert.ok(world.calls.every((c) => Object.keys(c).sort().join() === "data,to"), "a batched call carries no gas limit and no extra field")
    assert.deepEqual(kinds, ["multicall", "multicall", "multicall"])
    assert.deepEqual({ multicalls: res.multicalls, singles: res.singles, failedChunks: res.failedChunks, unanswered: res.unanswered }, { multicalls: 3, singles: 0, failedChunks: 0, unanswered: 0 })
    for (const it of items) assert.deepEqual(res.answers.get(it.id), { returnData: dataOf(it.id) })
    const sizes = world.calls.map((c) => decodeFunctionData({ abi: MULTICALL3_ABI, data: c.data }).args[0].length)
    assert.deepEqual(sizes, [100, 100, 50])
  })

  test("one inner call that fails loses only its own answer (allowFailure)", async () => {
    const items = makeItems(5, { 3: { revertInBatch: true } })
    const { call } = fakeChain(byData(items))
    const res = await askTrusted({ items, call })
    assert.deepEqual(res.answers.get(uuid(3)), { reverted: true })
    assert.equal(res.answers.size, 5)
    assert.equal(res.unanswered, 0)
  })

  test("a chunk that fails as a whole is asked once more, one row per call; the other chunks are untouched", async () => {
    const items = makeItems(250)
    const { world, call, dataOf } = fakeChain(byData(items))
    world.failMulticall.add(1) // the second chunk's multicall
    const kinds = []
    const res = await askTrusted({ items, call, onCall: (k) => kinds.push(k) })
    assert.deepEqual({ multicalls: res.multicalls, singles: res.singles, failedChunks: res.failedChunks, unanswered: res.unanswered }, { multicalls: 3, singles: 100, failedChunks: 1, unanswered: 0 })
    assert.equal(kinds.filter((k) => k === "single").length, 100)
    const singles = world.calls.filter((c) => c.to !== MULTICALL3_ADDRESS)
    assert.equal(singles.length, 100)
    assert.deepEqual(singles.map((c) => c.data), items.slice(100, 200).map((it) => it.data))
    for (const it of items) assert.deepEqual(res.answers.get(it.id), { returnData: dataOf(it.id) })
  })

  test("a batched answer of the wrong length is no answer: the chunk is asked as single calls", async () => {
    const items = makeItems(3)
    const { world, call } = fakeChain(byData(items))
    world.garbleMulticall.add(0)
    const res = await askTrusted({ items, call })
    assert.equal(res.failedChunks, 1)
    assert.equal(res.singles, 3)
    assert.equal(res.unanswered, 0)
  })

  test("a row with no answer after the single call is UNKNOWN (absent), never 'reverted'", async () => {
    const items = makeItems(4)
    const { world, call } = fakeChain(byData(items))
    world.failMulticall.add(0)
    world.singleErrors.set(uuid(2), new Error("The request took too long to respond."))
    const res = await askTrusted({ items, call, isRevert: () => false })
    assert.equal(res.answers.has(uuid(2)), false)
    assert.equal(res.unanswered, 1)
    assert.equal(res.answers.size, 3)
  })

  test("a single call that the contract reverted is that row's own failure", async () => {
    const items = makeItems(2)
    const { world, call } = fakeChain(byData(items))
    world.failMulticall.add(0)
    const revert = Object.assign(new Error("x"), { code: 3 })
    world.singleErrors.set(uuid(1), revert)
    const res = await askTrusted({ items, call, isRevert: (e) => e === revert })
    assert.deepEqual(res.answers.get(uuid(1)), { reverted: true })
    assert.equal(res.unanswered, 0)
  })

  test("a single answer with no data is no answer", async () => {
    const items = makeItems(1)
    const res = await askTrusted({
      items,
      call: async (req) => {
        if (req.to === MULTICALL3_ADDRESS) throw new Error("fetch failed")
        return { data: "0x" }
      },
    })
    assert.equal(res.answers.size, 0)
    assert.equal(res.unanswered, 1)
  })

  test("no rows: no call", async () => {
    let n = 0
    const res = await askTrusted({ items: [], call: async () => (n++, {}) })
    assert.equal(n, 0)
    assert.deepEqual({ multicalls: res.multicalls, singles: res.singles, unanswered: res.unanswered }, { multicalls: 0, singles: 0, unanswered: 0 })
  })
})

describe("buildOrderStruct is the execution path's own struct", () => {
  const SRC = readFileSync(new URL("./executor.js", import.meta.url), "utf-8")
  const SCAN = readFileSync(new URL("./order-scan.js", import.meta.url), "utf-8")
  /** `name: expression` per field, comments and trailing commas dropped, from a `{ … }` literal. */
  const fields = (src, from, to) => {
    const a = src.indexOf(from)
    assert.ok(a >= 0, `anchor not found: ${from}`)
    const b = src.indexOf(to, a)
    return src
      .slice(a + from.length, b)
      .split("\n")
      .map((l) => l.replace(/\/\/.*$/, "").trim().replace(/,$/, ""))
      .filter(Boolean)
  }

  test("field for field the same expressions as executor.js's `const orderStruct = {`", () => {
    const path = fields(SRC, "const orderStruct = {\n", "\n      }\n")
    const scan = fields(SCAN, "export function buildOrderStruct(od, isV3) {\n  return {\n", "\n  }\n}")
    assert.ok(path.length >= 16, `only ${path.length} fields read from executor.js`)
    assert.deepEqual(scan, path)
  })

  test("v2 has no maxSlippageBps key; v3 has it right after minAmountOut", () => {
    const od = {
      owner: "0x00000000000000000000000000000000000000a1",
      tokenIn: "0x00000000000000000000000000000000000000b2",
      tokenOut: "0x00000000000000000000000000000000000000c3",
      amountIn: "1000000",
      minAmountOut: "1",
      maxSlippageBps: 50,
      orderType: 2,
      condition: 0,
      targetPrice: "0",
      priceFeed: "0x0000000000000000000000000000000000000000",
      expiry: "4102444800",
      nonce: "7",
      router: "0x00000000000000000000000000000000000000d4",
      dcaInterval: "3600",
      dcaTotal: "4",
    }
    const v2 = buildOrderStruct(od, false)
    const v3 = buildOrderStruct(od, true)
    assert.equal("maxSlippageBps" in v2, false)
    assert.deepEqual(Object.keys(v3).slice(4, 6), ["minAmountOut", "maxSlippageBps"])
    assert.equal(v3.maxSlippageBps, 50)
    assert.equal(v3.amountIn, 1_000_000n)
    assert.equal(v3.routerDataHash, `0x${"00".repeat(32)}`)
    assert.throws(() => buildOrderStruct({ ...od, tokenIn: "not-an-address" }, true))
    assert.throws(() => buildOrderStruct({ ...od, amountIn: "1.5" }, true))
  })
})

// The errors below are REAL viem errors: viem's own public client makes one raw eth_call (with a gas limit)
// against a local JSON-RPC stub that answers what a node answers. The node texts marked "measured" were read
// on 2026-11-30 from public nodes, for a call that burns its 300,000 gas or reverts (code planted by state override).
describe("classifyAskError: only proof that the contract ran and failed is `execution`", () => {
  const cases = [
    ["Base / Ethereum (reth), out of gas (measured: mainnet.base.org, base-rpc.publicnode.com, ethereum-rpc.publicnode.com)", { rpc: { code: -32003, message: "out of gas: gas required exceeds: 300000" } }, ASK_EXECUTION],
    ["Arbitrum (nitro), out of gas (measured: arb1.arbitrum.io, arbitrum-one-rpc.publicnode.com)", { rpc: { code: -32000, message: "out of gas" } }, ASK_EXECUTION],
    ["geth, the gas limit is below what the call needs", { rpc: { code: -32000, message: "gas required exceeds allowance (300000)" } }, ASK_EXECUTION],
    ["execution reverted, JSON-RPC code 3 (measured on all five nodes)", { rpc: { code: 3, message: "execution reverted", data: "0x" } }, ASK_EXECUTION],
    ["execution reverted under code -32000", { rpc: { code: -32000, message: "execution reverted" } }, ASK_EXECUTION],
    ["a provider-internal error", { rpc: { code: -32603, message: "Internal error" } }, ASK_READ],
    ["a rate limit as a JSON-RPC error", { rpc: { code: -32005, message: "limit exceeded" } }, ASK_READ],
    ["HTTP 503 whose page says `execution reverted` and `out of gas`", { http: 503, body: "Service Unavailable: execution reverted, out of gas" }, ASK_READ],
    ["HTTP 429", { http: 429, body: "rate limited" }, ASK_READ],
    ["HTTP 403 (key or allowlist)", { http: 403, body: "Unspecified origin not on whitelist." }, ASK_READ],
    ["no answer at all (timeout)", { hang: true }, ASK_READ],
    ["the node halts on the INVALID opcode (measured on Base: `EVM error: InvalidFEOpcode`): our executor cannot produce it", { rpc: { code: -32003, message: "EVM error: InvalidFEOpcode" } }, ASK_READ],
  ]

  test("real viem errors from a raw eth_call with a gas limit", async () => {
    const stub = await startRpcStub()
    try {
      for (const [name, spec, expected] of cases) {
        const err = await stub.callError(spec)
        assert.equal(classifyAskError(err), expected, name)
      }
    } finally {
      await stub.stop()
    }
  })

  test("an error that is not viem's, or cannot be read, is a read error", () => {
    assert.equal(classifyAskError(new Error("execution reverted")), ASK_READ, "a bare Error's message is not the node speaking")
    assert.equal(classifyAskError(null), ASK_READ)
    assert.equal(classifyAskError(undefined), ASK_READ)
    assert.equal(classifyAskError("out of gas"), ASK_EXECUTION, "a thrown string is the whole text there is")
    const hostile = {
      get name() {
        throw new Error("no")
      },
    }
    assert.equal(classifyAskError(hostile), ASK_READ)
    const loop = { details: "nothing" }
    loop.cause = loop
    assert.equal(classifyAskError(loop), ASK_READ)
    const deep = { cause: { cause: { cause: { cause: { cause: { cause: { cause: { cause: { cause: { cause: { cause: { code: 3 } } } } } } } } } } } }
    assert.equal(classifyAskError(deep), ASK_READ, "evidence deeper than 10 causes is not read")
  })

  test("an HTTP status anywhere in the chain wins over any word or code beside it", () => {
    assert.equal(classifyAskError({ code: 3, details: "execution reverted", cause: { status: 502 } }), ASK_READ)
    assert.equal(classifyAskError({ name: "TimeoutError", details: "out of gas" }), ASK_READ)
    assert.equal(classifyAskError({ code: 3 }), ASK_EXECUTION)
    assert.equal(classifyAskError({ name: "ExecutionRevertedError" }), ASK_EXECUTION)
  })
})
