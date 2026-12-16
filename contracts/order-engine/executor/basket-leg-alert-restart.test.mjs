// [goal 168 S-5, audit A122] The four Split DCA leg alerts across a restart loop: at most ONE per basket (unfunded,
// stopped) or order (chain-behind, fill-unrecorded: the chain ahead and its fills not found), on one machine. On origin/main
// 08c697db each was once per PROCESS: a pm2 restart loop of 20 restarts sent 21 (the first process and 20 more). The
// keeper's own cooldown that survives a restart is used (rpc-auth.js createBootAlertGate, executor.js legAlertSentBefore):
// one owned file per alert and id under $HOME/.teraswap-keeper (each test world has its own home; a restart keeps it).
//
// Run: node --test contracts/order-engine/executor/basket-leg-alert-restart.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { T, chainHashOf, cycleAt, fillElsewhere, legWorld, opsAlertsOf, raceShort, restart } from "./basket-leg-send.fixture.mjs"

const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
})

const RESTARTS = 20
const NOT_AGAIN = /was already sent by an earlier keeper process -- not sent again/

/**
 * The first process, then RESTARTS more, each running `cycles(world, i)`; returns the last world and the lines of every
 * process that said "not sent again".
 */
async function restartLoop(world, cycles) {
  let notAgain = 0
  await cycles(world, 0)
  for (let i = 1; i <= RESTARTS; i++) {
    world = await restart(world)
    await cycles(world, i)
    notAgain += world.logs.filter((l) => NOT_AGAIN.test(l)).length
  }
  return { world, notAgain }
}

const marksOf = (world) => readdirSync(join(world.machine.home, ".teraswap-keeper")).filter((f) => /^leg-alert-8453-[0-9a-f]{32}\.json$/.test(f))

describe("[168 S-5] a restart loop of 20: each leg alert once per basket or order", () => {
  test("basket-leg-unfunded: two baskets short in every process: one alert each (42 on origin/main)", async () => {
    const { world, made, t0 } = await legWorld(2)
    const short = await raceShort(world)
    for (const m of made) short.set(String(m.legs[0].order_data.nonce), "balance")
    const out = await restartLoop(world, (w, i) => cycleAt(w, t0, 0, 100 + 60 * i))
    assert.ok(short.attempts.get(String(made[0].legs[0].order_data.nonce)) >= RESTARTS + 1, "control: every process tried the send and met the shortfall")
    const alerts = opsAlertsOf(out.world, "basket-leg-unfunded")
    assert.equal(alerts.length, 2, "one per basket")
    for (const m of made) assert.equal(alerts.filter((a) => a.includes(m.basket.id)).length, 1, `basket ${m.basket.id.slice(0, 8)}`)
    assert.equal(out.notAgain, 2 * RESTARTS, "each later process says why it does not send it")
    assert.equal(marksOf(out.world).length, 2)
  })

  test("basket-leg-stopped: a cancelled leg seen by every process: one alert (21 on origin/main)", async () => {
    const { world, made, t0 } = await legWorld()
    world.db.row(made[0].legs[1].id).status = "cancelled"
    const out = await restartLoop(world, (w, i) => cycleAt(w, t0, 0, 100 + 60 * i))
    assert.match(out.world.lastLine("scan "), / stopped=1 /, "control: the leg is stopped")
    assert.equal(opsAlertsOf(out.world, "basket-leg-stopped").length, 1)
    assert.equal(out.notAgain, RESTARTS)
  })

  // The loop lasts more than an hour (the boot auth alert's cooldown): the mark has no expiry, a restart loop of any length
  // says it once.
  test("basket-leg-chain-behind: the executor behind the database at every send, a loop of more than an hour: one alert (21 on origin/main)", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    await cycleAt(world, t0, 0, 100)
    world.chain.dcaCount.set(chainHashOf(world, leg0), 0)
    for (const tick of [1, 2]) await cycleAt(world, t0, tick, 100)
    const out = await restartLoop(world, (w, i) => cycleAt(w, t0, 3, 100 + 300 * i))
    assert.ok(out.world.logs.some((l) => l.includes("Split DCA leg NOT sent: the executor counts 0 fill(s), the pick 1")), "control: the last process met it")
    assert.ok(out.world.clock.now - (t0 + 3 * T + 100) * 1000 > 3_600_000, "the loop lasts more than an hour")
    assert.equal(opsAlertsOf(out.world, "basket-leg-chain-behind").length, 1)
    assert.equal(out.notAgain, RESTARTS)
  })

  test("basket-leg-fill-unrecorded: the chain ahead, its logs not served, in every process: one alert (21 on origin/main)", async () => {
    const { world, made, t0 } = await legWorld()
    const leg0 = made[0].legs[0]
    world.clock.now = (t0 - 50) * 1000
    await fillElsewhere(world, leg0)
    world.chain.publicClient.getLogs = async () => [] // a pruned or lagging node: the search finds none of them
    // the tick is decided early in it; the loop runs once the leg's interval since the fill made elsewhere has passed (the
    // scan finds it ready: the gate meets it on origin/main too, not only commit 4's read of a picked leg not ready)
    await cycleAt(world, t0, 0, 100)
    const out = await restartLoop(world, (w, i) => cycleAt(w, t0, 0, T / 2 + 100 + 60 * i))
    assert.ok(out.world.logs.some((l) => /hold 0 fill\(s\), the database misses 1 -- nothing recorded/.test(l)), "control: the last process found it incomplete")
    assert.equal(opsAlertsOf(out.world, "basket-leg-fill-unrecorded").length, 1)
    assert.equal(out.notAgain, RESTARTS)
  })

  test("a mark that cannot be read is 'never sent': louder, never quieter", async () => {
    const { world, made, t0 } = await legWorld()
    world.db.row(made[0].legs[1].id).status = "cancelled"
    await cycleAt(world, t0, 0, 100)
    assert.equal(opsAlertsOf(world, "basket-leg-stopped").length, 1)
    const [mark] = marksOf(world)
    writeFileSync(join(world.machine.home, ".teraswap-keeper", mark), "{not json")
    const next = await restart(world)
    await cycleAt(next, t0, 0, 160)
    assert.equal(opsAlertsOf(next, "basket-leg-stopped").length, 2, "said again")
    const last = await restart(next)
    await cycleAt(last, t0, 0, 220)
    assert.equal(opsAlertsOf(last, "basket-leg-stopped").length, 2, "and the rewritten mark holds again")
  })
})
