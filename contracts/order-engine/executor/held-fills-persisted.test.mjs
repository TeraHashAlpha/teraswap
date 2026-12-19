// [goal 187 §1, audits A127 P-1 and A127b R2-3] A held fill (a transaction this keeper sent whose receipt it could not
// read, or whose fill write did not land) is persisted in the keeper's own state folder and settled by the next process,
// at its first cycle, before any lock is released or any order is sent: recorded once, through the fill write (someone
// else's status kept), never a second send. On 465e46c8 the hold lived only in memory: a restart before the next cycle
// lost the fill (P-1), and when the write carrying the receipt-unavailable mark failed too, nothing found it (R2-3).
// Each test named CONTROL shows what is lost without the file (what 465e46c8 does).
//
// Run: node --test contracts/order-engine/executor/held-fills-persisted.test.mjs

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { ABI_EXPORTS, DEFAULT_EXPORTS, TEST_CHAIN_ID, createWorld, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"

const EXPORTS = [...DEFAULT_EXPORTS, ...ABI_EXPORTS]
const FIELDS = ["atIso", "chainId", "execAddress", "kind", "nextBestOut", "nextBestSource", "orderId", "orderNonce", "txHash"]

async function setup(rows) {
  const loaded = await loadExecutor({ exports: EXPORTS })
  return createWorld({ loaded, rows, abis: [loaded.mod.ORDER_EXECUTOR_ABI, loaded.mod.ORDER_EXECUTOR_V3_ABI] })
}
/** The same machine, database, chain and Telegram; a new keeper process. */
async function restart(world) {
  const loaded = await loadExecutor({ exports: EXPORTS, startAt: world.clock.now })
  return createWorld({ loaded, from: world })
}
const stateDir = (world) => join(world.machine.home, ".teraswap-keeper")
const heldFile = (world) => join(stateDir(world), `held-fills-${TEST_CHAIN_ID}.json`)
const holdsOf = (world) => JSON.parse(readFileSync(heldFile(world), "utf8")).holds
const executionsOf = (world, row) => world.db.tables.order_executions.filter((e) => e.order_id === row.id)
const sendsOf = (world, row) => world.chain.fills.filter((f) => f.nonce === String(row.order_data.nonce))
const opsAlerts = (world, kind) => world.telegram.filter((t) => t.includes(kind))
const isLock = (r, row) => r.method === "PATCH" && r.table === "orders" && r.search.includes(`id=eq.${row.id}`) && r.search.includes("status=eq.active") && r.body?.status === "executing"
const isFillPatch = (r, row) => r.method === "PATCH" && r.table === "orders" && r.search.includes(`id=eq.${row.id}`) && r.body?.tx_hash !== undefined
const carriesMark = (r) => r.method === "PATCH" && r.table === "orders" && r.body?.last_infra_miss_reason !== undefined

/** A machine's state folder made before its first cycle, holding `text` as the held-fills file. */
async function withFile(world, text) {
  await world.run(() => {}) // makes the machine's home
  mkdirSync(stateDir(world), { recursive: true, mode: 0o700 })
  writeFileSync(heldFile(world), text, { mode: 0o600 })
}

/** One send whose receipt cannot be read: the order held, the row `active` with its mark (the path's own handling). */
async function receiptLost(world, row) {
  world.chain.set(row, { ready: true })
  world.chain.receiptUnavailable = true
  await world.cycle()
  world.chain.receiptUnavailable = false
  // the chain, as a real one: a filled order is not executable again
  world.chain.set(row, { ready: false, reason: "Order already executed" })
  assert.equal(sendsOf(world, row).length, 1)
}

describe("[187 §1] P-1: a receipt that could not be read, then a restart before the next cycle", () => {
  test("the hold is on disk at once: the listed fields only, 0600 in a 0700 folder", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    await receiptLost(world, row)
    assert.equal(world.db.row(row.id).status, "active")
    const holds = holdsOf(world)
    assert.equal(holds.length, 1)
    assert.deepEqual(Object.keys(holds[0]).sort(), FIELDS)
    assert.equal(holds[0].orderId, row.id)
    assert.equal(holds[0].chainId, TEST_CHAIN_ID)
    assert.equal(holds[0].txHash, world.chain.fills[0].hash)
    assert.equal(holds[0].orderNonce, String(row.order_data.nonce))
    assert.equal(holds[0].kind, "receipt")
    assert.equal(holds[0].atIso, new Date(world.clock.now - 30_000).toISOString(), "the hold's time is the cycle's")
    assert.equal(statSync(heldFile(world)).mode & 0o777, 0o600)
    assert.equal(statSync(stateDir(world)).mode & 0o777, 0o700)
    const text = readFileSync(heldFile(world), "utf8")
    for (const secret of ["signature", "private", "fixture-telegram-token"]) assert.equal(text.includes(secret), false, `the file holds ${secret}`)
  })

  test("the next process records it at its first cycle, before any lock or send; once; the file is emptied", async () => {
    const row = makeRow(1)
    const other = makeRow(2)
    const world = await setup([row, other])
    world.chain.set(other, { ready: false, reason: "Price condition not met" })
    await receiptLost(world, row)
    const next = await restart(world)
    next.chain.set(other, { ready: true })
    const from = next.db.requests.length
    await next.cycle()
    const reqs = next.db.requests.slice(from)
    const fill = reqs.findIndex((r) => isFillPatch(r, row))
    const lock = reqs.findIndex((r) => isLock(r, other))
    assert.ok(fill >= 0, "the held fill was not recorded")
    assert.ok(lock > fill, `the other order was locked (${lock}) before the held fill was recorded (${fill})`)
    assert.equal(sendsOf(next, row).length, 1, "a second transaction for the held order")
    assert.equal(sendsOf(next, other).length, 1, "the keeper went on with the other order")
    assert.equal(executionsOf(next, row).length, 1)
    assert.equal(next.db.row(row.id).status, "executed")
    assert.equal(next.db.row(row.id).tx_hash, world.chain.fills[0].hash)
    assert.ok(next.logs.some((l) => l.includes("Held fills: 1 fill(s) an earlier keeper process held when it stopped")))
    assert.deepEqual(holdsOf(next), [])
    for (let c = 0; c < 3; c++) await next.cycle()
    assert.equal(executionsOf(next, row).length, 1, "recorded twice")
  })

  test("CONTROL: without the file (465e46c8 keeps none), the same restart loses the fill", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    await receiptLost(world, row)
    renameSync(heldFile(world), `${heldFile(world)}.aside`)
    const next = await restart(world)
    for (let c = 0; c < 4; c++) await next.cycle()
    assert.equal(executionsOf(next, row).length, 0)
    assert.equal(next.db.row(row.id).status, "active")
  })
})

