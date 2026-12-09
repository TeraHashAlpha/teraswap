// [goal 158 details C.2] The decision prices and band_add are DOUBLE PRECISION (migration 20261116120000: "never
// NUMERIC"). A journal row is read back to rebuild the state, so every double the coordinator wrote must come back
// as the SAME double: 0.1 + 0.2 (not 0.3), 1e-18 (not 0), 1.7976931348623157e308 (the largest double, not Infinity).
//
// Two halves:
//   1. always: the keeper's own half. The body insertTick sends (basket-db.js) carries each double as JSON text that
//      parses back to the identical double, and the fake database's answer is read back identically.
//   2. with BASKET_DOUBLES_DSN set (a LOCAL or scratch Postgres; NEVER production): the database's half, through
//      `psql` (no npm dependency is added). The same JSON text goes in the way PostgREST takes a body (json ->> text ->
//      double precision) and comes out the way PostgREST answers (to_json of the row); every value must parse back
//      identical. A DSN given with no psql on PATH FAILS (it is not a skip). The DSN is never printed.
//   Without a DSN the second half is skipped: the database's half is NOT verified by this run.
//
// Run: BASKET_DOUBLES_DSN=postgres://… node --test contracts/order-engine/executor/basket-doubles.pg.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"

import { FAKE_SUPABASE_URL, createFakeDb } from "./executor-cycle.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { createBasketDb } from "./basket-db.js"

export const DOUBLES = Object.freeze({ leg0_price: 0.1 + 0.2, leg1_price: 1e-18, leg2_price: 1.7976931348623157e308, band_add: 0.1 + 0.2 })

function journalRow(basketId) {
  return {
    basket_id: basketId,
    tick: 0,
    decided_at: "2027-01-10T00:00:00.000Z",
    ...DOUBLES,
    leg0_price_source: "quorum:chainlink+defillama",
    leg1_price_source: "quorum:chainlink+defillama",
    leg2_price_source: "chainlink-own-feed",
    per_leg: [],
    picks: [],
    next_state: { cooldown: null, legs: [{ done: 0 }, { done: 0 }, { done: 0 }] },
    idle_reason: "calendar",
  }
}

const sameDoubles = (got) => {
  for (const [k, v] of Object.entries(DOUBLES)) assert.ok(Object.is(got[k], v), `${k}: ${got[k]} is not ${v}`)
}

describe("the keeper's half: insertTick's body and the stored row carry the doubles exactly", () => {
  test("0.1+0.2, 1e-18 and the largest double survive the body and the answer", async () => {
    const { basket } = makeBasket(1)
    const db = createFakeDb([], { baskets: "present" })
    db.tables.baskets.push(basket)
    const adapter = createBasketDb({ supabaseFetch: (p, o) => db.handle(new URL(`${FAKE_SUPABASE_URL}/rest/v1/${p}`), o), chainId: 8453 })
    const stored = await adapter.insertTick(journalRow(basket.id))
    sameDoubles(db.requests.find((r) => r.method === "POST").body)
    sameDoubles(stored)
    assert.equal(DOUBLES.leg0_price, 0.30000000000000004)
    assert.notEqual(DOUBLES.leg2_price, Infinity)
  })
})

const DSN = process.env.BASKET_DOUBLES_DSN ?? ""

describe("the database's half (BASKET_DOUBLES_DSN): json -> double precision -> to_json", () => {
  test("every double comes back identical", { skip: DSN === "" ? "BASKET_DOUBLES_DSN unset: the database's half is NOT verified by this run" : false }, () => {
    const body = JSON.stringify(DOUBLES).replace(/'/g, "''")
    const sql = [
      "BEGIN;",
      "CREATE TEMP TABLE basket_doubles_check (leg0_price DOUBLE PRECISION, leg1_price DOUBLE PRECISION, leg2_price DOUBLE PRECISION, band_add DOUBLE PRECISION) ON COMMIT DROP;",
      `INSERT INTO basket_doubles_check SELECT (j->>'leg0_price')::double precision, (j->>'leg1_price')::double precision, (j->>'leg2_price')::double precision, (j->>'band_add')::double precision FROM (SELECT '${body}'::json AS j) s;`,
      "SELECT to_json(c) FROM basket_doubles_check c;",
      "COMMIT;",
    ].join("\n")
    const run = spawnSync("psql", ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-d", DSN, "-c", sql], { encoding: "utf8", timeout: 30_000 })
    assert.ok(!run.error, `psql could not run (${run.error?.code ?? "no code"}): a DSN was given, so this is a failure, not a skip`)
    assert.equal(run.status, 0, `psql exited ${run.status} (its output is not printed: it may name the host)`)
    const line = run.stdout.split("\n").find((l) => l.trim().startsWith("{"))
    assert.ok(line, "no row came back")
    sameDoubles(JSON.parse(line))
  })
})
