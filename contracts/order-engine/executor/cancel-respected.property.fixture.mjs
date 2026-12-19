// cancel-respected.property.fixture.mjs — TEST-ONLY (not a test): goal 184's property and differential (184-details.md
// commit 5), through the SHIPPED cycle (setTimeout faked by the test), on this tree and on origin/main 20e1d1a5's keeper
// (main-copy.fixture.mjs MAIN_SHA_184: main's own alert.js, basket-db.js and executor.js), each seed run on both with the
// same draws, each keeper on its own copy of the same fake database, chain (the V3 executor's DCA gate: contractGate),
// swap API and Telegram.
//
// Drawn from the seed (`drawSeed`, one stream, every value drawn in a fixed order so a seed is the same draw on both trees):
//   subject  an ordinary DCA order (beside a Limit order), an ordinary Limit order (beside a DCA order), or one leg of a
//            Split DCA basket (3 legs, "buy now"; the other two legs beside it);
//   event    what another party does to the subject: nothing; writes `cancelled`, `expired` or `failed` (as the API, a
//            cron or an operator would) in the database; cancels it on the chain (the executor's cancelOrder: its hash in
//            cancelledOrders, canExecute "Order cancelled", executeOrder reverting with OrderCancelledError); both, the
//            chain first or the database first (the second one between that cycle and the next); for a leg, cancels its
//            BASKET (the basket row `cancelled`, and half the time its legs' rows too);
//   point    where the (first) write lands: between two cycles; on the lock's request (before it is answered); after the
//            lock (the path's canExecute); during the gas read; during the send's gas estimate; right after the send;
//            during the receipt wait; during the fill write; during an infra-miss write (the swap API answers 503); during
//            the retry write (no route); during the fail write (the 8th miss in a row); during a held leg search (a leg a
//            dead process left `executing` two fills behind the chain: the new process's search holds it, its first range
//            refused); for a basket cancel also right after the decision is stored (the journal row's insert);
//   variant  half the time the point's own failure: the path refuses, the gas is above the tier, a router revert at the
//            estimate, the transaction reverts on chain, the receipt cannot be read (the points of the swap API's 503, no
//            route and the 8th miss always have theirs);
//   faults   a database failure rate (0, 0, 5 % or 20 %: a 503) and an RPC failure rate (the same), during the attempt's
//            cycle and the next one only, each request's fate fixed by the seed, its identity (method, table, query with the
//            keeper's added status condition taken off; an RPC's method, kind and ids) and its occurrence, so the two trees
//            meet the same faults on the requests they share;
//   restart  a new keeper process after the attempt's next cycle (30 %), or one that died holding the subject's row
//            `executing` (15 %: the row is left `executing`, then the new process).
// Then four quiet cycles (no fault, no condition): an hour apart for ordinary orders, at the basket's next two ticks for a leg.
//
// Measured per seed and tree (`runSeed`):
//   overwritten        outside statuses (a row's, a basket's) that are no longer there after a cycle;
//   sendsAfterSeen     the keeper's transactions sent after an outside status, chain cancel or basket cancel the keeper
//                      could have seen: a row's written before the lock request of the attempt that sent, a basket's before
//                      that attempt's pick row read (the read just before the lock, on main too);
//   fillsLost          transactions that landed (receipt success) with no order_executions row at the end;
//   executing          rows `executing` at the end;
//   chainCancelOpen    rows cancelled on the chain, `active` or `executing` at the end with no outside status on them.
// `runSeed(..., { outside: false })` is the same draw with NO outside write (the differential): the point's own failure,
// the faults (none on the requests only this tree makes: a pick's basket read, the executor's cancelledOrders read, the
// status read or record write after a move that changed nothing) and the restarts stay.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { BASKET_EXPORTS, basketWorld } from "./basket-cycle.fixture.mjs"
import { RACE_TEXTS, T, chainHashOf, contractGate, cycleAt, fillElsewhere, simulationRevert } from "./basket-leg-send.fixture.mjs"
import { mulberry32 } from "./basket-leg-send.property.fixture.mjs"
import { blocksFollowTime } from "./basket-leg-search.fixture.mjs"
import { makeBasket } from "./basket.fixture.mjs"
import { FAKE_API_URL, loadExecutor, makeRow } from "./executor-cycle.fixture.mjs"
import { MAIN_SHA_184, mainExecutorSource } from "./main-copy.fixture.mjs"
import { isBasketReread, isPickRowRead, isStatusMove, undoStatusCondition } from "./status-condition.fixture.mjs"

export const START = Date.parse("2026-12-01T00:00:00.000Z")
const ROUND_AGE_SEC = 60

const EVENTS_ORDINARY = ["none", "db-cancelled", "db-expired", "db-failed", "chain-cancel", "chain-then-db", "db-then-chain"]
export const EVENTS = [...EVENTS_ORDINARY, "basket-cancel"]
const ATTEMPT_POINTS = ["between-cycles", "before-lock", "after-lock", "gas-read", "gas-estimate", "after-send", "receipt-wait", "fill-write", "infra-miss-write", "retry-write", "fail-write"]
export const POINTS = [...ATTEMPT_POINTS, "held-search", "after-decision"]