describe("[187 §1] R2-3: the write carrying the mark fails too, another party's status lands, then a restart", () => {
  async function r23(world, row) {
    world.chain.set(row, { ready: true })
    world.chain.receiptUnavailable = true
    world.db.fail = (r) => (carriesMark(r) ? { status: 503 } : null)
    await world.cycle()
    world.db.fail = () => null
    world.chain.receiptUnavailable = false
    world.chain.set(row, { ready: false, reason: "Order already executed" })
    assert.equal(world.db.row(row.id).last_infra_miss_reason ?? null, null, "the mark landed")
    world.db.row(row.id).status = "cancelled" // the owner cancels on the site, after the keeper's move failed
  }

  test("the next process records the fill with the status kept (cancelled); nothing sent", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    await r23(world, row)
    const next = await restart(world)
    for (let c = 0; c < 2; c++) await next.cycle()
    assert.equal(executionsOf(next, row).length, 1)
    assert.equal(next.db.row(row.id).status, "cancelled", "someone else's status was overwritten")
    assert.equal(next.db.row(row.id).tx_hash, world.chain.fills[0].hash)
    assert.equal(sendsOf(next, row).length, 1)
    assert.deepEqual(holdsOf(next), [])
  })

  test("CONTROL: without the file, nothing finds it (no mark, not executing)", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    await r23(world, row)
    renameSync(heldFile(world), `${heldFile(world)}.aside`)
    const next = await restart(world)
    for (let c = 0; c < 3; c++) await next.cycle()
    assert.equal(executionsOf(next, row).length, 0)
  })
})

