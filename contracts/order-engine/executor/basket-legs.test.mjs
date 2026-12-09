// [goal 158 details B.1, B.2] basket-legs.js: which rows are legs, the scan's input, the check before the lock.
// Rows in production's shapes (basket.fixture.mjs: the leg order_hash is the real V3 hashStruct of the signed fields).
//
// Run: node --test contracts/order-engine/executor/basket-legs.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"

import { makeRow } from "./executor-cycle.fixture.mjs"
import { makeBasket, uuidOf, v3OrderHash } from "./basket.fixture.mjs"
import { basketTimeline } from "./basket-coordinator.js"
import { createLegIndex, isV3Dca, legRefusal, scanInput } from "./basket-legs.js"
import { createBasketTables } from "./basket-wiring.js"

const T = 86_400
const T0 = 1_800_000_000
const index = () => {
  let hashed = 0
  const idx = createLegIndex({ orderHashOf: (row) => (hashed++, v3OrderHash(row.order_data)) })
  return { idx, hashed: () => hashed }
}
const present = () => {
  const t = createBasketTables({ log: () => {}, chainId: 8453 })
  t.boot({ state: "present", reason: "test" })
  return t
}
/** The same signed order as `leg`, stored again as an ordinary row: another id, basket_id null. */
const storedAgain = (leg, n, extra = {}) => ({ ...structuredClone(leg), id: uuidOf("9", n), basket_id: null, ...extra })

describe("which rows are legs (B.1)", () => {
  const { basket, legs } = makeBasket(1, { t0: T0 })
  const hashes = new Set([0, 1, 2].map((i) => basket[`leg${i}_order_hash`]))
  test("basket_id set: a leg, whatever its hash and whether the hashes were read", () => {
    const { idx } = index()
    assert.equal(idx.isLeg(legs[0], hashes), true)
    assert.equal(idx.isLeg({ ...legs[0], order_data: { ...legs[0].order_data, nonce: "1" } }, new Set()), true)
    assert.equal(idx.isLeg(legs[0], null), true)
  })
  test("basket_id null and the computed hash a leg hash: a leg (the same signed order stored again)", () => {
    const { idx } = index()
    assert.equal(idx.isLeg(storedAgain(legs[1], 1), hashes), true)
    assert.equal(idx.isLeg(storedAgain(legs[1], 2, { order_hash: `0x${"ab".repeat(32)}` }), hashes), true, "the stored order_hash text is not what decides")
    assert.equal(idx.isLeg(storedAgain(legs[1], 3, { order_type: "limit" }), hashes), true, "the order_type column is not what decides")
  })
  test("an ordinary row: not a leg; a signed V3 DCA row whose hash is no leg's: not a leg", () => {
    const { idx } = index()
    assert.equal(idx.isLeg(makeRow(1), hashes), false)
    assert.equal(idx.isLeg(makeRow(2, { type: "dca" }), hashes), false)
    assert.equal(idx.isLeg(makeRow(3, { type: "dca", v3: false }), hashes), false)
  })
  // [goal 158b §1, audit A118 S-1] CHANGED EXPECTATION: BEFORE THE FIRST GOOD BASKET READ (null) A SIGNED V3 DCA ROW WITH
  // basket_id NULL IS NOT A LEG: IT IS AN ORDINARY ORDER AND GOES ON. ONLY A ROW WITH basket_id IS HELD. Round 1 asserted
  // "every signed V3 DCA order may be a leg" here; that hold stopped every ordinary DCA order while no read answered.
  test("tables there, no good read yet (null): ONLY a row with basket_id is a leg; a signed V3 DCA row without one is ordinary", () => {
    const { idx } = index()
    assert.equal(idx.isLeg(makeRow(2, { type: "dca" }), null), false)
    assert.equal(idx.isLeg(makeRow(1), null), false)
    assert.equal(idx.isLeg(makeRow(3, { type: "dca", v3: false }), null), false)
    assert.equal(idx.isLeg(legs[0], null), true, "a row with basket_id is held in every state")
    assert.equal(isV3Dca(makeRow(2, { type: "dca" })), true)
    // ACCEPTED by the Architect (158b §1, not a gap): before the first good read, a copy of a leg stored with basket_id
    // null is an ordinary row (UNIQUE(order_hash) in production; only the owner's own wallet can store one)
    assert.equal(idx.isLeg(storedAgain(legs[0], 5), null), false)
    assert.equal(idx.isLeg(storedAgain(legs[0], 6), new Set()), false)
  })
  test("after a good read the last good set decides: a copy of a leg is a leg, an ordinary DCA row is not", () => {
    const { idx } = index()
    assert.equal(idx.isLeg(storedAgain(legs[0], 8), hashes), true)
    assert.equal(idx.isLeg(makeRow(2, { type: "dca" }), hashes), false)
  })
  test("a scan record carries its key: the same answer without the row's signed fields", () => {
    const { idx } = index()
    const again = storedAgain(legs[2], 4)
    const record = { id: again.id, order_data: { tokenIn: "x", priceFeed: "y" }, basketLeg: idx.keyOf(again) }
    assert.equal(idx.isLeg(record, hashes), true)
    assert.equal(idx.isLeg({ id: "z", basketLeg: idx.keyOf(makeRow(1)) }, hashes), false)
    assert.equal(idx.keyOf(makeRow(1)), null, "a row that can never be a leg has no key: no hash is computed for it")
  })
  test("hashes are computed only while they can matter, once per row while its signed fields are the same", () => {
    let on = false
    let hashed = 0
    const idx = createLegIndex({ orderHashOf: (row) => (hashed++, v3OrderHash(row.order_data)), active: () => on })
    assert.equal(idx.keyOf(legs[0]).hash, null)
    assert.equal(hashed, 0)
    on = true
    for (let i = 0; i < 5; i++) idx.keyOf(structuredClone(legs[0]))
    assert.equal(hashed, 1)
    idx.keyOf({ ...legs[0], order_data: { ...legs[0].order_data, nonce: "99" } })
    assert.equal(hashed, 2, "new signed fields: hashed again")
    idx.prune(new Set())
    assert.equal(idx.size, 0)
  })
})