/** One seed's draws. Every value is drawn, in this order, whatever the others are. */
export function drawSeed(seed) {
  const r = mulberry32(seed * 7919 + 184)
  const u = { subject: r(), event: r(), point: r(), variant: r(), legsToo: r(), dbRate: r(), rpcRate: r(), restart: r(), died: r(), leg: r() }
  const subject = u.subject < 0.35 ? "dca" : u.subject < 0.55 ? "limit" : "leg"
  const events = subject === "leg" ? EVENTS : EVENTS_ORDINARY
  const event = events[Math.floor(u.event * events.length)]
  // a Limit row replays its pinned route (the swap API is never asked): no infra miss from the API for it
  const points = [...ATTEMPT_POINTS.filter((p) => !(subject === "limit" && p === "infra-miss-write")), ...(subject === "leg" ? ["held-search"] : [])]
  // a basket cancel lands right after the decision half the time (goal 184 C4's own case), else at any other point
  const point = event === "basket-cancel" && u.point < 0.5 ? "after-decision" : points[Math.floor((event === "basket-cancel" ? (u.point - 0.5) * 2 : u.point) * points.length)]
  const held = point === "held-search"
  const rates = [0, 0, 0.05, 0.2]
  return {
    seed,
    subject,
    event,
    point,
    variant: u.variant < 0.5,
    legsToo: u.legsToo < 0.5,
    dbRate: held ? 0 : rates[Math.floor(u.dbRate * 4)],
    rpcRate: held ? 0 : rates[Math.floor(u.rpcRate * 4)],
    restart: !held && u.restart < 0.3,
    died: !held && u.restart >= 0.3 && u.died < 0.15 / 0.7,
    leg: held ? 0 : Math.floor(u.leg * 3),
  }
}

/** FNV-1a of a text (the identity of a request), mixed with the seed: a fixed number per request and occurrence. */
function fateOf(seed, text) {
  let h = 0x811c9dc5 ^ seed
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return mulberry32(h)()
}

/** The requests only this tree makes (never faulted in the differential: main makes none of them). */
const isSecondOfMove = (req) => req.table === "orders" && /^\?id=eq\.[^&]+&select=status$/.test(req.search)
// [goal 184b §2] AND THE BOOT'S MARKED-ROW READ (faulted in the property all the same: a failed one holds the executing rows
// one more cycle, as a failed read of them does)
const onlyHere = (req) => isBasketReread(req) || isSecondOfMove(req) || isMarkedRead(req)

const idOf = (req) => /[?&]id=eq\.([^&]+)/.exec(req.search)?.[1] ?? null
const isLock = (req) => req.method === "PATCH" && req.table === "orders" && req.body?.status === "executing"
const isOrderPatchOf = (req, id) => req.method === "PATCH" && req.table === "orders" && idOf(req) === id

const sourceOf = (tree) => (tree === "main" ? mainExecutorSource(MAIN_SHA_184) : null)
const load = (tree, startAt) => loadExecutor({ ...(tree === "main" ? { source: sourceOf(tree) } : {}), exports: BASKET_EXPORTS, env: { TERASWAP_API_URL: FAKE_API_URL }, startAt })

/**
 * The run's instruments on the world's database and chain (shared by every process started from it): a sequence number
 * on every request, RPC call, send and outside write; the lock and pick row reads; the point's hook; the faults.
 */
function instrument(world, st) {
  const { db, chain } = world
  db.fail = (req) => {
    // the point's hook first: a write it makes lands BEFORE this request is answered (a cancel on the lock's request is
    // one the lock sees), so the request is numbered after it
    st.hook?.db?.(req)
    const seq = ++st.seq
    if (isLock(req)) st.locks.push({ seq, id: idOf(req) })
    if (isPickRowRead(req)) st.pickReads.push({ seq, id: idOf(req) })
    if (!st.faultsOn || st.d.dbRate === 0) return null
    if (!st.outside && onlyHere(req)) return null
    const key = `db ${req.method} ${req.table}${undoStatusCondition(req).search}`
    const n = (st.seen.get(key) ?? 0) + 1
    st.seen.set(key, n)
    return fateOf(st.d.seed, `${key}#${n}`) < st.d.dbRate ? { status: 503 } : null
  }
  chain.fail = (info) => {
    st.seq++
    const text = `${info.method}:${info.kind}:${info.ids.join(",")}`
    st.rpc.push(text)
    // the attempt under way: the path's own canExecute (after its lock) names it
    if (info.method === "readContract" && info.kind === "path") st.pathNonce = info.ids[0]
    // every canExecute asked (the scan's batch or single call, the path's), outside the fault window
    if (["multicall", "single", "path"].includes(info.kind) && !st.faultsOn) st.asks.push({ seq: st.seq, ids: info.ids })
    const hooked = st.hook?.chain?.(info) ?? null
    if (info.method === "writeContract" && st.cancelledNonces.has(info.ids[0])) return st.cancelError
    if (hooked) return hooked
    if (!st.faultsOn || st.d.rpcRate === 0 || info.method === "writeContract") return null
    // [goal 184b §3] and the getBlockNumber right after a path canExecute (the cancel read's block, this tree only): never
    // faulted in the differential either (faulted in the property all the same)
    const blockForCancel = info.method === "getBlockNumber" && st.rpc.length >= 2 && st.rpc.at(-2).startsWith("readContract:path:")
    if (!st.outside && (info.kind === "cancelledOrders" || blockForCancel)) return null
    const n = (st.seen.get(text) ?? 0) + 1
    st.seen.set(text, n)
    return fateOf(st.d.seed, `rpc ${text}#${n}`) < st.d.rpcRate ? new Error("fixture: the node failed the call") : null
  }
  const real = chain.walletClient.writeContract
  chain.walletClient.writeContract = async (req) => {
    const hash = await real(req)
    st.sends.push({ seq: ++st.seq, nonce: req.args[0].nonce.toString(), hash, elsewhere: st.elsewhere })
    st.hook?.afterSend?.(req, hash)
    return hash
  }
}