describe("[187 §1] never twice: the boot reconcile's own path takes a row it finds", () => {
  test("a fill write that did not land (the row left executing), then a restart: the boot path records it, once; the file is emptied", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    world.db.fail = (r) => (isFillPatch(r, row) ? { status: 503 } : null)
    await world.cycle()
    world.db.fail = () => null
    world.chain.set(row, { ready: false, reason: "Order already executed" })
    assert.equal(world.db.row(row.id).status, "executing")
    assert.equal(holdsOf(world)[0].kind, "fill")
    const next = await restart(world)
    for (let c = 0; c < 3; c++) await next.cycle()
    assert.equal(executionsOf(next, row).length, 1)
    assert.equal(next.db.row(row.id).status, "executed")
    assert.equal(next.logs.filter((l) => l.includes("Reconciled order")).length, 1, "recorded by two entries")
    assert.ok(next.logs.some((l) => l.includes("Boot reconcile: order") && l.includes("it is recorded now")), "not origin/main's boot path")
    assert.equal(sendsOf(next, row).length, 1)
    assert.deepEqual(holdsOf(next), [])
  })
})

describe("[187 §1] a file the keeper cannot use: one line, one alert (durable), the keeper starts, nothing sent because of it", () => {
  async function startsWith(text, reason, { prepare } = {}) {
    const row = makeRow(1)
    const world = await setup([row])
    world.chain.set(row, { ready: true })
    if (prepare) await prepare(world)
    else await withFile(world, text)
    await world.cycle()
    assert.equal(world.logs.filter((l) => l.includes(`cannot be used (${reason})`)).length, 1, world.logs.filter((l) => l.includes("Held fills")).join("\n"))
    assert.equal(opsAlerts(world, "held-fills-unreadable").length, 1)
    assert.equal(sendsOf(world, row).length, 1, "the keeper did not go on")
    assert.equal(world.chain.fills.length, 1, "something else was sent")
    return world
  }

  test("not JSON; a restart with the same file says it again in its own log, but the alert is not sent twice", async () => {
    const world = await startsWith("{ not json", "not-json")
    const next = await restart(world)
    await next.cycle()
    assert.equal(next.logs.filter((l) => l.includes("cannot be used (not-json)")).length, 1) // the new process's log
    assert.equal(opsAlerts(next, "held-fills-unreadable").length, 1)
  })

  test("too large (over 2 MiB): refused before it is read", async () => {
    await startsWith(" ".repeat(2 * 1024 * 1024 + 1), "too-large")
  })

  test("not a hold file (another chain's)", async () => {
    await startsWith(JSON.stringify({ v: 1, chainId: 1, holds: [] }), "not-a-hold-file")
  })

  test("a link in its place: not followed", async () => {
    await startsWith(null, "not-the-keepers-own", {
      prepare: async (world) => {
        await withFile(world, "x")
        const target = join(world.machine.home, "elsewhere.json")
        writeFileSync(target, JSON.stringify({ v: 1, chainId: TEST_CHAIN_ID, holds: [] }))
        renameSync(heldFile(world), `${heldFile(world)}.aside`)
        symlinkSync(target, heldFile(world))
      },
    })
  })

  test("a second name (a hard link): refused", async () => {
    await startsWith(null, "not-the-keepers-own", {
      prepare: async (world) => {
        await withFile(world, JSON.stringify({ v: 1, chainId: TEST_CHAIN_ID, holds: [] }))
        linkSync(heldFile(world), join(world.machine.home, "second-name.json"))
      },
    })
  })

  test("entries that are not holds: not loaded, one line, one alert, the file rewritten without them", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    const bad = [{ orderId: "../../etc", chainId: TEST_CHAIN_ID }, { orderId: row.id, chainId: 1, txHash: `0x${"ab".repeat(32)}`, kind: "receipt", orderNonce: null, execAddress: null, nextBestOut: null, nextBestSource: null, atIso: new Date(world.clock.now).toISOString() }]
    await withFile(world, JSON.stringify({ v: 1, chainId: TEST_CHAIN_ID, holds: bad }))
    await world.cycle()
    assert.equal(world.logs.filter((l) => l.includes("2 entr(y/ies) of the state file") && l.includes("are not holds")).length, 1)
    assert.equal(opsAlerts(world, "held-fills-unreadable").length, 1)
    assert.equal(world.logs.some((l) => l.includes("Reconcile")), false, "a bad entry was looked up")
    assert.deepEqual(holdsOf(world), [])
  })
})

