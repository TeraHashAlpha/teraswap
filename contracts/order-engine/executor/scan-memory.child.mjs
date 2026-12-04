// scan-memory.child.mjs — TEST-ONLY helper of scan-memory.test.mjs (not a test: `node --test` does not pick it up).
//
// [goal 150b R3.2 / audit A114 S-1] Runs the SHIPPED executeCycle (executor-cycle.fixture.mjs) in a process of its own,
// against `TRUSTED` trusted and `UNTRUSTED` untrusted active orders, for `CYCLES` cycles, and prints one JSON line with
// the process's PEAK resident memory (process.resourceUsage().maxRSS: the operating system's own high-water mark, so
// nothing between two samples is missed) and the heap after a full GC.
//
//   node --expose-gc scan-memory.child.mjs <trusted> <untrusted> <cycles> [executor.js to load instead of this one]
//
// The fixture's own memory is in the number too (the fake database holds every row, as objects); `fixtureRowsMB` says
// how much that is, so the keeper's share can be read off. The fake database neither caches row text nor keeps a
// request log here, so it holds no more than the rows.

import { pathToFileURL } from "node:url"
import { ABI_EXPORTS, DEFAULT_EXPORTS, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const [trusted, untrusted, cycles] = process.argv.slice(2, 5).map(Number)
const source = process.argv[5] ? pathToFileURL(process.argv[5]) : undefined
const fakeToken = (n) => `0x${(0xbad00000 + n).toString(16).padStart(40, "0")}`

const rows = []
for (let n = 1; n <= trusted; n++) rows.push(makeRow(n)) // a pinned Limit: the largest rows (they carry their route)
for (let n = trusted + 1; n <= trusted + untrusted; n++) rows.push(makeRow(n, { tokenIn: fakeToken(n) }))
const fixtureRowsMB = Math.round((JSON.stringify(rows).length / 1_048_576) * 10) / 10

const loaded = await loadExecutor({ exports: [...DEFAULT_EXPORTS, ...ABI_EXPORTS], ...(source ? { source } : {}) })
const world = createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
world.db.keepRequests = false
for (const r of rows.slice(trusted)) world.chain.markUntrusted(r)
rows.length = 0 // the world holds its own copies

global.gc()
const base = process.memoryUsage()
for (let c = 0; c < cycles; c++) await world.cycle()
global.gc()
const after = process.memoryUsage()
const mb = (b) => Math.round((b / 1_048_576) * 10) / 10
console.log(
  JSON.stringify({
    trusted,
    untrusted,
    cycles,
    node: process.version,
    peakRssMB: mb(process.resourceUsage().maxRSS * 1024),
    baseRssMB: mb(base.rss),
    baseHeapMB: mb(base.heapUsed),
    settledHeapMB: mb(after.heapUsed),
    fixtureRowsMB,
    lastScan: world.lastLine("scan "),
  }),
)
