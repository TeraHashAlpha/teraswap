// [goal 150b R6.2 / audit A114 L-2] A page of orders whose body is not JSON (a platform page, a proxy's text) is a read
// error that names the HTTP status and "not JSON", never a word of the body. The parser's own message used to quote
// the body's first characters into the `Active-orders read FAILED` line.
//
// Run: node --test contracts/order-engine/executor/scan-not-json.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { ABI_EXPORTS, DEFAULT_EXPORTS, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const BODY = "<html><title>SECRET-PLATFORM-PAGE</title>sb_secret_abc123</html>"
async function setup(rows) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS] })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
const notJson = (match) => (req) => (match(req) ? { status: 200, body: BODY } : null)

describe("an orders read that answers 200 with a body that is not JSON", () => {
  test("the active-orders page: `HTTP 200: not JSON`, a read error, and no word of the body anywhere", async () => {
    const world = await setup([makeRow(1)])
    world.db.fail = notJson((req) => req.method === "GET" && req.table === "orders" && req.params.get("limit") === "500")
    await world.cycle()
    const line = world.logs.find((l) => l.includes("Active-orders read FAILED"))
    assert.ok(line, world.logs.join("\n"))
    assert.match(line, /\(HTTP 200: not JSON\)/)
    const text = [...world.logs, ...world.telegram].join("\n")
    for (const needle of ["SECRET-PLATFORM-PAGE", "sb_secret", "<html", "Unexpected token"]) assert.equal(text.includes(needle), false, needle)
    assert.match(world.lastLine("scan "), /read_errors=1$/)
  })

  test("the path's re-read, the boot read and the idle probe: the same", async () => {
    const world = await setup([makeRow(1)])
    world.chain.set(makeRow(1), { ready: true })
    world.db.fail = notJson((req) => req.method === "GET" && req.table === "orders" && (req.search.includes("id=in.") || req.search.includes("status=eq.executing")))
    await world.cycle()
    const text = [...world.logs, ...world.telegram].join("\n")
    assert.ok(text.includes("HTTP 200: not JSON"))
    for (const needle of ["SECRET-PLATFORM-PAGE", "sb_secret", "<html", "Unexpected token"]) assert.equal(text.includes(needle), false, needle)
  })
})