describe("[187 §1] the bound: a hold older than 7 days is reported once and dropped", () => {
  test("dropped with one alert; not looked up; a restart does not say it again", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    const old = { orderId: row.id, chainId: TEST_CHAIN_ID, txHash: `0x${"cd".repeat(32)}`, orderNonce: String(row.order_data.nonce), atIso: new Date(world.clock.now - 8 * 86_400_000).toISOString(), kind: "receipt", execAddress: null, nextBestOut: null, nextBestSource: null }
    await withFile(world, JSON.stringify({ v: 1, chainId: TEST_CHAIN_ID, holds: [old] }))
    await world.cycle()
    assert.equal(opsAlerts(world, "held-fill-dropped").length, 1)
    assert.ok(world.telegram.some((t) => t.includes(old.txHash)), "the alert names the transaction")
    assert.equal(world.logs.some((l) => l.includes("Reconcile")), false, "the dropped hold was looked up")
    assert.deepEqual(holdsOf(world), [])
    const next = await restart(world)
    await next.cycle()
    assert.equal(opsAlerts(next, "held-fill-dropped").length, 1, "said again")
  })

  test("CONTROL: 6 days old is loaded and looked up", async () => {
    const row = makeRow(1)
    const world = await setup([row])
    const young = { orderId: row.id, chainId: TEST_CHAIN_ID, txHash: `0x${"cd".repeat(32)}`, orderNonce: String(row.order_data.nonce), atIso: new Date(world.clock.now - 6 * 86_400_000).toISOString(), kind: "receipt", execAddress: null, nextBestOut: null, nextBestSource: null }
    await withFile(world, JSON.stringify({ v: 1, chainId: TEST_CHAIN_ID, holds: [young] }))
    await world.cycle()
    assert.equal(opsAlerts(world, "held-fill-dropped").length, 0)
    assert.ok(world.logs.some((l) => l.includes("Held fills: 1 fill(s)")))
    assert.ok(world.logs.some((l) => l.includes(`Reconcile ${row.id.slice(0, 8)}`)), "not looked up")
  })
})

test("[187 §1] the file is never written where it is not the keeper's own: a hold beside a link is kept in memory, one line", async () => {
  const row = makeRow(1)
  const world = await setup([row])
  await world.run(() => {})
  mkdirSync(stateDir(world), { recursive: true, mode: 0o700 })
  const target = join(world.machine.home, "not-the-keepers.json")
  writeFileSync(target, "untouched")
  symlinkSync(target, heldFile(world))
  world.chain.set(row, { ready: true })
  world.chain.receiptUnavailable = true
  await world.cycle()
  assert.equal(readFileSync(target, "utf8"), "untouched", "written through a link")
  assert.ok(world.logs.some((l) => l.includes("Held fills: the state file could not be written")))
  world.chain.receiptUnavailable = false
  world.chain.set(row, { ready: false, reason: "Order already executed" })
  await world.cycle()
  assert.equal(executionsOf(world, row).length, 1, "the hold in memory still records it (as before)")
  assert.equal(existsSync(target), true)
})