describe("the scan's input (B.1)", () => {
  const { basket, legs } = makeBasket(1, { t0: T0 })
  const hashes = new Set([0, 1, 2].map((i) => basket[`leg${i}_order_hash`]))
  const NOW = T0 + 100
  test("no leg among the rows: the same array, untouched", () => {
    const { idx } = index()
    const rows = [makeRow(1), makeRow(2, { type: "dca" })]
    assert.equal(scanInput(rows, { picks: new Map(), legHashes: hashes }, idx, NOW).rows, rows)
  })
  test("only this cycle's picks and the legs past their expiry stay in; ordinary rows all stay, in order", () => {
    const { idx } = index()
    const overdue = { ...storedAgain(legs[2], 5), expiry: NOW - 1 }
    const rows = [makeRow(1), legs[0], legs[1], makeRow(2), storedAgain(legs[2], 6), overdue]
    const out = scanInput(rows, { picks: new Map([[legs[1].id, {}]]), legHashes: hashes }, idx, NOW)
    assert.deepEqual(out.rows.map((r) => r.id), [rows[0].id, legs[1].id, rows[3].id, overdue.id])
    assert.equal(out.legIds.size, 4)
  })
})

describe("the check before the lock (B.2)", () => {
  const { basket, legs } = makeBasket(1, { t0: T0, firstBuy: "now", cadence: T })
  const timeline = basketTimeline(basket)
  const hashes = new Set([0, 1, 2].map((i) => basket[`leg${i}_order_hash`]))
  // `done`: the leg's dca_executed the step offered the pick on (basket-wiring.js records it with every pick)
  const pickOf = (leg, extra = {}) => ({ orderId: leg.id, leg: 0, tick: 0, slot: 1, kind: "select", basketId: basket.id, cycle: 7, timeline, done: leg.dca_executed, ...extra })
  const answer = (picks = [], extra = {}) => ({ cycle: 7, picks: new Map(picks.map((p) => [p.orderId, p])), legHashes: hashes, ...extra })
  const check = (row, a, nowSec = T0 + 10, tables = present()) => legRefusal(row, { answer: a, index: index().idx, tables, nowSec })

  test("not a leg: null (the row goes on exactly as before)", () => {
    assert.equal(check(makeRow(1), answer()), null)
    assert.equal(check(makeRow(1), null), null)
  })
  test("a pick of this cycle, tick current, slot come, leg not complete: null", () => {
    assert.equal(check(legs[0], answer([pickOf(legs[0])])), null)
  })
  test("every other case is refused with its reason", () => {
    const missing = createBasketTables({ log: () => {}, chainId: 8453 })
    missing.boot({ state: "missing", reason: "test" })
    assert.match(check(legs[0], answer([pickOf(legs[0])]), T0 + 10, missing), /the basket tables are missing: a leg never runs/)
    assert.match(check(legs[0], null), /no basket step ran this cycle/)
    assert.match(check(legs[0], answer([], { legHashes: null })), /no basket read has answered yet/)
    assert.match(check(legs[0], answer()), /not a pick of this cycle/)
    assert.match(check(storedAgain(legs[0], 7), answer([pickOf(legs[0])])), /not a pick of this cycle/)
    assert.match(check(legs[0], answer([pickOf(legs[0], { cycle: 6 })])), /a pick of another cycle/)
    assert.match(check(legs[0], answer([pickOf(legs[0], { basketId: uuidOf("b", 99) })])), /another basket's/)
    assert.match(check(legs[0], answer([pickOf(legs[0])]), T0 + T), /tick 0 has ended \(the clock says tick 1\)/)
    assert.match(check(legs[0], answer([pickOf(legs[0], { slot: 2 })]), T0 + T / 2 - 1), /slot 2 of tick 0 has not come/)
    assert.match(check({ ...legs[0], dca_executed: legs[0].dca_total }, answer([pickOf(legs[0])])), /the leg is complete/)
  })
  test("a fill since the pick was made (another keeper process ran it): refused, the slot is used", () => {
    const filled = { ...legs[0], dca_executed: legs[0].dca_executed + 1 }
    assert.match(check(filled, answer([pickOf(legs[0])])), /the pick has run already \(dca_executed is 1, the pick was made at 0\)/)
    // a count lower than the one the pick was made on is not trusted either
    assert.match(check(legs[0], answer([pickOf(legs[0], { done: 1 })])), /the pick has run already/)
  })
})