/** The outside writes of the run (each one sequenced): a row's status, a basket's status, a chain cancel. */
function writers(st) {
  const rowWrite = (row, status) => {
    const live = st.world.db.row(row.id)
    live.status = status
    if (status === "failed") live.error = "insufficient_balance"
    st.outsides.push({ seq: ++st.seq, kind: "row", id: row.id, status })
  }
  const chainCancel = (row) => {
    const world = st.world
    world.chain.cancelledHashes.add(chainHashOf(world, row))
    world.chain.set(row, { ready: false, reason: "Order cancelled" })
    st.cancelledNonces.add(String(row.order_data.nonce))
    st.outsides.push({ seq: ++st.seq, kind: "chain", id: row.id })
  }
  const basketCancel = (basket, legs) => {
    st.world.db.tables.baskets.find((b) => b.id === basket.id).status = "cancelled"
    st.outsides.push({ seq: ++st.seq, kind: "basket", basketId: basket.id, status: "cancelled" })
    if (st.d.legsToo) for (const leg of legs) if (["active", "executing"].includes(st.world.db.row(leg.id).status)) rowWrite(leg, "cancelled")
  }
  return { rowWrite, chainCancel, basketCancel }
}

/** The event's first and second writes (the second only for the "both" events). */
function eventWrites(st, w) {
  // st.subject when the write lands (a leg's point binds the leg that reaches it first)
  const first = {
    "db-cancelled": () => w.rowWrite(st.subject, "cancelled"),
    "db-expired": () => w.rowWrite(st.subject, "expired"),
    "db-failed": () => w.rowWrite(st.subject, "failed"),
    "chain-cancel": () => w.chainCancel(st.subject),
    "chain-then-db": () => w.chainCancel(st.subject),
    "db-then-chain": () => w.rowWrite(st.subject, "cancelled"),
    "basket-cancel": () => w.basketCancel(st.basket, st.legs),
  }[st.d.event]
  const second = { "chain-then-db": () => w.rowWrite(st.subject, "cancelled"), "db-then-chain": () => w.chainCancel(st.subject) }[st.d.event] ?? null
  return { first: st.outside ? (first ?? null) : null, second: st.outside ? second : null }
}

/**
 * The point's hook: it fires the first write at its moment (once), and applies the point's own failure while it is
 * armed. Returns { hook, before(world), after(world) } (`before` before each armed cycle, `after` once disarmed).
 */
function pointOf(st, fire) {
  const { d } = st
  // the rows the point watches: the subject; for a leg, every leg of the basket (the first to reach the point is bound
  // as the subject: the basket's selection decides which legs tick 0 buys)
  const watched = d.subject === "leg" ? st.legs.map((l) => st.world.db.row(l.id)) : [st.subject]
  const byNonce = new Map(watched.map((r) => [String(r.order_data.nonce), r]))
  const byId = new Map(watched.map((r) => [r.id, r]))
  const real = { swap: st.world.api.swap }
  const once = (row) => {
    if (st.fired || !row) return false
    st.subject = row
    st.fired = true
    st.firedIn = "cycle"
    fire()
    return true
  }
  const router = () => Object.assign(new Error(RACE_TEXTS.router), { name: "ContractFunctionExecutionError" })
  // a Limit row replays its pinned route: its retry and its 8th miss come from a router revert at the estimate
  const estimateRevertsFor = d.subject === "limit" && ["retry-write", "fail-write"].includes(d.point)
  const patchOf = (req) => (req.method === "PATCH" && req.table === "orders" ? byId.get(idOf(req)) : undefined)
  const hooks = {
    "before-lock": { db: (req) => isLock(req) && once(byId.get(idOf(req))) },
    "after-decision": { db: (req) => req.method === "POST" && req.table === "basket_ticks" && req.body?.basket_id === st.basket.id && once(st.subject) },
    "after-lock": {
      chain: (info) => {
        const row = info.method === "readContract" && info.kind === "path" ? byNonce.get(info.ids[0]) : undefined
        if (!row || st.fired) return null
        if (d.variant) st.world.chain.set(row, { ready: false, reason: "Insufficient balance" })
        once(row)
        return null
      },
    },
    "gas-read": {
      chain: (info) => {
        const row = info.method === "getGasPrice" ? byNonce.get(st.pathNonce) : undefined
        if (!row || st.fired) return null
        if (d.variant) st.world.chain.gasPrice = 10n ** 15n
        once(row)
        return null
      },
    },
    "gas-estimate": {
      chain: (info) => {
        const row = info.method === "writeContract" ? byNonce.get(info.ids[0]) : undefined
        if (!row || st.fired) return null
        once(row)
        return d.variant ? router() : null
      },
    },
    "after-send": { afterSend: (req) => !st.elsewhere && once(byNonce.get(req.args[0].nonce.toString())) },
    "receipt-wait": {
      chain: (info) => {
        const row = info.method === "waitForTransactionReceipt" ? byNonce.get(st.sends.at(-1)?.nonce) : undefined
        if (!row || st.fired) return null
        if (d.variant) st.world.chain.receiptUnavailable = true
        once(row)
        return null
      },
    },
    "fill-write": { db: (req) => req.body && "tx_hash" in req.body && once(patchOf(req)) },
    "infra-miss-write": { db: (req) => req.body && "last_infra_miss_reason" in req.body && req.body.last_infra_miss_reason !== null && once(patchOf(req)) },
    "retry-write": { db: (req) => req.body && "consecutive_failures" in req.body && !("tx_hash" in req.body) && once(patchOf(req)) },
    "fail-write": { db: (req) => req.body?.status === "failed" && once(patchOf(req)) },
  }
  const hook = hooks[d.point] ?? null
  if (hook && estimateRevertsFor) {
    // the estimate reverts while the point is armed (the subject's send only)
    hook.chain = (info) => (info.method === "writeContract" && byNonce.has(info.ids[0]) ? router() : null)
  }
  const swapFor = estimateRevertsFor
    ? null
    : {
        "infra-miss-write": () => ({ status: 503, json: { error: "upstream unavailable" } }),
        "retry-write": () => ({ status: 422, json: { error: "No route found", code: "NO_ROUTE" } }),
        "fail-write": () => ({ status: 422, json: { error: "No route found", code: "NO_ROUTE" } }),
      }[d.point]
  return {
    hook,
    before(world) {
      if (swapFor) world.api.swap = swapFor
      if (d.point === "after-send" && d.variant) for (const row of watched) world.chain.set(row, { txReverts: true })
    },
    after(world) {
      world.api.swap = real.swap
      world.chain.gasPrice = 1_000_000n
      world.chain.receiptUnavailable = false
      if (d.point === "after-send") for (const row of watched) world.chain.set(row, { txReverts: false })
    },
  }
}

