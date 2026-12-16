// [goal 168c R2-3, audit A123b] A Split DCA leg alert Telegram did not take is PENDING ON DISK (the keeper's state folder,
// pending-leg-alerts-<chain>.json, written before its first send) and a new process sends it at its first cycle, then at
// most once every 10 minutes, until Telegram answers OK: delivered exactly once. On bacd3dd7 the retry was in memory only:
// the boot search's give-up alert (basket-leg-fill-unrecorded, raised once) was lost for good by a restart (the Auditor's
// part B: 0 delivered with 1 or 3 restarts, every mode).
//   G   each mode (429, 502, network error, hang, unconfigured) x 1, 2, 5 and 20 restarts before Telegram recovers: the
//       give-up's alert delivered exactly once, at the first cycle of the process that meets Telegram answering, then
//       never again (3 more restarts); each process tried it at its first cycle (one failed line each);
//   G2  an alert its path raises again in every process (basket-leg-stopped, a cancelled leg), 502, 3 restarts: each
//       process tries it ONCE (its first cycle's retry; the path's raise finds it pending), delivered once;
//   S   one process, failing 25 minutes: tried at 0, 10 and 20 minutes only (the 10-minute spacing holds for a pending one);
//   W   the pending entry is on disk when the first send is made (a crash inside the send keeps it);
//   M   a pending entry whose mark is on disk (delivered, then the process stopped before the entry left): dropped at boot,
//       never sent again;
//   X   a pending file that cannot be parsed: one line, nothing sent from it, the keeper goes on.
// The previous process is simulated by the row (basket-leg-boot-search-bound.test.mjs): a leg left `executing` two fills
// behind, every leg-search range failing, so its boot search gives up 2 hours after it began.
//
// Run: node --test contracts/order-engine/executor/basket-leg-alert-pending.test.mjs

import { test, describe, mock, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { basketWorld, loadedAt } from "./basket-cycle.fixture.mjs"
import { T, chainCountOf, contractGate, cycleAt, fillElsewhere, legWorld, opsAlertsOf, restart, sendsOf } from "./basket-leg-send.fixture.mjs"
import { blocksFollowTime } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"

// alert.js writes its failed-send line to the process's console (stderr), not to the fixture's per-load console
let consoleLines = []
const realRandom = Math.random
beforeEach(() => {
  Math.random = () => 0
  mock.timers.enable({ apis: ["setTimeout"] })
  consoleLines = []
  for (const level of ["error", "warn"]) mock.method(console, level, (...args) => void consoleLines.splice(consoleLines.length, 0, args.map(String).join(" ")))
})
afterEach(() => {
  Math.random = realRandom
  mock.timers.reset()
  mock.restoreAll()
})

const KIND = "basket-leg-fill-unrecorded"
const MODES = [429, 502, "network", "hang", "unconfigured"]
const stateDir = (world) => join(world.machine.home, ".teraswap-keeper")
const pendingFile = (world) => join(stateDir(world), "pending-leg-alerts-8453.json")
const pendingOf = (world) => (existsSync(pendingFile(world)) ? Object.values(JSON.parse(readFileSync(pendingFile(world), "utf-8"))) : [])
const marksOf = (world) => (existsSync(stateDir(world)) ? readdirSync(stateDir(world)).filter((f) => /^leg-alert-8453-[0-9a-f]{32}\.json$/.test(f)) : [])
const failedLines = (id) => consoleLines.filter((l) => l.includes("[ALERT] Telegram") && l.includes(`kind=${KIND}`) && l.includes(`id=${id}`))

/** A leg of a daily basket left `executing` two fills behind (the keeper's fill, two elsewhere), in a NEW process. */
async function leftExecuting() {
  const { loaded, nowSec } = await loadedAt()
  const t0 = nowSec - 100
  const made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: 12 })]
  let world = await basketWorld({ loaded, baskets: made })
  contractGate(world)
  blocksFollowTime(world)
  const leg = made[0].legs[0]
  await cycleAt(world, t0, 0, 100)
  world.clock.now = (t0 + T + 200) * 1000
  await fillElsewhere(world, leg)
  world.clock.now = (t0 + 2 * T + 250) * 1000
  Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
  world.clock.now = (t0 + 2 * T + 300) * 1000
  await fillElsewhere(world, leg)
  assert.equal(chainCountOf(world, leg), 3)
  assert.equal(sendsOf(world, leg).length, 3)
  world = await restart(world)
  // every range of the leg's own search fails (the chain's client is shared by every process)
  const getLogs = world.chain.publicClient.getLogs
  world.chain.publicClient.getLogs = async (args) => {
    if (typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) throw new Error("fixture: the node refused the range")
    return getLogs(args)
  }
  return { world, t0, leg, sec: t0 + 15 * T + 100 }
}

