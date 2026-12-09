// [goal 150b R3.1-R3.3 / audit A114 S-1] The keeper's memory does not grow with the orders it reads, and ops hears of
// it if it does.
//
// A114 S-1: the cycle kept every active row whole plus a cached call per row (~4.4 KB retained per order): 462 MB at
// 14,400 orders against pm2's `max_memory_restart: 256M`, so the process restarted in a loop and lost its in-memory
// state each time. Now:
//   R3.1  the scan keeps a SCAN RECORD per row (a few fields and its call), a page's full rows are dropped as soon as the
//         next page is asked for, the path's rows are read again whole by id, and the call cache holds only rows of the
//         last complete read, at most CALL_CACHE_MAX (3,000);
//   R3.2  peak memory of the SHIPPED cycle, run with the node arguments pm2 gives it (ecosystem.config.cjs), in a process
//         of its own: under 160 MB at 2,400 orders (both pools full: 2,000 trusted + 400 untrusted), and the number at
//         5,000 (reported; asserted under pm2's 256 MB);
//   R3.3  an ops alert (`memory`) when the process's resident memory passes 200 MB, at most once an hour.
//
// Run: node --test contracts/order-engine/executor/scan-memory.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

import { ABI_EXPORTS, DEFAULT_EXPORTS, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { CALL_CACHE_MAX } from "./order-scan.js"
import { RSS_ALERT_ABOVE_BYTES } from "./scan-housekeeping.js"

const ECOSYSTEM = createRequire(import.meta.url)("./ecosystem.config.cjs")
const CHILD = fileURLToPath(new URL("./scan-memory.child.mjs", import.meta.url))
const MB = 1_048_576

/** One measurement in a fresh process with the shipped node arguments (plus --expose-gc for the settled-heap figure). */
function measure(trusted, untrusted, cycles) {
  const nodeArgs = ECOSYSTEM.apps[0].node_args.split(/\s+/).filter(Boolean)
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, "--expose-gc", CHILD, String(trusted), String(untrusted), String(cycles)], { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (err += d))
    child.on("error", reject)
    child.on("close", (code) => {
      const line = out.split("\n").find((l) => l.startsWith("{"))
      if (code !== 0 || !line) return reject(new Error(`the measurement process exited ${code}: ${err.slice(-400)}`))
      resolve(JSON.parse(line))
    })
  })
}

describe("R3.2: peak memory of the shipped cycle (a process of its own, pm2's node arguments)", () => {
  test("pm2 runs the keeper with a V8 heap cap under its own 256M restart, and the restart is still 256M", () => {
    for (const app of ECOSYSTEM.apps) {
      assert.match(app.node_args, /--max-old-space-size=160\b/)
      assert.match(app.node_args, /--max-semi-space-size=4\b/)
      assert.equal(app.max_memory_restart, "256M")
    }
  })

  test("2,400 orders (2,000 trusted + 400 untrusted), 20 cycles: peak resident memory under 160 MB", { timeout: 180_000 }, async (t) => {
    const r = await measure(2_000, 400, 20)
    t.diagnostic(`MEMORY ${JSON.stringify(r)}`)
    assert.match(r.lastScan, /^scan trusted=2000 asked=2000 untrusted=400 asked=25 pool=400\/400 /, "the cycle ran over both full pools")
    assert.ok(r.peakRssMB < 160, `peak ${r.peakRssMB} MB at 2,400 orders (target: under 160 MB)`)
  })

  test("5,000 orders (4,600 trusted + 400 untrusted), 10 cycles: the number, and under pm2's 256 MB", { timeout: 180_000 }, async (t) => {
    const r = await measure(4_600, 400, 10)
    t.diagnostic(`MEMORY ${JSON.stringify(r)}`)
    assert.match(r.lastScan, /^scan trusted=4600 asked=2000 untrusted=400 asked=25 /)
    assert.ok(r.peakRssMB < 256, `peak ${r.peakRssMB} MB at 5,000 orders: pm2 would restart the keeper`)
  })
})

async function setup(rows, { exports = [] } = {}) {
  const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS, "scanState", ...exports] })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}