/** The outside statuses still there (a cycle's check): each one that is not is counted once. */
function checkOutsides(st) {
  for (const o of st.outsides) {
    if (o.kind === "chain" || st.overwritten.has(o)) continue
    const now = o.kind === "row" ? st.world.db.row(o.id)?.status : st.world.db.tables.baskets.find((b) => b.id === o.basketId)?.status
    if (now !== o.status) st.overwritten.add(o)
  }
}

/** One seed on one tree ("head" or "main"). `outside: false`: the differential's run (no outside write). */
/**
 * [goal 184b §2, audit A127 S-2; owner decision 2026-12-18 point 2] A seed's draw with S-2's shape forced: the receipt of
 * the subject's transaction cannot be read (`receipt-wait`, its variant), another party's status written on the row while it
 * is `executing` (a database cancel, expiry or failure, by the seed), no database or RPC fault, and the process dies with the
 * attempt's cycle (`early`: the next cycle's reconcile never runs) holding the row as `died` does. The Auditor's own rig and
 * draws for seeds 5278, 5310, 5437, 5473 and 5545 were deleted; round 1's draw for those seeds is another case.
 */
export function forceS2(seed) {
  return { ...drawSeed(seed), point: "receipt-wait", variant: true, event: ["db-cancelled", "db-expired", "db-failed"][seed % 3], restart: false, died: true, early: true, dbRate: 0, rpcRate: 0 }
}

/**
 * [goal 187 §1] What a run had observed when a keeper process stopped (a restart): the lengths of its request, RPC, log,
 * alert and transaction lists, its tables, and the transactions the held-fills file of the machine held then (none on
 * main, which keeps no such file). The differential compares two runs up to the restart at which this tree's new process
 * loaded a hold, when after it the trees part ways (compareRuns).
 */
function cutAt(world, st) {
  let held = []
  try {
    const file = JSON.parse(readFileSync(join(world.machine.home, ".teraswap-keeper", "held-fills-8453.json"), "utf8"))
    held = Array.isArray(file?.holds) ? file.holds.map((h) => String(h.txHash).toLowerCase()) : []
  } catch { /* no file: nothing held on disk */ }
  return {
    requests: world.db.requests.length,
    rpc: st.rpc.length,
    logs: st.logs.length,
    alerts: world.telegram.length,
    fills: world.chain.fills.length,
    orders: structuredClone(world.db.tables.orders),
    executions: structuredClone(world.db.tables.order_executions),
    baskets: structuredClone(world.db.tables.baskets),
    journal: world.db.tables.basket_ticks.map(({ created_at, ...rest }) => structuredClone(rest)),
    held,
  }
}