/** Telegram fails as `mode` while `tg.failing`; `tg.tries` counts this alert's sends that reached it (an unconfigured one never does). */
function breakTelegram(world, mode) {
  const tg = { failing: true, tries: 0, onTry: null }
  world.telegram.fault = (text) => {
    if (String(text).includes(`Ops issue: ${KIND}`)) {
      tg.tries++
      if (tg.onTry) tg.onTry()
    }
    return tg.failing && mode !== "unconfigured" ? mode : null
  }
  const saved = process.env.TELEGRAM_BOT_TOKEN
  /** One cycle 60 s after the last, with the bot token removed meanwhile for "unconfigured"; its fake-timer length. */
  tg.cycle = async (s) => {
    const unset = mode === "unconfigured" && tg.failing
    if (unset) delete process.env.TELEGRAM_BOT_TOKEN
    try {
      const at = s.sec - s.t0
      s.sec += 60
      return await cycleAt(s.world, s.t0, Math.floor(at / T), at % T)
    } finally {
      if (unset) process.env.TELEGRAM_BOT_TOKEN = saved
    }
  }
  return tg
}

/** Cycles until the boot search gives up (its alert raised once, Telegram failing): the cycle count. */
async function untilGiveUp(s, tg) {
  for (let i = 0; i < 160; i++) {
    await tg.cycle(s)
    if (s.world.logs.some((l) => /the search for its missing fill\(s\) gave up \(/.test(l))) return i // whatever its reason (bacd3dd7: 10 failed reads)
  }
  assert.fail("control: the boot search did not give up in 160 cycles")
}

describe("[168c R2-3] a leg alert Telegram did not take is pending on disk: delivered exactly once", () => {
  for (const mode of MODES) {
    for (const R of [1, 2, 5, 20]) {
      test(`G ${mode}, ${R} restart(s) before Telegram recovers: the give-up's alert delivered exactly once`, async () => {
        const s = await leftExecuting()
        const tg = breakTelegram(s.world, mode)
        await untilGiveUp(s, tg)
        const orderId = s.leg.id
        assert.equal(opsAlertsOf(s.world, KIND).length, 0, "control: not delivered")
        assert.equal(failedLines(orderId).length, 1, "control: one failed send")
        assert.deepEqual(pendingOf(s.world).map((p) => [p.kind, p.id]), [[KIND, orderId]], "pending on disk")
        assert.deepEqual(marksOf(s.world), [], "no mark")
        for (let r = 1; r <= R; r++) {
          s.world = await restart(s.world)
          const before = failedLines(orderId).length
          await tg.cycle(s)
          assert.equal(failedLines(orderId).length, before + 1, `restart ${r}: tried at its first cycle`)
          await tg.cycle(s)
          assert.equal(failedLines(orderId).length, before + 1, `restart ${r}: not again in the next cycle`)
        }
        assert.equal(opsAlertsOf(s.world, KIND).length, 0)
        // Telegram answers again; a new process: delivered at its first cycle
        tg.failing = false
        s.world = await restart(s.world)
        await tg.cycle(s)
        assert.equal(opsAlertsOf(s.world, KIND).length, 1, "delivered at the first cycle after the recovery")
        assert.equal(marksOf(s.world).length, 1, "its mark")
        assert.deepEqual(pendingOf(s.world), [], "no longer pending")
        for (let r = 0; r < 3; r++) {
          s.world = await restart(s.world)
          for (let i = 0; i < 12; i++) await tg.cycle(s)
        }
        assert.equal(opsAlertsOf(s.world, KIND).length, 1, "exactly once")
        assert.equal(failedLines(orderId).length, 1 + R, "failed: the give-up's try and one per restart")
        // an unconfigured send never reaches Telegram: only the delivery did
        assert.equal(tg.tries, mode === "unconfigured" ? 1 : R + 2, "control: the sends that reached Telegram")
      })
    }
  }

  test("G hang, the same process recovers: delivered at its next try (10 minutes), once; every try aborted at 10 s", async () => {
    const s = await leftExecuting()
    const tg = breakTelegram(s.world, "hang")
    await untilGiveUp(s, tg)
    s.world = await restart(s.world)
    const boot = await tg.cycle(s)
    assert.ok(boot.elapsedMs >= 10_000 && boot.elapsedMs < 11_000, `the boot cycle's try aborted at 10 s (${boot.elapsedMs} ms)`)
    tg.failing = false
    for (let i = 0; i < 12; i++) await tg.cycle(s)
    assert.equal(opsAlertsOf(s.world, KIND).length, 1)
    assert.equal(tg.tries, 3, "the give-up's try, the boot's, the one 10 minutes later")
  })

  test("G2 basket-leg-stopped raised again by every process, 502, 3 restarts: one try per process, delivered once", async () => {
    const { world, made, t0 } = await legWorld()
    const basketId = made[0].basket.id
    world.db.row(made[0].legs[1].id).status = "cancelled"
    const stopped = (l) => l.includes("[ALERT] Telegram") && l.includes("kind=basket-leg-stopped") && l.includes(`id=${basketId}`)
    let failing = true
    world.telegram.fault = () => (failing ? 502 : null)
    let w = world
    let sec = 100
    await cycleAt(w, t0, 0, sec)
    assert.equal(consoleLines.filter(stopped).length, 1, "control: the first process's try failed")
    assert.equal(pendingOf(w).length, 1)
    for (let r = 1; r <= 3; r++) {
      w = await restart(w)
      for (let i = 0; i < 3; i++) await cycleAt(w, t0, 0, (sec += 30))
      assert.equal(consoleLines.filter(stopped).length, 1 + r, `process ${r + 1}: ONE try (at its first cycle)`)
    }
    failing = false
    w = await restart(w)
    for (let i = 0; i < 3; i++) await cycleAt(w, t0, 0, (sec += 30))
    assert.equal(opsAlertsOf(w, "basket-leg-stopped").length, 1, "delivered once")
    assert.equal(consoleLines.filter(stopped).length, 4)
    assert.deepEqual(pendingOf(w), [])
  })

  test("S one process, failing 25 minutes after a restart: tried at 0, 10 and 20 minutes only", async () => {
    const s = await leftExecuting()
    const tg = breakTelegram(s.world, 502)
    await untilGiveUp(s, tg)
    s.world = await restart(s.world)
    const before = failedLines(s.leg.id).length
    for (let i = 0; i < 25; i++) await tg.cycle(s)
    assert.equal(failedLines(s.leg.id).length - before, 3)
    assert.equal(pendingOf(s.world).length, 1, "still pending")
  })

  test("W the pending entry is on disk when the first send is made", async () => {
    const s = await leftExecuting()
    const tg = breakTelegram(s.world, 502)
    const seen = []
    tg.onTry = () => void seen.splice(seen.length, 0, pendingOf(s.world).map((p) => p.kind))
    await untilGiveUp(s, tg)
    assert.deepEqual(seen, [[KIND]], "written before the send")
  })

  test("M a pending entry whose mark is on disk: dropped at boot, never sent again", async () => {
    const s = await leftExecuting()
    const tg = breakTelegram(s.world, 502)
    await untilGiveUp(s, tg)
    const pending = readFileSync(pendingFile(s.world), "utf-8")
    tg.failing = false
    for (let i = 0; i < 12; i++) await tg.cycle(s)
    assert.equal(opsAlertsOf(s.world, KIND).length, 1, "control: delivered by its 10-minute retry")
    // the process stopped after the mark, before the entry left the file
    writeFileSync(pendingFile(s.world), pending, { mode: 0o600 })
    s.world = await restart(s.world)
    for (let i = 0; i < 12; i++) await tg.cycle(s)
    assert.equal(opsAlertsOf(s.world, KIND).length, 1, "never again")
    assert.deepEqual(pendingOf(s.world), [], "dropped")
  })

  test("X a pending file that cannot be parsed: one line, nothing sent from it", async () => {
    const s = await leftExecuting()
    mkdirSync(dirname(pendingFile(s.world)), { recursive: true, mode: 0o700 })
    writeFileSync(pendingFile(s.world), "{ not json", { mode: 0o600 })
    s.world = await restart(s.world)
    const tg = breakTelegram(s.world, 502)
    tg.failing = false
    await tg.cycle(s)
    assert.equal(s.world.logs.filter((l) => /the leg alerts an earlier process left pending could not be read \(SyntaxError\) -- none is sent from it/.test(l)).length, 1)
    assert.equal(tg.tries, 0)
  })
})