describe("R3.1: what the scan keeps", () => {
  test(`the call cache: at most ${CALL_CACHE_MAX} entries, and an entry goes at the FIRST complete read without its row`, { timeout: 120_000 }, async () => {
    const rows = Array.from({ length: CALL_CACHE_MAX + 200 }, (_, i) => makeRow(i + 1))
    const world = await setup(rows)
    world.db.keepRequests = false
    await world.cycle()
    const calls = world.mod.scanState.calls
    assert.equal(calls.size, CALL_CACHE_MAX, "capped at the ceiling while more rows are active")
    // every row was still asked this cycle: its scan record carries its own call
    assert.match(world.lastLine("scan "), /^scan trusted=3200 asked=2000 /)
    // all but 10 rows leave the active set: the next complete read drops their entries at once
    for (const r of world.db.tables.orders.slice(10)) r.status = "cancelled"
    await world.cycle()
    assert.equal(calls.size, 10)
    assert.deepEqual([...calls.keys()].sort(), rows.slice(0, 10).map((r) => r.id).sort())
  })

  test("a scan record is the scan's fields and the call, never the whole row (no signature, no route, no other column)", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    const seen = []
    // the records the scan holds are what reaches canExecuteCallFor / the ready list: read them through the batch skip
    world.chain.set(row, { ready: true })
    const realBatch = world.mod.scanState.ready.batch
    world.mod.scanState.ready.batch = (p) => {
      for (const r of p.rowsById.values()) seen.push(r)
      return realBatch(p)
    }
    await world.cycle()
    assert.equal(seen.length, 1)
    // (routeNotCommitted: goal 150b R5.1, a boolean computed from the row)
    // [goal 158 details B.1] CHANGED EXPECTATION: ONE MORE KEY, `basketLeg` (basket-legs.js keyOf): WHAT TELLS A SPLIT DCA
    // LEG ONCE THE ROW IS GONE (its basket_id, whether its SIGNED order is V3 DCA, its computed hash). NULL FOR A ROW THAT CAN
    // NEVER BE A LEG, AS THIS LIMIT ORDER: ASSERTED BELOW. Still no signature, no route, no other column.
    assert.deepEqual(Object.keys(seen[0]).sort(), ["basketLeg", "consecutive_failures", "created_at", "expiry", "id", "last_attempt_at", "order_data", "order_type", "routeNotCommitted", "scanCall", "status"])
    assert.equal(seen[0].basketLeg, null)
    assert.deepEqual(Object.keys(seen[0].order_data).sort(), ["priceFeed", "tokenIn"])
    assert.equal(JSON.stringify(seen[0]).includes(row.signature.slice(2, 40)), true, "the call's calldata carries the signature, as the call always did")
    assert.equal("signature" in seen[0] || "routerData" in seen[0].order_data, false)
    assert.equal(world.chain.fills.length, 1, "the path read the row whole and executed it")
  })

  test("the path's rows are read again by id; when that read fails nothing is attempted and the ready list keeps them", async () => {
    const rows = [makeRow(1), makeRow(2)]
    const world = await setup(rows)
    for (const r of rows) world.chain.set(r, { ready: true })
    world.db.fail = (req) => (req.method === "GET" && req.table === "orders" && req.search.includes("id=in.") ? { status: 503 } : null)
    await world.cycle()
    assert.equal(world.chain.fills.length, 0)
    assert.equal(world.chain.calls.filter((c) => c.kind === "path").length, 0, "no row was locked or asked by the path")
    assert.deepEqual(world.db.writes().filter((w) => /[?&]id=eq\./.test(w.search)), [], "no write to either row (the cycle's stale-lock release names none)")
    assert.deepEqual(world.mod.scanState.ready.ids().sort(), rows.map((r) => r.id).sort())
    assert.match(world.lastLine("scan "), /read_errors=1$/)
    assert.ok(world.logs.some((l) => l.includes("could not be read for the execution path (HTTP 503)")))
    world.db.fail = () => null
    await world.cycle()
    assert.equal(world.chain.fills.length, 2)
  })
})

describe("R3.3: an ops alert when the process's memory passes 200 MB", () => {
  const alertsOf = (world) => world.telegram.filter((t) => t.includes("Ops issue: memory"))

  test("above 200 MB: one alert naming the number, not repeated inside the hour, repeated after it; at 200 MB: none", async () => {
    // the world answers process.memoryUsage.rss() during its cycles (executor-cycle.fixture.mjs `world.rss`)
    const world = await setup([makeRow(1)])
    world.rss = RSS_ALERT_ABOVE_BYTES + 5 * MB
    for (let c = 0; c < 4; c++) await world.cycle()
    assert.equal(alertsOf(world).length, 1)
    assert.match(alertsOf(world)[0], /uses 205 MB of memory \(alert above 200 MB; pm2 restarts it at 256 MB\)/)
    world.clock.now += 3_600_000
    await world.cycle()
    assert.equal(alertsOf(world).length, 2)
    const quiet = await setup([makeRow(2)])
    quiet.rss = RSS_ALERT_ABOVE_BYTES
    await quiet.cycle()
    assert.equal(alertsOf(quiet).length, 0)
  })

  test("the threshold is 200 MB", () => {
    assert.equal(RSS_ALERT_ABOVE_BYTES, 200 * MB)
  })
})
