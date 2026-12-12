// [goal 167 A] A stored pick is never sent twice, through the SHIPPED cycle (setTimeout faked).
//
// Audit A121 (pre-existing, 12 of 12 on main): a leg's transaction is sent, its receipt read fails, and the process
// restarts before its next cycle. The row is left `active` (the infra miss), the hold lived only in memory, the boot
// reconcile reads only rows left `executing`, and the leg guard compares the pick with the DATABASE's count. Half a tick
// later, once the contract's interval has passed, the same pick is sent again: the chain counts 2, the database 1.
//
// Run: node --test contracts/order-engine/executor/basket-leg-chain-count.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"

import { T, chainCountOf, cycleAt, executionsOf, legWorld, restart, sendsOf } from "./basket-leg-send.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

/** Tick 0's pick of leg 0 is sent at +100 s, its receipt cannot be read, and the process dies before its next cycle. */
async function sentThenRestarted() {
  const { world, made, t0 } = await legWorld()
  const leg0 = made[0].legs[0]
  world.chain.receiptUnavailable = true
  await cycleAt(world, t0, 0, 100)
  world.chain.receiptUnavailable = false
  assert.equal(sendsOf(world, leg0).length, 1, "tick 0 sent leg 0's pick")
  assert.equal(chainCountOf(world, leg0), 1, "the chain holds the fill")
  assert.equal(world.db.row(leg0.id).dca_executed, 0, "the database does not")
  assert.equal(world.db.row(leg0.id).status, "active", "the receipt miss left the row active (ADR-026 infra miss)")
  const next = await restart(world)
  return { world: next, leg0, t0 }
}

describe("[167 A] the Auditor's trigger: send, receipt read fails, restart before the next cycle", () => {
  test(
    "A1: one transaction, one execution row, database count = chain count, through the rest of the tick",
    { todo: "commit 1 measures main: the pick is sent again at the second slot (2 transactions, database 1 of 2)" },
    async () => {
      const { world, leg0, t0 } = await sentThenRestarted()
      for (const offset of [130, 160, T / 2 + 100, T / 2 + 130, T - 100]) await cycleAt(world, t0, 0, offset)
      assert.equal(sendsOf(world, leg0).length, 1, "the stored pick was sent once")
      assert.equal(executionsOf(world, leg0).length, 1, "one execution row")
      assert.equal(world.db.row(leg0.id).dca_executed, chainCountOf(world, leg0), "the database counts what the chain counts")
      assert.equal(chainCountOf(world, leg0), 1)
    },
  )
})