export async function runSeed(d, tree, { outside = true } = {}) {
  const loaded = await load(tree, START)
  const nowSec = Math.floor(START / 1000)
  const t0 = nowSec - 100
  const st = {
    d,
    tree,
    outside,
    seq: 0,
    locks: [],
    pickReads: [],
    sends: [],
    outsides: [],
    overwritten: new Set(),
    cancelledNonces: new Set(),
    seen: new Map(),
    rpc: [],
    asks: [],
    restarts: [],
    cuts: [], // [goal 187 §1] what the run had observed at each restart (cutAt)
    pathNonce: null,
    logs: [],
    faultsOn: false,
    elsewhere: false,
    fired: false,
    firedIn: null,
    hook: null,
    cancelError: await simulationRevert(loaded.mod.ORDER_EXECUTOR_V3_ABI, "OrderCancelledError()"),
  }
  let rows = []
  let made = []
  if (d.subject === "leg") {
    made = [makeBasket(1, { firstBuy: "now", t0, cadence: T, cycles: d.point === "held-search" ? 12 : 6 })]
  } else {
    const subject = makeRow(1, d.subject === "dca" ? { type: "dca", dcaTotal: 3 } : { type: "limit" })
    const beside = makeRow(2, d.subject === "dca" ? { type: "limit" } : { type: "dca", dcaTotal: 3 })
    if (d.point === "fail-write") Object.assign(subject, { consecutive_failures: 7, last_attempt_at: "2026-11-30T00:00:00.000Z" })
    rows = [subject, beside]
  }
  let world = await basketWorld({ loaded, rows, baskets: made })
  // Every Chainlink round ROUND_AGE_SEC old (the chain, kept across restarts). The shared fake stamps a round with the
  // real clock's current second, and the basket's own-feed read takes its "now" BEFORE the read and refuses a round
  // from the future with no skew (basket-prices.js readRoundPrice): a second boundary between the two turned the stable
  // leg's own feed into the quorum price on one tree and not the other (seen: the differential differed on a seed that
  // was identical when run alone). A round 60 s old is inside the own feed's 300 s and the path's 600 s.
  // [goal 187 §3] The own feed's read now takes a round up to FUTURE_SKEW_SEC (300 s) ahead, as the ordinary path does,
  // which removes that boundary at its root (P-3, P-2); the 60 s age is kept (the fixture's clock is not changed).
  world.chain.priceAgeSec = ROUND_AGE_SEC
  contractGate(world)
  st.world = world
  instrument(world, st)
  if (d.subject === "leg") {
    st.basket = made[0].basket
    st.legs = made[0].legs
    st.subject = st.legs[d.leg]
    if (d.point === "fail-write") for (const leg of st.legs) Object.assign(world.db.row(leg.id), { consecutive_failures: 7, last_attempt_at: "2026-11-30T00:00:00.000Z" })
  } else {
    st.subject = world.db.row(rows[0].id)
    for (const row of world.db.tables.orders) if (row.order_type === "limit") world.chain.set(row, { ready: true })
  }
  const w = writers(st)
  const { first, second } = eventWrites(st, w)
  const keepLogs = () => st.logs.push(...world.logs)
  const restartNow = async () => {
    st.restarts.push(++st.seq)
    keepLogs()
    st.cuts.push(cutAt(world, st)) // [goal 187 §1]
    const next = await basketWorld({ loaded: await load(tree, world.clock.now), from: world })
    contractGate(next)
    world = next
    st.world = world
  }
  const cycle = async (tick, offset) => {
    st.pathNonce = null
    await cycleAt(world, t0, tick, offset)
    checkOutsides(st)
  }

  if (d.point === "held-search") {
    await heldSearch(st, world, t0, first, second, { restartNow, cycle, getWorld: () => world })
    world = st.world
  } else {
    const point = pointOf(st, () => first?.())
    st.hook = point.hook
    if (d.point === "between-cycles") {
      st.fired = true
      st.firedIn = "between"
      first?.()
    }
    const plan = d.subject === "leg" ? [[0, 100], [0, 160]] : [[0, 160], [0, 190]]
    const tail = d.subject === "leg" ? [[1, 100], [1, 160], [2, 100], [2, 160]] : [[0, 3_800], [0, 7_400], [0, 11_000], [0, 14_600]]
    let disarmed = false
    let secondDone = false
    for (const [tick, offset] of plan) {
      if (!disarmed) point.before(world)
      st.faultsOn = true
      await cycle(tick, offset)
      st.faultsOn = false
      if (!disarmed && (st.fired || offset === plan.at(-1)[1])) {
        point.after(world)
        disarmed = true
      }
      // the second write of a "both" event: between the cycle the first landed in (or after) and the next
      if (st.fired && !secondDone) {
        secondDone = true
        second?.()
      }
      if (d.early && st.fired) break // [goal 184b §2] S-2's shape: the process ends with the attempt's cycle (forceS2)
    }
    if (!st.fired) {
      // the attempt never reached the point (a fault, or the path went another way): the write lands now
      st.fired = true
      st.firedIn = "late"
      first?.()
      second?.()
    }
    st.hook = null
    if (d.restart) await restartNow()
    else if (d.died) {
      const row = world.db.row(st.subject.id)
      if (row.status === "active") Object.assign(row, { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
      await restartNow()
    }
    for (const [tick, offset] of tail) await cycle(tick, offset)
  }
  keepLogs()
  return measure(st, world)
}

/**
 * The held leg search (status-kept.test.mjs leftExecuting): leg 0 bought at tick 0, a fill made elsewhere a cadence
 * later, the row left `executing` 50 s before a second fill made elsewhere (its process died), then a new process whose
 * first search range is refused; the first write lands while the search holds the row (the second right after), then
 * 30 cycles a minute apart and the next two ticks.
 */
async function heldSearch(st, world0, t0, first, second, { restartNow, cycle, getWorld }) {
  let world = world0
  const timed = blocksFollowTime(world)
  const leg = st.subject
  st.hook = null
  await cycleAt(world, t0, 0, 100)
  world.clock.now = (t0 + T + 200) * 1000
  st.elsewhere = true
  await fillElsewhere(world, leg)
  world.clock.now = (t0 + 2 * T + 250) * 1000
  Object.assign(world.db.row(leg.id), { status: "executing", updated_at: new Date(world.clock.now).toISOString() })
  world.clock.now = (t0 + 2 * T + 300) * 1000
  await fillElsewhere(world, leg)
  st.elsewhere = false
  await restartNow()
  world = getWorld()
  const chain = world.chain
  const getLogs = chain.publicClient.getLogs
  let failing = true
  chain.publicClient.getLogs = async (args) => {
    if (failing && typeof args?.args?.orderHash === "string" && args.fromBlock !== args.toBlock) throw new Error("fixture: the node refused the range")
    return getLogs(args)
  }
  for (let i = 0; i < 30; i++) {
    if (i === 1 && !st.fired) {
      st.fired = true
      st.firedIn = world.db.row(leg.id).status === "executing" ? "cycle" : "late"
      first?.()
      second?.()
      failing = false
    }
    const at = 2 * T + 400 + i * 60
    await cycle(Math.floor(at / T), at % T)
    timed.cycle++
  }
  chain.publicClient.getLogs = getLogs
  for (const k of [3, 4]) await cycle(k, 400)
}

/** The run's numbers and its observables. */
function measure(st, world) {
  checkOutsides(st)
  const rows = world.db.tables.orders
  const byNonce = new Map(rows.map((r) => [String(r.order_data.nonce), r]))
  const keeperSends = st.sends.filter((s) => !s.elsewhere)
  const sendsAfterSeen = { row: 0, chain: 0, basket: 0 }
  for (const s of keeperSends) {
    const row = byNonce.get(s.nonce)
    const lock = st.locks.filter((l) => l.id === row.id && l.seq < s.seq).at(-1)
    assert.ok(lock, `a send of ${row.id} with no lock before it`)
    const pick = st.pickReads.filter((p) => p.id === row.id && p.seq < lock.seq).at(-1)
    for (const o of st.outsides) {
      if (o.kind === "row" && o.id === row.id && o.seq < lock.seq) sendsAfterSeen.row++
      if (o.kind === "chain" && o.id === row.id && o.seq < lock.seq) sendsAfterSeen.chain++
      if (o.kind === "basket" && row.basket_id === o.basketId && pick && o.seq < pick.seq) sendsAfterSeen.basket++
    }
  }
  const recorded = new Set(world.db.tables.order_executions.map((e) => String(e.tx_hash).toLowerCase()))
  const landed = st.sends.filter((s) => world.chain.receipts.get(s.hash)?.status === "success")
  const lost = landed.filter((s) => !recorded.has(String(s.hash).toLowerCase()))
  // a fill the keeper held in memory for the next cycle (its receipt unread, or the write recording it failed: the cycle's
  // own line says so) and a restart before that cycle: on origin/main too nothing records it (an ordinary order has no
  // catch-up after a lost receipt; a leg's catch-up, catchUpLegFills, runs only for a leg picked again)
  const HELD = /tx (0x[0-9a-f]{8})\.\.\. -- (the transaction's outcome could not be read|a write that records this fill did not land): the order is held/
  const heldTx = new Set(st.logs.map((l) => HELD.exec(l)?.[1]).filter(Boolean))
  const lostHeld = lost.filter((s) => heldTx.has(s.hash.slice(0, 10).toLowerCase()) && st.restarts.some((r) => r > s.seq))
  // a row cancelled on the chain, with no outside status on it, still `active` or `executing` at the end: `chainCancelOpen`
  // when the keeper asked its canExecute after the cancel (outside the fault window); `chainCancelNeverAsked` otherwise (a
  // leg with no pick after it, a row that finished first: the keeper does not scan the chain for rows it is not trying)
  const outsideRows = new Set(st.outsides.filter((o) => o.kind === "row").map((o) => o.id))
  const open = st.outsides.filter((o) => o.kind === "chain" && !outsideRows.has(o.id) && ["active", "executing"].includes(world.db.row(o.id).status))
  const askedAfter = (o) => {
    const nonce = String(world.db.row(o.id).order_data.nonce)
    return st.asks.some((a) => a.seq > o.seq && a.ids.includes(nonce))
  }
  const chainCancelOpen = open.filter(askedAfter).length
  const chainCancelNeverAsked = open.length - chainCancelOpen
  return {
    seed: st.d.seed,
    tree: st.tree,
    draw: st.d,
    firedIn: st.firedIn,
    overwritten: st.overwritten.size,
    sendsAfterSeen,
    fillsLost: lost.length,
    lostHashes: lost.map((s) => s.hash.toLowerCase()).sort(),
    lostHeldThenRestart: lostHeld.length,
    landed: landed.length,
    keeperSends: keeperSends.length,
    executing: rows.filter((r) => r.status === "executing").map((r) => r.id).sort(),
    chainCancelOpen,
    chainCancelNeverAsked,
    subjectStatus: world.db.row(st.subject.id).status,
    cuts: st.cuts, // [goal 187 §1]
    observables: {
      requests: world.db.requests,
      rpc: st.rpc,
      fills: world.chain.fills.map((f) => [f.nonce, f.hash]),
      orders: world.db.tables.orders,
      executions: world.db.tables.order_executions,
      baskets: world.db.tables.baskets,
      journal: world.db.tables.basket_ticks.map(({ created_at, ...rest }) => rest),
      alerts: world.telegram.map((t) => t.replace(/Time: \d{4}-\d\d-\d\dT[\d:.]+Z/g, "Time: <wall clock>")),
      logs: st.logs,
    },
  }
}

// ---- the differential's comparison ----

/** A database request as text: a lock's and a status move's Prefer and the move's added condition taken off. */
function requestText(r) {
  const u = undoStatusCondition(r)
  const prefer = isLock(r) || isStatusMove(r) ? "" : r.prefer
  return `${u.method} ${u.table}${u.search} [${prefer}] ${JSON.stringify(u.body)}`
}

/**
 * Head's observables against main's, the same draw with no outside write. Returns what head does in addition: basket
 * reads (one per pick row read), cancelledOrders reads (each right after a path canExecute), conditioned moves, lock
 * lines reworded. Throws (assert) on any other difference.
 */
export function compareRuns(head, main, what) {
  // [goal 187 §1] CHANGED EXPECTATION: A HOLD THIS TREE LOADS FROM ITS HELD-FILLS FILE AT A RESTART (main keeps no such file
  // and loses that fill, or records it later by another path: a Split DCA leg's catch-up). Such a seed is compared WHOLE
  // with the load's line taken off when the boot reconcile's own path took the fill as on main (`heldSame`); else UP TO THAT
  // RESTART, every observable as both runs had it then (`heldCut`), and every fill the file held then must be recorded here
  // at the end (`heldRecorded`; `heldMainLost`: those main never records). Counted.
  const k = heldLoadRestart(head)
  const none = { heldSame: 0, heldCut: 0, heldRecorded: 0, heldMainLost: 0 }
  if (k === null) return { ...compareObservables(head.observables, main.observables, what), ...none }
  const loadLines = { ...head.observables, logs: head.observables.logs.filter((l) => !HELD_LOAD.test(l)) }
  try {
    return { ...compareObservables(loadLines, main.observables, what), ...none, heldSame: 1 }
  } catch { /* the trees part ways after that restart: compared up to it */ }
  const ch = head.cuts[k]
  const cm = main.cuts[k]
  assert.ok(cm, `${what}: main did not restart where this tree did`)
  assert.deepEqual(cm.held, [], `${what}: main's machine has a held-fills file`)
  const view = (o, c) => ({ requests: o.requests.slice(0, c.requests), rpc: o.rpc.slice(0, c.rpc), fills: o.fills.slice(0, c.fills), orders: c.orders, executions: c.executions, baskets: c.baskets, journal: c.journal, alerts: o.alerts.slice(0, c.alerts), logs: o.logs.slice(0, c.logs) })
  const c = compareObservables(view(head.observables, ch), view(main.observables, cm), `${what} (up to restart ${k + 1}, where this tree loaded ${ch.held.length} held fill(s))`)
  for (const tx of ch.held) assert.ok(!head.lostHashes.includes(tx), `${what}: a fill loaded from the held-fills file is not recorded (${tx.slice(0, 10)})`)
  return { ...c, ...none, heldCut: 1, heldRecorded: ch.held.length, heldMainLost: ch.held.filter((tx) => main.lostHashes.includes(tx)).length }
}

/** [goal 187 §1] The line of a new process that loaded holds from its held-fills file (executor.js loadHeldFills). */
const HELD_LOAD = / Held fills: \d+ fill\(s\) an earlier keeper process held when it stopped/
/** The restart (index into `cuts`) whose new process loaded holds; null: none did. */
function heldLoadRestart(run) {
  const logs = run.observables.logs
  for (let k = 0; k < run.cuts.length; k++) {
    const end = k + 1 < run.cuts.length ? run.cuts[k + 1].logs : logs.length
    if (logs.slice(run.cuts[k].logs, end).some((l) => HELD_LOAD.test(l))) return k
  }
  return null
}

/** Two runs' observables (whole, or as they were at a restart), compared: compareRuns' rules, round 1's and round 2's. */
function compareObservables(h, m, what) {
  // database: goal 184 C4's basket read after each pick row read, taken off and counted
  const kept = []
  let basketReads = 0
  // [goal 184b §2] CHANGED EXPECTATION (ROUND 2): THE BOOT RECONCILE'S ONE READ OF THE ROWS WITH ANOTHER PARTY'S STATUS AFTER
  // A LOST RECEIPT (executor.js runBootReconcile readMarked), RIGHT AFTER ITS READ OF THE EXECUTING ROWS, ONCE PER PROCESS:
  // TAKEN OFF AND COUNTED (main reads the executing rows only). AT MOST ONE PER READ OF THE EXECUTING ROWS: THAT READ IS
  // MADE AGAIN WHEN IT FAILED, THE MARKED ONE ONLY AFTER IT ANSWERED
  let markedReads = 0
  for (const r of h.requests) {
    if (isMarkedRead(r)) {
      assert.ok(kept.length > 0 && isExecutingRead(kept.at(-1)), `${what}: a marked-row read not right after the executing rows' read`)
      markedReads++
      continue
    }
    if (!isBasketReread(r)) {
      kept.push(r)
      continue
    }
    assert.ok(kept.length > 0 && isPickRowRead(kept.at(-1)), `${what}: a basket read not right after a pick row read`)
    basketReads++
  }
  assert.equal(basketReads, kept.filter(isPickRowRead).length, `${what}: one basket read per pick row read`)
  assert.ok(markedReads <= kept.filter(isExecutingRead).length, `${what}: more marked-row reads than reads of the executing rows`)
  assert.equal(m.requests.filter(isMarkedRead).length, 0, `${what}: main read marked rows`)
  assert.equal(m.requests.filter(isBasketReread).length, 0, `${what}: main read a basket again`)
  const conditioned = kept.filter((r) => isStatusMove(r) && undoStatusCondition(r) !== r).length
  assert.equal(conditioned, m.requests.filter(isStatusMove).length, `${what}: every status move carries its condition`)
  // [goal 187 §2] CHANGED EXPECTATION: THE FILL WRITE OF A ROW MARKED AFTER A LOST RECEIPT CLEARS THE MARK
  // (`last_infra_miss_reason` AND `last_infra_miss_at` NULL, reconcile.js) WHERE MAIN'S WRITE LEAVES IT: THOSE TWO KEYS TAKEN
  // OFF THAT WRITE AND COUNTED (`markClears`), ONLY ON A ROW THIS RUN MARKED BEFORE; THE ROW THEN HOLDS NULL WHERE MAIN'S
  // HOLDS THE MARK (`rowsCleared`, BELOW). Main 20e1d1a5 has no marked read, so nothing else follows from it in main.
  let markClears = 0
  const marked = new Set()
  const cleared = new Set()
  const unclear = (r) => {
    const id = orderIdOf(r)
    if (r.method === "PATCH" && r.table === "orders" && r.body?.last_infra_miss_reason === "receipt-unavailable") marked.add(id)
    if (!isMarkClear(r)) return r
    assert.ok(marked.has(id), `${what}: a fill write cleared a mark this run never wrote`)
    markClears++
    cleared.add(id)
    const { last_infra_miss_reason: _r, last_infra_miss_at: _a, ...body } = r.body
    return { ...r, body }
  }
  assert.equal(m.requests.filter(isMarkClear).length, 0, `${what}: main cleared a mark`)
  assert.deepEqual(kept.map(unclear).map(requestText), m.requests.map(requestText), `${what}: the database requests differ`)
  // RPC: goal 184 C3's cancelledOrders read after a path canExecute refusal, taken off and counted
  // [goal 184b §3] CHANGED EXPECTATION (ROUND 2): AND THE getBlockNumber THAT GIVES THAT READ ITS BLOCK (THE CHAIN'S DEPTH
  // BELOW THE LATEST), ONCE A CYCLE: RIGHT AFTER A PATH canExecute, TAKEN OFF AND COUNTED (`cancelBlockReads`); THE
  // cancelledOrders READ MAY THEN FOLLOW IT (NONE WHEN THE BLOCK READ FAILED)
  const rpc = []
  let cancelReads = 0
  let cancelBlockReads = 0
  let afterPath = false // the last call kept was a path canExecute, or a block read taken off right after one
  for (const c of h.rpc) {
    if (c === "getBlockNumber:block:" && afterPath) {
      cancelBlockReads++
      continue
    }
    if (!c.startsWith("readContract:cancelledOrders:")) {
      rpc.push(c)
      afterPath = c.startsWith("readContract:path:")
      continue
    }
    assert.ok(afterPath, `${what}: a cancelledOrders read not right after a path canExecute`)
    cancelReads++
    afterPath = false
  }
  assert.deepEqual(rpc, m.rpc, `${what}: the RPC calls differ`)
  assert.deepEqual(h.fills, m.fills, `${what}: the transactions differ`)
  let rowsCleared = 0
  const hOrders = h.orders.map((row) => {
    const twin = m.orders.find((x) => x.id === row.id)
    if (!cleared.has(row.id) || row.last_infra_miss_reason !== null || row.last_infra_miss_at !== null || twin?.last_infra_miss_reason !== "receipt-unavailable") return row
    rowsCleared++
    return { ...row, last_infra_miss_reason: twin.last_infra_miss_reason, last_infra_miss_at: twin.last_infra_miss_at }
  })
  assert.deepEqual(hOrders, m.orders, `${what}: the order rows differ`)
  assert.deepEqual(h.executions, m.executions, `${what}: the execution rows differ`)
  assert.deepEqual(h.baskets, m.baskets, `${what}: the baskets differ`)
  assert.deepEqual(h.journal, m.journal, `${what}: the journals differ`)
  // [goal 184b §5, audit A127 L-2] CHANGED EXPECTATION (ROUND 2): THE CAP'S failed-exec ALERT SAYS "flagged FAILED" WHERE
  // MAIN'S SAYS "flagging FAILED" (counted, `failedExecWording`). A FAIL WHOSE MOVE THE DATABASE REFUSED (A FAULT HERE) IS NOT
  // MOVED: NO failed-exec ALERT WHERE MAIN SENT ONE BEFORE ITS MOVE, AND ITS OWN LINE WHERE MAIN WROTE "FAILED —" (counted,
  // `failsNotMoved`; each such alert of main's taken off, `failedExecNotSent`).
  let failedExecWording = 0
  let failsNotMoved = 0
  let failedExecNotSent = 0
  const NOT_MOVED = /^(.* Order ([0-9a-f]{8})\.\.\.) not moved to failed \(reason=(\S+) cause=(\S+), after (\d+) attempt\(s\)\)(, no failed-exec alert)? -- the move was refused \(HTTP \d+\), the row is not flagged$/
  const notSent = []
  const hLogs = h.logs.map((l) => {
    const x = NOT_MOVED.exec(l)
    if (!x) return l
    failsNotMoved++
    if (x[6]) notSent.push(x[2])
    return `${x[1]} FAILED — reason=${x[3]} cause=${x[4]} (after ${x[5]} attempt(s))`
  })
  const isFailedExec = (a) => a.includes("Ops issue: failed-exec")
  const hAlerts = h.alerts.map((a) => {
    if (!isFailedExec(a) || !a.includes("consecutive transient failures — flagged FAILED (")) return a
    failedExecWording++
    return a.replace("consecutive transient failures — flagged FAILED (", "consecutive transient failures — flagging FAILED (")
  })
  const mAlerts = [...m.alerts]
  for (const id8 of notSent) {
    const i = mAlerts.findIndex((a) => isFailedExec(a) && a.includes(`Order ${id8}…`))
    assert.ok(i >= 0, `${what}: a failed-exec alert not sent here that main did not send either`)
    mAlerts.splice(i, 1)
    failedExecNotSent++
  }
  assert.deepEqual(hAlerts, mAlerts, `${what}: the alerts differ`)
  // logs: goal 184 C1's lock line says why ("not locked: <why>" where main says "already locked"); goal 184 C2's unlock
  // (updateOrderStatus, now through patchOrderRow) says when its PATCH failed, where main's never read the answer
  let lockLines = 0
  let unlockFailLines = 0
  const UNLOCK_FAILED = /orders PATCH FAILED \(\d+: .*\) — patch keys: status,updated_at$/
  assert.equal(m.logs.filter((l) => UNLOCK_FAILED.test(l)).length, 0, `${what}: main logged a failed unlock`)
  const logs = []
  for (const l of hLogs) {
    if (UNLOCK_FAILED.test(l)) {
      unlockFailLines++
      continue
    }
    const out = l.replace(/( Order [0-9a-f]{8}\.\.\.) not locked: .*$/, "$1 already locked")
    if (out !== l) lockLines++
    logs.push(out)
  }
  assert.deepEqual(logs, m.logs, `${what}: the log lines differ`)
  return { basketReads, markedReads, cancelReads, cancelBlockReads, conditioned, lockLines, unlockFailLines, failedExecWording, failsNotMoved, failedExecNotSent, markClears, rowsCleared, requestsHead: h.requests.length, requestsMain: m.requests.length, rpcHead: h.rpc.length, rpcMain: m.rpc.length }
}

/** [goal 187 §2] A fill write (it carries tx_hash) that clears the receipt-unavailable mark; the order a request names. */
const isMarkClear = (r) => r.method === "PATCH" && r.table === "orders" && r.body !== null && typeof r.body === "object" && "tx_hash" in r.body && r.body.last_infra_miss_reason === null && r.body.last_infra_miss_at === null
const orderIdOf = (r) => /[?&]id=eq\.([^&]+)/.exec(r.search ?? "")?.[1] ?? null

/** [goal 184b §2] The boot reconcile's read of the executing rows, and its read of the rows marked after a lost receipt. */
const isExecutingRead = (r) => r.method === "GET" && r.table === "orders" && r.search.startsWith("?status=eq.executing&")
const isMarkedRead = (r) => r.method === "GET" && r.table === "orders" && r.search.includes("last_infra_miss_reason=eq.receipt-unavailable")
