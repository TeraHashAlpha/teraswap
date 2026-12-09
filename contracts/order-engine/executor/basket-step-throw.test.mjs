// [goal 158c §3, audit A118b] An error out of the basket step (one none of its own paths answers) counts as a failed basket
// read, for the clock rule and for the alert, exactly as any failed read; the log line keeps to the error's kind (its
// name), never its message. Round 2's catch in executor.js logged the error and counted nothing: a step that threw in every
// cycle left basket_capable refreshed `true` for as long as it threw, and never alerted.
//
// The shipped cycle (executeCycle under the cycle fixture, a busy chain: one ordinary order that never becomes executable,
// so every 30 s tick is a full cycle), its basket step made to throw from cycle 2 to cycle 15 by a copy of executor.js
// whose one basket-wiring.js import names a double: the real module, its step's run() throwing a TypeError whose message
// holds a keyed URL while the switch is on. The adapter answers a malformed basket row as a failed read (basket-db.js), so
// no fixture row reaches this catch: the double is how a throw is made there. It imports no new name of the keeper, so it
// runs unchanged against round 2's 40326008: the failing-first proof.
//
// Run: node --test contracts/order-engine/executor/basket-step-throw.test.mjs

import { test, describe, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { FAKE_API_URL, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"

const SECRET_URL = "https://user:s3cret-pass@db.example.invalid/rest/v1/baskets?apikey=k3y-value"
const FAILING_MS = 5 * 60_000 // details §1 (literal: runs unchanged against 40326008)
const ALERT = "Ops issue: basket-read-failing"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  globalThis.__basketStepThrows = false
})
afterEach(() => {
  Math.random = realRandom
  globalThis.__basketStepThrows = false
})

/** This tree's executor.js, its basket step's run() throwing while globalThis.__basketStepThrows is true. */
async function throwingKeeper() {
  const dir = mkdtempSync(join(tmpdir(), "basket-step-throw-"))
  try {
    const real = new URL("./basket-wiring.js", import.meta.url).href
    const double = join(dir, "basket-wiring-throws.mjs")
    writeFileSync(
      double,
      [
        `import * as real from ${JSON.stringify(real)}`,
        `export * from ${JSON.stringify(real)}`,
        "export function createBasketStep(p) {",
        "  const step = real.createBasketStep(p)",
        "  const run = step.run",
        "  step.run = async (c) => {",
        `    if (globalThis.__basketStepThrows === true) throw new TypeError(${JSON.stringify(`Cannot read properties of null (reading 'legs') at ${SECRET_URL}`)})`,
        "    return run(c)",
        "  }",
        "  return step",
        "}",
        "",
      ].join("\n"),
    )
    const src = readFileSync(new URL("./executor.js", import.meta.url), "utf8")
    const imports = src.match(/^import \{[^}\n]*\} from "\.\/basket-wiring\.js"$/gm) ?? []
    assert.equal(imports.length, 1, "executor.js imports basket-wiring.js exactly once")
    const copy = join(dir, "executor.js")
    writeFileSync(copy, src.replace(imports[0], imports[0].replace('"./basket-wiring.js"', JSON.stringify(pathToFileURL(double).href))))
    return await loadExecutor({ source: copy, exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL } })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const iso = (ms) => new Date(ms).toISOString()

describe("158c §3: an error out of the basket step is a failed basket read", () => {
  test("throwing from cycle 2 to 15 (busy chain): no refresh after the first throw; false when the run is 5 minutes old; the alert once, naming the kind; no message logged; true again after the next good read", async () => {
    const loaded = await throwingKeeper()
    const t0 = loaded.clock.now
    const world = await basketWorld({ loaded, rows: [makeRow(1)], baskets: [], boot: false })
    world.db.tables.keeper_runtime_config.push({ chain_id: 8453, no_price_fill_cap_usd: 250, updated_at: "2026-11-30T00:00:00.000Z" })
    await world.run((mod) => mod.bootBaskets())
    const at = []
    const lines = []
    const sent = [] // the Telegram messages of each cycle
    for (let k = 0; k < 19; k++) {
      globalThis.__basketStepThrows = k >= 2 && k <= 15
      at[k] = world.clock.now
      const mark = { logs: world.logs.length, tg: world.telegram.length }
      await world.cycle()
      lines[k] = world.logs.slice(mark.logs)
      sent[k] = world.telegram.slice(mark.tg)
    }
    // the first throw is cycle 2's; the run is 5 minutes old in cycle 12
    assert.equal(at[12] - at[2], FAILING_MS)
    const writes = world.db.writes().filter((w) => w.table === "keeper_runtime_config" && w.body && "basket_capable" in w.body).map((w) => [w.body.basket_capable, w.body.basket_capable_at])
    assert.deepEqual(writes, [
      [true, iso(t0)], // the boot
      [true, iso(at[2])], // cycle 2's refresh, at its start, on cycle 1's good read (before the throw)
      [false, iso(at[12])], // 5 minutes of failed reads
      [true, iso(at[16])], // the first good read again
      [true, iso(at[18])], // the refresh a minute later
    ])
    assert.ok(world.logs.some((l) => l.endsWith("baskets: basket_capable=false on chain 8453 (no basket read has answered for 5 minute(s))")))
    // every throwing cycle says so, with the kind only, and its scan line counts a failed read
    for (let k = 2; k <= 15; k++) {
      assert.ok(lines[k].some((l) => l.endsWith("  baskets: the basket step failed (TypeError) -- nothing picked this cycle; counted as a failed basket read")), `cycle ${k}: ${lines[k].join(" | ")}`)
      const scan = lines[k].find((l) => l.includes("  scan trusted="))
      assert.ok(scan && scan.endsWith(" basket_read_errors=1"), `cycle ${k}: ${scan}`)
    }
    // the alert: once, at the 10th failed cycle (cycle 11, before the 5 minutes), naming the kind
    const alerts = world.telegram.filter((m) => m.includes(ALERT))
    assert.equal(alerts.length, 1, `basket-read-failing alerts: ${alerts.length}`)
    assert.ok(alerts[0].includes("has failed in 10 cycle(s) in a row (last: the basket step threw TypeError)"), alerts[0])
    assert.deepEqual(sent.map((msgs, k) => (msgs.some((m) => m.includes(ALERT)) ? k : null)).filter((k) => k !== null), [11], "the alert's cycle")
    // never the error's message, nor any part of the keyed URL in it
    for (const text of [...world.logs, ...world.telegram]) {
      for (const part of ["s3cret-pass", "db.example.invalid", "k3y-value", "Cannot read properties"]) assert.ok(!text.includes(part), `"${part}" in: ${text}`)
    }
    assert.ok(world.logs.some((l) => l.includes("baskets: the basket read answers again on chain 8453 after 14 cycle(s) in a row that failed")))
  })
})
