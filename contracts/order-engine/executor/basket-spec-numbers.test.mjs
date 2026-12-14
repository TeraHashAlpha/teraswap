// [goal 162, owner decisions 2026-12-11] docs/Prompts/SPEC-BASKET-DCA.md says what the keeper does: the numbers of the
// stable legs and of the peg are the feed table's (price-sources.js), the age of a decision price is the constant's, the
// stopped statuses are the coordinator's. A number changed on one side only fails here.
//
// Run: node --test contracts/order-engine/executor/basket-spec-numbers.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { CHAINLINK_USD_FEED_BY_CHAIN } from "./price-sources.js"
import { BASKET_DECISION_MAX_AGE_SEC, PEG_MAX_AGE_MARGIN_S } from "./basket-prices.js"
import { STOPPED_LEG_STATUSES } from "./basket-coordinator.js"

const SPEC = readFileSync(new URL("../../../docs/Prompts/SPEC-BASKET-DCA.md", import.meta.url), "utf-8")
const ADR = readFileSync(new URL("../../../docs/ADR/ADR-027-basket-dca-three-orders.md", import.meta.url), "utf-8")
const section = (from, to) => SPEC.slice(SPEC.indexOf(`\n${from}`), SPEC.indexOf(`\n${to}`, SPEC.indexOf(`\n${from}`) + 1))

const percent = (bps) => `${bps / 100}%`
const seconds = (s) => String(s).replace(/\B(?=(\d{3})+$)/g, " ")
const stables = Object.values(CHAINLINK_USD_FEED_BY_CHAIN[8453]).filter((e) => e.deviationBps !== undefined)
const by = (pair) => stables.find((e) => e.pair === pair)

describe("[goal 162] the spec's numbers are the code's", () => {
  test("§2 offers exactly the stable legs the feed table can test against a band, and EURC is no longer out of phase 1", () => {
    const symbols = stables.map((e) => e.pair.split(" / ")[0]).sort()
    assert.deepEqual(symbols, ["DAI", "EURC", "USDS", "USDT"])
    const phase1 = section("## 2.", "## 3.")
    assert.ok(phase1.includes("one stable leg at most: USDT, DAI, USDS or EURC (owner, 2026-12-11)"))
    const out = phase1.split("\n").find((l) => l.startsWith("Out of phase 1:"))
    assert.ok(out && !out.includes("EURC"), out)
  })

  test("§4a: each stable's deviation threshold, and the peg feed's threshold, heartbeat and largest age", () => {
    const band = section("### 4a.", "## 5.")
    assert.equal(by("USDT / USD").deviationBps, by("DAI / USD").deviationBps)
    assert.ok(band.includes(`USDT/USD and DAI/USD on Base: deviation threshold ${percent(by("DAI / USD").deviationBps)}`))
    assert.ok(band.includes(`USDS/USD: ${percent(by("USDS / USD").deviationBps)}`))
    assert.ok(band.includes(`EURC/USD: ${percent(by("EURC / USD").deviationBps)}`))
    const pegged = stables.filter((e) => e.peg)
    assert.deepEqual(pegged.map((e) => [e.pair, e.peg.pair]), [["EURC / USD", "EUR / USD"]], "one pegged token")
    const { peg } = pegged[0]
    assert.ok(band.includes(`EUR/USD feed on Base (deviation threshold ${percent(peg.deviationBps)}, heartbeat ${seconds(peg.heartbeat)} s)`))
    assert.ok(band.includes(`accepted up to ${seconds(peg.heartbeat + PEG_MAX_AGE_MARGIN_S)} s old`))
    assert.ok(band.includes("`|p ÷ peg − 1| + deviation > band`"))
  })

  test("§4 step 1: the age of a decision price", () => {
    const step1 = SPEC.split("\n").find((l) => l.startsWith("1. **Price `P_i`**"))
    assert.ok(step1.includes(`up to ${seconds(BASKET_DECISION_MAX_AGE_SEC)} s old`), step1)
    assert.ok(step1.includes("`BASKET_DECISION_MAX_AGE_SEC`") && !step1.includes("Chainlink no older than 600 s"))
  })

  test("§1 and the S-2 bullet: a token that can no longer be bought, and the three statuses that stop a leg", () => {
    assert.ok(section("## 1.", "## 2.").includes('At the end, the split is the one you chose, unless a token can no longer be bought."'))
    const s2 = SPEC.split("\n").find((l) => l.startsWith("  - **A leg must be executable"))
    const [a, b, c] = STOPPED_LEG_STATUSES
    assert.equal(STOPPED_LEG_STATUSES.length, 3)
    assert.ok(s2.includes(`whose order is \`${a}\`, \`${b}\` or \`${c}\` is STOPPED`), s2)
    assert.ok(s2.includes("`executed` with chunks left"), "what still refuses the basket")
  })

  test("§8 no longer lists EURC as later work; ADR-027 has the dated note", () => {
    assert.ok(!section("## 8.", "## 9.").includes("needs a band defined against EUR/USD"))
    assert.equal((ADR.match(/^- \*\*2026-12-11 \(owner\)\.\*\*/gm) ?? []).length, 1)
  })
})
